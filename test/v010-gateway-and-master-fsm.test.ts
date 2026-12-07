import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  API_BASE,
  DEFAULT_ROUTER_TEMPLATE_FULL,
  DEFAULT_ROUTER_TEMPLATE_MINIMAL,
  GATEWAY_PLUGINS_GUEST_ROOT,
  GATEWAY_SKILLS_GUEST_ROOT,
  SANDBOX_ROUTER_TOOL_NAME,
} from '../src/shared/constants.ts'
import { computeClientSessionSurface } from '../src/shared/gateway-view.ts'
import { envHandleForVm } from '../src/shared/paths.ts'
import { HypervManager } from '../src/host/backend.ts'
import { buildAndPersistVmSnapshotFromHost } from '../src/host/capability-gateway.ts'
import {
  attachAgentScopedSkillBridge,
  filterAndAdaptTools,
  HypervLifecycleController,
} from '../src/host/index.ts'
import { registerPromptSanitizer } from '../src/host/prompt-sanitizer.ts'
import { installToolGuard } from '../src/host/tool-router.ts'
import { registerWebRoutes } from '../src/host/web-routes.ts'

interface MockLogEvent {
  type: string
  data?: Record<string, unknown>
}

function createMockSession(id: string, title: string, initialEvents: MockLogEvent[] = []) {
  const events: MockLogEvent[] = [...initialEvents]
  return {
    id,
    title,
    header: { id, title },
    get seq() {
      return events.length
    },
    eventAt(idx: number) {
      return events[idx]
    },
    append(type: string, data?: Record<string, unknown>) {
      events.push({ type, data })
    },
    events,
  }
}

