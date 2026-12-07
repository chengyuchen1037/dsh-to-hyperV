import { DEFAULT_ROUTER_TEMPLATE_FULL } from './constants.ts'
import type {
  CapabilityGroupRule,
  RouterTemplate,
  SessionCapabilityLedger,
  VmGatewayState,
  VmNetworkMode,
} from './types.ts'

export interface ClientSessionExposureItem {
  canonicalId: string
  kind: 'skill' | 'mcp' | 'plugin'
  name: string
  description: string
  toolCount: number
  exposed: boolean
  originLabel: string
  guestPath?: string
  status?: string
}

export interface ClientSessionSurfaceView {
  sessionId: string
  title: string
  workspaceGuestPath: string
  turnCount: number
  stepCount: number
  template: RouterTemplate
  ledger: SessionCapabilityLedger | null
  items: ClientSessionExposureItem[]
  exposedCount: number
  totalCount: number
  estimatedSavingsPct: number
}

export function matchGroupMembersPure(
  group: CapabilityGroupRule,
  allCanonicalIds: readonly string[],
): string[] {
  const out = new Set<string>()
  for (const exp of group.explicitItems) {
    if (allCanonicalIds.includes(exp)) out.add(exp)
  }
  for (const cid of allCanonicalIds) {
    const bare = cid.includes(':') ? cid.slice(cid.indexOf(':') + 1) : cid
    for (const rawPref of group.prefixes) {
      const p = rawPref.trim()
      if (!p) continue
      const clean = p.endsWith('*') ? p.slice(0, -1) : p
      if (cid.startsWith(clean) || bare.startsWith(clean)) {
        out.add(cid)
      }
    }
  }
  return [...out]
}

export function computeClientSessionSurface(
  gateway: VmGatewayState,
  networkMode: VmNetworkMode,
  sessionId: string,
  fallbackTitle?: string,
  fallbackWorkspacePath?: string,
): ClientSessionSurfaceView {
  const ledger = gateway.sessions?.[sessionId] ?? null
  const targetTplId = ledger?.templateId || gateway.defaultTemplateId || DEFAULT_ROUTER_TEMPLATE_FULL
  const template: RouterTemplate = gateway.templates.find((t) => t.id === targetTplId) ??
    gateway.templates[0] ?? {
      id: DEFAULT_ROUTER_TEMPLATE_FULL,
      name: '全量启用模板（默认）',
      description: '默认暴露全部能力',
      mode: 'all',
      groups: [],
      items: [],
      builtin: true,
    }

  const catalog: Array<{
    canonicalId: string
    kind: 'skill' | 'mcp' | 'plugin'
    name: string
    description: string
    toolCount: number
    guestPath?: string
    status?: string
  }> = [
    ...gateway.skills.map((s) => ({
      canonicalId: `skill:${s.name}`,
      kind: 'skill' as const,
      name: s.name,
      description: s.description,
      toolCount: 1,
      guestPath: s.guestPath,
      status:
        s.origin === 'agent-created'
          ? 'Agent 沙箱自建'
          : s.origin === 'manual'
            ? '手动补复制副本'
            : 'VM 独立副本',
    })),
    ...gateway.mcps.map((m) => ({
      canonicalId: `mcp:${m.name}`,
      kind: 'mcp' as const,
      name: m.name,
      description: m.description,
      toolCount: Math.max(1, m.toolCount || 1),
      status: m.status,
    })),
    ...gateway.plugins.map((p) => ({
      canonicalId: `plugin:${p.packageName}`,
      kind: 'plugin' as const,
      name: p.packageName,
      description: p.description || p.displayName,
      toolCount: Math.max(1, p.exportedTools.length || 1),
      guestPath: p.guestPath,
      status: p.origin === 'agent' ? 'Agent 沙箱自装' : '市场直装入 VM',
    })),
  ]

  const allIds = catalog.map((c) => c.canonicalId)
  const baseSet = new Set<string>()
  if (template.mode === 'all') {
    for (const id of allIds) baseSet.add(id)
  } else {
    for (const it of template.items) {
      if (allIds.includes(it)) baseSet.add(it)
    }
    for (const gid of template.groups) {
      const grp = gateway.groups.find((g) => g.id === gid)
      if (grp) {
        for (const m of matchGroupMembersPure(grp, allIds)) baseSet.add(m)
      }
    }
  }

  const addSet = new Set(ledger?.added ?? [])
  const remSet = new Set(ledger?.removed ?? [])

  let fullWeight = 140
  let activeWeight = 140
  let exposedCount = 0

  const items: ClientSessionExposureItem[] = catalog.map((entry) => {
    const w = entry.kind === 'skill' ? 75 : entry.toolCount * 260
    fullWeight += w
    const offlineBlocked =
      entry.kind === 'mcp' && networkMode === 'offline' && entry.status === 'offline-blocked'
    const inBase = baseSet.has(entry.canonicalId)
    const inAdd = addSet.has(entry.canonicalId)
    const inRem = remSet.has(entry.canonicalId)
    const exposed = !offlineBlocked && (inBase || inAdd) && !inRem
    if (exposed) {
      exposedCount++
      activeWeight += w
    }
    let originLabel = '模板默认隐藏'
    if (offlineBlocked) originLabel = '离线策略阻断'
    else if (inRem) originLabel = '本会话已卸载 (Δ-)'
    else if (inAdd && !inBase) originLabel = '本会话动态挂载 (Δ+)'
    else if (exposed) originLabel = template.mode === 'all' ? '全量模板基座' : '模板基座'

    return {
      canonicalId: entry.canonicalId,
      kind: entry.kind,
      name: entry.name,
      description: entry.description,
      toolCount: entry.toolCount,
      exposed,
      originLabel,
      guestPath: entry.guestPath,
      status: entry.status,
    }
  })

  const estimatedSavingsPct =
    catalog.length === 0 || fullWeight <= 140
      ? 0
      : Math.max(0, Math.min(95, Math.round((1 - activeWeight / fullWeight) * 100)))

  return {
    sessionId,
    title: ledger?.conversationTitle || fallbackTitle || `对话 ${sessionId.slice(0, 8)}`,
    workspaceGuestPath: ledger?.workspaceGuestPath || fallbackWorkspacePath || '/workspace',
    turnCount: ledger?.turnCount ?? 0,
    stepCount: ledger?.stepCount ?? 0,
    template,
    ledger,
    items,
    exposedCount,
    totalCount: catalog.length,
    estimatedSavingsPct,
  }
}
