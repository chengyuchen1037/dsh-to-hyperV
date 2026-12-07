package rcledger

import (
	"path/filepath"
	"testing"
)

func TestLedgerReadCreateSemanticsAndPersistence(t *testing.T) {
	wal := filepath.Join(t.TempDir(), "rc-ledger.wal")
	l, err := Open(wal)
	if err != nil {
		t.Fatalf("open failed: %v", err)
	}

	// Pre-existing host file is NOT in created_entries.
	if l.IsCreated("m1", "existing.txt", "fid-existing") {
		t.Fatalf("expected pre-existing file not to be marked created")
	}

	// Creating a new file marks it VM-owned.
	if err := l.RecordCreate("m1", "notes/new.txt", "fid-new", false); err != nil {
		t.Fatalf("record create failed: %v", err)
	}
	if !l.IsCreated("m1", "notes/new.txt", "fid-new") {
		t.Fatalf("expected newly created file to be editable")
	}
	// Identity mismatch must be rejected.
	if l.IsCreated("m1", "notes/new.txt", "fid-replaced-on-host") {
		t.Fatalf("expected file_id mismatch to fail ownership check")
	}

	// Atomic editor write: tmp -> new.txt allowed; tmp -> existing.txt denied.
	if err := l.RecordCreate("m1", "notes/.new.txt.tmp", "fid-tmp", false); err != nil {
		t.Fatalf("record tmp failed: %v", err)
	}
	if !l.CanRename("m1", "notes/.new.txt.tmp", "fid-tmp", "notes/new.txt", "fid-new", true) {
		t.Fatalf("expected atomic rename over VM-created file to succeed")
	}
	if l.CanRename("m1", "notes/.new.txt.tmp", "fid-tmp", "existing.txt", "fid-existing", true) {
		t.Fatalf("expected rename over pre-existing host file to be denied")
	}
	if l.CanRename("m1", "existing.txt", "fid-existing", "renamed.txt", "", false) {
		t.Fatalf("expected renaming pre-existing host file to be denied")
	}

	// Perform approved rename and verify WAL reload preserves state.
	if err := l.RecordRename("m1", "notes/.new.txt.tmp", "notes/final.txt"); err != nil {
		t.Fatalf("record rename failed: %v", err)
	}
	l2, err := Open(wal)
	if err != nil {
		t.Fatalf("reopen failed: %v", err)
	}
	if l2.IsCreated("m1", "notes/.new.txt.tmp", "") {
		t.Fatalf("old path should be removed after rename")
	}
	if !l2.IsCreated("m1", "notes/final.txt", "fid-tmp") {
		t.Fatalf("renamed path should persist across restarts")
	}
	if l2.IsCreated("m1", "existing.txt", "") {
		t.Fatalf("pre-existing host file must still be protected after restart")
	}
}
