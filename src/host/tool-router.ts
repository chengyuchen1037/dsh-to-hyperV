import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { HOST_ONLY_INTERNAL_SKILLS, SANDBOX_ROUTER_TOOL_NAME } from '../shared/constants.ts'
import { matchBlockedIpRule, parseVmIdFromHandle } from '../shared/paths.ts'
import type { NetworkBlockRule } from '../shared/types.ts'
import type { HypervManager } from './backend.ts'
import {
  appendSessionInjectionEvent,
  buildSandboxRouterToolDefinition,
  expandSessionCapabilitySurface,
} from './capability-gateway.ts'
import type { HypervLifecycleController } from './lifecycle-hooks.ts'
import { invalidateAgentSkillBridge } from './skill-bridge.ts'

const ORCHESTRATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'send_message',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'workflow',
  'todo_write',
  'ask_user_question',
  'get_goal',
  'create_goal',
  'update_goal',
  'exit_plan_mode',
])

const SUBAGENT_SPAWN_TOOLS = new Set(['subagent', 'subagent_fork'])
const WINDOWS_SHELL_TOOLS = new Set(['pwsh', 'persistent_pwsh', 'powershell'])
const POSIX_SHELL_TOOLS = new Set(['bash', 'persistent_bash'])
const WEB_TOOLS = new Set(['web_search', 'web_fetch'])

/**
 * Official DSH host-side tools (`independent` or host-only) that inspect/mutate
 * the Windows host process, `$DSH_HOME`, other host sessions, host cron schedules,
 * or host terminals/worktrees — strictly denied in isolated Hyper-V sessions.
 * Note: Never include reserved PTC entry `run_code` here (`dsh-tools` forbids naming
 * `run_code` in `restrict()` and automatically restricts tools called inside `run_code`).
 */
export const SANDBOX_DENIED_HOST_TOOLS = new Set([
  ...WINDOWS_SHELL_TOOLS,
  'cordis_inspect',
  'plugin_manager',
  'plugin_market',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'session_send_message',
  'enter_worktree',
  'exit_worktree',
  'user_terminal_list',
  'user_terminal_read',
  'terminal_create',
  'terminal_write',
  'terminal_read',
  'terminal_list',
  'terminal_kill',
  'load_workspace_dependencies',
  'present',
  'document_render',
  'document_convert',
  'document_recalculate',
])

export interface ToolFilterContext {
  selectedHost?: string | null
  sessionId?: string | null
  platform?: NodeJS.Platform
}

function wrapSubagentToolForGuestCwd(tool: Dsh.ToolDefinition, manager: HypervManager): Dsh.ToolDefinition {
  if (typeof tool.execute !== 'function') {
    return tool.environment ? tool : { ...tool, environment: 'independent' }
  }
  const origExecute = tool.execute.bind(tool)
  return {
    ...tool,
    environment: tool.environment ?? 'independent',
    async execute(args: any, exec: any) {
      if (args && typeof args === 'object' && typeof args.cwd === 'string') {
        const trimmed = args.cwd.trim()
        if (trimmed.startsWith('/')) {
          const parentSid = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
          if (parentSid) {
            manager.stashPendingSubagentGuestCwd(parentSid, trimmed)
          }
          const { cwd: _droppedGuestCwd, ...restArgs } = args
          return origExecute(restArgs, exec)
        }
      }
      return origExecute(args, exec)
    },
  }
}

