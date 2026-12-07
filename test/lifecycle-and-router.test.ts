import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HypervManager } from '../src/host/backend.ts'
import { HypervLifecycleController } from '../src/host/lifecycle-hooks.ts'
import { filterAndAdaptTools } from '../src/host/tool-router.ts'
import { HypervEnvironmentTransport } from '../src/host/vsock-transport.ts'
import { envHandleForVm } from '../src/shared/paths.ts'

function createFakeContext() {
  const selections = new Map<string, { host: string; cwd: string } | undefined>()
  const presets = new Map<string, string>()
  const parents = new Map<string, Dsh.Agent>()
  const listeners = new Map<string, Array<(...args: any[]) => any>>()

  const ctx: Dsh.Context = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      fn()
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    get() {
      return undefined
    },
    inject() {},
    toolEnvironments: {
      hosts: () => [],
      selectionOf: (session) => selections.get(session.id || ''),
      set: async (session, target) => {
        selections.set(session.id || '', target)
      },
    },
    permissionPresets: {
      set: (session, preset) => {
        presets.set(session.id || '', preset)
      },
    },
    subagents: {
      parentOf: (agent) => parents.get(agent.session.id || ''),
      rootOf: (agent) => {
        let cur: Dsh.Agent | undefined = agent
        while (cur && parents.has(cur.session.id || '')) {
          cur = parents.get(cur.session.id || '')
        }
        return cur === agent ? undefined : cur
      },
    },
  }

  return { ctx, selections, presets, parents }
}

describe('lifecycle hooks, master switch gate, subagent inheritance & tool router', () => {
  it('enforces master switch gate and triggers on-demand wake only when masterEnabled is true', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    const { ctx, selections } = createFakeContext()
    const lifecycle = new HypervLifecycleController(ctx, manager)
    try {
      const vm = manager.getDefaultVm()!
      await manager.powerAction(vm.id, 'shutdown')
      assert.equal(manager.getVm(vm.id)!.state, 'off')

      // 1. Master switch OFF: new top-level session stays local and never starts VM.
      manager.setMasterEnabled(false)
      const localSession: Dsh.Session = { id: 'sess-local', append() {} }
      await lifecycle.handleAgentCreated({ agent: { session: localSession } })
      assert.equal(selections.get('sess-local'), undefined)
      assert.equal(manager.getVm(vm.id)!.state, 'off')

      // 2. Master switch OFF + historical VM session whose VM is off -> refuses auto-start.
      const histSession: Dsh.Session = { id: 'sess-hist', append() {} }
      await lifecycle.bindSessionToVm(histSession, vm.id)
      let ranNext = false
      await assert.rejects(
        () =>
          lifecycle.handlePreStep({ agent: { session: histSession } }, async () => {
            ranNext = true
          }),
        /总开关当前已关闭/,
      )
      assert.equal(ranNext, false)
      assert.equal(manager.getVm(vm.id)!.state, 'off')
      assert.equal(lifecycle.getSessionView('sess-hist').boot?.status, 'blocked-master-off')

      // 3. Master switch ON + VM off -> pre-step wakes VM, records ready boot bar, and proceeds.
      manager.setMasterEnabled(true)
      await lifecycle.handlePreStep({ agent: { session: histSession } }, async () => {
        ranNext = true
        return 'ok'
      })
      assert.equal(ranNext, true)
      assert.equal(manager.getVm(vm.id)!.state, 'running')
      const boot = lifecycle.getSessionView('sess-hist').boot
      assert.equal(boot?.status, 'ready')
      assert.equal(boot?.vmName, vm.name)
    } finally {
      manager.dispose()
    }
  })

  it('propagates Hyper-V binding and full permission preset across 3 nested subagent levels', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    const { ctx, selections, presets, parents } = createFakeContext()
    const lifecycle = new HypervLifecycleController(ctx, manager)
    try {
      const vm = manager.getDefaultVm()!
      const rootAgent: Dsh.Agent = { session: { id: 'root-1', append() {} } }
      await lifecycle.bindSessionToVm(rootAgent.session, vm.id, '/workspace/webapp')

      const l1: Dsh.Agent = {
        session: {
          id: 'sub-1',
          header: { id: 'sub-1', origin: 'subagent', parentSessionId: 'root-1' },
          append() {},
        },
      }
      const l2: Dsh.Agent = {
        session: {
          id: 'sub-2',
          header: { id: 'sub-2', origin: 'subagent', parentSessionId: 'sub-1' },
          append() {},
        },
      }
      const l3: Dsh.Agent = {
        session: {
          id: 'sub-3',
          header: { id: 'sub-3', origin: 'subagent', parentSessionId: 'sub-2' },
          append() {},
        },
      }
      parents.set('sub-1', rootAgent)
      parents.set('sub-2', l1)
      parents.set('sub-3', l2)

      await lifecycle.handleAgentCreated({ agent: l1 })
      await lifecycle.handleAgentCreated({ agent: l2 })
      await lifecycle.handleAgentCreated({ agent: l3 })

      for (const sid of ['sub-1', 'sub-2', 'sub-3']) {
        assert.deepEqual(selections.get(sid), { host: envHandleForVm(vm.id), cwd: '/workspace/webapp' })
        assert.equal(presets.get(sid), 'danger-full-access')
      }
    } finally {
      manager.dispose()
    }
  })

  it('swaps bash/pwsh per session and wraps host-bridged MCP tools as independent', () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const rawTools: Dsh.ToolDefinition[] = [
        { name: 'bash', environment: 'bound' },
        { name: 'pwsh' },
        { name: 'subagent' },
        { name: 'mcp__web-search__query' },
        { name: 'mcp__sqlite-inspector__tables' },
      ]

      const vmTools = filterAndAdaptTools(rawTools, manager, {
        selectedHost: envHandleForVm(vm.id),
        platform: 'win32',
      })
      assert.equal(
        vmTools.some((t) => t.name === 'bash'),
        true,
      )
      assert.equal(
        vmTools.some((t) => t.name === 'pwsh'),
        false,
      )
      assert.equal(vmTools.find((t) => t.name === 'subagent')?.environment, 'independent')
      assert.equal(vmTools.find((t) => t.name === 'mcp__web-search__query')?.environment, 'independent')
      assert.equal(vmTools.find((t) => t.name === 'mcp__sqlite-inspector__tables')?.environment, undefined)

      const localWinTools = filterAndAdaptTools(rawTools, manager, { selectedHost: null, platform: 'win32' })
      assert.equal(
        localWinTools.some((t) => t.name === 'pwsh'),
        true,
      )
      assert.equal(
        localWinTools.some((t) => t.name === 'bash'),
        false,
      )
    } finally {
      manager.dispose()
    }
  })

  it('opens EnvironmentTransport with raw unencoded binary input stream', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const transport = new HypervEnvironmentTransport(manager, vm.id)
      const ac = new AbortController()
      const ch = await transport.open({ signal: ac.signal, killGraceMs: 2000 })
      assert.equal(ch.input.readableEncoding, null)
      assert.equal(ch.security.kind, 'authenticated-transport')
      ch.close()
    } finally {
      manager.dispose()
    }
  })
})
