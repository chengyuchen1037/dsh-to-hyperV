//go:build windows

package pipe

import (
	"errors"
	"fmt"
	"io"
	"sync"
	"syscall"
	"unsafe"
)

const (
	pipeAccessDuplex       = 0x00000003
	fileFlagOverlapped     = 0x40000000
	pipeTypeByte           = 0x00000000
	pipeReadModeByte       = 0x00000000
	pipeWait               = 0x00000000
	pipeUnlimitedInstances = 255
	sddlRevision1          = 1

	errBrokenPipe       = syscall.Errno(109)
	errPipeNotConnected = syscall.Errno(233)
	errPipeConnected    = syscall.Errno(535)
	errOperationAborted = syscall.Errno(995)
	errIOPending        = syscall.Errno(997)
)

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	advapi32                 = syscall.NewLazyDLL("advapi32.dll")
	procCreateNamedPipeW     = kernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe     = kernel32.NewProc("ConnectNamedPipe")
	procDisconnectNamedPipe  = kernel32.NewProc("DisconnectNamedPipe")
	procCreateEventW         = kernel32.NewProc("CreateEventW")
	procGetOverlappedResult  = kernel32.NewProc("GetOverlappedResult")
	procCancelIoEx           = kernel32.NewProc("CancelIoEx")
	procLocalFree            = kernel32.NewProc("LocalFree")
	procConvertStringSDToSDW = advapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
)

type securityAttributes struct {
	Length             uint32
	SecurityDescriptor uintptr
	InheritHandle      uint32
}

func createManualResetEvent() (syscall.Handle, error) {
	r, _, err := procCreateEventW.Call(0, 1, 0, 0)
	if r == 0 {
		return syscall.InvalidHandle, fmt.Errorf("CreateEventW: %w", err)
	}
	return syscall.Handle(r), nil
}

func waitOverlapped(h syscall.Handle, ov *syscall.Overlapped) (uint32, error) {
	st, err := syscall.WaitForSingleObject(ov.HEvent, syscall.INFINITE)
	if err != nil {
		return 0, err
	}
	if st != syscall.WAIT_OBJECT_0 {
		return 0, fmt.Errorf("WaitForSingleObject: state=%d", st)
	}
	var transferred uint32
	r, _, callErr := procGetOverlappedResult.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(ov)),
		uintptr(unsafe.Pointer(&transferred)),
		0,
	)
	if r == 0 {
		return transferred, callErr
	}
	return transferred, nil
}

// Listener accepts full-duplex overlapped connections on a Windows Named Pipe with an optional SDDL DACL.
type Listener struct {
	name          string
	sddl          string
	mu            sync.Mutex
	closed        bool
	pendingHandle syscall.Handle
	activeHandle  syscall.Handle
}

// Listen creates a Named Pipe listener and pre-registers the first pipe instance synchronously
// so clients can connect immediately without racing Accept().
// If allowedUserSID is non-empty, access is restricted to LocalSystem (SY), Administrators (BA), and that user SID.
func Listen(pipeName string, allowedUserSID string) (*Listener, error) {
	sddl := ""
	if allowedUserSID != "" {
		sddl = fmt.Sprintf("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;%s)", allowedUserSID)
	}
	l := &Listener{
		name:          pipeName,
		sddl:          sddl,
		pendingHandle: syscall.InvalidHandle,
		activeHandle:  syscall.InvalidHandle,
	}
	h, err := l.createInstance()
	if err != nil {
		return nil, err
	}
	l.pendingHandle = h
	return l, nil
}

func (l *Listener) createInstance() (syscall.Handle, error) {
	namePtr, err := syscall.UTF16PtrFromString(l.name)
	if err != nil {
		return syscall.InvalidHandle, err
	}
	var sa *securityAttributes
	var sdPtr uintptr
	if l.sddl != "" {
		sddlPtr, err := syscall.UTF16PtrFromString(l.sddl)
		if err != nil {
			return syscall.InvalidHandle, err
		}
		var sdSize uint32
		r, _, convErr := procConvertStringSDToSDW.Call(
			uintptr(unsafe.Pointer(sddlPtr)),
			sddlRevision1,
			uintptr(unsafe.Pointer(&sdPtr)),
			uintptr(unsafe.Pointer(&sdSize)),
		)
		if r == 0 {
			return syscall.InvalidHandle, fmt.Errorf("parse SDDL %s: %w", l.sddl, convErr)
		}
		defer procLocalFree.Call(sdPtr)
		sa = &securityAttributes{
			Length:             uint32(unsafe.Sizeof(securityAttributes{})),
			SecurityDescriptor: sdPtr,
		}
	}

	h, _, callErr := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(namePtr)),
		pipeAccessDuplex|fileFlagOverlapped,
		pipeTypeByte|pipeReadModeByte|pipeWait,
		pipeUnlimitedInstances,
		65536,
		65536,
		0,
		uintptr(unsafe.Pointer(sa)),
	)
	handle := syscall.Handle(h)
	if handle == syscall.InvalidHandle {
		return syscall.InvalidHandle, fmt.Errorf("CreateNamedPipeW(%s): %w", l.name, callErr)
	}
	return handle, nil
}