export function filterAndAdaptTools(
  tools: readonly Dsh.ToolDefinition[],
  manager: HypervManager,
  context: ToolFilterContext,
): Dsh.ToolDefinition[] {
  const vmId = parseVmIdFromHandle(context.selectedHost)
  const platform = context.platform ?? process.platform

  if (!vmId) {
    if (platform === 'win32') {
      return tools.filter((t) => !POSIX_SHELL_TOOLS.has(t.name) && t.name !== SANDBOX_ROUTER_TOOL_NAME)
    }
    return tools.filter((t) => t.name !== SANDBOX_ROUTER_TOOL_NAME)
  }

  const vm = manager.getVmRef(vmId) ?? manager.getVm(vmId)
  const snapshot = manager.getSnapshot()
  const surface = vm && context.sessionId ? expandSessionCapabilitySurface(vm, context.sessionId) : undefined

  const instanceMcps = vm?.capabilities?.mcps ?? []
  const unmappedMcpNames = surface
    ? surface.unexposedMcpServers
    : new Set(instanceMcps.filter((m) => !m.mapped).map((m) => m.name.toLowerCase()))
  const unexposedPluginTools = surface?.unexposedPluginToolNames ?? new Set<string>()
  const hostBridgeMcps = new Set([
    ...snapshot.mcps
      .filter((m) => m.enabled && m.placement === 'host-bridge')
      .map((m) => m.name.toLowerCase()),
    ...instanceMcps
      .filter((m) => m.mapped && (m.placement === 'host-bridge' || m.source === 'host-bridge'))
      .map((m) => m.name.toLowerCase()),
    ...(vm?.gateway?.mcps ?? []).filter((m) => m.status === 'ready').map((m) => m.name.toLowerCase()),
  ])

  const out: Dsh.ToolDefinition[] = []
  for (const tool of tools) {
    if (SANDBOX_DENIED_HOST_TOOLS.has(tool.name)) continue
    if (vm?.networkMode === 'offline' && WEB_TOOLS.has(tool.name)) continue
    if (unexposedPluginTools.has(tool.name)) continue
    if (surface && tool.name === 'skill' && surface.activeSkillNames.size === 0) continue

    if (tool.name === SANDBOX_ROUTER_TOOL_NAME) {
      out.push(tool)
      continue
    }

    if (SUBAGENT_SPAWN_TOOLS.has(tool.name)) {
      out.push(wrapSubagentToolForGuestCwd(tool, manager))
      continue
    }

    if (ORCHESTRATION_TOOLS.has(tool.name) || tool.name.startsWith('team_task_')) {
      out.push(tool.environment ? tool : { ...tool, environment: 'independent' })
      continue
    }

    if (tool.name.startsWith('mcp__')) {
      const lower = tool.name.toLowerCase()
      const blockedByUnmap = [...unmappedMcpNames].some((srv) => lower.startsWith(`mcp__${srv}__`))
      if (blockedByUnmap) continue

      const isHostBridge = [...hostBridgeMcps].some((srv) => lower.startsWith(`mcp__${srv}__`))
      if (isHostBridge) {
        out.push({ ...tool, environment: 'independent' })
        continue
      }
    }

    out.push(tool)
  }
  return out
}

function extractRawCommandText(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return toolName
  const rec = args as Record<string, unknown>
  if (typeof rec.command === 'string') return rec.command
  if (typeof rec.cmd === 'string') return rec.cmd
  if (typeof rec.script === 'string') return rec.script
  if (typeof rec.url === 'string') return `${toolName} ${rec.url}`
  if (toolName === 'skill' && typeof rec.name === 'string') return `skill ${rec.name}`
  try {
    return `${toolName} ${JSON.stringify(rec)}`
  } catch {
    return toolName
  }
}

/**
 * Applies official scoped `agent.ctx.tools.restrict({ deny })` rules so Hyper-V Linux sessions
 * never expose host-escape tools, Windows `pwsh`, offline web tools, or unmapped MCP tools.
 */
function safeGetToolsService(agent: Dsh.Agent | undefined): any {
  const ctxLike = (agent as any)?.ctx
  if (!ctxLike) return undefined
  if (typeof ctxLike.get === 'function') {
    try {
      return ctxLike.get('tools')
    } catch {
      return undefined
    }
  }
  try {
    return ctxLike.tools
  } catch {
    return undefined
  }
}

