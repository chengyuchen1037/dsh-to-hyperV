#!/usr/bin/env node
/**
 * Repository guard: blocks commits containing machine-local paths, private
 * network addresses, credential-shaped strings, large VM/binary artifacts,
 * or internal development notes.
 *
 *   node scripts/privacy-scan.mjs          # scan staged files (pre-commit)
 *   node scripts/privacy-scan.mjs --all    # scan tracked & non-ignored files
 *
 * Machine-specific patterns (usernames, hostnames, lab nodes) belong in the
 * git-ignored `.privacy-patterns.local` file, one regex per line.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const FORBIDDEN_PATHS = [
  [
    'VM or binary artifact',
    /\.(?:vhdx|avhdx|vhds|vhd|qcow2|iso|img|dshvm|exe|dll|sqlite|sqlite3|db|zst|zstd)$/i,
  ],
  [
    'local-only workspace directory',
    /(?:^|\/)(?:\.dev-notes|\.hyperv-data|\.local-dsh|runtime\/bin|scratch|shots|sessions|traces)\//i,
  ],
  ['local override file', /\.local(?:\.[^/]+)?$/i],
]

const GENERIC = [
  ['windows user path', /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]/i],
  ['windows drive path', /\b[A-Za-z]:\\\\?[A-Za-z0-9_.-]+\\/],
  ['macOS user path', /\/Users\/[A-Za-z0-9_.-]+\//],
  ['linux home path', /\/home\/[A-Za-z0-9_.-]+\//],
  ['root home path', /\/root\/[A-Za-z0-9_.-]+/],
  // Block private IPv4 host addresses while permitting canonical RFC 1918 subnet-zero CIDR constants
  ['private IPv4 (10/8)', /\b10\.(?!0\.0\.0\/8\b)\d{1,3}\.\d{1,3}\.\d{1,3}\b/],
  ['private IPv4 (192.168/16)', /\b192\.168\.(?!0\.0\/16\b)\d{1,3}\.\d{1,3}\b/],
  [
    'private IPv4 (172.16/12)',
    /\b172\.(?:16\.(?!0\.0\/12\b)\d{1,3}\.\d{1,3}|(?:1[7-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  ],
  ['api key (sk-)', /\bsk-[A-Za-z0-9]{20,}\b/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['url token param', /[?&](?:token|key|apikey|access_token)=[A-Za-z0-9_-]{16,}/i],
]

const SKIP_CONTENT = [
  /\.png$/i,
  /\.jpe?g$/i,
  /\.gif$/i,
  /\.webp$/i,
  /\.ico$/i,
  /\.woff2?$/i,
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)go\.sum$/,
]

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' })
}

function localPatterns() {
  const file = '.privacy-patterns.local'
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((src, i) => [`local pattern #${i + 1}`, new RegExp(src, 'i')])
}

const all = process.argv.includes('--all')
const files = (
  all
    ? git(['ls-files', '--cached', '--others', '--exclude-standard'])
    : git(['diff', '--cached', '--name-only', '--diff-filter=ACMR'])
)
  .split(/\r?\n/)
  .filter(Boolean)

const rules = [...GENERIC, ...localPatterns()]
const hits = []

for (const f of files) {
  for (const [label, re] of FORBIDDEN_PATHS) {
    if (re.test(f)) hits.push(`${f}: forbidden artifact (${label})`)
  }
  for (const [label, re] of rules) {
    if (re.test(f)) hits.push(`${f}: path matches ${label}`)
  }
  if (SKIP_CONTENT.some((re) => re.test(f))) continue
  let text
  try {
    text = all ? readFileSync(f, 'utf8') : git(['show', `:${f}`])
  } catch {
    continue
  }
  text.split(/\r?\n/).forEach((line, i) => {
    // Allow regex definitions inside the scanner itself
    if (f === 'scripts/privacy-scan.mjs') return
    for (const [label, re] of rules) {
      if (re.test(line)) hits.push(`${f}:${i + 1}: ${label}`)
    }
  })
}

if (hits.length) {
  console.error('privacy-scan: blocked. Remove machine-local, secret, or forbidden artifact data:')
  for (const h of hits) console.error('  ' + h)
  process.exit(1)
}
console.log(`privacy-scan: ok (${files.length} file(s))`)
