import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { basename } from 'node:path'
import { envHandleForVm, parseVmIdFromHandle } from '../shared/paths.ts'
import type { SessionBootRecord, SessionHypervView } from '../shared/types.ts'
import type { HypervManager, MasterPreFlightProgress, MasterPreFlightResult } from './backend.ts'
import { ensureSessionCapabilityLedger, expandSessionCapabilitySurface } from './capability-gateway.ts'
import { attachAgentScopedPromptMask, detachAgentScopedPromptMask } from './prompt-sanitizer.ts'
import {
  attachAgentScopedSkillBridge,
  detachAgentScopedSkillBridge,
  invalidateAgentSkillBridge,
} from './skill-bridge.ts'
import { syncAgentToolRestrictions } from './tool-router.ts'

export interface SessionBinding {
  host: string
  cwd: string
  explicitLocal?: boolean
}

export class HypervLifecycleController extends EventEmitter {
  private readonly ctx: Dsh.Context
  private readonly manager: HypervManager
  private readonly bindings = new Map<string, SessionBinding>()
  private readonly bootRecords = new Map<string, SessionBootRecord>()
  private readonly liveAgents = new Set<Dsh.Agent>()
  private readonly inFlightStepSessions = new Set<string>()
  private readonly activeTurnSessions = new Set<string>()
  private readonly persistedLocalLocked = new Set<string>()
  private readonly persistedSandboxLocked = new Set<string>()
  private reconcilingDrafts = false

  constructor(ctx: Dsh.Context, manager: HypervManager) {
    super()
    this.ctx = ctx
    this.manager = manager
    this.manager.setSessionRouterHook((rootSid) => this.refreshAgentsForRootSession(rootSid))
    this.manager.setMasterPreFlightAuditor((target, onProgress) =>
      this.auditNonArchivedSessionsForMasterTransition(target, onProgress),
    )
  }

  private svc<
    K extends
      'toolEnvironments' | 'permissionPresets' | 'subagents' | 'sessions' | 'agents' | 'workingDirectory',
  >(key: K): Dsh.Context[K] | undefined {
    try {
      const fromGet = this.ctx.get?.(key)
      if (fromGet !== undefined) return fromGet as Dsh.Context[K]
    } catch {
      // Fallback for plain mock contexts in unit tests
    }
    try {
      return this.ctx[key]
    } catch {
      return undefined
    }
  }

  private anyService(key: string): any {
    try {
      return this.ctx.get?.(key) ?? (this.ctx as any)[key]
    } catch {
      return undefined
    }
  }

  private sessionIdOf(session: Dsh.Session | undefined): string | undefined {
    return session?.id ?? session?.header?.id
  }

  private isSubagentSession(session: Dsh.Session | undefined, agent?: Dsh.Agent): boolean {
    if (!session) return false
    if (
      session.header?.origin === 'subagent' ||
      Boolean(session.header?.parentSession ?? session.header?.parentSessionId)
    ) {
      return true
    }
    if (agent) {
      try {
        return Boolean(this.svc('subagents')?.parentOf?.(agent))
      } catch {
        return false
      }
    }
    return false
  }

