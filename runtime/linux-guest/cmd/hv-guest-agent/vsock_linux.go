//go:build linux

package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"sync"
	"syscall"
	"unsafe"
)

const (
	afVsock        = 40
	vmAddrCidAny   = 0xffffffff
	vmAddrCidHost  = 2
	sockStream     = 1
)

// Linux kernel struct sockaddr_vm (16 bytes).
type sockaddrVM struct {
	Family    uint16
	Reserved1 uint16
	Port      uint32
	Cid       uint32
	Zero      [4]byte
}

func htonsOrRaw(v uint16) uint16 { return v }

type vsockConn struct {
	fd     int
	file   *os.File
	mu     sync.Mutex
	closed bool
}

func (c *vsockConn) Read(p []byte) (int, error)  { return c.file.Read(p) }
func (c *vsockConn) Write(p []byte) (int, error) { return c.file.Write(p) }
func (c *vsockConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	return c.file.Close()
}

type vsockListener struct {
	fd int
}

func listenVsock(port uint32) (*vsockListener, error) {
	fd, err := syscall.Socket(afVsock, sockStream, 0)
	if err != nil {
		return nil, fmt.Errorf("socket(AF_VSOCK): %w", err)
	}
	sa := sockaddrVM{
		Family: htonsOrRaw(afVsock),
		Port:   port,
		Cid:    vmAddrCidAny,
	}
	_, _, errno := syscall.Syscall(
		syscall.SYS_BIND,
		uintptr(fd),
		uintptr(unsafe.Pointer(&sa)),
		unsafe.Sizeof(sa),
	)
	if errno != 0 {
		_ = syscall.Close(fd)
		return nil, fmt.Errorf("bind(AF_VSOCK:%d): %w", port, errno)
	}
	if err := syscall.Listen(fd, 32); err != nil {
		_ = syscall.Close(fd)
		return nil, fmt.Errorf("listen(AF_VSOCK:%d): %w", port, err)
	}
	return &vsockListener{fd: fd}, nil
}

func (l *vsockListener) Accept() (io.ReadWriteCloser, error) {
	var peer sockaddrVM
	peerLen := uint32(unsafe.Sizeof(peer))
	nfd, _, errno := syscall.Syscall(
		syscall.SYS_ACCEPT,
		uintptr(l.fd),
		uintptr(unsafe.Pointer(&peer)),
		uintptr(unsafe.Pointer(&peerLen)),
	)
	if errno != 0 {
		return nil, fmt.Errorf("accept(AF_VSOCK): %w", errno)
	}
	fd := int(nfd)
	return &vsockConn{fd: fd, file: os.NewFile(uintptr(fd), "vsock")}, nil
}

func (l *vsockListener) Close() error {
	return syscall.Close(l.fd)
}

func dialVsockHost(port uint32) (io.ReadWriteCloser, error) {
	fd, err := syscall.Socket(afVsock, sockStream, 0)
	if err != nil {
		return nil, fmt.Errorf("socket(AF_VSOCK): %w", err)
	}
	sa := sockaddrVM{
		Family: afVsock,
		Port:   port,
		Cid:    vmAddrCidHost,
	}
	// Ensure little-endian struct fields match kernel ABI.
	_ = binary.LittleEndian
	_, _, errno := syscall.Syscall(
		syscall.SYS_CONNECT,
		uintptr(fd),
		uintptr(unsafe.Pointer(&sa)),
		unsafe.Sizeof(sa),
	)
	if errno != 0 {
		_ = syscall.Close(fd)
		return nil, fmt.Errorf("connect(AF_VSOCK host:%d): %w", port, errno)
	}
	return &vsockConn{fd: fd, file: os.NewFile(uintptr(fd), "vsock-host")}, nil
}