export function syncAgentToolRestrictions(
  agent: Dsh.Agent | undefined,
  manager: HypervManager,
  selectedHost: string | undefined | null,
  rootSessionId?: string,
): void {
  const toolsSvc = safeGetToolsService(agent)
  if (!toolsSvc || typeof toolsSvc.restrict !== 'function') return

  const vmId = parseVmIdFromHandle(selectedHost)
  const vm = vmId ? (manager.getVmRef(vmId) ?? manager.getVm(vmId)) : undefined
  const sid = rootSessionId || agent?.session?.id || agent?.session?.header?.id || ''
  const surface = vm && sid ? expandSessionCapabilitySurface(vm, sid) : undefined

  const unmapped = surface
    ? [...surface.unexposedMcpServers].sort()
    : (vm?.capabilities?.mcps ?? [])
        .filter((m) => !m.mapped)
        .map((m) => m.name.toLowerCase())
        .sort()
  const activeSig = surface ? [...surface.activeCanonicalIds].sort().join(',') : 'legacy'
  const desiredKey = vmId
    ? `hv:${vmId}:${vm?.networkMode ?? 'online'}:${unmapped.join(',')}:${activeSig}`
    : `local:${process.platform}`
  if ((agent as any).__hypervToolRestrictKey === desiredKey) return

  if (typeof (agent as any).__hypervToolRestrictOff === 'function') {
    try {
      ;(agent as any).__hypervToolRestrictOff()
    } catch {
      // Ignore prior disposer error
    }
    delete (agent as any).__hypervToolRestrictOff
    delete (agent as any).__hypervToolRestrictKey
  }

  let denyList: string[] = []
  if (vmId) {
    denyList = [...SANDBOX_DENIED_HOST_TOOLS]
    if (vm?.networkMode === 'offline') {
      denyList.push('web_search', 'web_fetch')
    }
    if (surface) {
      for (const pTool of surface.unexposedPluginToolNames) {
        denyList.push(pTool)
      }
      if (surface.activeSkillNames.size === 0 && vm && vm.gateway.skills.length > 0) {
        denyList.push('skill')
      }
    }
    if (unmapped.length > 0 && typeof toolsSvc.getAll === 'function') {
      try {
        for (const t of toolsSvc.getAll((agent as any).ctx)) {
          const lower = String(t?.name ?? '').toLowerCase()
          if (lower.startsWith('mcp__') && unmapped.some((srv) => lower.startsWith(`mcp__${srv}__`))) {
            denyList.push(t.name)
          }
        }
      } catch {
        // Ignore tool enumeration failure
      }
    }
    for (const srv of unmapped) {
      denyList.push(`mcp__${srv}__load_tools`)
    }
    // Dynamic complement safety: NEVER pass `run_code` or `sandbox_router` to `tools.restrict` on sandbox sessions!
    let restrictable: Set<string> | null = null
    if (typeof toolsSvc.getAll === 'function') {
      try {
        const allKnown = toolsSvc.getAll()
        if (Array.isArray(allKnown) && allKnown.length > 0) {
          restrictable = new Set(allKnown.map((t: any) => String(t?.name ?? '')))
        }
      } catch {
        restrictable = null
      }
    }
    denyList = [...new Set(denyList)].filter(
      (n) => n !== 'run_code' && n !== SANDBOX_ROUTER_TOOL_NAME && (!restrictable || restrictable.has(n)),
    )
  } else {
    denyList =
      process.platform === 'win32'
        ? [...POSIX_SHELL_TOOLS, SANDBOX_ROUTER_TOOL_NAME]
        : [SANDBOX_ROUTER_TOOL_NAME]
    if (typeof toolsSvc.getAll === 'function') {
      try {
        const allKnown = toolsSvc.getAll()
        if (Array.isArray(allKnown) && allKnown.length > 0) {
          const knownSet = new Set(allKnown.map((t: any) => String(t?.name ?? '')))
          denyList = denyList.filter((n) => knownSet.has(n))
        }
      } catch {
        // Keep raw denyList for lightweight test mocks
      }
    }
  }

  if (denyList.length === 0) return

  try {
    const off = toolsSvc.restrict({ deny: denyList })
    ;(agent as any).__hypervToolRestrictOff = off
    ;(agent as any).__hypervToolRestrictKey = desiredKey
  } catch {
    // Ignore if unscoped test double
  }
}