describe('v0.1.0 Two-Layer Sandbox Capability Gateway & Master Switch 3-Button FSM', () => {
  it('physically copies standalone Skills & MCP configs on VM creation and remains 100% immune when host deletes or modifies skills', async () => {
    const tmpWorkRoot = mkdtempSync(join(tmpdir(), 'dsh-hv-v010-workroot-'))
    const tmpHostSkillsRoot = mkdtempSync(join(tmpdir(), 'dsh-hv-v010-hostskills-'))
    const hostSkillDir = join(tmpHostSkillsRoot, 'paper-experiment-check')
    mkdirSync(hostSkillDir, { recursive: true })
    writeFileSync(
      join(hostSkillDir, 'SKILL.md'),
      [
        '---',
        'name: paper-experiment-check',
        'description: Reproducible experiment verification checklist',
        '---',
        '',
        '# Paper Experiment Check',
        'STANDALONE_SNAPSHOT_IMMUTABLE_MARKER_V1',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(join(hostSkillDir, 'verify.py'), 'print("standalone-script-ok")\n', 'utf8')

    const manager = new HypervManager({
      sandboxMode: true,
      workRoot: tmpWorkRoot,
    })

    try {
      await manager.initializeInfrastructure('all', tmpWorkRoot)
      await manager.transitionMasterSwitch('on')
      const tpl = await manager.buildOfficialTemplate('ubuntu-24.04-v010')

      // Create VM and seed from our real filesystem host skill directory
      const created = await manager.createVm({
        name: 'standalone-vm',
        templateId: tpl.id,
        cpuCount: 3,
        memoryMB: 6144,
        diskGB: 48,
        networkMode: 'online',
        autoSeedHostCapabilities: false,
      })
      const vmRef = manager.getVmRef(created.id)!
      buildAndPersistVmSnapshotFromHost({
        workRoot: tmpWorkRoot,
        vm: vmRef,
        hostSkills: [
          {
            name: 'paper-experiment-check',
            description: 'Host original description',
            enabled: true,
            guestPath: `${GATEWAY_SKILLS_GUEST_ROOT}/paper-experiment-check`,
            hostPath: hostSkillDir,
          },
        ],
        getHostSkillDir: (n) => (n === 'paper-experiment-check' ? hostSkillDir : undefined),
        hostMcps: [
          {
            name: 'openalex-scholar',
            transport: 'http',
            enabled: true,
            placement: 'host-bridge',
            toolCount: 4,
            offlineCapable: true,
          },
        ],
        rawMcpConfigs: {
          'openalex-scholar': {
            url: 'https://api.openalex.org/mcp',
            description: 'OpenAlex scholarly metadata MCP',
          },
        },
      })
      await manager.initializeInstance(created.id)

      // 1. Verify standalone physical files were copied into VM snapshot mirror
      const copiedMdPath = join(
        tmpWorkRoot,
        'vms',
        created.id,
        'gateway-snapshot',
        'skills',
        'paper-experiment-check',
        'SKILL.md',
      )
      const copiedPyPath = join(
        tmpWorkRoot,
        'vms',
        created.id,
        'gateway-snapshot',
        'skills',
        'paper-experiment-check',
        'verify.py',
      )
      const copiedMcpsPath = join(tmpWorkRoot, 'vms', created.id, 'gateway-snapshot', 'mcps.json')
      assert.equal(existsSync(copiedMdPath), true, 'standalone SKILL.md copy must exist')
      assert.equal(existsSync(copiedPyPath), true, 'standalone resource script verify.py must exist')
      assert.equal(existsSync(copiedMcpsPath), true, 'standalone mcps.json copy must exist')
      assert.ok(readFileSync(copiedMcpsPath, 'utf8').includes('openalex-scholar'))

      // 2. Mutate AND completely delete the host skill directory on the Windows host!
      writeFileSync(join(hostSkillDir, 'SKILL.md'), 'HOST_MUTATED_SHOULD_NOT_AFFECT_VM', 'utf8')
      rmSync(hostSkillDir, { recursive: true, force: true })
      assert.equal(existsSync(hostSkillDir), false, 'host skill directory is completely deleted')

      // 3. Verify DSH inside the sandbox VM STILL reads its intact standalone copy!
      let registeredProvider: any = null
      const agent: any = {
        session: createMockSession('sess-immunity-1', '测试独立副本解耦'),
        ctx: {
          skills: {
            registerProvider(factory: any) {
              registeredProvider = factory({ invalidate() {} })
              return () => {}
            },
          },
        },
      }
      attachAgentScopedSkillBridge({} as any, agent, manager, () => ({
        host: envHandleForVm(created.id),
        cwd: '/workspace',
      }))
      const loaded = await registeredProvider.get({ name: 'paper-experiment-check' })
      assert.ok(loaded)
      assert.equal(loaded.resourceBase.path, `${GATEWAY_SKILLS_GUEST_ROOT}/paper-experiment-check`)
      assert.equal(
        loaded.content.includes('STANDALONE_SNAPSHOT_IMMUTABLE_MARKER_V1'),
        true,
        'VM must read from its standalone copy, completely immune to host deletion/edits',
      )
      assert.equal(loaded.content.includes('HOST_MUTATED_SHOULD_NOT_AFFECT_VM'), false)

      // 4. Verify zero host plugin mapping & direct VM plugin installation / uninstallation
      assert.equal(manager.getSnapshot().guestPlugins.length, 0, 'host plugins must never be mapped')
      const afterPlgInstall = await manager.installVmPlugin(created.id, 'dsh-citation-audit@1.2.0', {
        title: 'Citation Audit Plugin',
        description: 'Installed directly inside Linux VM',
      })
      assert.equal(afterPlgInstall.gateway.plugins.length, 1)
      assert.equal(
        afterPlgInstall.gateway.plugins[0].guestPath,
        `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/dsh-citation-audit`,
      )
      const afterUninstall = await manager.uninstallVmPlugin(created.id, 'dsh-citation-audit')
      assert.equal(afterUninstall.gateway.plugins.length, 0)
    } finally {
      manager.dispose()
      rmSync(tmpWorkRoot, { recursive: true, force: true })
      rmSync(tmpHostSkillsRoot, { recursive: true, force: true })
    }
  })

  it('isolates capability router & injection history strictly per sessionId, enables mid-turn sandbox_router unlocking, and deduplicates skill-catalog by SHA-256', async () => {
    const manager = new HypervManager({ sandboxMode: true, demoSeed: true })
    try {
      const vm = manager.getDefaultVm()!
      const preStepHooks: Array<(payload: any, next: () => Promise<any>) => Promise<any>> = []
      const registeredTools = new Map<string, any>()
      const guardFns: Array<(exec: any) => any> = []

      const ctx: any = {
        logger: { info() {}, warn() {} },
        effect(fn: any) {
          fn()
        },
        on(event: string, fn: any, opts?: { prepend?: boolean }) {
          if (event === 'agent/pre-step') {
            if (opts?.prepend) preStepHooks.unshift(fn)
            else preStepHooks.push(fn)
          }
          return () => {}
        },
        get(key: string) {
          return (this as any)[key]
        },
        tools: {
          register(def: any) {
            assert.ok(def.parameters, 'ToolDefinition must define parameters schema')
            assert.ok(def.output?.schema && typeof def.output?.render === 'function')
            registeredTools.set(def.name, def)
            return () => registeredTools.delete(def.name)
          },
          guard(fn: any) {
            guardFns.push(fn)
            return () => {}
          },
        },
        systemPrompt: {
          section() {
            return () => {}
          },
        },
      }

      const lifecycle = new HypervLifecycleController(ctx, manager)
      installToolGuard(ctx, manager, lifecycle)
      registerPromptSanitizer(
        ctx,
        manager,
        (s) => lifecycle.getSelection(s),
        (agent, session) =>
          lifecycle.describeCallerContext(agent ?? (session ? ({ session } as any) : undefined)),
      )

      const routerTool = registeredTools.get(SANDBOX_ROUTER_TOOL_NAME)
      assert.ok(routerTool, 'sandbox_router meta-tool must be registered')

      // Bind two independent conversations on the SAME VM
      const sessA = createMockSession('sess-router-alpha', '对话 Alpha（极简按需路由）')
      const sessB = createMockSession('sess-router-beta', '对话 Beta（全量启用）')
      const agentA: any = { id: 'sess-router-alpha', session: sessA, ctx: {} }
      const agentB: any = { id: 'sess-router-beta', session: sessB, ctx: {} }
      await lifecycle.handleAgentCreated({ agent: agentA })
      await lifecycle.handleAgentCreated({ agent: agentB })
      await lifecycle.bindSessionToVm(sessA as any, vm.id)
      await lifecycle.bindSessionToVm(sessB as any, vm.id)

      // Switch ONLY sess-router-alpha to Minimal On-Demand Template
      manager.mutateGatewaySession(vm.id, sessA.id, {
        action: 'switch_template',
        templateId: DEFAULT_ROUTER_TEMPLATE_MINIMAL,
        resetOverlay: true,
        conversationTitle: sessA.title,
      })

      const baseTools: any[] = [
        { name: 'bash', description: 'Linux shell' },
        { name: 'skill', description: 'Load skill' },
        { name: SANDBOX_ROUTER_TOOL_NAME, description: 'Router' },
        { name: 'mcp__web-search__search', description: 'MCP web search' },
        { name: 'sandbox_git_summary', description: 'VM plugin tool' },
      ]

      // Local Windows host session must NEVER see `sandbox_router`
      const localTools = filterAndAdaptTools(baseTools, manager, {
        selectedHost: null,
        platform: 'win32',
      })
      assert.equal(
        localTools.some((t) => t.name === SANDBOX_ROUTER_TOOL_NAME),
        false,
      )

      // sessA (Minimal) sees bash + sandbox_router, while skill / MCP / plugin tools are hidden!
      const toolsAlphaStep1 = filterAndAdaptTools(baseTools, manager, {
        selectedHost: envHandleForVm(vm.id),
        sessionId: sessA.id,
      })
      assert.deepEqual(
        toolsAlphaStep1.map((t) => t.name),
        ['bash', SANDBOX_ROUTER_TOOL_NAME],
      )

      // sessB (Full) on the same VM STILL sees all tools untouched!
      const toolsBeta = filterAndAdaptTools(baseTools, manager, {
        selectedHost: envHandleForVm(vm.id),
        sessionId: sessB.id,
      })
      assert.equal(
        toolsBeta.some((t) => t.name === 'mcp__web-search__search'),
        true,
      )
      assert.equal(
        toolsBeta.some((t) => t.name === 'sandbox_git_summary'),
        true,
      )
      assert.equal(
        toolsBeta.some((t) => t.name === 'skill'),
        true,
      )

      // Calling hidden MCP tool on sessA before unlocking gives actionable sandbox_router guidance
      const blockedBeforeUnlock = guardFns[0]({
        name: 'mcp__web-search__search',
        args: { q: 'hyper-v vsock' },
        agent: agentA,
      })
      assert.equal(blockedBeforeUnlock?.allow, false)
      assert.match(blockedBeforeUnlock?.reason ?? '', /sandbox_router/)

      // Step 1: Agent in sessA calls `sandbox_router` to dynamically mount 1 skill and 1 MCP server!
      const addOut = await routerTool.execute(
        {
          action: 'add',
          items: ['code-review-checklist', 'mcp:web-search'],
        },
        { agent: agentA },
      )
      assert.match(addOut.text, /code-review-checklist/)
      assert.match(addOut.text, /mcp:web-search/)

      // Step 2: Immediately available in sessA on the very next step!
      const toolsAlphaStep2 = filterAndAdaptTools(baseTools, manager, {
        selectedHost: envHandleForVm(vm.id),
        sessionId: sessA.id,
      })
      assert.equal(
        toolsAlphaStep2.some((t) => t.name === 'skill'),
        true,
      )
      assert.equal(
        toolsAlphaStep2.some((t) => t.name === 'mcp__web-search__search'),
        true,
      )
      assert.equal(
        toolsAlphaStep2.some((t) => t.name === 'sandbox_git_summary'),
        false,
      )

      // Verify `skill-catalog` SHA-256 deduplication across Step 2 and Step 3
      const makeCatalogDecision = () => ({
        kind: 'enter',
        messages: [
          {
            source: {
              kind: 'skill-catalog',
              entries: [
                { name: 'code-review-checklist', description: 'Review checklist' },
                { name: 'latex-build-pipeline', description: 'LaTeX pipeline' },
              ],
            },
            content: [
              {
                type: 'text',
                text: '<available_skills>\n- `code-review-checklist`: Review checklist\n- `latex-build-pipeline`: LaTeX pipeline\n</available_skills>',
              },
            ],
          },
        ],
      })

      const preStepSanitizer = preStepHooks[0]
      const step2Decision = await preStepSanitizer({ agent: agentA }, async () => makeCatalogDecision())
      assert.equal(step2Decision.messages.length, 1, 'changed catalog on Step 2 must emit 1 message')
      assert.equal(step2Decision.messages[0].source.entries.length, 1)
      assert.equal(step2Decision.messages[0].source.entries[0].name, 'code-review-checklist')
      assert.equal(
        step2Decision.messages[0].content[0].text.includes('latex-build-pipeline'),
        false,
        'unexposed skills must be stripped from <available_skills>',
      )

      const step3Decision = await preStepSanitizer({ agent: agentA }, async () => makeCatalogDecision())
      assert.equal(
        step3Decision.messages.length,
        0,
        'unchanged skill-catalog on Step 3 must emit 0 duplicate messages via SHA-256 digest match',
      )

      // Verify custom prefix group & client surface parity + strict per-session ledger non-mixing!
      manager.upsertGatewayGroup(vm.id, {
        id: 'grp-latex',
        name: 'LaTeX 工具组',
        prefixes: ['latex-'],
      })
      const vmSnap = manager.getVm(vm.id)!
      const surfA = computeClientSessionSurface(vmSnap.gateway, vmSnap.networkMode, sessA.id)
      const surfB = computeClientSessionSurface(vmSnap.gateway, vmSnap.networkMode, sessB.id)
      assert.equal(surfA.template.id, DEFAULT_ROUTER_TEMPLATE_MINIMAL)
      assert.equal(surfB.template.id, DEFAULT_ROUTER_TEMPLATE_FULL)
      assert.equal(surfA.exposedCount, 2)
      assert.ok((surfA.ledger?.history.length ?? 0) >= 3)
      assert.equal(
        surfB.ledger?.history.some((ev) => ev.targetId.includes('mcp:web-search')),
        false,
        'sessB history must NEVER contain sessA router mutations',
      )
    } finally {
      manager.dispose()
    }
  })

  it('enforces Master Switch 3-button FSM (关闭/开启/重试) and audits all non-archived conversations while skipping archived ones', async () => {
    const manager = new HypervManager({ sandboxMode: true })
    try {
      // 1. Before Runtime initialization: 关闭 disabled, 开启 disabled, 重试 disabled
      const s0 = manager.getSnapshot().masterSwitch
      assert.equal(s0.phase, 'off')
      assert.equal(s0.canTurnOff, false)
      assert.equal(s0.canTurnOn, false)
      assert.equal(s0.canRetry, false)

      await manager.initializeInfrastructure('all')
      const s1 = manager.getSnapshot().masterSwitch
      assert.equal(s1.phase, 'off')
      assert.equal(s1.canTurnOff, false)
      assert.equal(s1.canTurnOn, true)
      assert.equal(s1.canRetry, false)

      // 2. Prepare 3 sessions:
      // - sess-archived-open: has unclosed turn/start, BUT is archived -> must be skipped!
      // - sess-local-ran: completed 1 turn on local host -> must be locked to local host!
      // - sess-live-busy: non-archived and actively mid-turn -> must block transition & unlock Retry!
      const sessArchived = createMockSession('sess-archived-open', '已归档旧会话', [{ type: 'turn/start' }])
      const sessLocalRan = createMockSession('sess-local-ran', '本地历史已完成会话', [
        { type: 'turn/start' },
        { type: 'assistant/message', data: { text: 'done on host' } },
        { type: 'turn/end' },
      ])
      const sessLiveBusy = createMockSession('sess-live-busy', '正在推理中的活跃会话', [
        { type: 'turn/start' },
      ])

      const flushedIds: string[] = []
      const ctx: any = {
        logger: { info() {}, warn() {} },
        effect(fn: any) {
          fn()
        },
        on() {
          return () => {}
        },
        get(key: string) {
          return (this as any)[key]
        },
        workspaceRegistry: {
          archivedSessionIds: ['sess-archived-open'],
        },
        sessions: {
          list() {
            return [sessArchived, sessLocalRan, sessLiveBusy]
          },
          get(id: string) {
            return [sessArchived, sessLocalRan, sessLiveBusy].find((s) => s.id === id)
          },
          async flush(sess: any) {
            flushedIds.push(sess.id)
          },
        },
        agents: {
          get(id: string) {
            if (id === 'sess-live-busy') return { id, session: sessLiveBusy }
            if (id === 'sess-archived-open') return { id, session: sessArchived }
            return undefined
          },
        },
      }

      const lifecycle = new HypervLifecycleController(ctx, manager)
      await lifecycle.handleAgentCreated({ agent: { id: 'sess-live-busy', session: sessLiveBusy } as any })
      await lifecycle.handleAgentCreated({ agent: { id: 'sess-local-ran', session: sessLocalRan } as any })

      // 3. Attempt turning ON while `sess-live-busy` is mid-turn -> must abort into `error` state!
      await assert.rejects(() => manager.transitionMasterSwitch('on'), /正在推理中的活跃会话/)
      const errSnap = manager.getSnapshot()
      assert.equal(errSnap.masterEnabled, false, 'masterEnabled must NOT commit on failed pre-flight')
      assert.equal(errSnap.masterSwitch.phase, 'error')
      assert.equal(errSnap.masterSwitch.failedTarget, 'on')
      assert.equal(errSnap.masterSwitch.blockingSessionId, 'sess-live-busy')
      assert.equal(errSnap.masterSwitch.archivedSkipped, 1, 'archived session must be skipped')
      assert.equal(errSnap.masterSwitch.canRetry, true, 'Retry button must become clickable on error')
      assert.equal(errSnap.masterSwitch.canTurnOff, true, 'Off button allows dismissing failed Turn-On')
      assert.equal(errSnap.masterSwitch.canTurnOn, false)

      // 4. Finish the in-flight turn on `sess-live-busy` and click Retry!
      sessLiveBusy.append('assistant/message', { text: 'stream complete' })
      sessLiveBusy.append('turn/end')

      const retryRes = await manager.retryMasterSwitch()
      assert.equal(retryRes.snapshot.masterEnabled, true)
      assert.equal(retryRes.snapshot.masterSwitch.phase, 'on')
      assert.equal(retryRes.snapshot.masterSwitch.canTurnOff, true)
      assert.equal(retryRes.snapshot.masterSwitch.canTurnOn, false)
      assert.equal(retryRes.snapshot.masterSwitch.canRetry, false)
      assert.equal(
        retryRes.snapshot.masterSwitch.steps.every((st) => st.status === 'done'),
        true,
        'all 4 transition steps must be marked done',
      )
      assert.ok(flushedIds.includes('sess-local-ran'))
      assert.equal(
        lifecycle.getSessionView('sess-local-ran').localLocked,
        true,
        'local turn>0 session must be locked against mid-conversation sandbox hijacking',
      )

      // 5. Create & initialize a VM, bind one 0-turn blank draft and one >0-turn sandbox session, then switch OFF
      const tpl = await manager.buildOfficialTemplate('ubuntu-24.04-fsm')
      const vm = await manager.createVm({ name: 'fsm-vm', templateId: tpl.id })
      await manager.initializeInstance(vm.id)

      const sessBlankDraft = createMockSession('sess-blank-draft', '空白草稿会话', [])
      const sessSandboxRan = createMockSession('sess-sandbox-ran', '已执行沙箱会话', [
        { type: 'turn/start' },
        { type: 'tool/call', data: { name: 'bash' } },
        { type: 'turn/end' },
      ])
      ctx.sessions.list = () => [sessArchived, sessLocalRan, sessBlankDraft, sessSandboxRan]
      ctx.sessions.get = (id: string) =>
        [sessArchived, sessLocalRan, sessBlankDraft, sessSandboxRan].find((s) => s.id === id)

      await lifecycle.bindSessionToVm(sessBlankDraft as any, vm.id)
      // Simulate sessSandboxRan having already bound before running its turn
      ;(lifecycle as any).bindings.set(sessSandboxRan.id, {
        host: envHandleForVm(vm.id),
        cwd: '/workspace',
      })

      const offRes = await manager.transitionMasterSwitch('off')
      assert.equal(offRes.snapshot.masterEnabled, false)
      assert.equal(offRes.snapshot.masterSwitch.phase, 'off')
      assert.equal(
        lifecycle.getSessionView('sess-blank-draft').bound,
        false,
        '0-turn blank draft must be cleanly released back to local draft when switching OFF',
      )
      const lockedView = lifecycle.getSessionView('sess-sandbox-ran')
      assert.equal(lockedView.bound, true)
      assert.equal(
        lockedView.sandboxLocked,
        true,
        'turn>0 sandbox session must remain locked to sandbox so it never leaks back to Windows host',
      )
    } finally {
      manager.dispose()
    }
  })

  it('enforces fail-closed DSH ctx.connection.requestRejection access checks on all HTTP routes', async () => {
    const manager = new HypervManager({ sandboxMode: true, workRoot: '<WorkRoot>' })
    try {
      let registeredHandler: ((req: any, res: any) => Promise<void>) | undefined
      const mockWebServer = {
        register(route: any) {
          registeredHandler = route.handler
          return () => {}
        },
      }
      const lifecycle = new HypervLifecycleController({} as any, manager)

      // 1. Missing connection service -> must fail closed with 403
      registerWebRoutes({ webServer: mockWebServer } as any, manager, lifecycle)
      assert.ok(registeredHandler)
      const resMissingAuth = {
        statusCode: 200,
        ended: false,
        setHeader() {},
        end() {
          this.ended = true
        },
      }
      await registeredHandler!({ method: 'GET', url: `${API_BASE}/state`, headers: {} }, resMissingAuth)
      assert.equal(resMissingAuth.statusCode, 403)
      assert.equal(resMissingAuth.ended, true)

      // 2. Cross-origin / unauthenticated request rejected by DSH connection -> must return exact rejection status
      registerWebRoutes(
        {
          webServer: mockWebServer,
          connection: {
            requestRejection: (req: any) => (req.headers?.['x-dsh-owner'] === 'ok' ? undefined : 401),
          },
        } as any,
        manager,
        lifecycle,
      )
      const resRejected = {
        statusCode: 200,
        ended: false,
        setHeader() {},
        end() {
          this.ended = true
        },
      }
      await registeredHandler!(
        { method: 'POST', url: `${API_BASE}/master/transition`, headers: {} },
        resRejected,
      )
      assert.equal(resRejected.statusCode, 401)
      assert.equal(resRejected.ended, true)

      // 3. Authenticated DSH owner request -> admitted cleanly (200)
      let bodyOut = ''
      const resAdmitted = {
        statusCode: 0,
        setHeader() {},
        end(chunk?: string) {
          bodyOut = chunk || ''
        },
      }
      await registeredHandler!(
        { method: 'GET', url: `${API_BASE}/state`, headers: { 'x-dsh-owner': 'ok' } },
        resAdmitted,
      )
      assert.equal(resAdmitted.statusCode, 200)
      assert.equal(JSON.parse(bodyOut).masterEnabled, false)
    } finally {
      manager.dispose()
    }
  })

  it('unpacks real VM template archives (.tar.gz / .vhdx) into <workRoot>/templates for Release deployment', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-hv-tpl-import-'))
    const workRoot = join(tmpRoot, 'workroot')
    const stageRoot = join(tmpRoot, 'stage')
    const tplFolder = join(stageRoot, 'tpl-ubuntu-2404-base')
    mkdirSync(tplFolder, { recursive: true })
    writeFileSync(
      join(tplFolder, 'manifest.json'),
      JSON.stringify({
        id: 'tpl-ubuntu-2404-base',
        name: 'ubuntu-24.04-dsh-base',
        osLabel: 'Ubuntu 24.04 LTS Cloud (Gen2 · linux-azure)',
        nodeVersion: 'v24.23.0',
        sizeGB: 3.51,
        source: 'official',
      }),
      'utf8',
    )
    writeFileSync(join(tplFolder, 'root.vhdx'), Buffer.from('mock-vhdx-payload'))
    const archivePath = join(tmpRoot, 'dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.gz')
    execFileSync('tar', ['-czf', archivePath, '-C', stageRoot, 'tpl-ubuntu-2404-base'])

    const manager = new HypervManager({ sandboxMode: false, workRoot, masterEnabled: true })
    try {
      const imported = await manager.importTemplateArchive(archivePath)
      assert.equal(imported.id, 'tpl-ubuntu-2404-base')
      assert.equal(imported.name, 'ubuntu-24.04-dsh-base')
      assert.equal(existsSync(join(workRoot, 'templates', 'tpl-ubuntu-2404-base', 'root.vhdx')), true)
      assert.equal(existsSync(join(workRoot, 'templates', 'tpl-ubuntu-2404-base', 'manifest.json')), true)
    } finally {
      manager.dispose()
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
