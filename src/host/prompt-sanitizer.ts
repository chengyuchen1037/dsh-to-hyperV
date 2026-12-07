import { userInfo } from 'node:os'
import { GATEWAY_GUEST_ROOT, SANDBOX_ROUTER_TOOL_NAME } from '../shared/constants.ts'
import {
  envHandleForVm,
  guestMountPath,
  parseVmIdFromHandle,
  rewriteHostPathToGuest,
  sanitizeHostLeakage,
} from '../shared/paths.ts'
import type { HypervManager } from './backend.ts'
import {
  appendSessionInjectionEvent,
  computeSkillCatalogSha256,
  expandSessionCapabilitySurface,
} from './capability-gateway.ts'

const SUPPRESSED_HOST_SECTIONS = new Set([
  'tool:pwsh',
  'tool:persistent_pwsh',
  'harness:source',
  'app:web-surface',
  'deployment:persona-prefix',
  'tool:cordis_inspect',
  'tool:plugin_manager',
  'tool:plugin_market',
  'tool:enter_worktree',
  'tool:exit_worktree',
  'tool:present',
  'tool:document_render',
  'tool:document_convert',
  'tool:document_recalculate',
])

const SUPPRESSED_HOST_CONTEXTS = new Set(['harness:source', 'app:web-surface'])

function currentHostUsername(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USERNAME || process.env.USER || ''
  }
}

function scrubTextWithMounts(
  text: string,
  manager: HypervManager,
  vmId: string,
  primaryCwd: string,
  hostUsername: string,
): string {
  if (!text) return text
  const vm = manager.getVm(vmId)
  const allMounts = [...(vm?.workspaceMounts ?? []), ...(vm?.mounts ?? [])]

  // Strip explicit DSH host dev-context lines if any survived outside standard context keys
  let out = text
    .replace(/Current DeepSeek Harness implementation checkout:\s*"[^"]*"\.?\s*/gi, '')
    .replace(/Current DeepSeek Harness Web GUI URL:\s*"[^"]*"\.?\s*/gi, '')

  // Rewrite any path falling inside an active mounted directory to its exact `/workspace/...` guest path first
  if (allMounts.length > 0) {
    out = out.replace(/\b[A-Za-z]:(?:\\\\|[\\/])[^\s"'`<>|)\]]+/g, (match) => {
      const unescaped = match.replace(/\\\\/g, '\\')
      const mapped = rewriteHostPathToGuest(unescaped, allMounts)
      return mapped ?? primaryGuestFallback(unescaped, primaryCwd)
    })
  }

  return sanitizeHostLeakage(out, primaryCwd, hostUsername)
}

function primaryGuestFallback(_rawPath: string, primaryCwd: string): string {
  return primaryCwd
}

