#!/usr/bin/env node
/**
 * Builds the pure-Go native helper, 9P2000.L gateway, and Linux guest agent
 * into the git-ignored `runtime/bin/` directory. Requires Go 1.24+.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const outDir = resolve(root, 'runtime/bin')
mkdirSync(outDir, { recursive: true })

function goBuild(cwd, env, outFile, pkg) {
  console.log(`Building ${outFile} (${env.GOOS}/${env.GOARCH})...`)
  execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', outFile, pkg], {
    cwd,
    env: { ...process.env, CGO_ENABLED: '0', ...env },
    stdio: 'inherit',
  })
}

const winDir = resolve(root, 'runtime/win32-helper')
const linuxDir = resolve(root, 'runtime/linux-guest')

goBuild(
  winDir,
  { GOOS: 'windows', GOARCH: 'amd64' },
  resolve(outDir, 'DshToHypervHelper.exe'),
  './cmd/dsh-hyperv-helper',
)
goBuild(winDir, { GOOS: 'windows', GOARCH: 'amd64' }, resolve(outDir, 'hv-fsd.exe'), './cmd/hv-fsd')
goBuild(
  linuxDir,
  { GOOS: 'linux', GOARCH: 'amd64' },
  resolve(outDir, 'hv-guest-agent'),
  './cmd/hv-guest-agent',
)
console.log('Native runtime binaries built into runtime/bin/.')
