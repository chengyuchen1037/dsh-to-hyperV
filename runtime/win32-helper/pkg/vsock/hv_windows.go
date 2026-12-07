//go:build windows

package vsock

import (
	"errors"
	"fmt"
	"io"
	"sync"
	"syscall"
	"unsafe"
)

const (
	afHyperV          = 34
	sockStream        = 1
	hvProtocolRaw     = 1
	wsaFlagOverlapped = 0x01
	sdBoth            = 2

	errNetNameDeleted   = syscall.Errno(64)
	errOperationAborted = syscall.Errno(995)
	errIOPending        = syscall.Errno(997)
	errWsaConnAborted   = syscall.Errno(10053)
	errWsaConnReset     = syscall.Errno(10054)
	errWsaShutdown      = syscall.Errno(10058)
)

var (
	ws2                       = syscall.NewLazyDLL("ws2_32.dll")
	kernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procWSAStart              = ws2.NewProc("WSAStartup")
	procSocket                = ws2.NewProc("WSASocketW")
	procConnect               = ws2.NewProc("connect")
	procBind                  = ws2.NewProc("bind")
	procListen                = ws2.NewProc("listen")
	procAccept                = ws2.NewProc("accept")
	procShutdown              = ws2.NewProc("shutdown")
	procClose                 = ws2.NewProc("closesocket")
	procWSAGetOverlappedRes   = ws2.NewProc("WSAGetOverlappedResult")
	procCreateEventW          = kernel32.NewProc("CreateEventW")
	procCancelIoEx            = kernel32.NewProc("CancelIoEx")
	wsaOnce                   sync.Once
	wsaErr                    error
)

// SOCKADDR_HV matches the Windows hvsocket.h 36-byte structure.
type sockaddrHV struct {
	Family    uint16
	Reserved  uint16
	VmID      [16]byte
	ServiceID [16]byte
}

func ensureWSA() error {
	wsaOnce.Do(func() {
		var data [408]byte
		r, _, _ := procWSAStart.Call(0x0202, uintptr(unsafe.Pointer(&data[0])))
		if r != 0 {
			wsaErr = fmt.Errorf("WSAStartup failed: %d", r)
		}
	})
	return wsaErr
}

func createManualResetEvent() (syscall.Handle, error) {
	r, _, err := procCreateEventW.Call(0, 1, 0, 0)
	if r == 0 {
		return syscall.InvalidHandle, fmt.Errorf("CreateEventW: %w", err)
	}
	return syscall.Handle(r), nil
}

func waitSocketOverlapped(fd syscall.Handle, ov *syscall.Overlapped) (uint32, error) {
	st, err := syscall.WaitForSingleObject(ov.HEvent, syscall.INFINITE)
	if err != nil {
		return 0, err
	}
	if st != syscall.WAIT_OBJECT_0 {
		return 0, fmt.Errorf("WaitForSingleObject: state=%d", st)
	}
	var transferred uint32
	var flags uint32
	r, _, callErr := procWSAGetOverlappedRes.Call(
		uintptr(fd),
		uintptr(unsafe.Pointer(ov)),
		uintptr(unsafe.Pointer(&transferred)),
		0,
		uintptr(unsafe.Pointer(&flags)),
	)
	if r == 0 {
		return transferred, callErr
	}
	return transferred, nil
}

func isEOFError(err error) bool {
	return err == errWsaConnReset ||
		err == errWsaConnAborted ||
		err == errWsaShutdown ||
		err == errOperationAborted ||
		err == errNetNameDeleted
}

// Conn wraps a full-duplex overlapped Windows AF_HYPERV stream socket.
type Conn struct {
	fd     syscall.Handle
	mu     sync.Mutex
	closed bool
}