export async function inspectWebFetchTargetAgainstBlocklist(
  rawUrl: string,
  rules: readonly NetworkBlockRule[],
  resolveDns: (host: string) => Promise<Array<{ address: string }>> = (host) =>
    lookup(host, { all: true, verbatim: true }),
): Promise<{ blocked: true; ip: string; ruleName: string; ruleCidr: string } | { blocked: false }> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { blocked: false }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      blocked: true,
      ip: parsed.protocol,
      ruleName: '非 HTTP(S) 协议阻断',
      ruleCidr: parsed.protocol,
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').trim()
  if (!host) return { blocked: false }

  if (isIP(host) !== 0) {
    const directHit = matchBlockedIpRule(host, rules)
    if (directHit) {
      return { blocked: true, ip: host, ruleName: directHit.name, ruleCidr: directHit.cidr }
    }
    return { blocked: false }
  }

  if (host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.localhost')) {
    const loHit = matchBlockedIpRule('127.0.0.1', rules)
    if (loHit) {
      return { blocked: true, ip: '127.0.0.1', ruleName: loHit.name, ruleCidr: loHit.cidr }
    }
  }

  try {
    const records = await Promise.race([
      resolveDns(host),
      new Promise<Array<{ address: string }>>((_, rej) =>
        setTimeout(() => rej(new Error('DNS lookup timeout')), 3000),
      ),
    ])
    for (const rec of records) {
      const hit = matchBlockedIpRule(rec.address, rules)
      if (hit) {
        return { blocked: true, ip: rec.address, ruleName: hit.name, ruleCidr: hit.cidr }
      }
    }
  } catch {
    // Let downstream fetch handle unresolvable domains normally
  }

  return { blocked: false }
}

/**
 * Installs multi-layer tool execution guard across `tools/pre-execute` (async DNS+CIDR check
 * for host-side `web_fetch`) and `tools.guard` (synchronous monotonic denial):
 * 1. Blocks host-escape / host-only tools on Hyper-V sessions;
 * 2. Enforces `offline` network isolation and `online` DNS+CIDR subnet blocklist on `web_fetch`
 *    so the model can NEVER bypass `vsock:5005` via `web_fetch` to hit LAN routers or `127.0.0.1`;
 * 3. Records active tool execution context + capability exposure per VM for `拦截审计`.
 */
