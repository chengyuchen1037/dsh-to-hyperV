package ninep

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/rcledger"
)

// 9P2000.L message types
const (
	Rlerror   uint8 = 7
	Tstatfs   uint8 = 8
	Rstatfs   uint8 = 9
	Tlopen    uint8 = 12
	Rlopen    uint8 = 13
	Tlcreate  uint8 = 14
	Rlcreate  uint8 = 15
	Tsymlink  uint8 = 16
	Tmknod    uint8 = 18
	Tgetattr  uint8 = 24
	Rgetattr  uint8 = 25
	Tsetattr  uint8 = 26
	Rsetattr  uint8 = 27
	Treaddir  uint8 = 40
	Rreaddir  uint8 = 41
	Tfsync    uint8 = 50
	Rfsync    uint8 = 51
	Tlink     uint8 = 70
	Tmkdir    uint8 = 72
	Rmkdir    uint8 = 73
	Trenameat uint8 = 74
	Rrenameat uint8 = 75
	Tunlinkat uint8 = 76
	Runlinkat uint8 = 77
	Tversion  uint8 = 100
	Rversion  uint8 = 101
	Tattach   uint8 = 104
	Rattach   uint8 = 105
	Tflush    uint8 = 108
	Rflush    uint8 = 109
	Twalk     uint8 = 110
	Rwalk     uint8 = 111
	Tread     uint8 = 116
	Rread     uint8 = 117
	Twrite    uint8 = 118
	Rwrite    uint8 = 119
	Tclunk    uint8 = 120
	Rclunk    uint8 = 121
	Tremove   uint8 = 122
	Rremove   uint8 = 123
)

// Linux POSIX open flags & errno constants for 9P2000.L wire compatibility.
const (
	O_RDONLY  uint32 = 0
	O_WRONLY  uint32 = 1
	O_RDWR    uint32 = 2
	O_ACCMODE uint32 = 3
	O_CREAT   uint32 = 0o100
	O_EXCL    uint32 = 0o200
	O_TRUNC   uint32 = 0o1000
	O_APPEND  uint32 = 0o2000

	EPERM     uint32 = 1
	ENOENT    uint32 = 2
	EIO       uint32 = 5
	EBADF     uint32 = 9
	EACCES    uint32 = 13
	EEXIST    uint32 = 17
	ENOTDIR   uint32 = 20
	EISDIR    uint32 = 21
	EINVAL    uint32 = 22
	EROFS     uint32 = 30
	ENOTEMPTY uint32 = 39
	EOPNOTSUP uint32 = 95

	QID_DIR  uint8 = 0x80
	QID_FILE uint8 = 0x00

	DT_DIR uint8 = 4
	DT_REG uint8 = 8
)

type Mode string

const (
	ModeRO Mode = "ro"
	ModeRW Mode = "rw"
	ModeRC Mode = "rc"
)

type ExportConfig struct {
	ID       string `json:"id"`
	Alias    string `json:"alias"`
	HostPath string `json:"hostPath"`
	Mode     Mode   `json:"mode"`
	QuotaGB  int    `json:"quotaGB,omitempty"`
}

type exportEntry struct {
	cfg  ExportConfig
	root *os.Root
}

// Server serves multiple os.Root-confined directory exports over 9P2000.L.
type Server struct {
	mu      sync.RWMutex
	exports map[string]*exportEntry // export ID or alias -> exportEntry
	ledger  *rcledger.Ledger
}

func NewServer(ledger *rcledger.Ledger) *Server {
	return &Server{
		exports: make(map[string]*exportEntry),
		ledger:  ledger,
	}
}