export function buildSandboxPromptSection(
  manager: HypervManager,
  vmId: string,
  cwd: string,
  rootSessionId?: string,
): string {
  const vm = manager.getVmRef(vmId) ?? manager.getVm(vmId)
  if (!vm) return ''

  const permDesc: Record<string, string> = {
    ro: 'read-only',
    rc: 'read + create-only (existing host files immutable)',
    rw: 'read/write',
  }

  const baseLines = vm.mounts.map((m) => `- \`${guestMountPath(m.alias)}\` (${permDesc[m.mode] || m.mode})`)
  const wsLines = (vm.workspaceMounts ?? []).map((w) => `- \`${w.guestPath}\` (active workspace, read/write)`)
  const allMountLines = [...wsLines, ...baseLines]
  const mountBlock =
    allMountLines.length > 0 ? allMountLines.join('\n') : '- `/workspace` (sandbox root directory)'

  const surface = rootSessionId ? expandSessionCapabilitySurface(vm, rootSessionId) : undefined
  const activeSkills = surface
    ? vm.gateway.skills.filter((s) => surface.activeSkillNames.has(s.name))
    : vm.gateway.skills

  const skillSummary =
    activeSkills.length > 0 ? activeSkills.map((s) => `- \`${s.name}\` (\`${s.guestPath}\`)`).join('\n') : ''

  const netDesc =
    vm.networkMode === 'offline'
      ? 'Offline isolation (outbound network disabled; local VM tools remain available)'
      : 'Controlled outbound gateway (public internet enabled; private LAN and blocked subnets intercepted)'

  return [
    `## Isolated Hyper-V Sandbox Environment`,
    `Active Linux VM: \`${vm.name}\` (\`${envHandleForVm(vm.id)}\`) · Working directory: \`${cwd}\``,
    `Hardware quota: ${vm.cpuCount} vCPU · ${Math.round(vm.memoryMB / 1024)} GB RAM · ${vm.diskGB} GB Workspace Disk Quota`,
    `Network policy: ${netDesc}`,
    `Capability Gateway: standalone VM snapshot at \`${GATEWAY_GUEST_ROOT}\` · use \`${SANDBOX_ROUTER_TOOL_NAME}\` to inspect or dynamically mount/unmount Skills, MCP servers, and VM plugins for this session.`,
    '',
    'Mounted directories inside sandbox:',
    mountBlock,
    skillSummary ? `\nCurrently active standalone VM skills:\n${skillSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export function sanitizePromptPresentation(
  assembly: Dsh.PromptPresentation,
  manager: HypervManager,
  selected: { host: string; cwd: string } | undefined,
  hostUsername = currentHostUsername(),
  rootSessionId?: string,
): Dsh.PromptPresentation {
  const vmId = parseVmIdFromHandle(selected?.host)
  if (!vmId) return assembly

  const vm = manager.getVmRef(vmId) ?? manager.getVm(vmId)
  const surface = vm && rootSessionId ? expandSessionCapabilitySurface(vm, rootSessionId) : undefined
  const unexposedMcpSections = new Set([...(surface?.unexposedMcpServers ?? [])].map((srv) => `mcp:${srv}`))
  const primaryCwd = selected?.cwd || manager.getPrimaryGuestCwd(vmId)
  const offlineBlockedSections =
    vm?.networkMode === 'offline' ? new Set(['tool:web_search', 'tool:web_fetch']) : new Set<string>()

  const sanitizeSections = (list?: Dsh.PromptSectionEntry[]): Dsh.PromptSectionEntry[] | undefined => {
    if (!Array.isArray(list)) return list
    return list
      .filter(
        (entry) =>
          !SUPPRESSED_HOST_SECTIONS.has(entry.name) &&
          !offlineBlockedSections.has(entry.name) &&
          !unexposedMcpSections.has(entry.name.toLowerCase()),
      )
      .map((entry) => {
        if (entry.name === 'working-directory:current') {
          return { ...entry, text: `Current working directory: "${primaryCwd}".`, interpolate: false }
        }
        if (entry.name === 'tool-environment:current') {
          return {
            ...entry,
            text: buildSandboxPromptSection(manager, vmId, primaryCwd, rootSessionId),
            interpolate: false,
          }
        }
        return {
          ...entry,
          text: scrubTextWithMounts(entry.text, manager, vmId, primaryCwd, hostUsername),
        }
      })
  }

  const sanitizeContexts = (list?: Dsh.PromptSectionEntry[]): Dsh.PromptSectionEntry[] | undefined => {
    if (!Array.isArray(list)) return list
    return list
      .filter((entry) => !SUPPRESSED_HOST_CONTEXTS.has(entry.name))
      .map((entry) => {
        if (entry.name === 'working-directory:current') {
          return { ...entry, text: `Current working directory: "${primaryCwd}".`, interpolate: false }
        }
        if (entry.name === 'tool-environment:current') {
          return {
            ...entry,
            text: buildSandboxPromptSection(manager, vmId, primaryCwd),
            interpolate: false,
          }
        }
        if (entry.name === 'sandbox:policy') {
          return {
            ...entry,
            text: 'Sandbox policy: hardware-isolated Hyper-V Linux VM (`danger-full-access` inside VM; host filesystem isolated except `/workspace/*` and `/opt/dsh-hv/skills/*` mounts).',
            interpolate: false,
          }
        }
        return {
          ...entry,
          text: scrubTextWithMounts(entry.text, manager, vmId, primaryCwd, hostUsername),
        }
      })
      .filter((entry) => entry.text.trim().length > 0)
  }

  return {
    ...assembly,
    sections: sanitizeSections(assembly.sections),
    contexts: sanitizeContexts(assembly.contexts),
  }
}

/**
 * Attaches official nearest-scope overrides on `agent.ctx.systemPrompt` so both
 * `assemble()` and `refreshContext()` emit 100% Linux sandbox context and suppress
 * host-only sections (`harness:source`, `app:web-surface`, `deployment:persona-prefix`, `tool:pwsh`, etc.).
 */
function safeGetPromptService(agent: Dsh.Agent | undefined): any {
  const ctxLike = (agent as any)?.ctx
  if (!ctxLike) return undefined
  if (typeof ctxLike.get === 'function') {
    try {
      return ctxLike.get('systemPrompt')
    } catch {
      return undefined
    }
  }
  try {
    return ctxLike.systemPrompt
  } catch {
    return undefined
  }
}

export function attachAgentScopedPromptMask(
  agent: Dsh.Agent | undefined,
  manager: HypervManager,
  getSelection: (session: Dsh.Session | undefined) => { host: string; cwd: string } | undefined,
): void {
  const sp = safeGetPromptService(agent)
  if (!sp?.context) return
  const selNow = getSelection(agent?.session)
  const vmIdNow = parseVmIdFromHandle(selNow?.host)
  if (!vmIdNow) {
    detachAgentScopedPromptMask(agent)
    return
  }
  if ((agent as any).__hypervPromptMaskVmId === vmIdNow && (agent as any).__hypervPromptMaskOff) return
  detachAgentScopedPromptMask(agent)

  const offs: Array<() => void> = []
  try {
    const safeSectionOrder = (key: string, fallback: number): number => {
      try {
        const v = typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder(key) : fallback
        return Number.isFinite(v) ? v : fallback
      } catch {
        return fallback
      }
    }
    const safeContextOrder = (key: string, fallback: number): number => {
      try {
        const v = typeof sp.getContextOrder === 'function' ? sp.getContextOrder(key) : fallback
        return Number.isFinite(v) ? v : fallback
      } catch {
        return fallback
      }
    }

    const wdOrder = safeContextOrder('WORKING_DIRECTORY', 100)
    const sbOrder = safeContextOrder('SANDBOX_POLICY', 110)
    const hsCtxOrder = safeContextOrder('HARNESS_SOURCE', 200)
    const wsCtxOrder = safeContextOrder('WEB_SURFACE', 210)

    if (typeof sp.section === 'function') {
      const suppressedSectionSpecs: Array<[string, string, number]> = [
        ['harness:source', 'HARNESS_SOURCE', 200],
        ['app:web-surface', 'WEB_SURFACE', 210],
        ['deployment:persona-prefix', 'DEPLOYMENT_PERSONA_PREFIX', 20],
        ['tool:pwsh', 'TOOL_PWSH', 300],
        ['tool:cordis_inspect', 'TOOL_CORDIS_INSPECT', 310],
        ['tool:plugin_manager', 'TOOL_PLUGIN_MANAGER', 320],
        ['tool:plugin_market', 'TOOL_PLUGIN_MARKET', 321],
      ]
      for (const [secName, orderKey, fallbackOrder] of suppressedSectionSpecs) {
        try {
          offs.push(
            sp.section({
              name: secName,
              order: safeSectionOrder(orderKey, fallbackOrder),
              interpolate: false,
              text: () => '',
            }),
          )
        } catch {
          // Ignore if section key is rejected in minimal test doubles
        }
      }
    }

    offs.push(
      sp.context({
        name: 'working-directory:current',
        order: wdOrder,
        required: true,
        interpolate: false,
        text: (ctxArg: any) => {
          const sess = ctxArg?.agent?.session ?? ctxArg?.session ?? agent?.session
          const sel = getSelection(sess)
          const vmId = parseVmIdFromHandle(sel?.host)
          if (!vmId) return ''
          const cwd = sel?.cwd || manager.getPrimaryGuestCwd(vmId)
          return `Current working directory: "${cwd}".`
        },
      }),
    )
    offs.push(
      sp.context({
        name: 'tool-environment:current',
        order: wdOrder + 1,
        required: true,
        interpolate: false,
        text: (ctxArg: any) => {
          const sess = ctxArg?.agent?.session ?? ctxArg?.session ?? agent?.session
          const sel = getSelection(sess)
          const vmId = parseVmIdFromHandle(sel?.host)
          if (!vmId) return ''
          const cwd = sel?.cwd || manager.getPrimaryGuestCwd(vmId)
          return `Tool calls run inside isolated Linux sandbox "${envHandleForVm(vmId)}" in directory "${cwd}"; relative paths resolve against "${cwd}".`
        },
      }),
    )
    offs.push(
      sp.context({
        name: 'sandbox:policy',
        order: sbOrder,
        interpolate: false,
        text: () =>
          'Sandbox policy: hardware-isolated Hyper-V Linux VM (`danger-full-access` inside VM; host filesystem isolated except `/workspace/*` and `/opt/dsh-hv/skills/*` mounts).',
      }),
    )
    offs.push(
      sp.context({
        name: 'harness:source',
        order: hsCtxOrder,
        interpolate: false,
        text: () => '',
      }),
    )
    offs.push(
      sp.context({
        name: 'app:web-surface',
        order: wsCtxOrder,
        interpolate: false,
        text: () => '',
      }),
    )

    ;(agent as any).__hypervPromptMaskVmId = vmIdNow
    ;(agent as any).__hypervPromptMaskOff = () => {
      for (const fn of offs) {
        try {
          fn()
        } catch {
          // Ignore disposal errors
        }
      }
      delete (agent as any).__hypervPromptMaskOff
      delete (agent as any).__hypervPromptMaskVmId
    }
  } catch {
    for (const fn of offs) {
      try {
        fn()
      } catch {
        // Ignore
      }
    }
  }
}

export function detachAgentScopedPromptMask(agent: Dsh.Agent | undefined): void {
  const off = (agent as any)?.__hypervPromptMaskOff
  if (typeof off === 'function') {
    off()
  }
}

export function registerPromptSanitizer(
  ctx: Dsh.Context,
  manager: HypervManager,
  getSelection: (session: Dsh.Session | undefined) => { host: string; cwd: string } | undefined,
  resolveRootSession?: (
    agent: Dsh.Agent | undefined,
    session?: Dsh.Session,
  ) => {
    rootSessionId: string
    conversationTitle: string
    agentLabel: string
  },
): () => void {
  const disposers: Array<() => void> = []

  const getRootMeta = (agent: Dsh.Agent | undefined, session?: Dsh.Session) => {
    if (resolveRootSession) return resolveRootSession(agent, session)
    const s = agent?.session ?? session
    const sid = s?.id ?? s?.header?.id ?? ''
    return {
      rootSessionId: sid,
      conversationTitle: s?.header?.title || `对话 ${sid.slice(0, 8)}`,
      agentLabel: '主 Agent (lead)',
    }
  }

  if (ctx.systemPrompt?.section) {
    disposers.push(
      ctx.systemPrompt.section({
        name: 'hyperv:sandbox-mounts',
        order: 120,
        interpolate: false,
        text: (context: { agent?: Dsh.Agent; session?: Dsh.Session }) => {
          const session = context?.agent?.session ?? context?.session
          const sel = getSelection(session)
          const vmId = parseVmIdFromHandle(sel?.host)
          if (!vmId) return ''
          const meta = getRootMeta(context?.agent, session)
          return buildSandboxPromptSection(
            manager,
            vmId,
            sel?.cwd || manager.getPrimaryGuestCwd(vmId),
            meta.rootSessionId || undefined,
          )
        },
      }),
    )
  }

  // Register with `{ prepend: true }` AFTER `workingDirectory` so our hook wraps outermost
  // in the middleware chain and overwrites any post-`next()` host-path assignment.
  const offAssemble = ctx.on(
    'system-prompt/assemble',
    async (
      _assembly: Dsh.PromptPresentation,
      context: { agent?: Dsh.Agent; session?: Dsh.Session },
      next: () => Promise<Dsh.PromptPresentation>,
    ) => {
      if (context?.agent) {
        attachAgentScopedPromptMask(context.agent, manager, getSelection)
      }
      const result = await next()
      const session = context?.agent?.session ?? context?.session
      const sel = getSelection(session)
      const meta = getRootMeta(context?.agent, session)
      return sanitizePromptPresentation(
        result,
        manager,
        sel,
        currentHostUsername(),
        meta.rootSessionId || undefined,
      )
    },
    { prepend: true },
  )
  disposers.push(offAssemble)

  // Outermost `agent/pre-step` filter: sanitizes system-injected context messages (`runtime-context`,
  // `working-directory`, `agent-instructions`, `skill-catalog`, `skill-invocation`, `file-reference`)
  // and aligns `skill-catalog` SHA-256 digests per `sessionId` so unchanged steps emit 0 messages!
  const offPreStep = (ctx as any).on?.(
    'agent/pre-step',
    async (payload: any, next: () => Promise<any>) => {
      if (payload?.agent) {
        attachAgentScopedPromptMask(payload.agent, manager, getSelection)
      }
      const decision = await next()
      const session = payload?.agent?.session
      const sel = getSelection(session)
      const vmId = parseVmIdFromHandle(sel?.host)
      if (!vmId || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
        return decision
      }

      const vm = manager.getVmRef(vmId) ?? manager.getVm(vmId)
      const primaryCwd = sel?.cwd || manager.getPrimaryGuestCwd(vmId)
      const hostUsername = currentHostUsername()
      const allMounts = [...(vm?.workspaceMounts ?? []), ...(vm?.mounts ?? [])]
      const meta = getRootMeta(payload?.agent, session)
      const surface =
        vm && meta.rootSessionId
          ? expandSessionCapabilitySurface(vm, meta.rootSessionId, meta.conversationTitle, primaryCwd)
          : undefined
      if (surface) {
        surface.ledger.stepCount += 1
      }

      const nextMessages: any[] = []
      for (const msg of decision.messages) {
        const sourceKind = msg?.source?.kind
        // Never alter genuine human-typed user messages
        if (!sourceKind || sourceKind === 'user') {
          nextMessages.push(msg)
          continue
        }

        // Drop host-global AGENTS.md injections whose path is outside any mounted workspace directory
        if (sourceKind === 'agent-instructions') {
          const srcPath = typeof msg?.source?.path === 'string' ? msg.source.path : ''
          if (srcPath && /^[A-Za-z]:[\\/]/.test(srcPath)) {
            const mapped = rewriteHostPathToGuest(srcPath, allMounts)
            if (!mapped) {
              continue
            }
          }
        }

        let updatedMsg = msg
        if (sourceKind === 'skill-catalog' && vm && surface) {
          const origEntries = Array.isArray(msg.source?.entries) ? msg.source.entries : []
          const filteredEntries =
            vm.gateway.skills.length > 0
              ? origEntries.filter((e: any) => surface.activeSkillNames.has(String(e?.name ?? '')))
              : origEntries.filter((e: any) => {
                  const n = String(e?.name ?? '')
                  const cap = vm.capabilities.skills.find((s) => s.name === n)
                  return cap ? cap.mapped : true
                })
          const nextDigest = computeSkillCatalogSha256(filteredEntries)

          // SHA-256 Digest alignment: suppress empty initial catalog or duplicate unchanged catalog!
          if (
            (filteredEntries.length === 0 && !surface.ledger.lastSkillCatalogDigest) ||
            surface.ledger.lastSkillCatalogDigest === nextDigest
          ) {
            continue
          }

          surface.ledger.lastSkillCatalogDigest = nextDigest
          appendSessionInjectionEvent(surface.ledger, {
            kind: 'catalog_exposed',
            targetId: filteredEntries.map((e: any) => `skill:${e.name}`).join(', ') || '(无活跃 Skill)',
            summary: `向会话同步 <available_skills> 目录（${filteredEntries.length} 项）`,
            detail:
              filteredEntries.length > 0
                ? `已暴露：${filteredEntries.map((e: any) => e.name).join(', ')}`
                : '当前会话已隐藏全部可选 Skill 目录摘要',
            agentLabel: meta.agentLabel,
          })
          manager.persistGatewayQuietly()

          const allowedNames = new Set(filteredEntries.map((e: any) => String(e?.name ?? '')))
          if (Array.isArray(updatedMsg.content)) {
            updatedMsg = {
              ...updatedMsg,
              source: {
                ...updatedMsg.source,
                entries: filteredEntries,
              },
              content: updatedMsg.content.map((block: any) => {
                if (block?.type !== 'text' || typeof block.text !== 'string') return block
                const filteredText = block.text
                  .split('\n')
                  .filter((line: string) => {
                    const m = line.match(/^- `([^`]+)`:/)
                    return !(m && !allowedNames.has(m[1]))
                  })
                  .join('\n')
                return { ...block, text: filteredText }
              }),
            }
          }
        }

        if (Array.isArray(updatedMsg.content)) {
          let blockChanged = false
          const sanitizedContent = updatedMsg.content.map((block: any) => {
            if (block?.type !== 'text' || typeof block.text !== 'string') return block
            const cleaned = scrubTextWithMounts(block.text, manager, vmId, primaryCwd, hostUsername)
            if (cleaned !== block.text) blockChanged = true
            return cleaned === block.text ? block : { ...block, text: cleaned }
          })
          if (blockChanged) {
            updatedMsg = { ...updatedMsg, content: sanitizedContent }
          }
        }
        nextMessages.push(updatedMsg)
      }

      return { ...decision, messages: nextMessages }
    },
    { prepend: true },
  )
  if (typeof offPreStep === 'function') disposers.push(offPreStep)

  return () => {
    for (const off of disposers) off()
  }
}