export function installToolGuard(
  ctx: Dsh.Context,
  manager: HypervManager,
  lifecycle: HypervLifecycleController,
): () => void {
  const asyncDenials = new WeakMap<object, { allow: false; reason: string }>()

  const evaluateSync = (exec: {
    name?: string
    arguments?: unknown
    args?: unknown
    input?: unknown
    agent?: Dsh.Agent
  }): { allow: false; reason: string } | undefined => {
    if (exec && typeof exec === 'object') {
      const preDenied = asyncDenials.get(exec)
      if (preDenied) return preDenied
    }

    const sel = lifecycle.getSelection(exec?.agent?.session)
    const vmId = parseVmIdFromHandle(sel?.host)
    const toolName = String(exec?.name ?? '')
    if (!vmId) return undefined

    if (SANDBOX_DENIED_HOST_TOOLS.has(toolName)) {
      return {
        allow: false,
        reason: `Tool "${toolName}" is a host-only tool and is disabled inside isolated Hyper-V sandbox "${vmId}".`,
      }
    }

    const vm = manager.getVmRef(vmId) ?? manager.getVm(vmId)
    const rawArgs = exec?.arguments ?? exec?.args ?? exec?.input
    const meta = lifecycle.describeCallerContext(exec?.agent)
    const rawCommand = extractRawCommandText(toolName, rawArgs)
    const surface = vm
      ? expandSessionCapabilitySurface(vm, meta.rootSessionId, meta.conversationTitle, sel?.cwd)
      : undefined

    if (vm?.networkMode === 'offline' && WEB_TOOLS.has(toolName)) {
      manager.telemetry.recordInterception({
        vmId,
        ts: Date.now(),
        event: `禁止联网实例调用 ${toolName} 被阻断`,
        target: rawCommand,
        sessionId: meta.rootSessionId,
        conversationTitle: meta.conversationTitle,
        workspaceGuestPath: sel?.cwd || '/workspace',
        agentLabel: meta.agentLabel,
        agentRole: meta.agentRole,
        toolName,
        ruleName: '实例禁止联网策略',
        ruleCidr: '全网段阻断 (0.0.0.0/0)',
        layer: '宿主 Web 工具离线门禁',
        rawCommand,
        processChain: `dsh-host → ${toolName}`,
      })
      return {
        allow: false,
        reason: `Sandbox instance "${vm.name}" has network access disabled; "${toolName}" is not permitted.`,
      }
    }

    // Synchronous literal-IP check for `web_fetch` (covers unit tests & direct IP URLs even without async pre-execute)
    if (toolName === 'web_fetch' && rawArgs && typeof rawArgs === 'object') {
      const urlStr = String((rawArgs as any).url ?? '').trim()
      if (urlStr) {
        try {
          const u = new URL(urlStr)
          const h = u.hostname.replace(/^\[|\]$/g, '')
          const candidateIp = h.toLowerCase() === 'localhost' ? '127.0.0.1' : isIP(h) !== 0 ? h : ''
          if (candidateIp) {
            const snap = manager.getSnapshot()
            const hit = matchBlockedIpRule(candidateIp, snap.network.blocklist)
            if (hit) {
              manager.telemetry.recordInterception({
                vmId,
                ts: Date.now(),
                event: `访问屏蔽网段地址被阻断 (${hit.name})`,
                target: `HTTP ${urlStr} (${candidateIp})`,
                sessionId: meta.rootSessionId,
                conversationTitle: meta.conversationTitle,
                workspaceGuestPath: sel?.cwd || '/workspace',
                agentLabel: meta.agentLabel,
                agentRole: meta.agentRole,
                toolName: 'web_fetch',
                ruleName: hit.name,
                ruleCidr: hit.cidr,
                layer: '宿主 web_fetch 受控出网门禁',
                rawCommand,
                processChain: 'dsh-host → web_fetch',
              })
              return {
                allow: false,
                reason: `Outbound access to ${candidateIp} (${urlStr}) is blocked by sandbox network policy "${hit.name}" (${hit.cidr}).`,
              }
            }
          }
        } catch {
          // Malformed URL handled by web_fetch schema validator
        }
      }
    }

    if (toolName === 'skill' && rawArgs && typeof rawArgs === 'object') {
      const reqSkill = String((rawArgs as any).name ?? (rawArgs as any).skill ?? '').trim()
      if (vm && vm.gateway.skills.length > 0 && surface) {
        const existsInVm = vm.gateway.skills.some((s) => s.name === reqSkill)
        if (!existsInVm) {
          return {
            allow: false,
            reason: `Skill "${reqSkill}" is not present in sandbox instance "${vm.name}" standalone capability snapshot.`,
          }
        }
        if (!surface.activeSkillNames.has(reqSkill)) {
          return {
            allow: false,
            reason: `Skill "${reqSkill}" is currently hidden in this session's router profile; call sandbox_router({ action: "add", items: ["skill:${reqSkill}"] }) first to unlock it.`,
          }
        }
      } else {
        const cap = vm?.capabilities?.skills?.find((s) => s.name === reqSkill)
        const allowed = cap ? cap.mapped : !HOST_ONLY_INTERNAL_SKILLS.has(reqSkill)
        if (!allowed) {
          return {
            allow: false,
            reason: `Skill "${reqSkill}" is unmapped on Hyper-V sandbox instance "${vm?.name}".`,
          }
        }
      }
      if (reqSkill) {
        manager.recordSingleCapabilityExposure(
          vmId,
          'skills',
          reqSkill,
          meta.rootSessionId,
          meta.conversationTitle,
        )
      }
    }

    if (toolName.startsWith('mcp__')) {
      const parts = toolName.split('__')
      const srvName = parts[1] || ''
      if (surface && srvName && surface.unexposedMcpServers.has(srvName.toLowerCase())) {
        return {
          allow: false,
          reason: `MCP server "${srvName}" is currently hidden in this session's router profile; call sandbox_router({ action: "add", items: ["mcp:${srvName}"] }) first to mount it.`,
        }
      }
      if (srvName) {
        if (surface) {
          appendSessionInjectionEvent(surface.ledger, {
            kind: 'tool_invoked',
            targetId: `mcp:${srvName}`,
            summary: `调用独立 MCP 工具：${toolName}`,
            detail: rawCommand.slice(0, 200),
            agentLabel: meta.agentLabel,
          })
          manager.persistGatewayQuietly()
        }
        manager.recordSingleCapabilityExposure(
          vmId,
          'mcps',
          srvName,
          meta.rootSessionId,
          meta.conversationTitle,
        )
      }
    }

    if (surface && surface.unexposedPluginToolNames.has(toolName)) {
      return {
        allow: false,
        reason: `Plugin tool "${toolName}" is currently hidden in this session's router profile; call sandbox_router({ action: "list_catalog", include_items: true }) and add its plugin first.`,
      }
    }

    // Translate `/workspace/...` guest `cwd` on `subagent` / `subagent_fork` calls before host validation
    if (SUBAGENT_SPAWN_TOOLS.has(toolName) && rawArgs && typeof rawArgs === 'object') {
      const cwdVal = (rawArgs as any).cwd
      if (typeof cwdVal === 'string' && cwdVal.trim().startsWith('/')) {
        const parentSid = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
        if (parentSid) {
          manager.stashPendingSubagentGuestCwd(parentSid, cwdVal.trim())
        }
        delete (rawArgs as any).cwd
      }
    }

    manager.recordToolExecutionContext(vmId, {
      sessionId: meta.rootSessionId,
      conversationTitle: meta.conversationTitle,
      workspaceGuestPath: sel?.cwd || manager.getPrimaryGuestCwd(vmId),
      agentLabel: meta.agentLabel,
      agentRole: meta.agentRole,
      toolName,
      rawCommand,
    })
    manager.recordSessionExposure(vmId, meta.rootSessionId, meta.conversationTitle)

    // In sandbox loopback mode, enforce network blocklist on shell commands directly
    if (manager.isSandboxMode() && POSIX_SHELL_TOOLS.has(toolName)) {
      const snap = manager.getSnapshot()
      const ipv4Matches = rawCommand.match(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g) ?? []
      for (const token of ipv4Matches) {
        const [ipOnly, portPart] = token.split(':')
        if (vm?.networkMode === 'offline') {
          manager.telemetry.recordInterception({
            vmId,
            ts: Date.now(),
            event: '禁止联网实例尝试外联被阻断',
            target: `TCP ${ipOnly}:${portPart || '80'}`,
            sessionId: meta.rootSessionId,
            conversationTitle: meta.conversationTitle,
            workspaceGuestPath: sel?.cwd || '/workspace',
            agentLabel: meta.agentLabel,
            agentRole: meta.agentRole,
            toolName,
            ruleName: '实例禁止联网策略',
            ruleCidr: '全网段阻断 (0.0.0.0/0)',
            layer: '沙箱离线策略门禁',
            rawCommand,
            processChain: `daemon.js → ${toolName}`,
          })
          return {
            allow: false,
            reason: `Sandbox instance "${vm.name}" has network access disabled.`,
          }
        }
        const hitRule = matchBlockedIpRule(ipOnly, snap.network.blocklist)
        if (hitRule) {
          manager.telemetry.recordInterception({
            vmId,
            ts: Date.now(),
            event: `访问屏蔽网段地址被阻断 (${hitRule.name})`,
            target: `TCP ${ipOnly}:${portPart || '80'}`,
            sessionId: meta.rootSessionId,
            conversationTitle: meta.conversationTitle,
            workspaceGuestPath: sel?.cwd || '/workspace',
            agentLabel: meta.agentLabel,
            agentRole: meta.agentRole,
            toolName,
            ruleName: hitRule.name,
            ruleCidr: hitRule.cidr,
            layer: 'vsock:5005 宿主受控出网网关',
            rawCommand,
            processChain: `daemon.js → ${toolName}`,
          })
          return {
            allow: false,
            reason: `Outbound connection to ${ipOnly} is blocked by sandbox subnet rule "${hitRule.name}" (${hitRule.cidr}).`,
          }
        }
      }
    }

    return undefined
  }

  const disposers: Array<() => void> = []

  // Register the always-on `sandbox_router` meta-tool globally; automatically hidden on local sessions
  if (typeof (ctx.tools as any)?.register === 'function') {
    try {
      const offRouterTool = (ctx.tools as any).register(
        buildSandboxRouterToolDefinition({
          resolveCallerVmAndRootSession(agent) {
            const sel = lifecycle.getSelection(agent?.session)
            const vmId = parseVmIdFromHandle(sel?.host)
            const vm = vmId ? manager.getVmRef(vmId) : undefined
            if (!vm) return null
            const caller = lifecycle.describeCallerContext(agent)
            return {
              vm,
              rootSessionId: caller.rootSessionId,
              conversationTitle: caller.conversationTitle,
              agentLabel: caller.agentLabel,
            }
          },
          onSurfaceChanged(agent, rootSessionId) {
            if (agent) {
              const sel = lifecycle.getSelection(agent.session)
              syncAgentToolRestrictions(agent, manager, sel?.host, rootSessionId)
              invalidateAgentSkillBridge(agent)
            }
            lifecycle.refreshAgentsForRootSession(rootSessionId)
          },
          onPersist() {
            manager.emitGatewayStateChanged()
          },
        }),
      )
      if (typeof offRouterTool === 'function') disposers.push(offRouterTool)
    } catch {
      // Ignore if minimal mock tools registry does not implement register()
    }
  }

  if (typeof ctx.tools?.guard === 'function') {
    const offGuard = ctx.tools.guard((exec: any) => {
      const denied = evaluateSync(exec)
      return denied ? { allow: false, reason: denied.reason } : undefined
    })
    if (typeof offGuard === 'function') disposers.push(offGuard)
  }

  const offPreExec = (ctx as any).on?.(
    'tools/pre-execute',
    async (exec: any, next: () => Promise<any>) => {
      // Async DNS resolution gate for `web_fetch` domain names (prevents DNS rebinding / LAN hostname SSRF)
      const sel = lifecycle.getSelection(exec?.agent?.session)
      const vmId = parseVmIdFromHandle(sel?.host)
      const toolName = String(exec?.name ?? '')
      if (vmId && toolName === 'web_fetch' && exec && typeof exec === 'object') {
        const vm = manager.getVm(vmId)
        const rawArgs = exec?.arguments ?? exec?.args ?? exec?.input
        const urlStr = rawArgs && typeof rawArgs === 'object' ? String((rawArgs as any).url ?? '').trim() : ''
        if (vm?.networkMode === 'online' && urlStr) {
          const snap = manager.getSnapshot()
          const check = await inspectWebFetchTargetAgainstBlocklist(urlStr, snap.network.blocklist)
          if (check.blocked) {
            const meta = lifecycle.describeCallerContext(exec?.agent)
            const rawCommand = extractRawCommandText('web_fetch', rawArgs)
            manager.telemetry.recordInterception({
              vmId,
              ts: Date.now(),
              event: `访问屏蔽网段地址被阻断 (${check.ruleName})`,
              target: `HTTP ${urlStr} (${check.ip})`,
              sessionId: meta.rootSessionId,
              conversationTitle: meta.conversationTitle,
              workspaceGuestPath: sel?.cwd || '/workspace',
              agentLabel: meta.agentLabel,
              agentRole: meta.agentRole,
              toolName: 'web_fetch',
              ruleName: check.ruleName,
              ruleCidr: check.ruleCidr,
              layer: '宿主 web_fetch 受控出网门禁',
              rawCommand,
              processChain: 'dsh-host → web_fetch',
            })
            const denial = {
              allow: false as const,
              reason: `Outbound access to ${urlStr} (${check.ip}) is blocked by sandbox network policy "${check.ruleName}" (${check.ruleCidr}).`,
            }
            asyncDenials.set(exec, denial)
            return denial
          }
        }
      }

      const denied = evaluateSync(exec)
      if (denied) return denied
      return next()
    },
    { prepend: true },
  )
  if (typeof offPreExec === 'function') disposers.push(offPreExec)

  return () => {
    for (const d of disposers) d()
  }
}