func DialHyperV(vmGUID string, port uint32) (*Conn, error) {
	if err := ensureWSA(); err != nil {
		return nil, err
	}
	vmBytes, err := ParseGUID(vmGUID)
	if err != nil {
		return nil, err
	}
	svcBytes, _ := ServiceGUIDForPort(port)
	r, _, callErr := procSocket.Call(afHyperV, sockStream, hvProtocolRaw, 0, 0, wsaFlagOverlapped)
	fd := syscall.Handle(r)
	if fd == syscall.InvalidHandle {
		return nil, fmt.Errorf("WSASocket(AF_HYPERV) failed: %w", callErr)
	}
	sa := sockaddrHV{
		Family:    afHyperV,
		VmID:      vmBytes,
		ServiceID: svcBytes,
	}
	cr, _, connErr := procConnect.Call(uintptr(fd), uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
	if int32(cr) != 0 {
		procClose.Call(uintptr(fd))
		return nil, fmt.Errorf("AF_HYPERV connect(%s:%d) failed: %w", vmGUID, port, connErr)
	}
	return &Conn{fd: fd}, nil
}

func (c *Conn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	ev, err := createManualResetEvent()
	if err != nil {
		return 0, err
	}
	defer syscall.CloseHandle(ev)

	var ov syscall.Overlapped
	ov.HEvent = ev
	buf := syscall.WSABuf{Len: uint32(len(p)), Buf: &p[0]}
	var recvd uint32
	var flags uint32

	err = syscall.WSARecv(c.fd, &buf, 1, &recvd, &flags, &ov, nil)
	if err == errIOPending {
		recvd, err = waitSocketOverlapped(c.fd, &ov)
	}
	if err != nil {
		if isEOFError(err) {
			return int(recvd), io.EOF
		}
		return int(recvd), fmt.Errorf("AF_HYPERV WSARecv: %w", err)
	}
	if recvd == 0 {
		return 0, io.EOF
	}
	return int(recvd), nil
}

func (c *Conn) Write(p []byte) (int, error) {
	total := 0
	for total < len(p) {
		chunk := p[total:]
		ev, err := createManualResetEvent()
		if err != nil {
			return total, err
		}
		var ov syscall.Overlapped
		ov.HEvent = ev
		buf := syscall.WSABuf{Len: uint32(len(chunk)), Buf: &chunk[0]}
		var sent uint32

		err = syscall.WSASend(c.fd, &buf, 1, &sent, 0, &ov, nil)
		if err == errIOPending {
			sent, err = waitSocketOverlapped(c.fd, &ov)
		}
		_ = syscall.CloseHandle(ev)
		total += int(sent)
		if err != nil {
			return total, fmt.Errorf("AF_HYPERV WSASend: %w", err)
		}
		if sent == 0 {
			return total, io.ErrShortWrite
		}
	}
	return total, nil
}

func (c *Conn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	_, _, _ = procCancelIoEx.Call(uintptr(c.fd), 0)
	_, _, _ = procShutdown.Call(uintptr(c.fd), sdBoth)
	procClose.Call(uintptr(c.fd))
	return nil
}

// Listener accepts incoming AF_HYPERV guest connections for a specific port (e.g. 5002 for 9p).
type Listener struct {
	fd     syscall.Handle
	mu     sync.Mutex
	closed bool
}

// ListenHyperV listens for incoming AF_HYPERV connections from any guest (HV_GUID_ZERO) or a specific VM GUID.
func ListenHyperV(vmGUID string, port uint32) (*Listener, error) {
	if err := ensureWSA(); err != nil {
		return nil, err
	}
	var vmBytes [16]byte
	if vmGUID != "" {
		parsed, err := ParseGUID(vmGUID)
		if err != nil {
			return nil, err
		}
		vmBytes = parsed
	}
	svcBytes, _ := ServiceGUIDForPort(port)
	r, _, callErr := procSocket.Call(afHyperV, sockStream, hvProtocolRaw, 0, 0, wsaFlagOverlapped)
	fd := syscall.Handle(r)
	if fd == syscall.InvalidHandle {
		return nil, fmt.Errorf("WSASocket(AF_HYPERV) failed: %w", callErr)
	}
	sa := sockaddrHV{
		Family:    afHyperV,
		VmID:      vmBytes,
		ServiceID: svcBytes,
	}
	if br, _, berr := procBind.Call(uintptr(fd), uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa)); int32(br) != 0 {
		procClose.Call(uintptr(fd))
		return nil, fmt.Errorf("AF_HYPERV bind(port %d) failed: %w", port, berr)
	}
	if lr, _, lerr := procListen.Call(uintptr(fd), 32); int32(lr) != 0 {
		procClose.Call(uintptr(fd))
		return nil, fmt.Errorf("AF_HYPERV listen(port %d) failed: %w", port, lerr)
	}
	return &Listener{fd: fd}, nil
}

func (l *Listener) Accept() (*Conn, error) {
	r, _, err := procAccept.Call(uintptr(l.fd), 0, 0)
	fd := syscall.Handle(r)
	if fd == syscall.InvalidHandle {
		if l.closed {
			return nil, errors.New("listener closed")
		}
		return nil, fmt.Errorf("AF_HYPERV accept: %w", err)
	}
	return &Conn{fd: fd}, nil
}

func (l *Listener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	_, _, _ = procCancelIoEx.Call(uintptr(l.fd), 0)
	procClose.Call(uintptr(l.fd))
	return nil
}