func (s *Server) AddOrUpdateExport(cfg ExportConfig) error {
	if cfg.ID == "" {
		cfg.ID = cfg.Alias
	}
	if cfg.ID == "" || cfg.HostPath == "" {
		return errors.New("export id and hostPath are required")
	}
	switch cfg.Mode {
	case ModeRO, ModeRW, ModeRC:
	default:
		return fmt.Errorf("invalid mount mode: %s", cfg.Mode)
	}
	abs, err := filepath.Abs(cfg.HostPath)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return fmt.Errorf("open confined root %s: %w", abs, err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if prev, ok := s.exports[cfg.ID]; ok && prev.root != nil {
		_ = prev.root.Close()
	}
	s.exports[cfg.ID] = &exportEntry{cfg: cfg, root: root}
	return nil
}

func (s *Server) SetMode(exportID string, mode Mode) error {
	switch mode {
	case ModeRO, ModeRW, ModeRC:
	default:
		return fmt.Errorf("invalid mount mode: %s", mode)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.exports[exportID]
	if !ok {
		return fmt.Errorf("unknown export: %s", exportID)
	}
	e.cfg.Mode = mode
	return nil
}

func (s *Server) RemoveExport(exportID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if prev, ok := s.exports[exportID]; ok {
		if prev.root != nil {
			_ = prev.root.Close()
		}
		delete(s.exports, exportID)
	}
}

func (s *Server) ListExports() []ExportConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ExportConfig, 0, len(s.exports))
	for _, e := range s.exports {
		out = append(out, e.cfg)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (s *Server) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, e := range s.exports {
		if e.root != nil {
			_ = e.root.Close()
		}
		delete(s.exports, k)
	}
}

func (s *Server) lookupExport(aname string) (*exportEntry, bool) {
	key := strings.TrimPrefix(strings.TrimSpace(aname), "/")
	s.mu.RLock()
	defer s.mu.RUnlock()
	if e, ok := s.exports[key]; ok {
		return e, true
	}
	for _, e := range s.exports {
		if e.cfg.Alias == key {
			return e, true
		}
	}
	return nil, false
}

// ServeListener accepts connections and serves 9P2000.L frames concurrently.
func (s *Server) ServeListener(ln net.Listener) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		go s.ServeConn(conn)
	}
}

type fidState struct {
	exportID string
	relPath  string // "" for root
	file     *os.File
	dirEnts  []fs.DirEntry
}

func (f *fidState) closeFile() {
	if f.file != nil {
		_ = f.file.Close()
		f.file = nil
	}
	f.dirEnts = nil
}

func (s *Server) ServeConn(conn io.ReadWriteCloser) {
	defer conn.Close()
	c := &connSession{
		srv:   s,
		msize: 65536,
		fids:  make(map[uint32]*fidState),
	}
	defer func() {
		for _, f := range c.fids {
			f.closeFile()
		}
	}()

	hdr := make([]byte, 7)
	for {
		if _, err := io.ReadFull(conn, hdr); err != nil {
			return
		}
		size := binary.LittleEndian.Uint32(hdr[0:4])
		if size < 7 || size > 16*1024*1024 {
			return
		}
		msgType := hdr[4]
		tag := binary.LittleEndian.Uint16(hdr[5:7])
		body := make([]byte, size-7)
		if _, err := io.ReadFull(conn, body); err != nil {
			return
		}
		respType, respBody := c.handle(msgType, body)
		out := make([]byte, 7+len(respBody))
		binary.LittleEndian.PutUint32(out[0:4], uint32(len(out)))
		out[4] = respType
		binary.LittleEndian.PutUint16(out[5:7], tag)
		copy(out[7:], respBody)
		if _, err := conn.Write(out); err != nil {
			return
		}
	}
}

type connSession struct {
	srv   *Server
	msize uint32
	fids  map[uint32]*fidState
}

func (c *connSession) getExport(id string) (*os.Root, Mode, bool) {
	c.srv.mu.RLock()
	defer c.srv.mu.RUnlock()
	e, ok := c.srv.exports[id]
	if !ok {
		return nil, ModeRO, false
	}
	return e.root, e.cfg.Mode, true
}

func errReply(errno uint32) (uint8, []byte) {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, errno)
	return Rlerror, b
}

func mapErr(err error) uint32 {
	if err == nil {
		return 0
	}
	if errors.Is(err, os.ErrNotExist) {
		return ENOENT
	}
	if errors.Is(err, os.ErrExist) {
		return EEXIST
	}
	if errors.Is(err, os.ErrPermission) {
		return EACCES
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "not empty") {
		return ENOTEMPTY
	}
	if strings.Contains(msg, "not a directory") {
		return ENOTDIR
	}
	if strings.Contains(msg, "is a directory") {
		return EISDIR
	}
	if strings.Contains(msg, "escapes") || strings.Contains(msg, "path") {
		return EACCES
	}
	return EIO
}

