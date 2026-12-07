package ninep

import (
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/rcledger"
)

func sendFrame(t *testing.T, conn net.Conn, msgType uint8, tag uint16, body []byte) (uint8, []byte) {
	t.Helper()
	pkt := make([]byte, 7+len(body))
	binary.LittleEndian.PutUint32(pkt[0:4], uint32(len(pkt)))
	pkt[4] = msgType
	binary.LittleEndian.PutUint16(pkt[5:7], tag)
	copy(pkt[7:], body)
	if _, err := conn.Write(pkt); err != nil {
		t.Fatalf("write frame: %v", err)
	}
	hdr := make([]byte, 7)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		t.Fatalf("read hdr: %v", err)
	}
	sz := binary.LittleEndian.Uint32(hdr[0:4])
	resp := make([]byte, sz-7)
	if _, err := io.ReadFull(conn, resp); err != nil {
		t.Fatalf("read resp: %v", err)
	}
	return hdr[4], resp
}

func TestNinePTriModeIsolationAndRcLedger(t *testing.T) {
	dir := t.TempDir()
	existingPath := filepath.Join(dir, "corpus.txt")
	if err := os.WriteFile(existingPath, []byte("immutable-baseline"), 0o644); err != nil {
		t.Fatal(err)
	}

	ledger, err := rcledger.Open(filepath.Join(t.TempDir(), "rc.wal"))
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(ledger)
	defer srv.Close()

	if err := srv.AddOrUpdateExport(ExportConfig{
		ID:       "m-corpus",
		Alias:    "corpus",
		HostPath: dir,
		Mode:     ModeRC,
	}); err != nil {
		t.Fatal(err)
	}

	clientConn, serverConn := net.Pipe()
	defer clientConn.Close()
	go srv.ServeConn(serverConn)

	// 1. Tversion
	w := newWriter()
	w.u32(65536)
	w.str("9P2000.L")
	rt, _ := sendFrame(t, clientConn, Tversion, 1, w.bytes())
	if rt != Rversion {
		t.Fatalf("expected Rversion, got %d", rt)
	}

	// 2. Tattach to "corpus"
	w = newWriter()
	w.u32(1)
	w.u32(0xffffffff)
	w.str("root")
	w.str("corpus")
	rt, _ = sendFrame(t, clientConn, Tattach, 2, w.bytes())
	if rt != Rattach {
		t.Fatalf("expected Rattach, got %d", rt)
	}

	// 3. Walk to pre-existing corpus.txt and read it -> must succeed.
	w = newWriter()
	w.u32(1)
	w.u32(2)
	w.u16(1)
	w.str("corpus.txt")
	rt, _ = sendFrame(t, clientConn, Twalk, 3, w.bytes())
	if rt != Rwalk {
		t.Fatalf("walk corpus.txt failed: %d", rt)
	}

	w = newWriter()
	w.u32(2)
	w.u32(O_RDONLY)
	rt, _ = sendFrame(t, clientConn, Tlopen, 4, w.bytes())
	if rt != Rlopen {
		t.Fatalf("open O_RDONLY corpus.txt failed: %d", rt)
	}

	// 4. Attempting to open pre-existing corpus.txt for write in rc mode -> must fail with EACCES.
	w = newWriter()
	w.u32(2)
	w.u32(O_WRONLY | O_TRUNC)
	rt, resp := sendFrame(t, clientConn, Tlopen, 5, w.bytes())
	if rt != Rlerror || binary.LittleEndian.Uint32(resp) != EACCES {
		t.Fatalf("expected EACCES writing pre-existing file in rc mode, got type=%d resp=%v", rt, resp)
	}

	// 5. Attempting to unlink pre-existing corpus.txt in rc mode -> must fail with EACCES.
	w = newWriter()
	w.u32(1)
	w.str("corpus.txt")
	w.u32(0)
	rt, resp = sendFrame(t, clientConn, Tunlinkat, 6, w.bytes())
	if rt != Rlerror || binary.LittleEndian.Uint32(resp) != EACCES {
		t.Fatalf("expected EACCES deleting pre-existing file in rc mode, got type=%d resp=%v", rt, resp)
	}

	// 6. Creating a new file in rc mode and writing to it -> must succeed.
	// Clone root fid 1 -> fid 3 first.
	w = newWriter()
	w.u32(1)
	w.u32(3)
	w.u16(0)
	rt, _ = sendFrame(t, clientConn, Twalk, 7, w.bytes())
	if rt != Rwalk {
		t.Fatalf("clone root fid failed: %d", rt)
	}

	w = newWriter()
	w.u32(3)
	w.str("generated.txt")
	w.u32(O_RDWR)
	w.u32(0o644)
	w.u32(0)
	rt, _ = sendFrame(t, clientConn, Tlcreate, 8, w.bytes())
	if rt != Rlcreate {
		t.Fatalf("expected Tlcreate of new file to succeed, got %d", rt)
	}

	payload := []byte("fresh-artifact")
	w = newWriter()
	w.u32(3)
	w.u64(0)
	w.u32(uint32(len(payload)))
	w.raw(payload)
	rt, _ = sendFrame(t, clientConn, Twrite, 9, w.bytes())
	if rt != Rwrite {
		t.Fatalf("expected Twrite on newly created file to succeed, got %d", rt)
	}

	// 7. Attempting to rename generated.txt OVER pre-existing corpus.txt -> must fail with EACCES!
	w = newWriter()
	w.u32(1)
	w.str("generated.txt")
	w.u32(1)
	w.str("corpus.txt")
	rt, resp = sendFrame(t, clientConn, Trenameat, 10, w.bytes())
	if rt != Rlerror || binary.LittleEndian.Uint32(resp) != EACCES {
		t.Fatalf("expected EACCES renaming over pre-existing file, got type=%d resp=%v", rt, resp)
	}

	// 8. Hot-switch mount mode to ro -> creating a file now returns EROFS without restarting.
	if err := srv.SetMode("m-corpus", ModeRO); err != nil {
		t.Fatal(err)
	}
	w = newWriter()
	w.u32(1)
	w.u32(4)
	w.u16(0)
	sendFrame(t, clientConn, Twalk, 11, w.bytes())

	w = newWriter()
	w.u32(4)
	w.str("blocked.txt")
	w.u32(O_RDWR)
	w.u32(0o644)
	w.u32(0)
	rt, resp = sendFrame(t, clientConn, Tlcreate, 12, w.bytes())
	if rt != Rlerror || binary.LittleEndian.Uint32(resp) != EROFS {
		t.Fatalf("expected EROFS after hot-switching to ro, got type=%d resp=%v", rt, resp)
	}

	// Verify pre-existing file bytes remain untouched.
	got, err := os.ReadFile(existingPath)
	if err != nil || string(got) != "immutable-baseline" {
		t.Fatalf("pre-existing host file was mutated: %q (err=%v)", string(got), err)
	}
}
