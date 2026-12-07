package rcledger

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Entry represents a file or directory created by the VM under a read+create (rc) mount.
type Entry struct {
	MountID   string `json:"mount_id"`
	RelPath   string `json:"rel_path"`
	FileID    string `json:"file_id,omitempty"`
	IsDir     bool   `json:"is_dir"`
	CreatedAt int64  `json:"created_at"`
}

type walRecord struct {
	Op      string `json:"op"` // "add" | "del" | "ren"
	MountID string `json:"mount_id"`
	RelPath string `json:"rel_path"`
	NewPath string `json:"new_path,omitempty"`
	FileID  string `json:"file_id,omitempty"`
	IsDir   bool   `json:"is_dir,omitempty"`
	Ts      int64  `json:"ts"`
}

// Ledger persists the zero-prescan created_set for read+create (rc) directory mounts.
// Pre-existing host files are absent from the ledger and therefore immutable from the VM.
type Ledger struct {
	mu      sync.RWMutex
	walPath string
	entries map[string]map[string]Entry // mountID -> normalized relPath -> Entry
}

// NormalizeRelPath canonicalizes a relative POSIX path inside a mount root.
func NormalizeRelPath(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	p = strings.TrimPrefix(p, "/")
	p = strings.TrimSuffix(p, "/")
	if p == "." {
		return ""
	}
	return p
}

// Open loads or creates a persistent created_set ledger backed by an append-only WAL file.
func Open(walPath string) (*Ledger, error) {
	if walPath != "" {
		if err := os.MkdirAll(filepath.Dir(walPath), 0o755); err != nil {
			return nil, err
		}
	}
	l := &Ledger{
		walPath: walPath,
		entries: make(map[string]map[string]Entry),
	}
	if walPath != "" {
		if err := l.replay(); err != nil {
			return nil, err
		}
	}
	return l, nil
}

func (l *Ledger) replay() error {
	f, err := os.Open(l.walPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var rec walRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			continue
		}
		l.applyInMemory(rec)
	}
	return scanner.Err()
}

func (l *Ledger) applyInMemory(rec walRecord) {
	m := l.entries[rec.MountID]
	if m == nil {
		m = make(map[string]Entry)
		l.entries[rec.MountID] = m
	}
	rel := NormalizeRelPath(rec.RelPath)
	switch rec.Op {
	case "add":
		m[rel] = Entry{
			MountID:   rec.MountID,
			RelPath:   rel,
			FileID:    rec.FileID,
			IsDir:     rec.IsDir,
			CreatedAt: rec.Ts,
		}
	case "del":
		delete(m, rel)
	case "ren":
		newRel := NormalizeRelPath(rec.NewPath)
		prev, ok := m[rel]
		delete(m, rel)
		if ok {
			prev.RelPath = newRel
			m[newRel] = prev
			if prev.IsDir {
				prefix := rel + "/"
				newPrefix := newRel + "/"
				var toMove []Entry
				for k, v := range m {
					if strings.HasPrefix(k, prefix) {
						toMove = append(toMove, v)
					}
				}
				for _, v := range toMove {
					delete(m, v.RelPath)
					v.RelPath = newPrefix + strings.TrimPrefix(v.RelPath, prefix)
					m[v.RelPath] = v
				}
			}
		}
	}
}

func (l *Ledger) appendWAL(rec walRecord) error {
	if l.walPath == "" {
		return nil
	}
	f, err := os.OpenFile(l.walPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(data, '\n')); err != nil {
		return err
	}
	return f.Sync()
}

// RecordCreate marks a newly created file or directory as VM-owned inside mountID.
func (l *Ledger) RecordCreate(mountID, relPath, fileID string, isDir bool) error {
	rel := NormalizeRelPath(relPath)
	if rel == "" {
		return errors.New("cannot record mount root as created")
	}
	rec := walRecord{
		Op:      "add",
		MountID: mountID,
		RelPath: rel,
		FileID:  fileID,
		IsDir:   isDir,
		Ts:      time.Now().UnixMilli(),
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.appendWAL(rec); err != nil {
		return err
	}
	l.applyInMemory(rec)
	return nil
}

// IsCreated reports whether relPath in mountID was created by the VM.
// When fileID is non-empty and the ledger recorded one, the file identity must match.
func (l *Ledger) IsCreated(mountID, relPath, fileID string) bool {
	rel := NormalizeRelPath(relPath)
	if rel == "" {
		return false
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	m := l.entries[mountID]
	if m == nil {
		return false
	}
	entry, ok := m[rel]
	if !ok {
		return false
	}
	if fileID != "" && entry.FileID != "" && entry.FileID != fileID {
		return false
	}
	return true
}

// RecordDelete removes a VM-created entry after successful unlink/rmdir.
func (l *Ledger) RecordDelete(mountID, relPath string) error {
	rel := NormalizeRelPath(relPath)
	rec := walRecord{
		Op:      "del",
		MountID: mountID,
		RelPath: rel,
		Ts:      time.Now().UnixMilli(),
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.appendWAL(rec); err != nil {
		return err
	}
	l.applyInMemory(rec)
	return nil
}

// CanRename enforces rc rename invariants:
// 1. oldPath must be in created_entries (pre-existing host entries cannot be moved).
// 2. If newExists is true, newPath must ALSO be in created_entries (cannot clobber pre-existing host entries).
func (l *Ledger) CanRename(mountID, oldPath, oldFileID, newPath, newFileID string, newExists bool) bool {
	if !l.IsCreated(mountID, oldPath, oldFileID) {
		return false
	}
	if newExists && !l.IsCreated(mountID, newPath, newFileID) {
		return false
	}
	return true
}

// RecordRename updates created_entries after an approved rename.
func (l *Ledger) RecordRename(mountID, oldPath, newPath string) error {
	rec := walRecord{
		Op:      "ren",
		MountID: mountID,
		RelPath: NormalizeRelPath(oldPath),
		NewPath: NormalizeRelPath(newPath),
		Ts:      time.Now().UnixMilli(),
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.appendWAL(rec); err != nil {
		return err
	}
	l.applyInMemory(rec)
	return nil
}

// Count returns the number of tracked VM-created entries for a mount.
func (l *Ledger) Count(mountID string) int {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return len(l.entries[mountID])
}