func makeQid(exportID, rel string, isDir bool, modTime time.Time) [13]byte {
	var q [13]byte
	if isDir {
		q[0] = QID_DIR
	} else {
		q[0] = QID_FILE
	}
	binary.LittleEndian.PutUint32(q[1:5], uint32(modTime.Unix()))
	h := fnv.New64a()
	_, _ = h.Write([]byte(exportID + ":" + rel))
	binary.LittleEndian.PutUint64(q[5:13], h.Sum64())
	return q
}

func fileIdentity(info fs.FileInfo, _ string) string {
	// Portable file fingerprint using file type & dir flag (independent of path so renames stay valid).
	return fmt.Sprintf("type:%d:dir:%t", info.Mode().Type(), info.IsDir())
}

func joinRel(base, elem string) (string, error) {
	if elem == "" || elem == "." {
		return base, nil
	}
	if elem == ".." {
		if base == "" {
			return "", nil
		}
		dir := path.Dir(base)
		if dir == "." {
			return "", nil
		}
		return dir, nil
	}
	if strings.ContainsAny(elem, "/\\") || elem == ".." {
		return "", errors.New("invalid path element")
	}
	if base == "" {
		return elem, nil
	}
	return base + "/" + elem, nil
}

func statInRoot(root *os.Root, rel string) (fs.FileInfo, error) {
	if rel == "" {
		return root.Stat(".")
	}
	return root.Lstat(rel)
}

