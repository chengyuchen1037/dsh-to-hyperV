import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { RcLedger, resolveConfinedPath } from '../src/host/rc-enforcer.ts'

describe('rc (read + create-only) ledger and root containment', () => {
  it('protects pre-existing files while allowing full editing and atomic rename of VM-created files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hv-rc-'))
    try {
      const wal = join(dir, 'rc-ledger.wal')
      const ledger = new RcLedger(wal)

      // Pre-existing host file is absent from ledger -> immutable.
      assert.equal(ledger.canWriteExisting('m1', 'baseline.csv', 'k-base'), false)
      assert.equal(ledger.canDelete('m1', 'baseline.csv', 'k-base'), false)

      // Newly created files are recorded and editable.
      ledger.recordCreate('m1', 'out/report.md', 'k-rep', false)
      assert.equal(ledger.canWriteExisting('m1', 'out/report.md', 'k-rep'), true)
      assert.equal(ledger.canWriteExisting('m1', 'out/report.md', 'k-different'), false)

      // Atomic rename: tmp -> VM-created file allowed; tmp -> pre-existing host file blocked.
      ledger.recordCreate('m1', 'out/.report.md.tmp', 'k-tmp', false)
      assert.equal(
        ledger.canRename('m1', 'out/.report.md.tmp', 'k-tmp', 'out/report.md', 'k-rep', true),
        true,
      )
      assert.equal(
        ledger.canRename('m1', 'out/.report.md.tmp', 'k-tmp', 'baseline.csv', 'k-base', true),
        false,
      )
      assert.equal(ledger.canRename('m1', 'baseline.csv', 'k-base', 'moved.csv', '', false), false)

      // Reload from WAL persists created_set across restarts.
      ledger.recordRename('m1', 'out/.report.md.tmp', 'out/final.md')
      const reloaded = new RcLedger(wal)
      assert.equal(reloaded.isCreated('m1', 'out/.report.md.tmp'), false)
      assert.equal(reloaded.isCreated('m1', 'out/final.md', 'k-tmp'), true)
      assert.equal(reloaded.isCreated('m1', 'baseline.csv'), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks directory traversal escaping confined root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hv-root-'))
    try {
      assert.ok(resolveConfinedPath(dir, 'sub/file.txt').startsWith(dir))
      assert.throws(() => resolveConfinedPath(dir, '../outside.txt'), /escapes confined root/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
