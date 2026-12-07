//go:build !windows

package vsock

import (
	"errors"
	"io"
)

type Conn struct{}

func DialHyperV(_ string, _ uint32) (*Conn, error) {
	return nil, errors.New("AF_HYPERV sockets require Windows")
}

func (c *Conn) Read(_ []byte) (int, error)  { return 0, io.EOF }
func (c *Conn) Write(_ []byte) (int, error) { return 0, errors.New("unsupported platform") }
func (c *Conn) Close() error                { return nil }

type Listener struct{}

func ListenHyperV(_ string, _ uint32) (*Listener, error) {
	return nil, errors.New("AF_HYPERV listener requires Windows")
}

func (l *Listener) Accept() (*Conn, error) { return nil, errors.New("unsupported platform") }
func (l *Listener) Close() error           { return nil }
