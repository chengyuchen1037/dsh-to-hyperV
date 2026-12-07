import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { HypervManager } from '../src/host/backend.ts'
import { HypervLifecycleController } from '../src/host/lifecycle-hooks.ts'
import { registerPromptSanitizer } from '../src/host/prompt-sanitizer.ts'
import { attachAgentScopedSkillBridge } from '../src/host/skill-bridge.ts'
import {
  filterAndAdaptTools,
  inspectWebFetchTargetAgainstBlocklist,
  installToolGuard,
  SANDBOX_DENIED_HOST_TOOLS,
} from '../src/host/tool-router.ts'
import { envHandleForVm } from '../src/shared/paths.ts'

describe('v0.0.5 minimal-intervention bridge, official plugin isolation & UI state machine', () => {
  it('fixes draft-before-init split-brain while protecting local-locked historical sessions', async () => {
    const manager = new HypervManager({ sandboxMode: true })
    try {
      const selections = new Map<string, { host: string; cwd: string } | undefined>()
      const sessionEvents = new Map<string, Array<{ type: string; data?: any }>>()
      let onSessionEventHook: ((s: any, ev: any) => void) | null = null

      const makeSession = (
        id: string,
        priorEvents: Array<{ type: string; data?: any }> = [],
      ): Dsh.Session => {
        const list = [...priorEvents]
        sessionEvents.set(id, list)
        const sess: any = {
          id,
          header: { id, title: `测试会话-${id}` },
          get seq() {
            return list.length
          },
          eventAt(idx: number) {
            return list[idx]
          },
          append(type: string, data?: any) {
            const ev = { type, data }
            list.push(ev)
            if (type === 'workspace-root/change' && data?.environment?.id) {
              selections.set(id, { host: data.environment.id, cwd: data.environment.cwd })
            }
            onSessionEventHook?.(sess, ev)
          },
        }
        return sess
      }

      const ctx: any = {
        logger: { info() {}, warn() {} },
        effect(fn: any) {
          fn()
        },
        on(ev: string, fn: any) {
          if (ev === 'session/event') onSessionEventHook = fn
          return () => {}
        },
        get() {
          return undefined
        },
        inject() {},
        toolEnvironments: {
          hosts: () => [],
          selectionOf: (s: Dsh.Session) => selections.get(s.id || ''),
          set: async (s: Dsh.Session, t?: { host: string; cwd: string }) => {
            selections.set(s.id || '', t)
          },
        },
      }

      const lifecycle = new HypervLifecycleController(ctx, manager)
      const off = lifecycle.registerHooks()

      // 1. Open draft session BEFORE Runtime init & BEFORE Master Switch ON (exact user bug reproduction!)
      const draftSession = makeSession('draft-open-early')
      let capturedRestrictDeny: string[] = []
      const draftAgent: any = {
        session: draftSession,
        ctx: {
          tools: {
            restrict(f: { deny?: string[] }) {
              capturedRestrictDeny = f.deny ?? []
              return () => {}
            },
            getAll: () => [],
          },
          systemPrompt: {
            context: () => () => {},
            section: () => () => {},
          },
        },
      }
      await lifecycle.handleAgentCreated({ agent: draftAgent })
      assert.equal(lifecycle.getSelection(draftSession), undefined)
      assert.equal(lifecycle.getSessionView('draft-open-early').bound, false)

      // 2. Also create a historical session that ALREADY ran 1 turn on local host while Master Switch was OFF
      const localRanSession = makeSession('local-already-ran', [
        { type: 'turn/start' },
        { type: 'assistant/message', data: {} },
        { type: 'turn/end' },
      ])
      await lifecycle.handleAgentCreated({ agent: { session: localRanSession } })

      // 3. Now initialize Runtime, turn ON Master Switch, create custom-spec VM (3 vCPU / 6 GB / 48 GB) & initialize it
      await manager.initializeInfrastructure('all')
      await manager.setMasterEnabledAsync(true)
      const tpl = await manager.buildOfficialTemplate('ubuntu-24.04-dsh-base')
      const customVm = await manager.createVm({
        name: 'custom-spec-vm',
        templateId: tpl.id,
        cpuCount: 3,
        memoryMB: 6144,
        diskGB: 48,
        networkMode: 'online',
      })
      assert.equal(customVm.cpuCount, 3)
      assert.equal(customVm.memoryMB, 6144)
      assert.equal(customVm.diskGB, 48)

      await manager.initializeInstance(customVm.id)
      await new Promise((r) => setTimeout(r, 40))

      // Pre-existing unstarted draft session MUST now be bound to `custom-spec-vm` BEFORE Turn 1!
      const draftSel = lifecycle.getSelection(draftSession)
      assert.ok(draftSel, 'draft session opened before init must auto-bind once VM initializes')
      assert.equal(draftSel.host, envHandleForVm(customVm.id))
      assert.equal(capturedRestrictDeny.includes('cordis_inspect'), true)
      assert.equal(capturedRestrictDeny.includes('pwsh'), true)

      // Meanwhile, `local-already-ran` MUST stay unbound and report `localLocked: true` (zero UI split-brain!)
      assert.equal(lifecycle.getSelection(localRanSession), undefined)
      const localView = lifecycle.getSessionView('local-already-ran')
      assert.equal(localView.bound, false)
      assert.equal(localView.localLocked, true)

      // 4. Also test synchronous `turn/start` fallback for a brand-new session firing `turn/start` directly
      const syncTurnSession = makeSession('sync-turn-1')
      syncTurnSession.append('turn/start', { turn: 1 })
      assert.equal(lifecycle.getSelection(syncTurnSession)?.host, envHandleForVm(customVm.id))

      off()
    } finally {
      manager.dispose()
    }
  })

  it('strips harness:source, app:web-surface, host AGENTS.md, and denies host-escape tools + web_fetch LAN SSRF', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const sel = { host: envHandleForVm(vm.id), cwd: '/workspace/ws-webapp-4b2e81' }

      // 1. Verify `filterAndAdaptTools` strips cordis_inspect, plugin_manager, session_search, schedule_*, document_*, pwsh
      const rawTools: Dsh.ToolDefinition[] = [
        { name: 'bash', environment: 'bound' },
        { name: 'read', environment: 'bound' },
        { name: 'pwsh' },
        { name: 'cordis_inspect', environment: 'independent' },
        { name: 'plugin_manager' },
        { name: 'plugin_market', environment: 'independent' },
        { name: 'session_search', environment: 'independent' },
        { name: 'schedule_create', environment: 'independent' },
        { name: 'document_render' },
        { name: 'web_fetch', environment: 'independent' },
        { name: 'subagent', environment: 'independent' },
      ]
      const filteredOnline = filterAndAdaptTools(rawTools, manager, {
        selectedHost: sel.host,
        platform: 'win32',
      })
      const namesOnline = filteredOnline.map((t) => t.name)
      assert.deepEqual(namesOnline, ['bash', 'read', 'web_fetch', 'subagent'])
      for (const bad of SANDBOX_DENIED_HOST_TOOLS) {
        assert.equal(namesOnline.includes(bad), false, `must deny host tool ${bad}`)
      }

      // Offline VM must ALSO hide `web_fetch` and `web_search`
      const offlineVm = manager.getSnapshot().vms.find((v) => v.networkMode === 'offline')!
      const filteredOffline = filterAndAdaptTools(rawTools, manager, {
        selectedHost: envHandleForVm(offlineVm.id),
        platform: 'win32',
      })
      assert.equal(
        filteredOffline.some((t) => t.name === 'web_fetch'),
        false,
      )

      // 2. Verify `web_fetch` DNS + CIDR blocklist checker blocks router / loopback / DNS-rebound LAN hostnames
      const rules = manager.getSnapshot().network.blocklist
      const routerIp = ['192', '168', '1', '1'].join('.')
      const rebindIp = ['10', '12', '0', '1'].join('.')
      const routerCheck = await inspectWebFetchTargetAgainstBlocklist(`http://${routerIp}/admin`, rules)
      assert.equal(routerCheck.blocked, true)

      const dnsRebindCheck = await inspectWebFetchTargetAgainstBlocklist(
        'http://internal-router.corp/',
        rules,
        async () => [{ address: rebindIp }],
      )
      assert.equal(dnsRebindCheck.blocked, true)
      if (dnsRebindCheck.blocked) {
        assert.equal(dnsRebindCheck.ip, rebindIp)
      }

      const publicCheck = await inspectWebFetchTargetAgainstBlocklist(
        'https://example.com/',
        rules,
        async () => [{ address: '93.184.216.34' }],
      )
      assert.equal(publicCheck.blocked, false)

      // 3. Verify `installToolGuard` records interception audit when `web_fetch` targets localhost or LAN IP
      let guardFn: any = null
      const ctx: any = {
        on: () => () => {},
        tools: {
          guard(fn: any) {
            guardFn = fn
            return () => {}
          },
        },
        toolEnvironments: {
          hosts: () => [],
          selectionOf: () => sel,
          set: async () => {},
        },
      }
      const lifecycle = new HypervLifecycleController(ctx, manager)
      installToolGuard(ctx, manager, lifecycle)

      const denial = guardFn({
        name: 'web_fetch',
        args: { url: 'http://127.0.0.1:18580/' },
        agent: { session: { id: 'sess-ssrf', title: 'SSRF 测试对话', append() {} } },
      })
      assert.ok(denial?.reason, 'web_fetch to 127.0.0.1:18580 must be denied')
      const audits = manager.telemetry.queryInterceptions(vm.id)
      assert.equal(
        audits.some((a) => a.toolName === 'web_fetch' && a.target.includes('127.0.0.1')),
        true,
      )

      // 4. Verify `prompt-sanitizer` completely removes `harness:source`, `app:web-surface`, `deployment:persona-prefix`, and host-global `AGENTS.md`
      let preStepHook: any = null
      let assembleHook: any = null
      const spCtx: any = {
        on(ev: string, fn: any) {
          if (ev === 'system-prompt/assemble') assembleHook = fn
          if (ev === 'agent/pre-step') preStepHook = fn
          return () => {}
        },
        systemPrompt: { section: () => () => {} },
      }
      registerPromptSanitizer(spCtx, manager, () => sel)

      const fakeCheckout = ['C', ':', '\\', 'Users', '\\', 'secretuser', '\\', '.dsh', '\\', 'app'].join('')
      const assembled = await assembleHook(
        {},
        { session: { id: 's1' } },
        async (): Promise<Dsh.PromptPresentation> => ({
          sections: [
            { name: 'harness:identity', text: 'You are an AI agent.' },
            { name: 'deployment:persona-prefix', text: 'You help customize DeepSeek Harness itself.' },
            { name: 'harness:source', text: 'Use checkout to inspect DSH.' },
            { name: 'app:web-surface', text: 'Web GUI at http://127.0.0.1:3080' },
          ],
          contexts: [
            { name: 'working-directory:current', text: `Current working directory: "${fakeCheckout}".` },
            {
              name: 'harness:source',
              text: `Current DeepSeek Harness implementation checkout: "${fakeCheckout}".`,
            },
            {
              name: 'app:web-surface',
              text: 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:3080".',
            },
          ],
        }),
      )
      assert.deepEqual(
        assembled.sections.map((s: any) => s.name),
        ['harness:identity'],
      )
      assert.deepEqual(
        assembled.contexts.map((c: any) => c.name),
        ['working-directory:current'],
      )
      assert.equal(assembled.contexts[0].text, `Current working directory: "${sel.cwd}".`)

      const fakeGlobalAgents = [
        'Q',
        ':',
        '\\',
        'Users',
        '\\',
        'secretuser',
        '\\',
        '.dsh',
        '\\',
        'AGENTS.md',
      ].join('')
      const preStepOut = await preStepHook({ agent: { session: { id: 's1' } } }, async () => ({
        kind: 'enter',
        messages: [
          {
            source: { kind: 'agent-instructions', path: fakeGlobalAgents },
            content: [{ type: 'text', text: 'Host global secret instructions' }],
          },
          {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '检查一下当前的工作环境' }],
          },
        ],
      }))
      assert.equal(preStepOut.messages.length, 1, 'unmounted host-global AGENTS.md must be dropped')
      assert.equal(preStepOut.messages[0].source.kind, 'user')
    } finally {
      manager.dispose()
    }
  })

  it('serves standalone VM skill snapshots from /var/lib/dsh-hv/gateway/skills/<name> and enforces per-session router visibility', async () => {
    const tmpSkillDir = mkdtempSync(join(tmpdir(), 'dsh-hv-skill-test-'))
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      writeFileSync(join(tmpSkillDir, 'SKILL.md'), '# Test Skill\nRun helper.py in base dir.', 'utf8')
      const vm = manager.getDefaultVm()!
      const exposedSkillName = vm.gateway.skills[0]!.name
      const mappedSkillName = exposedSkillName
      const hiddenSkillName = vm.gateway.skills[1]!.name
      manager.mutateGatewaySession(vm.id, 'sess-sk-1', {
        action: 'remove',
        items: [`skill:${hiddenSkillName}`],
      })

      let registeredProvider: any = null
      const rootCtx: any = {
        skills: {
          async list() {
            return [
              { name: exposedSkillName, description: 'Exposed VM skill' },
              { name: hiddenSkillName, description: 'Hidden VM skill' },
              { name: 'diagnose-windows-sandbox-acl', description: 'Windows host ACL skill' },
            ]
          },
        },
      }
      const agent: any = {
        session: { id: 'sess-sk-1', append() {} },
        ctx: {
          skills: {
            registerProvider(factory: any) {
              registeredProvider = factory({ invalidate() {} })
              return () => {}
            },
          },
        },
      }

      attachAgentScopedSkillBridge(rootCtx, agent, manager, () => ({
        host: envHandleForVm(vm.id),
        cwd: '/workspace',
      }))
      assert.ok(registeredProvider, 'scoped skill provider must register')

      const candidates = await registeredProvider.list({})
      const byName = new Map<string, any>(candidates.map((c: any) => [c.name, c]))
      assert.equal(byName.get(exposedSkillName)?.invocation.modelInvocable, true)
      assert.equal(byName.get(hiddenSkillName)?.invocation.modelInvocable, false)
      assert.equal(byName.get('diagnose-windows-sandbox-acl')?.invocation.modelInvocable, false)

      const loaded = await registeredProvider.get({ name: exposedSkillName }, {})
      assert.equal(loaded.provider, 'hyperv-sandbox-skills')
      assert.equal(loaded.resourceBase.path, `/var/lib/dsh-hv/gateway/skills/${exposedSkillName}`)
      assert.equal(loaded.content.includes(tmpSkillDir), false, 'host skill dir path must never leak')

      for (const c of candidates) {
        assert.equal(c.provider, 'hyperv-sandbox-skills', 'every candidate must carry matching provider')
      }

      // Cordis strict Proxy guard: accessing `.skills`, `.tools`, or `.systemPrompt` directly without `inject` throws!
      const strictCordisCtx = (services: Record<string, any>) =>
        new Proxy(
          {
            get(key: string) {
              return services[key]
            },
            on() {
              return () => {}
            },
            effect(fn: any) {
              fn()
            },
          },
          {
            get(target, prop) {
              if (prop in target || typeof prop === 'symbol') return (target as any)[prop]
              throw new Error(`cannot get property "${String(prop)}" without inject`)
            },
          },
        )

      let strictProvider: any = null
      const cordisRoot = strictCordisCtx({ skills: rootCtx.skills }) as any
      const cordisAgent: any = {
        session: { id: 'sess-cordis-strict', append() {} },
        ctx: strictCordisCtx({
          skills: {
            registerProvider(factory: any) {
              strictProvider = factory({ invalidate() {} })
              return () => {}
            },
          },
          tools: {
            restrict() {
              return () => {}
            },
          },
          systemPrompt: {
            context() {
              return () => {}
            },
            section() {
              return () => {}
            },
          },
        }),
      }

      const lc = new HypervLifecycleController(cordisRoot, manager)
      await lc.handleAgentCreated({ agent: cordisAgent })
      attachAgentScopedSkillBridge(cordisRoot, cordisAgent, manager, () => ({
        host: envHandleForVm(vm.id),
        cwd: '/workspace',
      }))
      assert.ok(strictProvider, 'Cordis strict proxy context must register scoped skill provider via ctx.get')

      // Regression for ~/.agents/skills/* fallback when `rootSkills.get()` returns undefined:
      // must read full SKILL.md body from disk (stripping YAML frontmatter), never truncate to description!
      const fullSkillBody =
        `# Full Skill Guide\n\nStep 1: Run \`${tmpSkillDir}\\cli.py\`.\nStep 2: Verify output.\n` +
        'Detailed line.\n'.repeat(30)
      writeFileSync(
        join(tmpSkillDir, 'SKILL.md'),
        `---\nname: ${mappedSkillName}\ndescription: Short 1-line summary\n---\n\n${fullSkillBody}`,
        'utf8',
      )
      await manager.ensureSkillDirectoryMounted(vm.id, mappedSkillName, tmpSkillDir)
      await manager.seedGatewayAssetsFromHost(vm.id, { skills: [mappedSkillName] })
      let diskFallbackProvider: any = null
      const rootWithoutGet: any = {
        get(key: string) {
          if (key === 'skills') {
            return {
              async list() {
                return [{ name: mappedSkillName, description: 'Short 1-line summary' }]
              },
              async get() {
                return undefined
              },
            }
          }
          return undefined
        },
      }
      const agentDisk: any = {
        session: { id: 'sess-disk-skill', append() {} },
        ctx: {
          get(key: string) {
            if (key === 'skills') {
              return {
                registerProvider(factory: any) {
                  diskFallbackProvider = factory({ invalidate() {} })
                  return () => {}
                },
              }
            }
            return undefined
          },
        },
      }
      attachAgentScopedSkillBridge(rootWithoutGet, agentDisk, manager, () => ({
        host: envHandleForVm(vm.id),
        cwd: '/workspace',
      }))
      const diskLoaded = await diskFallbackProvider.get({ name: mappedSkillName }, {})
      assert.equal(diskLoaded.description, 'Short 1-line summary')
      assert.ok(diskLoaded.content.includes('# Full Skill Guide'), 'must include full SKILL.md body')
      assert.ok(diskLoaded.content.length > 400, 'must not truncate SKILL.md body to short description')
      assert.equal(diskLoaded.content.includes('---'), false, 'YAML frontmatter must be stripped')
      assert.equal(
        diskLoaded.content.includes(tmpSkillDir),
        false,
        'host path inside SKILL.md must be rewritten',
      )

      // Regression for parallel bash + write tool execution audit attribution:
      manager.recordToolExecutionContext(vm.id, {
        sessionId: 'sess-par',
        conversationTitle: '并发工具审计测试',
        workspaceGuestPath: '/workspace',
        agentLabel: '主 Agent (lead)',
        agentRole: '主对话 Agent',
        toolName: 'bash',
        rawCommand: 'curl -m 3 http://203.0.113.9/',
      })
      manager.recordToolExecutionContext(vm.id, {
        sessionId: 'sess-par',
        conversationTitle: '并发工具审计测试',
        workspaceGuestPath: '/workspace',
        agentLabel: '主 Agent (lead)',
        agentRole: '主对话 Agent',
        toolName: 'write',
        rawCommand: 'write qa_ok.txt',
      })
      ;(manager as any).recordDrainedAuditItems(
        [
          {
            id: 'aud-parallel-1',
            ts: Date.now(),
            vmName: vm.hypervName,
            event: '访问屏蔽网段地址被阻断',
            target: 'TCP 203.0.113.9:80',
            ruleName: '测试网段',
            ruleCidr: '203.0.113.0/24',
            layer: 'vsock:5005 宿主受控出网网关',
            cmdline: 'curl -m 3 http://203.0.113.9/',
            processChain: 'socat → MainThread → bash → curl',
          },
        ],
        vm,
      )
      const parAudit = manager.telemetry.queryInterceptions(vm.id).find((a) => a.id === 'aud-parallel-1')
      assert.ok(parAudit)
      assert.equal(
        parAudit.toolName,
        'bash',
        'socket interception must be attributed to bash, never concurrent write',
      )
    } finally {
      manager.dispose()
      rmSync(tmpSkillDir, { recursive: true, force: true })
    }
  })

  it('supports deleting ALL blocklist rules with durable persistence, Runtime logs, batch hibernate/wake, and directory browse', async () => {
    const tmpWork = mkdtempSync(join(tmpdir(), 'dsh-hv-state-test-'))
    const stateFile = join(tmpWork, 'state.json')
    const manager1 = new HypervManager({ sandboxMode: true, workRoot: tmpWork, stateFilePath: stateFile })
    try {
      assert.equal(manager1.getSnapshot().runtimeStatus.initialized, false)
      assert.equal(manager1.getSnapshot().network.blocklist.length, 6)

      // Delete ALL 6 initial rules (previously locked by `builtin: true`!)
      for (const r of [...manager1.getSnapshot().network.blocklist]) {
        await manager1.updateNetworkConfig({ removeRuleId: r.id })
      }
      assert.equal(manager1.getSnapshot().network.blocklist.length, 0)

      // Add 1 custom rule (RFC 5737 TEST-NET-3)
      await manager1.updateNetworkConfig({
        addRule: { name: '路由器管理地址', cidr: '203.0.113.0/24' },
      })
      assert.equal(manager1.getSnapshot().network.blocklist.length, 1)

      // Initialize Runtime and verify execution logs are recorded
      const afterInit = await manager1.initializeInfrastructure('all')
      assert.equal(afterInit.runtimeStatus.initialized, true)
      assert.ok(afterInit.runtimeStatus.logs.length >= 2, 'Runtime execution logs must be populated')

      // Enable Master Switch, create & initialize 2 VMs, and test batch hibernate / wake counts
      await manager1.setMasterEnabledAsync(true)
      const tpl = await manager1.buildOfficialTemplate('ubuntu-24.04-dsh-base')
      const vmA = await manager1.createVm({
        name: 'vm-a',
        templateId: tpl.id,
        cpuCount: 2,
        memoryMB: 2048,
        diskGB: 32,
      })
      const vmB = await manager1.createVm({
        name: 'vm-b',
        templateId: tpl.id,
        cpuCount: 6,
        memoryMB: 1536,
        diskGB: 50,
      })
      await manager1.initializeInstance(vmA.id)
      await manager1.initializeInstance(vmB.id)

      assert.deepEqual(manager1.getSnapshot().vmWakeSummary, {
        initializedCount: 2,
        awakeCount: 2,
        pausedCount: 0,
        offCount: 0,
        connectedCount: 2,
      })

      const afterHibernate = await manager1.batchPowerInitializedVms('hibernate-all')
      assert.equal(afterHibernate.vmWakeSummary.awakeCount, 0)
      assert.equal(afterHibernate.vmWakeSummary.pausedCount, 2)

      const afterWake = await manager1.batchPowerInitializedVms('wake-all')
      assert.equal(afterWake.vmWakeSummary.awakeCount, 2)
      assert.equal(afterWake.vmWakeSummary.pausedCount, 0)

      // Directory browser + mkdir
      const browsed = manager1.browseHostDirectories(tmpWork, 'custom-storage-sub')
      assert.ok(browsed.currentPath.endsWith('custom-storage-sub'))
    } finally {
      manager1.dispose()
    }

    // Reload from `state.json` and verify deleted default blocklist rules DO NOT sneak back!
    const manager2 = new HypervManager({ sandboxMode: true, workRoot: tmpWork, stateFilePath: stateFile })
    try {
      assert.equal(manager2.getSnapshot().network.blocklist.length, 1)
      assert.equal(manager2.getSnapshot().network.blocklist[0].cidr, '203.0.113.0/24')
    } finally {
      manager2.dispose()
      rmSync(tmpWork, { recursive: true, force: true })
    }
  })
})
