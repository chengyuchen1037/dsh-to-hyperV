//go:build !windows

package pipe

import (
	"io"
	"net"
	"os"
	"strings"
)

type Listener struct {
	ln   net.Listener
	path string
}

// Listen falls back to a Unix domain socket on non-Windows systems for testing.
func Listen(name string, _ string) (*Listener, error) {
	sockPath := name
	if strings.HasPrefix(name, `\\.\pipe\`) {
		sockPath = "/tmp/" + strings.TrimPrefix(name, `\\.\pipe\`) + ".sock"
	}
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, err
	}
	_ = os.Chmod(sockPath, 0o600)
	return &Listener{ln: ln, path: sockPath}, nil
}

func (l *Listener) Accept() (io.ReadWriteCloser, error) {
	return l.ln.Accept()
}

func (l *Listener) Close() error {
	err := l.ln.Close()
	_ = os.Remove(l.path)
	return err
}
