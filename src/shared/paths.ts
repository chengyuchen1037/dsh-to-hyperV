import { isIP } from 'node:net'
import { resolve, sep } from 'node:path'
import { ENV_HANDLE_PREFIX, WORKSPACE_MOUNT_ROOT } from './constants.ts'
import type { DirectoryMount, MountPermissionMode, NetworkBlockRule, WorkspaceAutoMount } from './types.ts'

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/

export function isValidMountAlias(alias: string): boolean {
  return ALIAS_RE.test(alias) && alias !== '.' && alias !== '..'
}

export function sanitizeMountAlias(raw: string, fallback = 'workspace'): string {
  const leaf = raw
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean)
    .pop()
  const base = (leaf || fallback)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 63)
  return isValidMountAlias(base) ? base : fallback
}

export function fnv1aHex6(input: string): string {
  let hash = 0x811c9dc5
  const norm = input.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

export function workspaceMountAlias(hostPath: string, titleHint?: string): string {
  const slug = sanitizeMountAlias(titleHint || hostPath, 'proj')
    .toLowerCase()
    .slice(0, 42)
  const hex = fnv1aHex6(hostPath)
  return `ws-${slug}-${hex}`
}

export function guestMountPath(alias: string): string {
  if (!isValidMountAlias(alias)) {
    throw new Error(`Invalid mount alias: ${alias}`)
  }
  return `${WORKSPACE_MOUNT_ROOT}/${alias}`
}

export function envHandleForVm(vmId: string): string {
  return `${ENV_HANDLE_PREFIX}${vmId}`
}

export function parseVmIdFromHandle(handle: string | undefined | null): string | null {
  if (!handle || !handle.startsWith(ENV_HANDLE_PREFIX)) return null
  const id = handle.slice(ENV_HANDLE_PREFIX.length).trim()
  return id.length > 0 ? id : null
}

function normalizeComparableHostPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function parseIpv4(ip: string): number | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out >>> 0
}

export function isValidIpv4Cidr(cidr: string): boolean {
  const [ipPart, maskPart, extra] = cidr.trim().split('/')
  if (!ipPart || !maskPart || extra !== undefined) return false
  if (parseIpv4(ipPart) === null) return false
  if (!/^\d{1,2}$/.test(maskPart)) return false
  const bits = Number(maskPart)
  return bits >= 1 && bits <= 32
}

export function ipv4MatchesCidr(ip: string, cidr: string): boolean {
  const ipNum = parseIpv4(ip)
  if (ipNum === null || !isValidIpv4Cidr(cidr)) return false
  const [netIp, maskStr] = cidr.trim().split('/')
  const netNum = parseIpv4(netIp)!
  const bits = Number(maskStr)
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (ipNum & mask) >>> 0 === (netNum & mask) >>> 0
}

export function matchBlockedIpv4Rule(
  ip: string,
  rules: readonly NetworkBlockRule[],
): NetworkBlockRule | null {
  for (const r of rules) {
    if (ipv4MatchesCidr(ip, r.cidr)) return r
  }
  return null
}

/**
 * Matches both IPv4 addresses (including `::ffff:` IPv4-mapped IPv6) against the configured
 * `rules` list, and IPv6 loopback / link-local / unique-local addresses.
 */
export function matchBlockedIpRule(
  rawIp: string,
  rules: readonly NetworkBlockRule[],
): { name: string; cidr: string } | null {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '')
  const mappedV4 = trimmed.toLowerCase().startsWith('::ffff:') ? trimmed.slice(7) : null
  if (mappedV4 && parseIpv4(mappedV4) !== null) {
    const hit = matchBlockedIpv4Rule(mappedV4, rules)
    return hit ? { name: hit.name, cidr: hit.cidr } : null
  }
  if (parseIpv4(trimmed) !== null) {
    const hit = matchBlockedIpv4Rule(trimmed, rules)
    return hit ? { name: hit.name, cidr: hit.cidr } : null
  }
  if (isIP(trimmed) === 6) {
    const lower = trimmed.toLowerCase()
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') {
      const hasLoopback = rules.some((r) => r.cidr === '127.0.0.0/8')
      if (hasLoopback) return { name: 'IPv6 本地回环网段', cidr: '::1/128' }
    }
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return { name: 'IPv6 链路本地网段', cidr: 'fe80::/10' }
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) {
      return { name: 'IPv6 唯一本地私网', cidr: 'fc00::/7' }
    }
  }
  return null
}