  /**
   * Returns true if this session has already executed at least one assistant step/turn.
   * Sessions that already ran on the local host (`turn > 0` with assistant output) are locked
   * to local host so we never silently flip execution OS mid-conversation.
   */
  private hasAssistantTurnHistory(session: Dsh.Session | undefined): boolean {
    if (
      !session ||
      typeof (session as any).seq !== 'number' ||
      typeof (session as any).eventAt !== 'function'
    ) {
      return false
    }
    try {
      let turnStarts = 0
      for (let i = 0; i < (session as any).seq; i++) {
        const ev = (session as any).eventAt(i)
        if (!ev) continue
        if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'turn/end') {
          return true
        }
        if (ev.type === 'turn/start') {
          turnStarts++
          if (turnStarts > 1) return true
        }
      }
    } catch {
      return false
    }
    return false
  }

  private sessionTitleOf(session: Dsh.Session | undefined): string {
    if (
      session &&
      typeof (session as any).seq === 'number' &&
      typeof (session as any).eventAt === 'function'
    ) {
      try {
        for (let i = (session as any).seq - 1; i >= 0; i--) {
          const ev = (session as any).eventAt(i)
          if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
            return ev.data.title.trim()
          }
        }
      } catch {
        // Ignore session event iteration errors
      }
    }
    const raw =
      (session as any)?.title ??
      session?.header?.title ??
      (session as any)?.meta?.title ??
      session?.header?.cwd
    if (typeof raw === 'string' && raw.trim()) {
      if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/')) {
        return basename(raw.replace(/[\\/]+$/, '')) || '沙箱对话'
      }
      return raw.trim()
    }
    const sid = this.sessionIdOf(session)
    return sid ? `对话 ${sid.slice(0, 8)}` : '当前对话'
  }

  private detectHostWorkspace(session: Dsh.Session | undefined): { hostPath: string; title: string } | null {
    if (!session) return null
    let candidate = session.header?.cwd
    if (!candidate) {
      try {
        candidate = this.svc('workingDirectory')?.get?.(session)
      } catch {
        candidate = undefined
      }
    }
    if (!candidate || typeof candidate !== 'string') return null
    const trimmed = candidate.trim()
    if (!trimmed || trimmed.startsWith('/workspace') || trimmed.startsWith('<')) return null
    const wsRegistry = this.anyService('workspaceRegistry')
    const wsTitle = basename(trimmed.replace(/[\\/]+$/, '')) || 'workspace'
    try {
      const list =
        typeof wsRegistry?.list === 'function'
          ? wsRegistry.list()
          : Array.isArray(wsRegistry?.workspaces)
            ? wsRegistry.workspaces
            : []
      const norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      for (const ws of list) {
        const wp = String(ws?.path ?? '')
          .replace(/\\/g, '/')
          .replace(/\/+$/, '')
          .toLowerCase()
        if (wp && (norm === wp || norm.startsWith(`${wp}/`))) {
          return { hostPath: String(ws.path), title: String(ws.title || wsTitle) }
        }
      }
    } catch {
      // Ignore workspace registry lookup errors
    }

    if (session.header?.cwd) {
      return { hostPath: trimmed, title: wsTitle }
    }
    return null
  }

  describeCallerContext(agent: Dsh.Agent | undefined): {
    rootSessionId: string
    conversationTitle: string
    agentLabel: string
    agentRole: string
  } {
    if (!agent?.session) {
      return {
        rootSessionId: 'unknown',
        conversationTitle: '未知对话',
        agentLabel: '主 Agent (lead)',
        agentRole: '主对话 Agent',
      }
    }
    const isSub = this.isSubagentSession(agent.session, agent)

    let rootSession: Dsh.Session = agent.session
    let hops = 0
    while ((rootSession.header?.parentSession ?? rootSession.header?.parentSessionId) && hops < 16) {
      const pid = (rootSession.header?.parentSession ?? rootSession.header?.parentSessionId)!
      const parentSess = this.svc('sessions')?.get?.(pid) ?? this.svc('agents')?.get?.(pid)?.session
      if (!parentSess) break
      rootSession = parentSess
      hops++
    }

    const rootSid = this.sessionIdOf(rootSession) || this.sessionIdOf(agent.session) || 'unknown'
    const convTitle = this.sessionTitleOf(rootSession)

    if (!isSub) {
      return {
        rootSessionId: rootSid,
        conversationTitle: convTitle,
        agentLabel: '主 Agent (lead)',
        agentRole: '主对话 Agent',
      }
    }

    let subName = ''
    try {
      const names = this.svc('subagents')?.namesOf?.(agent)
      if (names?.self && names.self !== 'lead') subName = names.self
    } catch {
      // Ignore if subagents service throws before residency
    }
    if (!subName) {
      const sid = this.sessionIdOf(agent.session) || ''
      subName = sid ? sid.slice(0, 8) : 'worker'
    }
    return {
      rootSessionId: rootSid,
      conversationTitle: convTitle,
      agentLabel: `子 Agent · ${subName}`,
      agentRole: 'subagent (由主 Agent 派发)',
    }
  }

  private resolveSessionObj(sessionId: string): Dsh.Session | undefined {
    const direct = this.svc('sessions')?.get?.(sessionId) ?? this.svc('agents')?.get?.(sessionId)?.session
    if (direct) return direct
    for (const a of this.liveAgents) {
      if (this.sessionIdOf(a.session) === sessionId) return a.session
    }
    return undefined
  }

  private resolveLiveAgent(sessionId: string | undefined): Dsh.Agent | undefined {
    if (!sessionId) return undefined
    const direct = this.svc('agents')?.get?.(sessionId)
    if (direct) return direct
    for (const a of this.liveAgents) {
      if (this.sessionIdOf(a.session) === sessionId) return a
    }
    return undefined
  }

  getSelection(session: Dsh.Session | undefined): { host: string; cwd: string } | undefined {
    if (!session) return undefined
    const official = this.svc('toolEnvironments')?.selectionOf(session)
    if (official && parseVmIdFromHandle(official.host)) return official
    const sid = this.sessionIdOf(session)
    if (!sid) return undefined
    const local = this.bindings.get(sid)
    if (!local || local.explicitLocal) return undefined
    return { host: local.host, cwd: local.cwd }
  }

  getSelectionBySessionId(sessionId: string): { host: string; cwd: string } | undefined {
    const session = this.resolveSessionObj(sessionId)
    if (session) return this.getSelection(session)
    const b = this.bindings.get(sessionId)
    if (!b || b.explicitLocal) return undefined
    return { host: b.host, cwd: b.cwd }
  }

  getSessionView(sessionId: string): SessionHypervView {
    let targetSid = sessionId
    if (!targetSid || targetSid === '__active__') {
      const latestTop = [...this.liveAgents]
        .reverse()
        .find((a) => a?.session && !this.isSubagentSession(a.session, a))
      const inferred = this.sessionIdOf(latestTop?.session)
      if (inferred) targetSid = inferred
    }

    const sessionObj = targetSid && targetSid !== '__active__' ? this.resolveSessionObj(targetSid) : undefined
    const sel = targetSid && targetSid !== '__active__' ? this.getSelectionBySessionId(targetSid) : undefined
    let vmId = parseVmIdFromHandle(sel?.host)
    const explicitLocal = this.bindings.get(targetSid)?.explicitLocal === true
    const localLocked =
      (!vmId && Boolean(sessionObj && this.hasAssistantTurnHistory(sessionObj))) ||
      (Boolean(targetSid) && this.persistedLocalLocked.has(targetSid))

    // Only project defaultVm onto unstarted draft sessions (`!localLocked && !explicitLocal`)
    // AND only when `defaultVm` is genuinely `initialized`. Never fake `bound: true` on local-locked sessions!
    if (!vmId && !explicitLocal && !localLocked && this.manager.isMasterEnabled()) {
      const defVm = this.manager.getDefaultVm()
      if (defVm && defVm.initState === 'initialized') {
        vmId = defVm.id
      }
    }

    const vm = vmId ? (this.manager.getVmRef(vmId) ?? this.manager.getVm(vmId)) : undefined
    const sandboxLocked = Boolean(
      vm &&
      !this.manager.isMasterEnabled() &&
      ((targetSid && this.persistedSandboxLocked.has(targetSid)) ||
        Boolean(sessionObj && this.hasAssistantTurnHistory(sessionObj))),
    )
    const boot =
      this.bootRecords.get(targetSid) ??
      this.bootRecords.get(sessionId) ??
      (sessionId !== '__active__' ? this.bootRecords.get('__active__') : undefined) ??
      null

    const resolvedCwd = sel?.cwd ?? (vm ? this.manager.getPrimaryGuestCwd(vm.id) : null)
    let router: SessionHypervView['router'] = null
    if (vm && targetSid && targetSid !== '__active__') {
      const surface = expandSessionCapabilitySurface(
        vm,
        targetSid,
        sessionObj ? this.sessionTitleOf(sessionObj) : undefined,
        resolvedCwd || '/workspace',
      )
      router = {
        sessionId: targetSid,
        templateId: surface.template.id,
        templateName: surface.template.name,
        templates: vm.gateway.templates.map((t) => ({ id: t.id, name: t.name, mode: t.mode })),
        exposedCount: surface.exposedCount,
        totalCount: surface.totalCount,
        estimatedSavingsPct: surface.estimatedSavingsPct,
      }
    }

    return {
      bound: Boolean(vm),
      localLocked,
      sandboxLocked,
      masterEnabled: this.manager.isMasterEnabled(),
      vmId: vm?.id ?? null,
      vmName: vm?.name ?? null,
      vmState: vm?.state ?? null,
      networkMode: vm?.networkMode ?? null,
      cwd: resolvedCwd,
      mounts: vm
        ? [
            ...(vm.workspaceMounts ?? []).map((w) => ({
              alias: w.alias,
              guestPath: w.guestPath,
              mode: 'rw' as const,
            })),
            ...vm.mounts.map((m) => ({
              alias: m.alias,
              guestPath: `/workspace/${m.alias}`,
              mode: m.mode,
            })),
          ]
        : [],
      boot,
      router,
    }
  }

  private syncAgentScope(agent: Dsh.Agent | undefined): void {
    if (!agent?.session) return
    const sel = this.getSelection(agent.session)
    const caller = this.describeCallerContext(agent)
    const vmId = parseVmIdFromHandle(sel?.host)
    if (vmId && caller.rootSessionId && caller.rootSessionId !== 'unknown') {
      const vmRef = this.manager.getVmRef(vmId)
      if (vmRef && !this.isSubagentSession(agent.session, agent)) {
        ensureSessionCapabilityLedger(
          vmRef,
          caller.rootSessionId,
          caller.conversationTitle,
          sel?.cwd || this.manager.getPrimaryGuestCwd(vmId),
        )
      }
    }
    attachAgentScopedPromptMask(agent, this.manager, (s) => this.getSelection(s))
    attachAgentScopedSkillBridge(
      this.ctx,
      agent,
      this.manager,
      (s) => this.getSelection(s),
      (a) => this.describeCallerContext(a),
    )
    syncAgentToolRestrictions(agent, this.manager, sel?.host, caller.rootSessionId)
  }

  refreshAgentsForRootSession(rootSessionId: string): void {
    if (!rootSessionId) return
    for (const agent of [...this.liveAgents]) {
      if (!agent?.session) continue
      const caller = this.describeCallerContext(agent)
      if (caller.rootSessionId === rootSessionId || this.sessionIdOf(agent.session) === rootSessionId) {
        this.syncAgentScope(agent)
        invalidateAgentSkillBridge(agent)
      }
    }
    this.emit('session', { sessionId: rootSessionId, view: this.getSessionView(rootSessionId) })
  }

  private hasUnclosedLiveTurn(session: Dsh.Session | undefined): boolean {
    if (
      !session ||
      typeof (session as any).seq !== 'number' ||
      typeof (session as any).eventAt !== 'function'
    ) {
      return false
    }
    try {
      let lastStart = -1
      let lastEnd = -1
      for (let i = 0; i < (session as any).seq; i++) {
        const ev = (session as any).eventAt(i)
        if (ev?.type === 'turn/start') lastStart = i
        else if (ev?.type === 'turn/end' || ev?.type === 'turn/abort' || ev?.type === 'turn/error') {
          lastEnd = i
        }
      }
      return lastStart > lastEnd
    } catch {
      return false
    }
  }

  private isSessionActivelyInFlight(rootSessionId: string): boolean {
    if (this.inFlightStepSessions.has(rootSessionId) || this.activeTurnSessions.has(rootSessionId)) {
      return true
    }
    const directAgent = this.resolveLiveAgent(rootSessionId)
    if (directAgent?.session && this.hasUnclosedLiveTurn(directAgent.session)) {
      return true
    }
    for (const a of this.liveAgents) {
      if (!a?.session) continue
      const caller = this.describeCallerContext(a)
      if (caller.rootSessionId === rootSessionId) {
        const childSid = this.sessionIdOf(a.session) ?? ''
        if (
          (childSid && (this.inFlightStepSessions.has(childSid) || this.activeTurnSessions.has(childSid))) ||
          this.hasUnclosedLiveTurn(a.session)
        ) {
          return true
        }
      }
    }
    return false
  }

  private async releaseUnstartedDraftOnMasterOff(sessionId: string, sessionObj?: Dsh.Session): Promise<void> {
    this.manager.unregisterActiveSession(sessionId)
    this.bindings.delete(sessionId)
    this.bootRecords.delete(sessionId)
    const toolEnvs = this.svc('toolEnvironments')
    if (sessionObj) {
      const localCwd = this.localCwdOf(sessionObj)
      try {
        if (toolEnvs) {
          await toolEnvs.set(sessionObj, undefined)
        } else {
          sessionObj.append('workspace-root/change', { cwd: localCwd })
        }
      } catch {
        try {
          sessionObj.append('workspace-root/change', { cwd: localCwd })
        } catch {
          // Ignore mock session without append
        }
      }
    }
    const liveAgent = this.resolveLiveAgent(sessionId)
    if (liveAgent) {
      detachAgentScopedPromptMask(liveAgent)
      detachAgentScopedSkillBridge(liveAgent)
      syncAgentToolRestrictions(liveAgent, this.manager, undefined)
    }
    this.emit('session', { sessionId, view: this.getSessionView(sessionId) })
  }

  /**
   * Enumerates and inspects every non-archived top-level conversation one by one
   * before allowing Master Switch (`开启` / `关闭`) to commit state:
   * 1. Skips archived sessions (`ctx.workspaceRegistry.archivedSessionIds`) and subagent child sessions;
   * 2. Waits briefly for any active in-flight turn to settle; if still mid-turn, aborts cleanly
   *    naming the blocking conversation so `重试` becomes active without corrupting writes;
   * 3. Locks `turn > 0` local sessions (`localLocked`) when turning ON, locks `turn > 0` sandbox
   *    sessions (`sandboxLocked`) when turning OFF, releases `0-turn` blank drafts cleanly, and flushes.
   */
  async auditNonArchivedSessionsForMasterTransition(
    target: 'on' | 'off',
    onProgress?: (info: MasterPreFlightProgress) => void,
  ): Promise<MasterPreFlightResult> {
    const wsRegistry = this.anyService('workspaceRegistry')
    const archivedSet = new Set<string>(
      Array.isArray(wsRegistry?.archivedSessionIds) ? wsRegistry.archivedSessionIds.map(String) : [],
    )

    const entries = new Map<
      string,
      {
        sessionId: string
        title: string
        isSubagent: boolean
        liveSession?: Dsh.Session
        persistedHasTurns: boolean
        persistedEnvHost?: string
      }
    >()

    const registerLive = (sess: Dsh.Session | undefined, agent?: Dsh.Agent) => {
      const sid = this.sessionIdOf(sess)
      if (!sid || !sess) return
      entries.set(sid, {
        sessionId: sid,
        title: this.sessionTitleOf(sess),
        isSubagent: this.isSubagentSession(sess, agent),
        liveSession: sess,
        persistedHasTurns: this.hasAssistantTurnHistory(sess),
        persistedEnvHost: this.getSelection(sess)?.host,
      })
    }

    try {
      const liveList = (this.svc('sessions') as any)?.list?.()
      if (Array.isArray(liveList)) {
        for (const s of liveList) registerLive(s)
      }
    } catch {
      // Ignore if sessions.list is absent in minimal mocks
    }
    for (const a of this.liveAgents) {
      registerLive(a?.session, a)
    }

    try {
      const persistence = this.anyService('sessionPersistence')
      if (typeof persistence?.list === 'function') {
        const persisted = await persistence.list()
        if (Array.isArray(persisted)) {
          for (const snap of persisted) {
            const hdr = snap?.header ?? snap
            const sid = String(hdr?.id ?? '').trim()
            if (!sid || entries.has(sid)) continue
            const isSub = hdr?.origin === 'subagent' || Boolean(hdr?.parentSession ?? hdr?.parentSessionId)
            const rawTitle = hdr?.title || hdr?.cwd || `对话 ${sid.slice(0, 8)}`
            const title =
              typeof rawTitle === 'string' && (/^[A-Za-z]:[\\/]/.test(rawTitle) || rawTitle.startsWith('/'))
                ? basename(rawTitle.replace(/[\\/]+$/, '')) || `对话 ${sid.slice(0, 8)}`
                : String(rawTitle)
            const persistedHasTurns = Number(snap?.turnCount ?? hdr?.turnCount ?? snap?.messageCount ?? 1) > 0
            const envId = snap?.environment?.id ?? hdr?.environment?.id ?? this.bindings.get(sid)?.host
            entries.set(sid, {
              sessionId: sid,
              title,
              isSubagent: isSub,
              persistedHasTurns,
              persistedEnvHost: typeof envId === 'string' ? envId : undefined,
            })
          }
        }
      }
    } catch {
      // Ignore persistence enumeration error in lightweight tests
    }

    let archivedSkipped = 0
    const nonArchived: Array<{
      sessionId: string
      title: string
      liveSession?: Dsh.Session
      persistedHasTurns: boolean
      persistedEnvHost?: string
    }> = []

    for (const item of entries.values()) {
      if (item.isSubagent) continue
      if (archivedSet.has(item.sessionId)) {
        archivedSkipped++
        continue
      }
      nonArchived.push(item)
    }

    const total = nonArchived.length
    let checked = 0
    const graceWaitMs = this.manager.isSandboxMode() ? 350 : 3000

    for (const item of nonArchived) {
      const sid = item.sessionId
      if (this.isSessionActivelyInFlight(sid)) {
        const deadline = Date.now() + graceWaitMs
        while (Date.now() < deadline && this.isSessionActivelyInFlight(sid)) {
          await new Promise((r) => setTimeout(r, 100))
        }
        if (this.isSessionActivelyInFlight(sid)) {
          return {
            ok: false,
            checked,
            total,
            archivedSkipped,
            blockingSessionId: sid,
            blockingSessionTitle: item.title,
            errorDetail: `活跃对话「${item.title}」(${sid.slice(0, 8)}) 当前正在执行模型推理或工具调用，为防止跨环境状态损坏已中止切换；请等待该轮对话完成或手动停止后点击「重试」。`,
          }
        }
      }

      const sel = this.getSelectionBySessionId(sid)
      const boundVmId = parseVmIdFromHandle(sel?.host ?? item.persistedEnvHost)
      const hasTurns = item.liveSession
        ? this.hasAssistantTurnHistory(item.liveSession)
        : item.persistedHasTurns

      if (target === 'on') {
        if (!boundVmId && hasTurns) {
          this.persistedLocalLocked.add(sid)
          this.bindings.set(sid, { host: 'local', cwd: '', explicitLocal: true })
        }
      } else {
        if (boundVmId && hasTurns) {
          this.persistedSandboxLocked.add(sid)
        } else if (boundVmId && !hasTurns) {
          await this.releaseUnstartedDraftOnMasterOff(sid, item.liveSession)
        }
      }

      if (item.liveSession) {
        try {
          await (this.svc('sessions') as any)?.flush?.(item.liveSession)
        } catch {
          // Ignore flush error in minimal test doubles
        }
      }

      checked++
      onProgress?.({
        checked,
        total,
        archivedSkipped,
        sessionId: sid,
        title: item.title,
      })
    }

    return {
      ok: true,
      checked,
      total,
      archivedSkipped,
    }
  }

  private syncSessionAgentScope(sessionId: string | undefined): void {
    const liveAgent = this.resolveLiveAgent(sessionId)
    if (liveAgent) {
      this.syncAgentScope(liveAgent)
    }
  }

  /**
   * Synchronously commits a session binding before `ToolStep.capture` & `systemPrompt.assemble`
   * run in `dsh-agent-loop` (triggered on `turn/start` if a draft session was opened prior to initialization).
   */
  private bindSessionSynchronouslyForTurnStart(
    session: Dsh.Session,
    vmId: string,
    overrideCwd?: string,
  ): void {
    const vm = this.manager.getVm(vmId)
    if (!vm || vm.initState !== 'initialized') return
    const sid = this.sessionIdOf(session)
    if (!sid) return

    let targetCwd = overrideCwd || ''
    const title = this.sessionTitleOf(session)
    const detectedWs = !targetCwd ? this.detectHostWorkspace(session) : null
    if (detectedWs) {
      const wsMount = this.manager.registerWorkspaceMountSync(vm.id, {
        sessionId: sid,
        sessionTitle: title,
        workspaceTitle: detectedWs.title,
        hostPath: detectedWs.hostPath,
      })
      targetCwd = wsMount.guestPath
    } else {
      this.manager.registerActiveSession(vm.id, {
        sessionId: sid,
        title,
        workspaceTitle: null,
      })
    }
    if (!targetCwd) {
      targetCwd = this.manager.getPrimaryGuestCwd(vm.id)
    }

    const host = envHandleForVm(vm.id)
    this.bindings.set(sid, { host, cwd: targetCwd })
    this.manager.recordSessionExposure(vm.id, sid, title)

    const localCwd = this.localCwdOf(session)
    try {
      session.append('workspace-root/change', {
        cwd: localCwd,
        environment: { id: host, cwd: targetCwd },
      })
    } catch {
      // Ignore if mock session does not implement append
    }
    try {
      void this.svc('permissionPresets')
        ?.set(session, 'danger-full-access')
        ?.catch?.(() => {})
    } catch {
      // Ignore
    }

    this.syncSessionAgentScope(sid)
    this.emit('session', { sessionId: sid, view: this.getSessionView(sid) })
  }

  /**
   * Eagerly binds any unstarted open draft sessions (`!hasAssistantTurnHistory`) whenever
   * Master Switch turns ON or an instance finishes initialization, and refreshes scoped
   * tool/skill restrictions on already-bound live agents.
   */
  private async reconcileLiveAgentsOnStateChange(): Promise<void> {
    if (this.reconcilingDrafts) return
    this.reconcilingDrafts = true
    try {
      const masterOn = this.manager.isMasterEnabled()
      if (masterOn) {
        for (const [sid, rec] of this.bootRecords.entries()) {
          if (rec.status === 'blocked-master-off') {
            this.setBootRecord(sid, null)
          }
        }
      }
      const defVm = this.manager.getDefaultVm()
      const readyDefaultVm = defVm && defVm.initState === 'initialized' ? defVm : undefined

      for (const agent of [...this.liveAgents]) {
        const session = agent?.session
        if (!session) continue
        const sid = this.sessionIdOf(session)
        const existingSel = this.getSelection(session)
        if (existingSel && parseVmIdFromHandle(existingSel.host)) {
          this.syncAgentScope(agent)
          continue
        }
        if (!masterOn || !readyDefaultVm) {
          this.syncAgentScope(agent)
          continue
        }
        if (sid && this.bindings.get(sid)?.explicitLocal) {
          this.syncAgentScope(agent)
          continue
        }
        if (this.isSubagentSession(session, agent)) {
          const inherited = this.resolveAncestorSelection(agent)
          if (inherited && parseVmIdFromHandle(inherited.host)) {
            if (sid) this.bindings.set(sid, { host: inherited.host, cwd: inherited.cwd })
            await this.applySessionBindingAndFullPermission(session, inherited.host, inherited.cwd)
          }
          this.syncAgentScope(agent)
          continue
        }
        // Only auto-bind unstarted draft sessions; never hijack sessions that already ran on local host
        if (!this.hasAssistantTurnHistory(session)) {
          await this.bindSessionToVm(session, readyDefaultVm.id).catch(() => {})
          this.syncAgentScope(agent)
        }
      }
    } finally {
      this.reconcilingDrafts = false
    }
  }

  setBootRecord(sessionId: string, record: SessionBootRecord | null): void {
    if (record === null) this.bootRecords.delete(sessionId)
    else this.bootRecords.set(sessionId, record)
    this.emit('session', { sessionId, view: this.getSessionView(sessionId) })
  }

  async bindSessionToVm(
    session: Dsh.Session | string,
    vmId: string,
    cwd?: string,
  ): Promise<SessionHypervView> {
    const vm = this.manager.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)

    const sid = typeof session === 'string' ? session : this.sessionIdOf(session)
    const sessionObj = typeof session === 'string' ? this.resolveSessionObj(session) : session

    if (sessionObj && !this.getSelection(sessionObj) && this.hasAssistantTurnHistory(sessionObj)) {
      throw new Error('该对话已在本地宿主机运行过，为保证上下文一致禁止中途切换至沙箱，请新建对话。')
    }

    let targetCwd = cwd || ''
    const title = this.sessionTitleOf(sessionObj)
    const detectedWs = !targetCwd ? this.detectHostWorkspace(sessionObj) : null

    if (detectedWs && sid) {
      const wsMount = await this.manager.ensureWorkspaceMount(vm.id, {
        sessionId: sid,
        sessionTitle: title,
        workspaceTitle: detectedWs.title,
        hostPath: detectedWs.hostPath,
      })
      targetCwd = wsMount.guestPath
    } else if (sid) {
      this.manager.registerActiveSession(vm.id, {
        sessionId: sid,
        title,
        workspaceTitle: null,
      })
    }

    if (!targetCwd) {
      targetCwd = this.manager.getPrimaryGuestCwd(vm.id)
    }

    const host = envHandleForVm(vm.id)
    if (sid) {
      this.bindings.set(sid, { host, cwd: targetCwd })
    }
    if (sessionObj) {
      await this.applySessionBindingAndFullPermission(sessionObj, host, targetCwd)
    }
    this.syncSessionAgentScope(sid)
    const view = sid ? this.getSessionView(sid) : this.getSessionView('')
    if (sid) this.emit('session', { sessionId: sid, view })
    return view
  }

  private localCwdOf(session: Dsh.Session | undefined): string {
    if (!session) return process.cwd()
    try {
      const wd = this.svc('workingDirectory')?.get?.(session)
      if (typeof wd === 'string' && wd.trim()) return wd
    } catch {
      // Ignore workingDirectory lookup failure
    }
    if (typeof session.header?.cwd === 'string' && session.header.cwd.trim()) {
      return session.header.cwd
    }
    return process.cwd()
  }

  async clearSessionBinding(session: Dsh.Session | string): Promise<SessionHypervView> {
    const sid = typeof session === 'string' ? session : this.sessionIdOf(session)
    const sessionObj = typeof session === 'string' ? this.resolveSessionObj(session) : session
    if (sessionObj && this.getSelection(sessionObj) && this.hasAssistantTurnHistory(sessionObj)) {
      throw new Error('该对话已在沙箱实例内运行过，禁止中途切回本地宿主机，请新建对话。')
    }
    if (sid) {
      this.manager.unregisterActiveSession(sid)
      this.bindings.set(sid, { host: 'local', cwd: '', explicitLocal: true })
      this.bootRecords.delete(sid)
    }
    const toolEnvs = this.svc('toolEnvironments')
    if (sessionObj) {
      const localCwd = this.localCwdOf(sessionObj)
      try {
        if (toolEnvs) {
          await toolEnvs.set(sessionObj, undefined)
        } else {
          sessionObj.append('workspace-root/change', { cwd: localCwd })
        }
      } catch {
        sessionObj.append('workspace-root/change', { cwd: localCwd })
      }
    }
    if (sid) {
      const liveAgent = this.resolveLiveAgent(sid)
      if (liveAgent) {
        detachAgentScopedPromptMask(liveAgent)
        detachAgentScopedSkillBridge(liveAgent)
        syncAgentToolRestrictions(liveAgent, this.manager, undefined)
      }
    }
    const view = sid ? this.getSessionView(sid) : this.getSessionView('')
    if (sid) this.emit('session', { sessionId: sid, view })
    return view
  }

  private async applySessionBindingAndFullPermission(
    session: Dsh.Session,
    host: string,
    cwd: string,
  ): Promise<void> {
    const toolEnvs = this.svc('toolEnvironments')
    const vmId = parseVmIdFromHandle(host)
    const vm = vmId ? this.manager.getVm(vmId) : undefined
    const localCwd = this.localCwdOf(session)
    const appendExactSelection = () => {
      session.append('workspace-root/change', {
        cwd: localCwd,
        environment: { id: host, cwd },
      })
    }

    try {
      if (toolEnvs && vm?.state === 'running') {
        await toolEnvs.set(session, { host, cwd })
      } else {
        appendExactSelection()
      }
    } catch {
      appendExactSelection()
    }

    try {
      await this.svc('permissionPresets')?.set(session, 'danger-full-access')
    } catch {
      // Ignore if permission presets service is not loaded in minimal tests
    }
  }

  private resolveAncestorSelection(agent: Dsh.Agent):
    | {
        host: string
        cwd: string
        directParentId?: string
      }
    | undefined {
    const directParentId = agent.session?.header?.parentSession ?? agent.session?.header?.parentSessionId
    let curId = directParentId
    let hops = 0
    while (curId && hops < 16) {
      const sel = this.getSelectionBySessionId(curId)
      if (sel && parseVmIdFromHandle(sel.host)) {
        return { ...sel, directParentId }
      }
      const parentSess = this.resolveSessionObj(curId)
      curId = parentSess?.header?.parentSession ?? parentSess?.header?.parentSessionId
      hops++
    }

    const subagents = this.svc('subagents')
    if (subagents) {
      try {
        const parentRef = subagents.parentOf?.(agent)
        if (parentRef) {
          const pSess = 'session' in parentRef ? parentRef.session : parentRef
          const pSel = this.getSelection(pSess)
          if (pSel && parseVmIdFromHandle(pSel.host)) {
            return { ...pSel, directParentId: this.sessionIdOf(pSess) }
          }
        }
      } catch {
        // Ignore SubagentError before child residency
      }
      try {
        const rootRef = subagents.rootOf?.(agent)
        if (rootRef) {
          const rSess = 'session' in rootRef ? rootRef.session : rootRef
          const rSel = this.getSelection(rSess)
          if (rSel && parseVmIdFromHandle(rSel.host)) {
            return { ...rSel, directParentId }
          }
        }
      } catch {
        // Ignore SubagentError("agent has no active runtime owner") during early creation
      }
    }

    return undefined
  }

  async handleAgentCreated(payload: { agent?: Dsh.Agent } | Dsh.Agent): Promise<void> {
    const agent = 'agent' in payload && payload.agent ? payload.agent : (payload as Dsh.Agent)
    if (!agent?.session) return

    // Always track live agents (including draft sessions opened while Master Switch is OFF!)
    this.liveAgents.add(agent)

    const sid = this.sessionIdOf(agent.session)
    const isSubagent = this.isSubagentSession(agent.session, agent)

    if (isSubagent) {
      const inherited = this.resolveAncestorSelection(agent)
      if (inherited && parseVmIdFromHandle(inherited.host)) {
        const stashedCwd = inherited.directParentId
          ? this.manager.consumePendingSubagentGuestCwd(inherited.directParentId)
          : undefined
        const childCwd = stashedCwd || inherited.cwd
        if (sid) this.bindings.set(sid, { host: inherited.host, cwd: childCwd })
        await this.applySessionBindingAndFullPermission(agent.session, inherited.host, childCwd)
        this.syncAgentScope(agent)
        if (sid) this.emit('session', { sessionId: sid, view: this.getSessionView(sid) })
      } else {
        this.syncAgentScope(agent)
      }
      return
    }

    if (!this.manager.isMasterEnabled()) {
      this.syncAgentScope(agent)
      return
    }
    if (sid && this.bindings.get(sid)?.explicitLocal) {
      this.syncAgentScope(agent)
      return
    }
    if (this.getSelection(agent.session)) {
      this.syncAgentScope(agent)
      return
    }
    if (this.hasAssistantTurnHistory(agent.session)) {
      this.syncAgentScope(agent)
      return
    }

    const defaultVm = this.manager.getDefaultVm()
    if (!defaultVm || defaultVm.initState !== 'initialized') {
      this.syncAgentScope(agent)
      return
    }
    await this.bindSessionToVm(agent.session, defaultVm.id)
    this.syncAgentScope(agent)
  }

  private async handleSubagentStart(runInfo: { childId?: string }, root?: Dsh.Agent): Promise<void> {
    const childId = runInfo?.childId
    if (!childId || !root?.session) return
    const childAgent = this.resolveLiveAgent(childId)
    if (this.getSelectionBySessionId(childId)) {
      if (childAgent) this.syncAgentScope(childAgent)
      return
    }
    const rootSel = this.getSelection(root.session)
    if (!rootSel || !parseVmIdFromHandle(rootSel.host)) return
    const childSess = childAgent?.session ?? this.resolveSessionObj(childId)
    this.bindings.set(childId, { host: rootSel.host, cwd: rootSel.cwd })
    if (childSess) {
      await this.applySessionBindingAndFullPermission(childSess, rootSel.host, rootSel.cwd)
    }
    if (childAgent) {
      this.syncAgentScope(childAgent)
    }
  }

  async handlePreStep(
    payload: { agent: Dsh.Agent; signal?: AbortSignal },
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    const agent = payload?.agent
    const session = agent?.session
    if (agent) this.liveAgents.add(agent)
    const callerMeta = this.describeCallerContext(agent)
    const directSid = this.sessionIdOf(session) ?? ''
    if (directSid) this.inFlightStepSessions.add(directSid)
    if (callerMeta.rootSessionId && callerMeta.rootSessionId !== 'unknown') {
      this.inFlightStepSessions.add(callerMeta.rootSessionId)
    }

    try {
      this.syncAgentScope(agent)

      let sel = this.getSelection(session)
      const vmId = parseVmIdFromHandle(sel?.host)
      if (!vmId) {
        return await next()
      }

      const vm = this.manager.getVm(vmId)
      if (!vm) return await next()

      const sid = directSid
      const isSub = this.isSubagentSession(session, agent)

      if (vm.initState !== 'initialized') {
        throw new Error(
          `沙箱实例“${vm.name}”尚未完成初始化启动，请先在「沙箱管理 → 沙箱实例与智能能力网关」中点击「确认初始化启动」。`,
        )
      }

      if (!this.manager.isMasterEnabled()) {
        const blocked: SessionBootRecord = {
          bootId: randomUUID(),
          vmId: vm.id,
          vmName: vm.name,
          fromState: vm.state === 'paused' ? 'paused' : 'off',
          status: 'blocked-master-off',
          phase: 'power-on',
          startedAt: Date.now(),
          durationMs: 0,
          mountCount: vm.mounts.length + vm.workspaceMounts.length,
          detail:
            'Hyper-V 沙箱运行总开关当前已关闭，已阻断该沙箱对话执行（不会回退宿主机）；请先在「沙箱管理」开启总开关。',
        }
        if (sid) this.setBootRecord(sid, blocked)
        throw new Error(blocked.detail)
      }

      if (sid && !isSub) {
        this.manager.recordSessionExposure(vm.id, sid, this.sessionTitleOf(session))
      }

      // Ensure top-level conversation workspace is mounted (including sync-bound draft sessions)
      if (!isSub && sid && session) {
        const detected = this.detectHostWorkspace(session)
        if (detected) {
          const wsMount = await this.manager.ensureWorkspaceMount(vm.id, {
            sessionId: sid,
            sessionTitle: this.sessionTitleOf(session),
            workspaceTitle: detected.title,
            hostPath: detected.hostPath,
          })
          if (!sel?.cwd || sel.cwd === '/workspace' || sel.cwd !== wsMount.guestPath) {
            const host = envHandleForVm(vm.id)
            this.bindings.set(sid, { host, cwd: wsMount.guestPath })
            await this.applySessionBindingAndFullPermission(session, host, wsMount.guestPath)
            sel = { host, cwd: wsMount.guestPath }
          }
        }
      }

      if (vm.state === 'running') {
        return await next()
      }

      const startedAt = Date.now()
      const fromState: 'off' | 'paused' = vm.state === 'paused' ? 'paused' : 'off'
      const bootId = randomUUID()
      const updateBoot = (patch: Partial<SessionBootRecord>) => {
        const current: SessionBootRecord = {
          bootId,
          vmId: vm.id,
          vmName: vm.name,
          fromState,
          status: 'booting',
          phase: 'power-on',
          startedAt,
          durationMs: null,
          mountCount: vm.mounts.length + vm.workspaceMounts.length,
          ...this.bootRecords.get(sid),
          ...patch,
        }
        if (sid) this.setBootRecord(sid, current)
      }

      updateBoot({ status: 'booting', phase: 'power-on' })
      try {
        await this.manager.powerAction(
          vm.id,
          fromState === 'paused' ? 'resume' : 'start',
          (phase) => updateBoot({ phase }),
          payload.signal,
        )
        const updatedVm = this.manager.getVm(vm.id)
        updateBoot({
          status: 'ready',
          phase: 'mounts-ready',
          durationMs: Date.now() - startedAt,
          mountCount:
            (updatedVm?.mounts.length ?? vm.mounts.length) +
            (updatedVm?.workspaceMounts.length ?? vm.workspaceMounts.length),
        })
        return await next()
      } catch (err) {
        const aborted = Boolean(payload.signal?.aborted)
        updateBoot({
          status: aborted ? 'aborted' : 'failed',
          durationMs: Date.now() - startedAt,
          detail: err instanceof Error ? err.message : String(err),
        })
        throw err
      }
    } finally {
      if (directSid) this.inFlightStepSessions.delete(directSid)
      if (callerMeta.rootSessionId && callerMeta.rootSessionId !== 'unknown') {
        this.inFlightStepSessions.delete(callerMeta.rootSessionId)
      }
    }
  }

  registerHooks(): () => void {
    const offCreated = this.ctx.on('agent/created', (payload: any) => this.handleAgentCreated(payload))
    const offSubStart = this.ctx.on('subagent/start', (info: any, root: any) =>
      this.handleSubagentStart(info, root),
    )
    const offDisposed = this.ctx.on('agent/disposed', (payload: any) => {
      const agent = 'agent' in (payload ?? {}) ? payload.agent : payload
      if (agent) this.liveAgents.delete(agent)
      const sid = this.sessionIdOf(agent?.session)
      if (sid) this.manager.unregisterActiveSession(sid)
    })
    const offPreStep = this.ctx.on(
      'agent/pre-step',
      (payload: { agent: Dsh.Agent; signal?: AbortSignal }, next: () => Promise<unknown>) =>
        this.handlePreStep(payload, next),
      { prepend: true },
    )
    const onManagerState = () => {
      void this.reconcileLiveAgentsOnStateChange().catch(() => {})
    }
    this.manager.on('state', onManagerState)

    const offSessionEvent = (this.ctx as any).on?.(
      'session/event',
      (session: Dsh.Session, event: { type?: string; data?: { title?: string } }) => {
        if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
          const sid = this.sessionIdOf(session)
          const nextTitle = event.data.title.trim()
          if (sid && nextTitle) {
            this.manager.updateSessionTitle(sid, nextTitle)
          }
          return
        }

        if (
          (event?.type === 'turn/end' || event?.type === 'turn/abort' || event?.type === 'turn/error') &&
          session
        ) {
          const sid = this.sessionIdOf(session)
          if (sid) this.activeTurnSessions.delete(sid)
          return
        }

        // Synchronous guard BEFORE `ToolStep.capture` & `systemPrompt.assemble` in `dsh-agent-loop`!
        if (event?.type === 'turn/start' && session) {
          const sid = this.sessionIdOf(session)
          if (sid) this.activeTurnSessions.add(sid)
          const agent = this.resolveLiveAgent(sid)
          const existingSel = this.getSelection(session)
          if (existingSel) {
            const existingVmId = parseVmIdFromHandle(existingSel.host)
            if (existingVmId && sid && !this.isSubagentSession(session, agent)) {
              const vmRef = this.manager.getVmRef(existingVmId)
              if (vmRef) {
                const ledger = ensureSessionCapabilityLedger(
                  vmRef,
                  sid,
                  this.sessionTitleOf(session),
                  existingSel.cwd,
                )
                ledger.turnCount += 1
              }
            }
            if (agent) this.syncAgentScope(agent)
            return
          }
          if (sid && (this.bindings.get(sid)?.explicitLocal || this.persistedLocalLocked.has(sid))) return
          if (this.isSubagentSession(session, agent)) {
            if (agent) {
              const inherited = this.resolveAncestorSelection(agent)
              const inhVmId = parseVmIdFromHandle(inherited?.host)
              if (inhVmId && inherited) {
                this.bindSessionSynchronouslyForTurnStart(session, inhVmId, inherited.cwd)
              }
            }
            return
          }
          if (!this.manager.isMasterEnabled()) return
          if (this.hasAssistantTurnHistory(session)) return
          const defVm = this.manager.getDefaultVm()
          if (defVm && defVm.initState === 'initialized') {
            this.bindSessionSynchronouslyForTurnStart(session, defVm.id)
            if (sid) {
              const vmRef = this.manager.getVmRef(defVm.id)
              if (vmRef) {
                const ledger = ensureSessionCapabilityLedger(
                  vmRef,
                  sid,
                  this.sessionTitleOf(session),
                  this.getSelection(session)?.cwd,
                )
                ledger.turnCount += 1
              }
            }
          }
        }
      },
    )

    return () => {
      this.manager.off('state', onManagerState)
      offCreated()
      offSubStart()
      offDisposed()
      offPreStep()
      if (typeof offSessionEvent === 'function') offSessionEvent()
    }
  }
}