// Accept waits for the next client connection and returns a full-duplex io.ReadWriteCloser.
func (l *Listener) Accept() (io.ReadWriteCloser, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, errors.New("pipe listener closed")
	}
	h := l.pendingHandle
	l.pendingHandle = syscall.InvalidHandle
	l.mu.Unlock()

	if h == syscall.InvalidHandle {
		var err error
		h, err = l.createInstance()
		if err != nil {
			return nil, err
		}
	}

	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		_ = syscall.CloseHandle(h)
		return nil, errors.New("pipe listener closed")
	}
	l.activeHandle = h
	l.mu.Unlock()

	defer func() {
		l.mu.Lock()
		if l.activeHandle == h {
			l.activeHandle = syscall.InvalidHandle
		}
		l.mu.Unlock()
	}()

	ev, err := createManualResetEvent()
	if err != nil {
		_ = syscall.CloseHandle(h)
		return nil, err
	}
	defer syscall.CloseHandle(ev)

	var ov syscall.Overlapped
	ov.HEvent = ev
	r, _, callErr := procConnectNamedPipe.Call(uintptr(h), uintptr(unsafe.Pointer(&ov)))
	if r == 0 {
		switch callErr {
		case errPipeConnected:
			// Client already connected before ConnectNamedPipe was invoked.
		case errIOPending:
			if _, waitErr := waitOverlapped(h, &ov); waitErr != nil {
				_ = syscall.CloseHandle(h)
				return nil, fmt.Errorf("ConnectNamedPipe(%s): %w", l.name, waitErr)
			}
		default:
			_ = syscall.CloseHandle(h)
			return nil, fmt.Errorf("ConnectNamedPipe(%s): %w", l.name, callErr)
		}
	}
	return &pipeConn{handle: h}, nil
}

func (l *Listener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	if l.pendingHandle != syscall.InvalidHandle {
		_ = syscall.CloseHandle(l.pendingHandle)
		l.pendingHandle = syscall.InvalidHandle
	}
	if l.activeHandle != syscall.InvalidHandle {
		_, _, _ = procCancelIoEx.Call(uintptr(l.activeHandle), 0)
	}
	return nil
}

type pipeConn struct {
	handle syscall.Handle
	mu     sync.Mutex
	closed bool
}

func (p *pipeConn) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	ev, err := createManualResetEvent()
	if err != nil {
		return 0, err
	}
	defer syscall.CloseHandle(ev)

	var ov syscall.Overlapped
	ov.HEvent = ev
	var done uint32
	err = syscall.ReadFile(p.handle, b, &done, &ov)
	if err == errIOPending {
		done, err = waitOverlapped(p.handle, &ov)
	}
	if err != nil {
		if err == errBrokenPipe || err == errPipeNotConnected || err == errOperationAborted {
			return int(done), io.EOF
		}
		return int(done), err
	}
	if done == 0 {
		return 0, io.EOF
	}
	return int(done), nil
}

func (p *pipeConn) Write(b []byte) (int, error) {
	total := 0
	for total < len(b) {
		chunk := b[total:]
		ev, err := createManualResetEvent()
		if err != nil {
			return total, err
		}
		var ov syscall.Overlapped
		ov.HEvent = ev
		var done uint32
		err = syscall.WriteFile(p.handle, chunk, &done, &ov)
		if err == errIOPending {
			done, err = waitOverlapped(p.handle, &ov)
		}
		_ = syscall.CloseHandle(ev)
		total += int(done)
		if err != nil {
			return total, err
		}
		if done == 0 {
			return total, io.ErrShortWrite
		}
	}
	return total, nil
}

func (p *pipeConn) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	p.closed = true
	_, _, _ = procCancelIoEx.Call(uintptr(p.handle), 0)
	_, _, _ = procDisconnectNamedPipe.Call(uintptr(p.handle))
	return syscall.CloseHandle(p.handle)
}
