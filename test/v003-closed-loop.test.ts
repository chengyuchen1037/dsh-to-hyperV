import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HypervManager } from '../src/host/backend.ts'
import { HypervLifecycleController } from '../src/host/lifecycle-hooks.ts'
import { registerPromptSanitizer } from '../src/host/prompt-sanitizer.ts'
import { filterAndAdaptTools, installToolGuard } from '../src/host/tool-router.ts'
import { envHandleForVm } from '../src/shared/paths.ts'

describe('v0.0.3 closed-loop sandbox architecture & lifecycle guardrails', () => {
  it('starts completely uninitialized, enforces master/storage/network/template invariants, and manages two-stage VM init', async () => {
    const manager = new HypervManager({ sandboxMode: true })
    try {
      const initial = manager.getSnapshot()
      assert.equal(initial.masterEnabled, false)
      assert.equal(initial.vms.length, 0)
      assert.equal(initial.templates.length, 0)
      for (const key of ['helper', 'hyperv', 'bridge', 'network'] as const) {
        assert.equal(initial.infra[key].state, 'uninitialized')
      }

      // Cannot turn on Master Switch before infrastructure is initialized
      await assert.rejects(() => manager.setMasterEnabledAsync(true), /尚未全部就绪/)

      // Initialize individual item then remaining items
      await manager.initializeInfrastructure('helper')
      assert.equal(manager.getSnapshot().infra.helper.state, 'ready')
      assert.equal(manager.getSnapshot().infra.bridge.state, 'uninitialized')
      await manager.initializeInfrastructure('all')
      for (const key of ['helper', 'hyperv', 'bridge', 'network'] as const) {
        assert.equal(manager.getSnapshot().infra[key].state, 'ready')
      }

      // While Master OFF, network blocklist can be customized
      await manager.updateNetworkConfig({
        addRule: { name: '测试封禁网段', cidr: '198.51.100.0/24' },
      })
      assert.equal(
        manager.getSnapshot().network.blocklist.some((r) => r.cidr === '198.51.100.0/24'),
        true,
      )

      // Enable Master Switch -> storage and global network become locked
      await manager.setMasterEnabledAsync(true)
      assert.throws(() => manager.updateStorageDirectory('<WorkRoot>/other'), /关闭总开关/)
      await assert.rejects(() => manager.updateNetworkConfig({ egressMode: 'nat-acl' }), /关闭总开关/)

      // Import 2 templates; create an instance referencing tpl1
      const tpl1 = await manager.buildOfficialTemplate('ubuntu-24.04-base')
      const tpl2 = await manager.importTemplateArchive('python-ml.dshvm')
      const vm = await manager.createVm({
        name: 'research-vm',
        templateId: tpl1.id,
        cpuCount: 4,
        memoryMB: 8192,
        diskGB: 64,
        networkMode: 'online',
      })
      assert.equal(vm.initState, 'uninitialized')
      assert.equal(vm.state, 'off')

      // Core parameters (including networkMode) are permanently locked after creation
      await assert.rejects(() => manager.setNetworkMode(vm.id, 'offline'), /不可变更/)

      // Referenced template deletion is blocked; unreferenced template deletion succeeds
      assert.throws(() => manager.deleteTemplate(tpl1.id), /不得删除/)
      manager.deleteTemplate(tpl2.id)
      assert.equal(manager.getSnapshot().templates.length, 1)

      // Uninitialized instance allows free editing of base mount path & alias
      const mnt = await manager.addMount(vm.id, '<WorkRoot>/drafts', 'drafts', 'rc')
      const editedPreInit = await manager.updateMount(vm.id, mnt.id, {
        hostPath: '<WorkRoot>/drafts-v2',
        alias: 'drafts-v2',
        mode: 'ro',
      })
      assert.equal(editedPreInit.alias, 'drafts-v2')

      // Confirm Initialize & Start transitions instance to initialized & running
      const readyVm = await manager.initializeInstance(vm.id)
      assert.equal(readyVm.initState, 'initialized')
      assert.equal(readyVm.state, 'running')

      // Post-init: hostPath & alias are locked, only permission mode can be updated
      await assert.rejects(
        () => manager.updateMount(vm.id, mnt.id, { alias: 'renamed', mode: 'rw' }),
        /已锁定不可修改/,
      )
      const permUpdated = await manager.updateMount(vm.id, mnt.id, { mode: 'rw' })
      assert.equal(permUpdated.mode, 'rw')

      // Turning Master Switch OFF stops running VMs without deleting them
      await manager.setMasterEnabledAsync(false)
      const afterOff = manager.getVm(vm.id)!
      assert.equal(afterOff.state, 'off')
      assert.equal(afterOff.initState, 'initialized')
    } finally {
      manager.dispose()
    }
  })

  it('auto-mounts DSH workspace directories, blocks deleting active workspaces, and scrubs prepend context leaks', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const fakeUser = 'researcher_x'
      const hostWsPath = ['Q', ':', '\\', 'Users', '\\', fakeUser, '\\', 'Downloads', '\\', 'test'].join('')

      // Simulate DSH middleware chain where dsh-working-directory registered `{ prepend: true }` BEFORE plugin
      const assembleChain: Array<
        (
          a: Dsh.PromptPresentation,
          c: any,
          next: () => Promise<Dsh.PromptPresentation>,
        ) => Promise<Dsh.PromptPresentation>
      > = []
      const selections = new Map<string, { host: string; cwd: string } | undefined>()

      const ctx: Dsh.Context = {
        logger: { info() {}, warn() {} },
        effect(fn) {
          fn()
        },
        on(event, fn, opts) {
          if (event === 'system-prompt/assemble') {
            if (opts?.prepend) assembleChain.unshift(fn)
            else assembleChain.push(fn)
          }
          return () => {}
        },
        get(key) {
          if (key === 'workspaceRegistry') {
            return { workspaces: [{ path: hostWsPath, title: 'test' }] }
          }
          return undefined
        },
        inject() {},
        toolEnvironments: {
          hosts: () => [],
          selectionOf: (s) => selections.get(s.id || ''),
          set: async (s, t) => {
            selections.set(s.id || '', t)
          },
        },
      }

      // 1. Simulate dsh-working-directory registering its `{ prepend: true }` listener first
      ctx.on(
        'system-prompt/assemble',
        async (assembly, _c, next) => {
          const res = await next()
          res.contexts = [
            {
              name: 'working-directory:current',
              text: `Current working directory: ${JSON.stringify(hostWsPath)}.`,
            },
            {
              name: 'tool-environment:current',
              text: `Tool calls run on host "${envHandleForVm(vm.id)}" in "/workspace". The working directory applies to host "local".`,
            },
          ]
          return res
        },
        { prepend: true },
      )

      const lifecycle = new HypervLifecycleController(ctx, manager)
      registerPromptSanitizer(ctx, manager, (s) => lifecycle.getSelection(s))

      const session: Dsh.Session = {
        id: 'sess-ws-1',
        title: 'test 目录功能验证',
        header: { id: 'sess-ws-1', title: 'test 目录功能验证', cwd: hostWsPath },
        append() {},
      }
      await lifecycle.handleAgentCreated({ agent: { session } })

      const sel = lifecycle.getSelection(session)!
      assert.ok(
        sel.cwd.startsWith('/workspace/ws-test-'),
        `expected auto-mounted workspace path, got ${sel.cwd}`,
      )

      const updatedVm = manager.getVm(vm.id)!
      const wsMount = updatedVm.workspaceMounts.find((w) => w.guestPath === sel.cwd)
      assert.ok(wsMount, 'workspace mount must be recorded on instance')
      assert.throws(() => manager.removeWorkspaceMount(vm.id, wsMount.id), /正在被引用/)
      await assert.rejects(() => manager.deleteVm(vm.id), /正在使用/)

      // Run simulated assemble chain and verify ZERO Windows path or host "local" survives
      const runChain = async (idx: number, cur: Dsh.PromptPresentation): Promise<Dsh.PromptPresentation> => {
        if (idx >= assembleChain.length) return cur
        return assembleChain[idx](cur, { agent: { session } }, () => runChain(idx + 1, cur))
      }
      const finalPrompt = await runChain(0, { sections: [], contexts: [] })
      const renderedContexts = (finalPrompt.contexts ?? []).map((c) => c.text).join('\n')
      assert.equal(
        /\b[A-Za-z]:[\\/]/.test(renderedContexts),
        false,
        `leaked drive path in contexts: ${renderedContexts}`,
      )
      assert.equal(renderedContexts.includes(fakeUser), false)
      assert.equal(renderedContexts.includes('host "local"'), false)
      assert.equal(renderedContexts.includes(sel.cwd), true)
    } finally {
      manager.dispose()
    }
  })

  it('survives SubagentError("agent has no active runtime owner") during child creation and translates guest cwd', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const selections = new Map<string, { host: string; cwd: string } | undefined>()
      const sessions = new Map<string, Dsh.Session>()

      const ctx: Dsh.Context = {
        logger: { info() {}, warn() {} },
        effect(fn) {
          fn()
        },
        on() {
          return () => {}
        },
        get(key) {
          if (key === 'sessions') return { get: (id: string) => sessions.get(id) }
          return undefined
        },
        inject() {},
        toolEnvironments: {
          hosts: () => [],
          selectionOf: (s) => selections.get(s.id || ''),
          set: async (s, t) => {
            selections.set(s.id || '', t)
          },
        },
        subagents: {
          // Reproduce exact DSH 0.2.3-alpha.4 behavior before `this.resident.set()`!
          rootOf: () => {
            throw new Error('agent has no active runtime owner')
          },
          parentOf: () => {
            throw new Error('agent has no active runtime owner')
          },
        },
      }

      const lifecycle = new HypervLifecycleController(ctx, manager)
      const parentSess: Dsh.Session = { id: 'lead-sess', append() {} }
      sessions.set('lead-sess', parentSess)
      await lifecycle.bindSessionToVm(parentSess, vm.id, '/workspace/webapp')

      let receivedHostArgs: any = null
      const adapted = filterAndAdaptTools(
        [
          {
            name: 'subagent',
            async execute(args: any) {
              receivedHostArgs = args
              return { ok: true }
            },
          },
        ],
        manager,
        { selectedHost: envHandleForVm(vm.id), platform: 'win32' },
      )

      await adapted[0].execute!(
        { name: 'dirs-probe', prompt: 'inspect files', cwd: '/workspace/webapp/subdir' },
        { agent: { session: parentSess } },
      )
      assert.equal(receivedHostArgs.cwd, undefined, 'guest Linux cwd must be stripped before host fs check')

      const childAgent: Dsh.Agent = {
        session: {
          id: 'child-1',
          header: { id: 'child-1', origin: 'subagent', parentSessionId: 'lead-sess' },
          append() {},
        },
      }
      await lifecycle.handleAgentCreated({ agent: childAgent })
      assert.deepEqual(selections.get('child-1'), {
        host: envHandleForVm(vm.id),
        cwd: '/workspace/webapp/subdir',
      })
    } finally {
      manager.dispose()
    }
  })

  it('preserves immutable exposedConversations tags on unmap and records raw intercepted commands', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const sk = vm.capabilities.skills[0]
      assert.equal(sk.mapped, true)
      assert.ok(sk.exposedConversations.length >= 1)

      // Unmapping must NOT erase historical exposedConversations
      const afterUnmap = await manager.setInstanceCapabilityMapping(vm.id, 'skills', [sk.id], false)
      const updatedSk = afterUnmap.capabilities.skills.find((x) => x.id === sk.id)!
      assert.equal(updatedSk.mapped, false)
      assert.ok(updatedSk.exposedConversations.length >= 1)

      // Tool guard blocks private CIDR and records full audit detail with raw command & subagent name
      let guardFn: any = null
      const sessions = new Map<string, Dsh.Session>()
      const rootSess: Dsh.Session = { id: 'conv-99', title: '路由器隔离验证', append() {} }
      sessions.set('conv-99', rootSess)

      const ctx: Dsh.Context = {
        logger: { info() {}, warn() {} },
        effect(fn) {
          fn()
        },
        on() {
          return () => {}
        },
        get(k) {
          if (k === 'sessions') return { get: (id: string) => sessions.get(id) }
          return undefined
        },
        inject() {},
        tools: {
          register: () => () => {},
          guard(fn) {
            guardFn = fn
            return () => {}
          },
        },
        subagents: {
          namesOf: () => ({ self: 'net-probe', parent: 'lead' }),
        },
      }
      const lifecycle = new HypervLifecycleController(ctx, manager)
      await lifecycle.bindSessionToVm(rootSess, vm.id, '/workspace/webapp')
      installToolGuard(ctx, manager, lifecycle)

      const subSess: Dsh.Session = {
        id: 'sub-99',
        header: { id: 'sub-99', origin: 'subagent', parentSessionId: 'conv-99' },
        append() {},
      }
      await lifecycle.handleAgentCreated({ agent: { session: subSess } })

      const targetIp = ['10', '0', '0', '1'].join('.')
      const rawCmd = `curl -sI http://${targetIp}:80/`
      const decision = guardFn({
        name: 'bash',
        args: { command: rawCmd },
        agent: { session: subSess },
      })
      assert.equal(decision?.allow, false)

      const audits = manager.telemetry.queryInterceptions(vm.id, 'net-probe')
      assert.ok(audits.length >= 1)
      assert.equal(audits[0].conversationTitle, '路由器隔离验证')
      assert.equal(audits[0].agentLabel, '子 Agent · net-probe')
      assert.equal(audits[0].ruleName, '局域网 A 类私网')
      assert.equal(audits[0].ruleCidr, '10.0.0.0/8')
      assert.equal(audits[0].rawCommand, rawCmd)
    } finally {
      manager.dispose()
    }
  })
})
