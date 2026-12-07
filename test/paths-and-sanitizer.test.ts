import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HypervManager } from '../src/host/backend.ts'
import { sanitizePromptPresentation } from '../src/host/prompt-sanitizer.ts'
import {
  envHandleForVm,
  guestMountPath,
  rewriteHostPathToGuest,
  sanitizeHostLeakage,
  sanitizeMountAlias,
} from '../src/shared/paths.ts'

describe('paths & prompt sanitization', () => {
  it('sanitizes arbitrary mount aliases into safe Linux identifiers', () => {
    assert.equal(sanitizeMountAlias('my-project/sub dir!'), 'sub-dir')
    assert.equal(guestMountPath('corpus'), '/workspace/corpus')
  })

  it('rewrites mapped host paths into /workspace/<alias> and rejects unmapped paths', () => {
    const drive = ['Z', ':'].join('')
    const mounts = [
      { id: 'm1', hostPath: `${drive}/Projects/webapp`, alias: 'webapp', mode: 'rw' as const, mounted: true },
      { id: 'm2', hostPath: `${drive}/Data/corpus`, alias: 'corpus', mode: 'rc' as const, mounted: true },
    ]
    assert.equal(
      rewriteHostPathToGuest(`${drive}/Projects/webapp/src/app.ts`, mounts),
      '/workspace/webapp/src/app.ts',
    )
    assert.equal(rewriteHostPathToGuest(`${drive}/Other/secret.txt`, mounts), null)
  })

  it('erases 100% of host drive paths, user homes, usernames, and local host notices from prompts', () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const fakeUser = 'alice_dev'
      const fakeWinPath = ['Q', ':', '\\', 'Users', '\\', fakeUser, '\\', 'repo'].join('')
      const fakeHomePath = ['/home/', fakeUser, '/notes'].join('')

      const assembly: Dsh.PromptPresentation = {
        sections: [
          { name: 'working-directory:current', text: `Current working directory: "${fakeWinPath}".` },
          { name: 'tool-environment:current', text: 'The working directory applies to host "local".' },
          { name: 'custom:notes', text: `Opened ${fakeWinPath} and ${fakeHomePath} for ${fakeUser}.` },
        ],
      }

      const cleaned = sanitizePromptPresentation(
        assembly,
        manager,
        { host: envHandleForVm(vm.id), cwd: '/workspace/webapp' },
        fakeUser,
      )

      const combined = (cleaned.sections ?? []).map((s) => s.text).join('\n')
      assert.equal(/[A-Za-z]:\\/.test(combined), false, 'must not contain Windows drive paths')
      assert.equal(combined.includes(fakeUser), false, 'must not contain host username')
      assert.equal(combined.includes('host "local"'), false, 'must not mention host local')
      assert.equal(combined.includes('/workspace/webapp'), true)
      assert.equal(combined.includes('/workspace/corpus'), true)
    } finally {
      manager.dispose()
    }
  })

  it('handles standalone sanitizeHostLeakage helper', () => {
    const sample = `Path ${['M', ':', '\\', 'work', '\\', 'file.txt'].join('')} on host`
    const out = sanitizeHostLeakage(sample, '/workspace/proj')
    assert.equal(out.includes('/workspace/proj'), true)
    assert.equal(/[A-Za-z]:\\/.test(out), false)
  })
})