/**
 * Safely maps a sandbox `/workspace/<alias>/...` path back to its confined host path.
 * Rejects any path outside `/workspace/<alias>` or any `..` traversal escaping the mount root.
 */
export function reverseGuestPathToHost(
  guestPath: string,
  mounts: readonly (DirectoryMount | WorkspaceAutoMount)[],
): { hostPath: string; guestPath: string; mode: MountPermissionMode } | null {
  const normGuest = guestPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normGuest.startsWith('/workspace/')) return null

  for (const m of mounts) {
    const mountGuest = 'guestPath' in m ? m.guestPath : guestMountPath(m.alias)
    if (normGuest !== mountGuest && !normGuest.startsWith(`${mountGuest}/`)) continue
    if (!m.hostPath || m.hostPath.startsWith('<')) return null
    const rel = normGuest === mountGuest ? '' : normGuest.slice(mountGuest.length + 1)
    if (rel.split('/').some((seg) => seg === '..' || seg === '')) {
      if (rel !== '') return null
    }
    const baseResolved = resolve(m.hostPath)
    const fullResolved = rel ? resolve(baseResolved, ...rel.split('/')) : baseResolved
    const normBase = baseResolved.toLowerCase()
    const normFull = fullResolved.toLowerCase()
    if (normFull !== normBase && !normFull.startsWith(`${normBase}${sep.toLowerCase()}`)) {
      return null
    }
    const mode: MountPermissionMode = 'mode' in m ? m.mode : 'rw'
    return { hostPath: fullResolved, guestPath: normGuest, mode }
  }
  return null
}

/**
 * Rewrites a dropped or referenced host path into its `/workspace/<alias>/...`
 * guest path if it falls inside an active base mount or workspace mount; returns null otherwise.
 */
export function rewriteHostPathToGuest(
  hostPath: string,
  mounts: readonly (DirectoryMount | WorkspaceAutoMount)[],
): string | null {
  const normInput = normalizeComparableHostPath(hostPath)
  const rawSlash = hostPath.replace(/\\/g, '/').replace(/\/+$/, '')

  const sorted = [...mounts].sort(
    (a, b) => normalizeComparableHostPath(b.hostPath).length - normalizeComparableHostPath(a.hostPath).length,
  )

  for (const m of sorted) {
    const normRoot = normalizeComparableHostPath(m.hostPath)
    if (!normRoot) continue
    const targetGuest = 'guestPath' in m ? m.guestPath : guestMountPath(m.alias)
    if (normInput === normRoot) {
      return targetGuest
    }
    if (normInput.startsWith(`${normRoot}/`)) {
      const suffix = rawSlash.slice(normRoot.length)
      return `${targetGuest}${suffix}`
    }
  }
  return null
}

/**
 * Strips Windows drive paths, OS user home paths, and local host references
 * from prompt fragments before they reach the model in Hyper-V sessions.
 */
export function sanitizeHostLeakage(text: string, primaryGuestCwd: string, hostUsername?: string): string {
  let out = text
  // Replace JSON-escaped and plain Windows drive paths
  out = out.replace(/\b[A-Za-z]:(?:\\\\|[\\/])[^\s"'`<>|)\]]+/g, primaryGuestCwd)
  // Replace macOS / Linux host user homes
  out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|)\]]*)?/g, primaryGuestCwd)
  // Replace explicit host "local" notice
  out = out.replace(
    /The working directory applies to host "local"\./g,
    `The working directory applies to the isolated Hyper-V sandbox at "${primaryGuestCwd}".`,
  )
  if (hostUsername && hostUsername.length >= 2) {
    const escaped = hostUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), 'sandbox')
  }
  return out
}
