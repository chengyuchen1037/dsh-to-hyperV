//go:build !linux

package main

import (
	"errors"
	"io"
)

type vsockListener struct{}

func listenVsock(_ uint32) (*vsockListener, error) {
	return nil, errors.New("AF_VSOCK requires Linux")
}

func (l *vsockListener) Accept() (io.ReadWriteCloser, error) {
	return nil, errors.New("unsupported platform")
}

func (l *vsockListener) Close() error { return nil }

func dialVsockHost(_ uint32) (io.ReadWriteCloser, error) {
	return nil, errors.New("AF_VSOCK requires Linux")
}