func (c *connSession) handle(msgType uint8, body []byte) (uint8, []byte) {
	r := newReader(body)
	switch msgType {
	case Tversion:
		msize := r.u32()
		ver := r.str()
		if msize < 4096 {
			msize = 4096
		}
		if msize > 1024*1024 {
			msize = 1024 * 1024
		}
		c.msize = msize
		if ver != "9P2000.L" {
			ver = "9P2000.L"
		}
		w := newWriter()
		w.u32(c.msize)
		w.str(ver)
		return Rversion, w.bytes()

	case Tattach:
		fid := r.u32()
		_ = r.u32() // afid
		_ = r.str() // uname
		aname := r.str()
		e, ok := c.srv.lookupExport(aname)
		if !ok {
			return errReply(ENOENT)
		}
		info, err := statInRoot(e.root, "")
		if err != nil {
			return errReply(mapErr(err))
		}
		c.fids[fid] = &fidState{exportID: e.cfg.ID, relPath: ""}
		q := makeQid(e.cfg.ID, "", true, info.ModTime())
		return Rattach, q[:]

	case Tflush:
		return Rflush, nil

	case Tclunk:
		fid := r.u32()
		if f, ok := c.fids[fid]; ok {
			f.closeFile()
			delete(c.fids, fid)
		}
		return Rclunk, nil

	case Twalk:
		fid := r.u32()
		newfid := r.u32()
		nw := int(r.u16())
		base, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, _, ok := c.getExport(base.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		cur := base.relPath
		qids := make([][13]byte, 0, nw)
		for i := 0; i < nw; i++ {
			name := r.str()
			next, err := joinRel(cur, name)
			if err != nil {
				if i == 0 {
					return errReply(EACCES)
				}
				break
			}
			info, err := statInRoot(root, next)
			if err != nil {
				if i == 0 {
					return errReply(mapErr(err))
				}
				break
			}
			// Reject symlinks to enforce strict single-root containment
			if info.Mode()&os.ModeSymlink != 0 {
				if i == 0 {
					return errReply(EACCES)
				}
				break
			}
			cur = next
			qids = append(qids, makeQid(base.exportID, cur, info.IsDir(), info.ModTime()))
		}
		if len(qids) == nw {
			if prev, exists := c.fids[newfid]; exists && newfid != fid {
				prev.closeFile()
			}
			c.fids[newfid] = &fidState{exportID: base.exportID, relPath: cur}
		}
		w := newWriter()
		w.u16(uint16(len(qids)))
		for _, q := range qids {
			w.raw(q[:])
		}
		return Rwalk, w.bytes()

	case Tgetattr:
		fid := r.u32()
		reqMask := r.u64()
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, _, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		info, err := statInRoot(root, f.relPath)
		if err != nil {
			return errReply(mapErr(err))
		}
		q := makeQid(f.exportID, f.relPath, info.IsDir(), info.ModTime())
		mode := uint32(info.Mode().Perm())
		if info.IsDir() {
			mode |= 0o040000
		} else {
			mode |= 0o100000
		}
		sec := uint64(info.ModTime().Unix())
		nsec := uint64(info.ModTime().Nanosecond())
		size := uint64(info.Size())
		nlink := uint64(1)
		if info.IsDir() {
			nlink = 2
		}
		w := newWriter()
		w.u64(reqMask & 0x7ff)
		w.raw(q[:])
		w.u32(mode)
		w.u32(0)     // uid
		w.u32(0)     // gid
		w.u64(nlink) // nlink
		w.u64(0) // rdev
		w.u64(size)
		w.u64(4096)
		w.u64((size + 511) / 512)
		w.u64(sec)
		w.u64(nsec)
		w.u64(sec)
		w.u64(nsec)
		w.u64(sec)
		w.u64(nsec)
		w.u64(0)
		w.u64(0)
		w.u64(0)
		w.u64(0)
		return Rgetattr, w.bytes()

	case Tsetattr:
		fid := r.u32()
		valid := r.u32()
		_ = r.u32() // mode
		_ = r.u32() // uid
		_ = r.u32() // gid
		newSize := r.u64()
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		if mode == ModeRC {
			info, err := statInRoot(root, f.relPath)
			if err != nil {
				return errReply(mapErr(err))
			}
			if !c.srv.ledger.IsCreated(f.exportID, f.relPath, fileIdentity(info, f.relPath)) {
				return errReply(EACCES)
			}
		}
		if valid&0x00000008 != 0 && f.relPath != "" { // P9_SETATTR_SIZE
			file, err := root.OpenFile(f.relPath, os.O_WRONLY, 0)
			if err != nil {
				return errReply(mapErr(err))
			}
			err = file.Truncate(int64(newSize))
			_ = file.Close()
			if err != nil {
				return errReply(mapErr(err))
			}
		}
		return Rsetattr, nil

	case Tlopen:
		fid := r.u32()
		flags := r.u32()
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		info, err := statInRoot(root, f.relPath)
		if err != nil {
			return errReply(mapErr(err))
		}
		acc := flags & O_ACCMODE
		wantsWrite := acc == O_WRONLY || acc == O_RDWR || (flags&O_TRUNC != 0) || (flags&O_APPEND != 0)
		if wantsWrite {
			if mode == ModeRO {
				return errReply(EROFS)
			}
			if mode == ModeRC {
				if !c.srv.ledger.IsCreated(f.exportID, f.relPath, fileIdentity(info, f.relPath)) {
					return errReply(EACCES)
				}
			}
		}
		f.closeFile()
		if !info.IsDir() {
			goFlags := os.O_RDONLY
			if acc == O_WRONLY {
				goFlags = os.O_WRONLY
			} else if acc == O_RDWR {
				goFlags = os.O_RDWR
			}
			if flags&O_TRUNC != 0 {
				goFlags |= os.O_TRUNC
			}
			// Note: Do not set os.O_APPEND here because 9P2000.L Twrite supplies explicit
			// file offsets and Go's os.File.WriteAt fails on handles opened with O_APPEND.
			opened, err := root.OpenFile(f.relPath, goFlags, 0)
			if err != nil {
				return errReply(mapErr(err))
			}
			f.file = opened
		}
		q := makeQid(f.exportID, f.relPath, info.IsDir(), info.ModTime())
		w := newWriter()
		w.raw(q[:])
		w.u32(c.msize - 24)
		return Rlopen, w.bytes()

	case Tlcreate:
		fid := r.u32()
		name := r.str()
		flags := r.u32()
		perm := r.u32()
		_ = r.u32() // gid
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		target, err := joinRel(f.relPath, name)
		if err != nil {
			return errReply(EACCES)
		}
		// In rc mode, check whether target already exists on host:
		// pre-existing host files cannot be overwritten via Tlcreate.
		existed := false
		if existingInfo, statErr := statInRoot(root, target); statErr == nil {
			existed = true
			if mode == ModeRC && !c.srv.ledger.IsCreated(f.exportID, target, fileIdentity(existingInfo, target)) {
				return errReply(EACCES)
			}
		}
		goFlags := os.O_CREATE | os.O_RDWR
		if flags&O_TRUNC != 0 {
			goFlags |= os.O_TRUNC
		}
		if flags&O_EXCL != 0 || (mode == ModeRC && !existed) {
			goFlags |= os.O_EXCL
		}
		opened, err := root.OpenFile(target, goFlags, fs.FileMode(perm&0o777))
		if err != nil {
			return errReply(mapErr(err))
		}
		info, err := opened.Stat()
		if err != nil {
			_ = opened.Close()
			return errReply(mapErr(err))
		}
		if mode == ModeRC && !existed {
			if err := c.srv.ledger.RecordCreate(f.exportID, target, fileIdentity(info, target), false); err != nil {
				_ = opened.Close()
				_ = root.Remove(target)
				return errReply(EIO)
			}
		}
		f.closeFile()
		f.relPath = target
		f.file = opened
		q := makeQid(f.exportID, target, false, info.ModTime())
		w := newWriter()
		w.raw(q[:])
		w.u32(c.msize - 24)
		return Rlcreate, w.bytes()

	case Tmkdir:
		dfid := r.u32()
		name := r.str()
		perm := r.u32()
		_ = r.u32() // gid
		f, ok := c.fids[dfid]
		if !ok {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		target, err := joinRel(f.relPath, name)
		if err != nil {
			return errReply(EACCES)
		}
		if err := root.Mkdir(target, fs.FileMode(perm&0o777)|0o700); err != nil {
			return errReply(mapErr(err))
		}
		info, err := statInRoot(root, target)
		if err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			_ = c.srv.ledger.RecordCreate(f.exportID, target, fileIdentity(info, target), true)
		}
		q := makeQid(f.exportID, target, true, info.ModTime())
		return Rmkdir, q[:]

	case Tread:
		fid := r.u32()
		offset := r.u64()
		count := r.u32()
		f, ok := c.fids[fid]
		if !ok || f.file == nil {
			return errReply(EBADF)
		}
		if count > c.msize-16 {
			count = c.msize - 16
		}
		buf := make([]byte, count)
		n, err := f.file.ReadAt(buf, int64(offset))
		if err != nil && !errors.Is(err, io.EOF) {
			return errReply(mapErr(err))
		}
		w := newWriter()
		w.u32(uint32(n))
		w.raw(buf[:n])
		return Rread, w.bytes()

	case Twrite:
		fid := r.u32()
		offset := r.u64()
		count := r.u32()
		data := r.slice(int(count))
		f, ok := c.fids[fid]
		if !ok || f.file == nil {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		if mode == ModeRC {
			info, err := statInRoot(root, f.relPath)
			if err != nil {
				return errReply(mapErr(err))
			}
			if !c.srv.ledger.IsCreated(f.exportID, f.relPath, fileIdentity(info, f.relPath)) {
				return errReply(EACCES)
			}
		}
		n, err := f.file.WriteAt(data, int64(offset))
		if err != nil {
			return errReply(mapErr(err))
		}
		w := newWriter()
		w.u32(uint32(n))
		return Rwrite, w.bytes()

	case Treaddir:
		fid := r.u32()
		offset := r.u64()
		count := r.u32()
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		root, _, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if offset == 0 || f.dirEnts == nil {
			dirPath := f.relPath
			if dirPath == "" {
				dirPath = "."
			}
			dirFile, err := root.Open(dirPath)
			if err != nil {
				return errReply(mapErr(err))
			}
			ents, err := dirFile.ReadDir(-1)
			_ = dirFile.Close()
			if err != nil {
				return errReply(mapErr(err))
			}
			sort.Slice(ents, func(i, j int) bool { return ents[i].Name() < ents[j].Name() })
			f.dirEnts = ents
		}
		maxBytes := int(count)
		if limit := int(c.msize) - 24; limit > 0 && maxBytes > limit {
			maxBytes = limit
		}
		var buf bytes.Buffer
		for idx := int(offset); idx < len(f.dirEnts); idx++ {
			ent := f.dirEnts[idx]
			info, err := ent.Info()
			if err != nil {
				continue
			}
			childRel, err := joinRel(f.relPath, ent.Name())
			if err != nil {
				continue
			}
			recLen := 13 + 8 + 1 + 2 + len(ent.Name())
			if buf.Len()+recLen > maxBytes {
				break
			}
			q := makeQid(f.exportID, childRel, ent.IsDir(), info.ModTime())
			dtype := DT_REG
			if ent.IsDir() {
				dtype = DT_DIR
			}
			ew := newWriter()
			ew.raw(q[:])
			ew.u64(uint64(idx + 1))
			ew.u8(dtype)
			ew.str(ent.Name())
			buf.Write(ew.bytes())
		}
		w := newWriter()
		w.u32(uint32(buf.Len()))
		w.raw(buf.Bytes())
		return Rreaddir, w.bytes()

	case Tunlinkat:
		dfid := r.u32()
		name := r.str()
		_ = r.u32() // flags
		f, ok := c.fids[dfid]
		if !ok {
			return errReply(EBADF)
		}
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		target, err := joinRel(f.relPath, name)
		if err != nil {
			return errReply(EACCES)
		}
		info, err := statInRoot(root, target)
		if err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			if !c.srv.ledger.IsCreated(f.exportID, target, fileIdentity(info, target)) {
				return errReply(EACCES)
			}
		}
		if err := root.Remove(target); err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			_ = c.srv.ledger.RecordDelete(f.exportID, target)
		}
		return Runlinkat, nil

	case Tremove:
		fid := r.u32()
		f, ok := c.fids[fid]
		if !ok {
			return errReply(EBADF)
		}
		defer func() {
			f.closeFile()
			delete(c.fids, fid)
		}()
		root, mode, ok := c.getExport(f.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		if f.relPath == "" {
			return errReply(EACCES)
		}
		info, err := statInRoot(root, f.relPath)
		if err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			if !c.srv.ledger.IsCreated(f.exportID, f.relPath, fileIdentity(info, f.relPath)) {
				return errReply(EACCES)
			}
		}
		if err := root.Remove(f.relPath); err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			_ = c.srv.ledger.RecordDelete(f.exportID, f.relPath)
		}
		return Rremove, nil

	case Trenameat:
		oldDfid := r.u32()
		oldName := r.str()
		newDfid := r.u32()
		newName := r.str()
		oldDir, ok1 := c.fids[oldDfid]
		newDir, ok2 := c.fids[newDfid]
		if !ok1 || !ok2 || oldDir.exportID != newDir.exportID {
			return errReply(EINVAL)
		}
		root, mode, ok := c.getExport(oldDir.exportID)
		if !ok {
			return errReply(ENOENT)
		}
		if mode == ModeRO {
			return errReply(EROFS)
		}
		oldRel, err := joinRel(oldDir.relPath, oldName)
		if err != nil {
			return errReply(EACCES)
		}
		newRel, err := joinRel(newDir.relPath, newName)
		if err != nil {
			return errReply(EACCES)
		}
		oldInfo, err := statInRoot(root, oldRel)
		if err != nil {
			return errReply(mapErr(err))
		}
		newInfo, newErr := statInRoot(root, newRel)
		newExists := newErr == nil
		if mode == ModeRC {
			newFid := ""
			if newExists {
				newFid = fileIdentity(newInfo, newRel)
			}
			if !c.srv.ledger.CanRename(oldDir.exportID, oldRel, fileIdentity(oldInfo, oldRel), newRel, newFid, newExists) {
				return errReply(EACCES)
			}
		}
		// Go 1.24 os.Root does not expose Rename before 1.25; execute safe rename inside confined root paths.
		if err := renameWithinRoot(root, oldRel, newRel); err != nil {
			return errReply(mapErr(err))
		}
		if mode == ModeRC {
			_ = c.srv.ledger.RecordRename(oldDir.exportID, oldRel, newRel)
		}
		return Rrenameat, nil

	case Tfsync:
		fid := r.u32()
		if f, ok := c.fids[fid]; ok && f.file != nil {
			_ = f.file.Sync()
		}
		return Rfsync, nil

	case Tstatfs:
		fid := r.u32()
		quotaGB := 64
		var usedBytes uint64 = 2 * 1024 * 1024 * 1024
		if f, ok := c.fids[fid]; ok {
			c.srv.mu.RLock()
			if e, okExp := c.srv.exports[f.exportID]; okExp && e.cfg.QuotaGB > 0 {
				quotaGB = e.cfg.QuotaGB
			}
			c.srv.mu.RUnlock()
		}
		totalBytes := uint64(quotaGB) * 1024 * 1024 * 1024
		if usedBytes >= totalBytes {
			usedBytes = totalBytes / 4
		}
		totalBlocks := totalBytes / 4096
		freeBlocks := (totalBytes - usedBytes) / 4096
		w := newWriter()
		w.u32(0x01021997) // V9FS_MAGIC
		w.u32(4096)
		w.u64(totalBlocks)
		w.u64(freeBlocks)
		w.u64(freeBlocks)
		w.u64(1 << 20)
		w.u64(1 << 19)
		w.u64(0)
		w.u32(255)
		return Rstatfs, w.bytes()

	case Tsymlink, Tlink, Tmknod:
		// Strictly deny symlink/hardlink/special-node creation from guest.
		return errReply(EPERM)

	default:
		return errReply(EOPNOTSUP)
	}
}

