import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'

export interface RcEntry {
  mountId: string
  relPath: string
  fileKey: string
  isDir: boolean
  createdAt: number
}

interface WalRecord {
  op: 'add' | 'del' | 'ren'
  mountId: string
  relPath: string
  newPath?: string
  fileKey?: string
  isDir?: boolean
  ts: number
}

export function normalizeRelPath(p: string): string {
  const cleaned = p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  return cleaned === '.' ? '' : cleaned
}

/**
 * Node-side mirror of the `created_set` ledger used for read+create (rc) mounts
 * in sandbox loopback mode and automated tests.
 */
export class RcLedger {
  private readonly walPath: string | null
  private readonly entries = new Map<string, Map<string, RcEntry>>()

  constructor(walPath: string | null = null) {
    this.walPath = walPath
    if (walPath) {
      mkdirSync(dirname(walPath), { recursive: true })
      this.replay()
    }
  }

  private replay(): void {
    if (!this.walPath || !existsSync(this.walPath)) return
    const lines = readFileSync(this.walPath, 'utf8').split(/\r?\n/)
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      try {
        const rec = JSON.parse(line) as WalRecord
        this.applyRecord(rec)
      } catch {
        // Ignore truncated trailing line
      }
    }
  }

  private applyRecord(rec: WalRecord): void {
    let bucket = this.entries.get(rec.mountId)
    if (!bucket) {
      bucket = new Map()
      this.entries.set(rec.mountId, bucket)
    }
    const rel = normalizeRelPath(rec.relPath)
    if (rec.op === 'add') {
      bucket.set(rel, {
        mountId: rec.mountId,
        relPath: rel,
        fileKey: rec.fileKey ?? '',
        isDir: rec.isDir === true,
        createdAt: rec.ts,
      })
    } else if (rec.op === 'del') {
      bucket.delete(rel)
    } else if (rec.op === 'ren' && rec.newPath) {
      const nextRel = normalizeRelPath(rec.newPath)
      const prev = bucket.get(rel)
      bucket.delete(rel)
      if (prev) {
        bucket.set(nextRel, { ...prev, relPath: nextRel })
        if (prev.isDir) {
          const prefix = `${rel}/`
          const nextPrefix = `${nextRel}/`
          const moved: RcEntry[] = []
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) moved.push(v)
          }
          for (const item of moved) {
            bucket.delete(item.relPath)
            const target = nextPrefix + item.relPath.slice(prefix.length)
            bucket.set(target, { ...item, relPath: target })
          }
        }
      }
    }
  }

  private append(rec: WalRecord): void {
    if (this.walPath) {
      appendFileSync(this.walPath, `${JSON.stringify(rec)}\n`, 'utf8')
    }
    this.applyRecord(rec)
  }

  recordCreate(mountId: string, relPath: string, fileKey = '', isDir = false): void {
    const rel = normalizeRelPath(relPath)
    if (!rel) throw new Error('Cannot record mount root as created')
    this.append({ op: 'add', mountId, relPath: rel, fileKey, isDir, ts: Date.now() })
  }

  isCreated(mountId: string, relPath: string, fileKey = ''): boolean {
    const rel = normalizeRelPath(relPath)
    if (!rel) return false
    const entry = this.entries.get(mountId)?.get(rel)
    if (!entry) return false
    if (fileKey && entry.fileKey && entry.fileKey !== fileKey) return false
    return true
  }

  canWriteExisting(mountId: string, relPath: string, fileKey = ''): boolean {
    return this.isCreated(mountId, relPath, fileKey)
  }

  canDelete(mountId: string, relPath: string, fileKey = ''): boolean {
    return this.isCreated(mountId, relPath, fileKey)
  }

  canRename(
    mountId: string,
    oldPath: string,
    oldFileKey: string,
    newPath: string,
    newFileKey: string,
    newExists: boolean,
  ): boolean {
    if (!this.isCreated(mountId, oldPath, oldFileKey)) return false
    if (newExists && !this.isCreated(mountId, newPath, newFileKey)) return false
    return true
  }

  recordDelete(mountId: string, relPath: string): void {
    this.append({ op: 'del', mountId, relPath: normalizeRelPath(relPath), ts: Date.now() })
  }

  recordRename(mountId: string, oldPath: string, newPath: string): void {
    this.append({
      op: 'ren',
      mountId,
      relPath: normalizeRelPath(oldPath),
      newPath: normalizeRelPath(newPath),
      ts: Date.now(),
    })
  }

  count(mountId: string): number {
    return this.entries.get(mountId)?.size ?? 0
  }
}

export function resolveConfinedPath(rootDir: string, relPath: string): string {
  const absRoot = resolve(rootDir)
  const target = resolve(absRoot, relPath)
  const rel = relative(absRoot, target)
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || (target === absRoot && relPath.includes('..'))) {
    throw new Error(`Path escapes confined root: ${relPath}`)
  }
  return target
}

export function fileIdentityKey(absPath: string): string {
  const st = statSync(absPath)
  return `${st.dev}:${st.ino}:${st.isDirectory() ? 'd' : 'f'}`
}