func renameWithinRoot(root *os.Root, oldRel, newRel string) error {
	// Verify both paths resolve within root before moving.
	if _, err := root.Lstat(oldRel); err != nil {
		return err
	}
	baseDir := root.Name()
	oldAbs := filepath.Join(baseDir, filepath.FromSlash(oldRel))
	newAbs := filepath.Join(baseDir, filepath.FromSlash(newRel))
	cleanBase := filepath.Clean(baseDir) + string(os.PathSeparator)
	if !strings.HasPrefix(filepath.Clean(oldAbs), cleanBase) || !strings.HasPrefix(filepath.Clean(newAbs), cleanBase) {
		return os.ErrPermission
	}
	return os.Rename(oldAbs, newAbs)
}

type byteReader struct {
	b   []byte
	off int
}

func newReader(b []byte) *byteReader { return &byteReader{b: b} }
func (r *byteReader) u16() uint16 {
	if r.off+2 > len(r.b) {
		return 0
	}
	v := binary.LittleEndian.Uint16(r.b[r.off : r.off+2])
	r.off += 2
	return v
}
func (r *byteReader) u32() uint32 {
	if r.off+4 > len(r.b) {
		return 0
	}
	v := binary.LittleEndian.Uint32(r.b[r.off : r.off+4])
	r.off += 4
	return v
}
func (r *byteReader) u64() uint64 {
	if r.off+8 > len(r.b) {
		return 0
	}
	v := binary.LittleEndian.Uint64(r.b[r.off : r.off+8])
	r.off += 8
	return v
}
func (r *byteReader) str() string {
	n := int(r.u16())
	if r.off+n > len(r.b) {
		return ""
	}
	s := string(r.b[r.off : r.off+n])
	r.off += n
	return s
}
func (r *byteReader) slice(n int) []byte {
	if r.off+n > len(r.b) {
		return nil
	}
	out := r.b[r.off : r.off+n]
	r.off += n
	return out
}

type byteWriter struct{ buf bytes.Buffer }

func newWriter() *byteWriter      { return &byteWriter{} }
func (w *byteWriter) u8(v uint8)  { w.buf.WriteByte(v) }
func (w *byteWriter) u16(v uint16) {
	var b [2]byte
	binary.LittleEndian.PutUint16(b[:], v)
	w.buf.Write(b[:])
}
func (w *byteWriter) u32(v uint32) {
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], v)
	w.buf.Write(b[:])
}
func (w *byteWriter) u64(v uint64) {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], v)
	w.buf.Write(b[:])
}
func (w *byteWriter) str(s string) {
	w.u16(uint16(len(s)))
	w.buf.WriteString(s)
}
func (w *byteWriter) raw(p []byte)  { w.buf.Write(p) }
func (w *byteWriter) bytes() []byte { return w.buf.Bytes() }
