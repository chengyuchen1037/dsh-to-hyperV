import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  DEFAULT_ROUTER_TEMPLATE_FULL,
  DEFAULT_ROUTER_TEMPLATE_MINIMAL,
  GATEWAY_MCPS_GUEST_FILE,
  GATEWAY_PLUGINS_GUEST_ROOT,
  GATEWAY_SKILLS_GUEST_ROOT,
  HOST_ONLY_INTERNAL_SKILLS,
  SANDBOX_ROUTER_TOOL_NAME,
} from '../shared/constants.ts'
import { sanitizeMountAlias } from '../shared/paths.ts'
import type {
  CapabilityGroupRule,
  MarketPluginSearchEntry,
  McpSyncItem,
  RouterTemplate,
  SessionCapabilityLedger,
  SessionInjectionEvent,
  SessionInjectionKind,
  SkillSyncItem,
  VmGatewayState,
  VmInstance,
  VmMcpSnapshotItem,
  VmPluginItem,
  VmSkillSnapshotItem,
} from '../shared/types.ts'

export interface SeedSkillFilePayload {
  relPath: string
  contentB64: string
}

export interface SeedSkillBundlePayload {
  name: string
  files: SeedSkillFilePayload[]
}

export interface SessionExposureItemView {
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

export interface ExpandedSessionSurface {
  ledger: SessionCapabilityLedger
  template: RouterTemplate
  allItems: SessionExposureItemView[]
  activeCanonicalIds: Set<string>
  activeSkillNames: Set<string>
  unexposedSkillNames: Set<string>
  activeMcpServers: Set<string>
  unexposedMcpServers: Set<string>
  unexposedPluginToolNames: Set<string>
  exposedCount: number
  totalCount: number
  estimatedSavingsPct: number
}

// In-memory fallback mirror for unit tests where `workRoot` is `<WorkRoot>`
const memoryVmSkillBodies = new Map<string, Map<string, string>>()

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export function createDefaultGatewayGroups(): CapabilityGroupRule[] {
  return [
    {
      id: 'grp-skills-all',
      name: '全部独立 Skill 副本',
      description: '实例内部 /var/lib/dsh-hv/gateway/skills 下的所有独立技能副本',
      prefixes: ['skill:'],
      explicitItems: [],
      builtin: true,
    },
    {
      id: 'grp-mcps-all',
      name: '全部独立 MCP 服务',
      description: '实例内部 mcps.json 中的所有 MCP 服务工具组',
      prefixes: ['mcp:'],
      explicitItems: [],
      builtin: true,
    },
    {
      id: 'grp-plugins-all',
      name: '全部沙箱原生插件',
      description: '通过插件市场或 Agent 自主安装到沙箱 VM 内部的全部插件',
      prefixes: ['plugin:'],
      explicitItems: [],
      builtin: true,
    },
  ]
}

export function createDefaultRouterTemplates(): RouterTemplate[] {
  return [
    {
      id: DEFAULT_ROUTER_TEMPLATE_FULL,
      name: '全量启用模板（默认）',
      description: '默认暴露实例内全部独立 Skill、MCP 与已安装沙箱插件，开箱即用',
      mode: 'all',
      groups: ['grp-skills-all', 'grp-mcps-all', 'grp-plugins-all'],
      items: [],
      builtin: true,
    },
    {
      id: DEFAULT_ROUTER_TEMPLATE_MINIMAL,
      name: '极简按需路由模板',
      description:
        '初始仅暴露核心文件/Shell 与 sandbox_router，由 Agent 按需动态挂载 Skill/MCP，大幅节省每步 Schema Token',
      mode: 'selected',
      groups: [],
      items: [],
      builtin: true,
    },
  ]
}

export function createDefaultVmGatewayState(autoSeedOnInit = true): VmGatewayState {
  return {
    seededAt: null,
    autoSeedOnInit,
    defaultTemplateId: DEFAULT_ROUTER_TEMPLATE_FULL,
    skills: [],
    mcps: [],
    plugins: [],
    groups: createDefaultGatewayGroups(),
    templates: createDefaultRouterTemplates(),
    sessions: {},
  }
}

export function parseSkillFrontmatterAndBody(rawMarkdown: string): {
  description?: string
  whenToUse?: string
  body: string
} {
  const fmMatch = rawMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!fmMatch) {
    return { body: rawMarkdown.trim() }
  }
  const fm = fmMatch[1]
  const body = fmMatch[2].trim()
  const descMatch = fm.match(/^description:\s*["']?([^\r\n"']+)/m)
  const whenMatch = fm.match(/^(?:when_to_use|whenToUse):\s*["']?([^\r\n"']+)/m)
  return {
    description: descMatch?.[1]?.trim(),
    whenToUse: whenMatch?.[1]?.trim(),
    body: body || rawMarkdown.trim(),
  }
}

function collectDirectoryFilesBounded(
  rootDir: string,
  curDir = rootDir,
  depth = 0,
  acc: Array<{ relPath: string; bytes: Buffer }> = [],
): Array<{ relPath: string; bytes: Buffer }> {
  if (depth > 4 || acc.length >= 64) return acc
  let entries
  try {
    entries = readdirSync(curDir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name.startsWith('.')) continue
    const full = join(curDir, ent.name)
    if (ent.isDirectory()) {
      collectDirectoryFilesBounded(rootDir, full, depth + 1, acc)
    } else if (ent.isFile()) {
      try {
        const st = statSync(full)
        if (st.size <= 512 * 1024) {
          const rel = relative(rootDir, full).replace(/\\/g, '/')
          acc.push({ relPath: rel, bytes: readFileSync(full) })
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }
  return acc
}

export function vmGatewayMirrorDir(workRoot: string, vmId: string): string | null {
  if (!workRoot || workRoot.startsWith('<')) return null
  return join(workRoot, 'vms', vmId, 'gateway-snapshot')
}

/**
 * Physically copies host Skills & MCP configurations into the VM's standalone snapshot store
 * (`<workRoot>/vms/<vmId>/gateway-snapshot/` + guest `/var/lib/dsh-hv/gateway/`).
 * Subsequent deletions or edits on the Windows host have ZERO effect on this VM!
 */
export function buildAndPersistVmSnapshotFromHost(params: {
  workRoot: string
  vm: VmInstance
  hostSkills: readonly SkillSyncItem[]
  getHostSkillDir: (name: string) => string | undefined
  getHostSkillContentFallback?: (name: string) => string | undefined
  hostMcps: readonly McpSyncItem[]
  rawMcpConfigs?: Record<string, any>
  onlyNames?: { skills?: string[]; mcps?: string[] }
  origin?: 'host-copied' | 'manual'
}): {
  skillPayloads: SeedSkillBundlePayload[]
  mcpsJson: string
} {
  const {
    workRoot,
    vm,
    hostSkills,
    getHostSkillDir,
    getHostSkillContentFallback,
    hostMcps,
    rawMcpConfigs,
    onlyNames,
    origin = 'host-copied',
  } = params

  const mirrorRoot = vmGatewayMirrorDir(workRoot, vm.id)
  if (mirrorRoot) {
    mkdirSync(join(mirrorRoot, 'skills'), { recursive: true })
  }
  let memMap = memoryVmSkillBodies.get(vm.id)
  if (!memMap) {
    memMap = new Map<string, string>()
    memoryVmSkillBodies.set(vm.id, memMap)
  }

  const filterSkills = onlyNames?.skills ? new Set(onlyNames.skills) : null
  const filterMcps = onlyNames?.mcps ? new Set(onlyNames.mcps) : null
  const skillPayloads: SeedSkillBundlePayload[] = []
  const now = Date.now()

  for (const hs of hostSkills) {
    if (filterSkills ? !filterSkills.has(hs.name) : HOST_ONLY_INTERNAL_SKILLS.has(hs.name)) {
      continue
    }
    const safeName = sanitizeMountAlias(hs.name, hs.name)
    if (!safeName) continue

    const hostDir = getHostSkillDir(hs.name) || hs.hostPath
    let files: Array<{ relPath: string; bytes: Buffer }> = []
    if (hostDir && existsSync(hostDir)) {
      files = collectDirectoryFilesBounded(hostDir)
    }
    if (files.length === 0) {
      const fallbackBody =
        getHostSkillContentFallback?.(hs.name) ||
        `---\nname: ${hs.name}\ndescription: ${hs.description}\n---\n\n# ${hs.name}\n\n${hs.description}\n`
      files = [{ relPath: 'SKILL.md', bytes: Buffer.from(fallbackBody, 'utf8') }]
    }

    const mdEntry = files.find((f) => f.relPath.toLowerCase() === 'skill.md') ?? files[0]
    const mdRaw = mdEntry.bytes.toString('utf8')
    const parsed = parseSkillFrontmatterAndBody(mdRaw)
    const totalBytes = files.reduce((acc, f) => acc + f.bytes.length, 0)

    // Write standalone physical copy into VM snapshot mirror
    if (mirrorRoot) {
      const targetSkillDir = join(mirrorRoot, 'skills', safeName)
      rmSync(targetSkillDir, { recursive: true, force: true })
      mkdirSync(targetSkillDir, { recursive: true })
      for (const f of files) {
        const destFile = join(targetSkillDir, f.relPath)
        mkdirSync(join(destFile, '..'), { recursive: true })
        writeFileSync(destFile, f.bytes)
      }
    }
    memMap.set(hs.name, mdRaw)
    memMap.set(safeName, mdRaw)

    skillPayloads.push({
      name: safeName,
      files: files.map((f) => ({
        relPath: f.relPath,
        contentB64: f.bytes.toString('base64'),
      })),
    })

    const guestPath = `${GATEWAY_SKILLS_GUEST_ROOT}/${safeName}`
    const cleanDesc = (parsed.description || hs.description || `沙箱独立技能 · ${hs.name}`).replace(
      /^\[宿主专属[^\]]*\]\s*/,
      '',
    )
    const nextItem: VmSkillSnapshotItem = {
      id: `skill:${hs.name}`,
      name: hs.name,
      description: cleanDesc,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      guestPath,
      origin,
      copiedAt: now,
      sizeBytes: totalBytes,
    }
    const existingIdx = vm.gateway.skills.findIndex((s) => s.name === hs.name)
    if (existingIdx >= 0) vm.gateway.skills[existingIdx] = nextItem
    else vm.gateway.skills.push(nextItem)
  }

  for (const hm of hostMcps) {
    if (filterMcps && !filterMcps.has(hm.name)) continue
    const rawCfg = rawMcpConfigs?.[hm.name] ?? {}
    const rawStr = JSON.stringify(rawCfg)
    const credentialRequired = /\$credential:|credentialKey/i.test(rawStr)
    const transport = hm.transport || (rawCfg.url ? 'http' : 'stdio')
    const offlineBlocked = vm.networkMode === 'offline' && transport !== 'stdio'
    const nextMcp: VmMcpSnapshotItem = {
      id: `mcp:${hm.name}`,
      name: hm.name,
      description:
        typeof rawCfg.description === 'string' && rawCfg.description.trim()
          ? rawCfg.description.trim()
          : `独立 MCP 服务副本 · ${hm.name} (${transport})`,
      transport,
      ...(typeof rawCfg.command === 'string' ? { command: rawCfg.command } : {}),
      ...(Array.isArray(rawCfg.args) ? { args: rawCfg.args.map(String) } : {}),
      ...(typeof rawCfg.url === 'string' ? { url: rawCfg.url } : {}),
      toolNames: [],
      toolCount: Math.max(1, hm.toolCount || 1),
      origin,
      credentialRequired,
      copiedAt: now,
      status: credentialRequired ? 'needs-credential' : offlineBlocked ? 'offline-blocked' : 'ready',
    }
    const idx = vm.gateway.mcps.findIndex((m) => m.name === hm.name)
    if (idx >= 0) vm.gateway.mcps[idx] = nextMcp
    else vm.gateway.mcps.push(nextMcp)
  }

  const mcpsManifest = {
    vmId: vm.id,
    vmName: vm.name,
    generatedAt: now,
    guestFile: GATEWAY_MCPS_GUEST_FILE,
    servers: Object.fromEntries(
      vm.gateway.mcps.map((m) => [
        m.name,
        {
          transport: m.transport,
          command: m.command,
          args: m.args,
          url: m.url,
          status: m.status,
        },
      ]),
    ),
  }
  const mcpsJson = JSON.stringify(mcpsManifest, null, 2)
  if (mirrorRoot) {
    writeFileSync(join(mirrorRoot, 'mcps.json'), mcpsJson, 'utf8')
  }

  if (!vm.gateway.seededAt) {
    vm.gateway.seededAt = now
  }
  return { skillPayloads, mcpsJson }
}

/**
 * Reads a Skill's full markdown directly from the VM's standalone snapshot copy
 * (NEVER reading back from host `~/.agents/skills`, guaranteeing 100% host-delete/edit immunity!).
 */
export function readVmStandaloneSkillMarkdown(
  workRoot: string,
  vm: VmInstance,
  skillName: string,
): { description: string; whenToUse?: string; body: string; guestPath: string } | null {
  const item = vm.gateway.skills.find((s) => s.name === skillName)
  if (!item) return null
  const safeName = sanitizeMountAlias(skillName, skillName)
  let rawMd: string | undefined

  const mirrorRoot = vmGatewayMirrorDir(workRoot, vm.id)
  if (mirrorRoot) {
    const mdFile = join(mirrorRoot, 'skills', safeName, 'SKILL.md')
    if (existsSync(mdFile)) {
      try {
        rawMd = readFileSync(mdFile, 'utf8')
      } catch {
        rawMd = undefined
      }
    }
  }
  if (!rawMd) {
    rawMd = memoryVmSkillBodies.get(vm.id)?.get(skillName) ?? memoryVmSkillBodies.get(vm.id)?.get(safeName)
  }
  if (!rawMd) {
    return {
      description: item.description,
      whenToUse: item.whenToUse,
      body: `# ${item.name}\n\n${item.description}`,
      guestPath: item.guestPath,
    }
  }
  const parsed = parseSkillFrontmatterAndBody(rawMd)
  return {
    description: parsed.description || item.description,
    whenToUse: parsed.whenToUse ?? item.whenToUse,
    body: parsed.body,
    guestPath: item.guestPath,
  }
}

export function writeVmStandaloneSkillMarkdown(
  workRoot: string,
  vm: VmInstance,
  skillName: string,
  rawMarkdown: string,
  origin: 'host-copied' | 'agent-created' | 'manual' = 'agent-created',
): VmSkillSnapshotItem {
  const safeName = sanitizeMountAlias(skillName, skillName)
  const mirrorRoot = vmGatewayMirrorDir(workRoot, vm.id)
  if (mirrorRoot) {
    const dir = join(mirrorRoot, 'skills', safeName)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), rawMarkdown, 'utf8')
  }
  let memMap = memoryVmSkillBodies.get(vm.id)
  if (!memMap) {
    memMap = new Map<string, string>()
    memoryVmSkillBodies.set(vm.id, memMap)
  }
  memMap.set(skillName, rawMarkdown)
  memMap.set(safeName, rawMarkdown)

  const parsed = parseSkillFrontmatterAndBody(rawMarkdown)
  const item: VmSkillSnapshotItem = {
    id: `skill:${skillName}`,
    name: skillName,
    description: parsed.description || `沙箱内自建技能 · ${skillName}`,
    ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
    guestPath: `${GATEWAY_SKILLS_GUEST_ROOT}/${safeName}`,
    origin,
    copiedAt: Date.now(),
    sizeBytes: Buffer.byteLength(rawMarkdown, 'utf8'),
  }
  const idx = vm.gateway.skills.findIndex((s) => s.name === skillName)
  if (idx >= 0) vm.gateway.skills[idx] = item
  else vm.gateway.skills.push(item)
  return item
}

export function removeVmStandaloneAsset(
  workRoot: string,
  vm: VmInstance,
  kind: 'skill' | 'mcp',
  name: string,
): string {
  const mirrorRoot = vmGatewayMirrorDir(workRoot, vm.id)
  if (kind === 'skill') {
    const safeName = sanitizeMountAlias(name, name)
    vm.gateway.skills = vm.gateway.skills.filter((s) => s.name !== name && s.id !== name)
    if (mirrorRoot) {
      rmSync(join(mirrorRoot, 'skills', safeName), { recursive: true, force: true })
    }
    memoryVmSkillBodies.get(vm.id)?.delete(name)
    memoryVmSkillBodies.get(vm.id)?.delete(safeName)
  } else {
    vm.gateway.mcps = vm.gateway.mcps.filter((m) => m.name !== name && m.id !== name)
  }
  const mcpsJson = JSON.stringify(
    {
      vmId: vm.id,
      vmName: vm.name,
      generatedAt: Date.now(),
      servers: Object.fromEntries(vm.gateway.mcps.map((m) => [m.name, m])),
    },
    null,
    2,
  )
  if (mirrorRoot) {
    mkdirSync(mirrorRoot, { recursive: true })
    writeFileSync(join(mirrorRoot, 'mcps.json'), mcpsJson, 'utf8')
  }
  return mcpsJson
}

export function ensureSessionCapabilityLedger(
  vm: VmInstance,
  sessionId: string,
  conversationTitle?: string,
  workspaceGuestPath?: string,
): SessionCapabilityLedger {
  const existing = vm.gateway.sessions[sessionId]
  if (existing) {
    if (conversationTitle && conversationTitle !== existing.conversationTitle) {
      existing.conversationTitle = conversationTitle
    }
    if (workspaceGuestPath && workspaceGuestPath !== existing.workspaceGuestPath) {
      existing.workspaceGuestPath = workspaceGuestPath
    }
    return existing
  }
  const tplId =
    vm.gateway.templates.find((t) => t.id === vm.gateway.defaultTemplateId)?.id ??
    vm.gateway.templates[0]?.id ??
    DEFAULT_ROUTER_TEMPLATE_FULL
  const created: SessionCapabilityLedger = {
    sessionId,
    vmId: vm.id,
    conversationTitle: conversationTitle || `对话 ${sessionId.slice(0, 8)}`,
    workspaceGuestPath: workspaceGuestPath || '/workspace',
    turnCount: 0,
    stepCount: 0,
    templateId: tplId,
    added: [],
    removed: [],
    lastSkillCatalogDigest: null,
    history: [],
    updatedAt: Date.now(),
  }
  vm.gateway.sessions[sessionId] = created
  return created
}

export function appendSessionInjectionEvent(
  ledger: SessionCapabilityLedger,
  input: {
    kind: SessionInjectionKind
    targetId: string
    summary: string
    detail: string
    agentLabel?: string
    turn?: number
    step?: number
  },
): void {
  // De-duplicate consecutive identical catalog_exposed events with same targetId & detail
  if (
    input.kind === 'catalog_exposed' &&
    ledger.history.length > 0 &&
    ledger.history[0].kind === 'catalog_exposed' &&
    ledger.history[0].detail === input.detail
  ) {
    return
  }
  const ev: SessionInjectionEvent = {
    id: makeId('inj'),
    ts: Date.now(),
    turn: input.turn ?? (ledger.turnCount || undefined),
    step: input.step ?? (ledger.stepCount || undefined),
    kind: input.kind,
    targetId: input.targetId,
    summary: input.summary,
    detail: input.detail,
    agentLabel: input.agentLabel || '主 Agent (lead)',
  }
  ledger.history.unshift(ev)
  if (ledger.history.length > 160) {
    ledger.history.length = 160
  }
  ledger.updatedAt = ev.ts
}

export function resolveGroupMembers(
  group: CapabilityGroupRule,
  allCanonicalIds: readonly string[],
): string[] {
  const matched = new Set<string>()
  for (const exp of group.explicitItems) {
    if (allCanonicalIds.includes(exp)) matched.add(exp)
  }
  for (const cid of allCanonicalIds) {
    const rawName = cid.includes(':') ? cid.slice(cid.indexOf(':') + 1) : cid
    for (const rawPref of group.prefixes) {
      const p = rawPref.trim()
      if (!p) continue
      const cleanPref = p.endsWith('*') ? p.slice(0, -1) : p
      if (cid.startsWith(cleanPref) || rawName.startsWith(cleanPref)) {
        matched.add(cid)
      }
    }
  }
  return [...matched]
}

export function expandSessionCapabilitySurface(
  vm: VmInstance,
  sessionId: string,
  conversationTitle?: string,
  workspaceGuestPath?: string,
): ExpandedSessionSurface {
  const ledger = ensureSessionCapabilityLedger(vm, sessionId, conversationTitle, workspaceGuestPath)
  const template =
    vm.gateway.templates.find((t) => t.id === ledger.templateId) ??
    vm.gateway.templates[0] ??
    createDefaultRouterTemplates()[0]

  const catalogMeta: Array<{
    canonicalId: string
    kind: 'skill' | 'mcp' | 'plugin'
    name: string
    description: string
    toolCount: number
    guestPath?: string
    status?: string
    pluginTools?: string[]
  }> = []

  for (const sk of vm.gateway.skills) {
    catalogMeta.push({
      canonicalId: `skill:${sk.name}`,
      kind: 'skill',
      name: sk.name,
      description: sk.description,
      toolCount: 1,
      guestPath: sk.guestPath,
      status: sk.origin === 'agent-created' ? 'Agent 沙箱自建' : 'VM 独立副本',
    })
  }
  for (const mcp of vm.gateway.mcps) {
    catalogMeta.push({
      canonicalId: `mcp:${mcp.name}`,
      kind: 'mcp',
      name: mcp.name,
      description: mcp.description,
      toolCount: Math.max(1, mcp.toolCount || 1),
      status: mcp.status,
    })
  }
  for (const plg of vm.gateway.plugins) {
    catalogMeta.push({
      canonicalId: `plugin:${plg.packageName}`,
      kind: 'plugin',
      name: plg.packageName,
      description: plg.description || plg.displayName,
      toolCount: Math.max(1, plg.exportedTools.length || 1),
      guestPath: plg.guestPath,
      status: plg.origin === 'agent' ? 'Agent 自主安装' : '市场直装入 VM',
      pluginTools: plg.exportedTools,
    })
  }

  const allCanonicalIds = catalogMeta.map((c) => c.canonicalId)
  const templateBaseSet = new Set<string>()
  if (template.mode === 'all') {
    for (const cid of allCanonicalIds) templateBaseSet.add(cid)
  } else {
    for (const it of template.items) {
      if (allCanonicalIds.includes(it)) templateBaseSet.add(it)
    }
    for (const gid of template.groups) {
      const grp = vm.gateway.groups.find((g) => g.id === gid)
      if (grp) {
        for (const m of resolveGroupMembers(grp, allCanonicalIds)) templateBaseSet.add(m)
      }
    }
  }

  const addedSet = new Set(ledger.added)
  const removedSet = new Set(ledger.removed)

  const activeCanonicalIds = new Set<string>()
  const allItems: SessionExposureItemView[] = []

  let fullTokenWeight = 140 // sandbox_router baseline
  let activeTokenWeight = 140

  for (const entry of catalogMeta) {
    const itemWeight = entry.kind === 'skill' ? 75 : entry.toolCount * 260
    fullTokenWeight += itemWeight

    const offlineBlocked =
      entry.kind === 'mcp' && vm.networkMode === 'offline' && entry.status === 'offline-blocked'
    const inBase = templateBaseSet.has(entry.canonicalId)
    const inAdd = addedSet.has(entry.canonicalId)
    const inRem = removedSet.has(entry.canonicalId)
    const exposed = !offlineBlocked && (inBase || inAdd) && !inRem

    if (exposed) {
      activeCanonicalIds.add(entry.canonicalId)
      activeTokenWeight += itemWeight
    }

    let originLabel = '模板默认隐藏'
    if (offlineBlocked) originLabel = '离线策略阻断'
    else if (inRem) originLabel = '本会话已卸载 (Δ-)'
    else if (inAdd && !inBase) originLabel = '本会话动态挂载 (Δ+)'
    else if (exposed) originLabel = template.mode === 'all' ? '全量模板基座' : '模板基座'

    allItems.push({
      canonicalId: entry.canonicalId,
      kind: entry.kind,
      name: entry.name,
      description: entry.description,
      toolCount: entry.toolCount,
      exposed,
      originLabel,
      guestPath: entry.guestPath,
      status: entry.status,
    })
  }

  const activeSkillNames = new Set<string>()
  const unexposedSkillNames = new Set<string>()
  const activeMcpServers = new Set<string>()
  const unexposedMcpServers = new Set<string>()
  const unexposedPluginToolNames = new Set<string>()

  for (const entry of catalogMeta) {
    const isExp = activeCanonicalIds.has(entry.canonicalId)
    if (entry.kind === 'skill') {
      if (isExp) activeSkillNames.add(entry.name)
      else unexposedSkillNames.add(entry.name)
    } else if (entry.kind === 'mcp') {
      const lower = entry.name.toLowerCase()
      if (isExp) activeMcpServers.add(lower)
      else unexposedMcpServers.add(lower)
    } else if (entry.kind === 'plugin' && !isExp) {
      for (const tName of entry.pluginTools ?? []) {
        unexposedPluginToolNames.add(tName)
      }
    }
  }

  const estimatedSavingsPct =
    catalogMeta.length === 0 || fullTokenWeight <= 140
      ? 0
      : Math.max(0, Math.min(95, Math.round((1 - activeTokenWeight / fullTokenWeight) * 100)))

  return {
    ledger,
    template,
    allItems,
    activeCanonicalIds,
    activeSkillNames,
    unexposedSkillNames,
    activeMcpServers,
    unexposedMcpServers,
    unexposedPluginToolNames,
    exposedCount: activeCanonicalIds.size,
    totalCount: catalogMeta.length,
    estimatedSavingsPct,
  }
}

export function mutateSessionCapabilityOverlay(params: {
  vm: VmInstance
  sessionId: string
  action: 'add' | 'remove' | 'switch_template'
  groups?: string[]
  items?: string[]
  templateId?: string
  resetOverlay?: boolean
  actor: 'agent' | 'panel'
  agentLabel?: string
  conversationTitle?: string
}): { changedIds: string[]; surface: ExpandedSessionSurface } {
  const {
    vm,
    sessionId,
    action,
    groups = [],
    items = [],
    templateId,
    resetOverlay = false,
    actor,
    agentLabel,
    conversationTitle,
  } = params
  const ledger = ensureSessionCapabilityLedger(vm, sessionId, conversationTitle)
  const allCanonicalIds = [
    ...vm.gateway.skills.map((s) => `skill:${s.name}`),
    ...vm.gateway.mcps.map((m) => `mcp:${m.name}`),
    ...vm.gateway.plugins.map((p) => `plugin:${p.packageName}`),
  ]

  if (action === 'switch_template') {
    const targetTpl = vm.gateway.templates.find((t) => t.id === templateId || t.name === templateId)
    if (!targetTpl) {
      throw new Error(`未找到指定的路由模板：${templateId}`)
    }
    ledger.templateId = targetTpl.id
    if (resetOverlay) {
      ledger.added = []
      ledger.removed = []
    }
    const surface = expandSessionCapabilitySurface(vm, sessionId, conversationTitle)
    appendSessionInjectionEvent(ledger, {
      kind: 'template_switched',
      targetId: targetTpl.id,
      summary: `${actor === 'agent' ? 'Agent' : '管理面板'}切换路由模板至「${targetTpl.name}」`,
      detail: `当前暴露 ${surface.exposedCount} / ${surface.totalCount} 项能力${resetOverlay ? '（已重置临时增删覆盖层）' : ''}`,
      agentLabel: actor === 'panel' ? '用户面板调控' : agentLabel,
    })
    return { changedIds: [...surface.activeCanonicalIds], surface }
  }

  // Normalize user/agent item strings (accept both `opencli-usage` and `skill:opencli-usage`)
  const resolvedTargets = new Set<string>()
  for (const gid of groups) {
    const grp = vm.gateway.groups.find((g) => g.id === gid || g.name === gid)
    if (grp) {
      for (const m of resolveGroupMembers(grp, allCanonicalIds)) resolvedTargets.add(m)
    } else if (gid.startsWith('mcp:') && allCanonicalIds.includes(gid)) {
      resolvedTargets.add(gid)
    }
  }
  for (const rawItem of items) {
    const trimmed = rawItem.trim()
    if (!trimmed || trimmed === SANDBOX_ROUTER_TOOL_NAME || trimmed === `tool:${SANDBOX_ROUTER_TOOL_NAME}`) {
      continue
    }
    if (allCanonicalIds.includes(trimmed)) {
      resolvedTargets.add(trimmed)
      continue
    }
    for (const prefix of ['skill:', 'mcp:', 'plugin:']) {
      if (allCanonicalIds.includes(`${prefix}${trimmed}`)) {
        resolvedTargets.add(`${prefix}${trimmed}`)
      }
    }
  }

  const addedSet = new Set(ledger.added)
  const removedSet = new Set(ledger.removed)
  const changedIds = [...resolvedTargets]

  if (action === 'add') {
    for (const cid of changedIds) {
      removedSet.delete(cid)
      addedSet.add(cid)
    }
  } else {
    for (const cid of changedIds) {
      addedSet.delete(cid)
      removedSet.add(cid)
    }
  }
  ledger.added = [...addedSet]
  ledger.removed = [...removedSet]

  const surface = expandSessionCapabilitySurface(vm, sessionId, conversationTitle)
  if (changedIds.length > 0) {
    appendSessionInjectionEvent(ledger, {
      kind: actor === 'panel' ? 'panel_mutated' : 'router_mutated',
      targetId: changedIds.join(', '),
      summary: `${actor === 'panel' ? '面板手动' : 'Agent 调用 sandbox_router '}${action === 'add' ? '开启暴露' : '撤回暴露'} (${changedIds.length} 项)`,
      detail: `${action === 'add' ? '已加入 Δ+：' : '已移入 Δ-：'}${changedIds.join(', ')} · 当前暴露 ${surface.exposedCount}/${surface.totalCount}`,
      agentLabel: actor === 'panel' ? '用户面板调控' : agentLabel,
    })
  }
  return { changedIds, surface }
}

export function computeSkillCatalogSha256(
  entries: ReadonlyArray<{ name: string; description?: string; whenToUse?: string }>,
): string {
  const canonical = [...entries]
    .map((e) => ({
      name: String(e.name ?? ''),
      description: String(e.description ?? ''),
      whenToUse: String(e.whenToUse ?? ''),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export async function searchPluginsForVmMarket(
  ctx: any,
  vm: VmInstance,
  queryText: string,
): Promise<MarketPluginSearchEntry[]> {
  const installedSet = new Set(vm.gateway.plugins.map((p) => p.packageName))
  const q = queryText.trim()
  const out: MarketPluginSearchEntry[] = []

  // 1. Try official DSH `ctx.pluginMarket` service first
  let marketSvc: any
  try {
    marketSvc = typeof ctx?.get === 'function' ? ctx.get('pluginMarket') : ctx?.pluginMarket
  } catch {
    marketSvc = undefined
  }

  if (marketSvc && typeof marketSvc.listIndexes === 'function' && typeof marketSvc.search === 'function') {
    try {
      const indexes = await marketSvc.listIndexes()
      const firstUrl = Array.isArray(indexes) && indexes[0]?.url ? String(indexes[0].url) : ''
      if (firstUrl) {
        const res = await marketSvc.search(firstUrl, {
          ...(q ? { text: q } : {}),
          sort: { kind: q ? 'relevance' : 'index' },
          offset: 0,
          limit: 20,
        })
        for (const ent of res?.entries ?? []) {
          const pkgName = String(ent.name ?? '')
          if (!pkgName) continue
          const ver = String(ent.defaultVersion ?? ent.versions?.[0]?.version ?? 'latest')
          const titleObj = ent.title
          const descObj = ent.description
          const pickText = (v: any, fallback: string) =>
            typeof v === 'string'
              ? v
              : typeof v === 'object' && v
                ? String(v['zh-CN'] ?? v.zh ?? v.en ?? Object.values(v)[0] ?? fallback)
                : fallback
          out.push({
            packageName: pkgName,
            version: ver,
            title: pickText(titleObj, pkgName),
            description: pickText(descObj, `DSH 市场插件 · ${pkgName}`),
            author: typeof ent.author === 'string' ? ent.author : ent.author?.name,
            keywords: Array.isArray(ent.keywords) ? ent.keywords.map(String) : [],
            installSpec: ver && ver !== 'latest' ? `${pkgName}@${ver}` : pkgName,
            installedInVm: installedSet.has(pkgName),
          })
        }
      }
    } catch {
      // Fall back to npm registry search below
    }
  }

  // 2. Fallback to public npm registry search for `dsh-plugin` packages when market index is empty/offline
  if (out.length === 0) {
    try {
      const searchTerms = q ? `keywords:dsh-plugin ${q}` : 'keywords:dsh-plugin'
      const npmUrl = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(searchTerms)}&size=15`
      const res = await fetch(npmUrl, { signal: AbortSignal.timeout(6000) })
      if (res.ok) {
        const data = (await res.json()) as { objects?: Array<{ package?: any }> }
        for (const obj of data.objects ?? []) {
          const p = obj.package
          if (!p?.name) continue
          out.push({
            packageName: String(p.name),
            version: String(p.version || 'latest'),
            title: String(p.name),
            description: String(p.description || `NPM DSH 插件 · ${p.name}`),
            author: p.publisher?.username || p.author?.name,
            keywords: Array.isArray(p.keywords) ? p.keywords.map(String) : [],
            installSpec: p.version ? `${p.name}@${p.version}` : String(p.name),
            installedInVm: installedSet.has(String(p.name)),
          })
        }
      }
    } catch {
      // Ignore network fallback failure in air-gapped tests
    }
  }

  // 3. Always allow direct package/spec install entry if user typed an exact package name not yet in results
  if (q && /^[a-z0-9@][a-z0-9._/-]*$/i.test(q) && !out.some((e) => e.packageName === q)) {
    out.unshift({
      packageName: q,
      version: 'latest',
      title: `${q}（按包名直装至沙箱 VM）`,
      description: `在沙箱虚拟机 ${GATEWAY_PLUGINS_GUEST_ROOT} 内直接执行隔离安装`,
      keywords: ['direct-spec'],
      installSpec: q,
      installedInVm: installedSet.has(q),
    })
  }

  return out
}

export function buildSandboxRouterToolDefinition(deps: {
  resolveCallerVmAndRootSession: (agent: Dsh.Agent | undefined) => {
    vm: VmInstance
    rootSessionId: string
    conversationTitle: string
    agentLabel: string
  } | null
  onSurfaceChanged: (agent: Dsh.Agent | undefined, rootSessionId: string) => void
  onPersist: () => void
}): any {
  const wrapOut = (text: string) => ({ text })
  return {
    name: SANDBOX_ROUTER_TOOL_NAME,
    description:
      'Inspect and dynamically mount or unmount isolated Skills, MCP servers, and VM-installed Plugins for the current sandbox conversation (`list_catalog`, `inspect_group`, `add`, `remove`, `switch_template`). Newly added capabilities become immediately callable on the very next step.',
    environment: 'independent',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list_catalog', 'inspect_group', 'add', 'remove', 'switch_template'],
          description:
            'Router action: list_catalog (browse groups/search items), inspect_group (expand group members), add (expose capabilities in this conversation), remove (hide capabilities to save tokens), switch_template (change base template).',
        },
        query: {
          type: 'string',
          description: 'Optional keyword or prefix filter for list_catalog.',
        },
        include_items: {
          type: 'boolean',
          description: 'Whether list_catalog should list individual items in addition to group summaries.',
        },
        group_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Group IDs to inspect when action is inspect_group.',
        },
        groups: {
          type: 'array',
          items: { type: 'string' },
          description: 'Group IDs to mount/unmount when action is add or remove.',
        },
        items: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Canonical capability IDs (e.g. "skill:opencli-usage", "mcp:github", "plugin:pkg") or bare names to mount/unmount.',
        },
        template_id: {
          type: 'string',
          description: 'Target template ID or name when action is switch_template.',
        },
        reset_overlay: {
          type: 'boolean',
          description: 'Optional: clear session Δ+/Δ- overlay when switching template.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      render(_args: unknown, value: any) {
        return [{ type: 'text', text: String(value?.text ?? '') }]
      },
    },
    async execute(args: any, exec: any) {
      const agent: Dsh.Agent | undefined = exec?.agent
      const ctxInfo = deps.resolveCallerVmAndRootSession(agent)
      if (!ctxInfo) {
        return wrapOut('sandbox_router is only active inside Hyper-V sandbox sessions.')
      }
      const { vm, rootSessionId, conversationTitle, agentLabel } = ctxInfo
      const action = String(args?.action || 'list_catalog')
      const surface = expandSessionCapabilitySurface(vm, rootSessionId, conversationTitle)
      const allCanonicalIds = surface.allItems.map((i) => i.canonicalId)

      if (action === 'list_catalog') {
        const q = String(args?.query || '')
          .trim()
          .toLowerCase()
        const includeItems = Boolean(args?.include_items) || Boolean(q)
        const lines: string[] = [
          `Sandbox Capability Gateway — Instance "${vm.name}" · Session "${rootSessionId}"`,
          `Active Template: ${surface.template.name} (${surface.template.id}) · Exposed: ${surface.exposedCount}/${surface.totalCount} (Estimated token savings: ${surface.estimatedSavingsPct}%)`,
          `Available Templates: ${vm.gateway.templates.map((t) => `${t.id} ("${t.name}")`).join(', ')}`,
          '',
          'Capability Groups:',
        ]
        for (const grp of vm.gateway.groups) {
          const members = resolveGroupMembers(grp, allCanonicalIds)
          const activeInGrp = members.filter((m) => surface.activeCanonicalIds.has(m)).length
          lines.push(
            `- [${grp.id}] ${grp.name} (${activeInGrp}/${members.length} active): ${grp.description}`,
          )
        }
        if (includeItems) {
          const matched = surface.allItems.filter(
            (i) =>
              !q ||
              i.canonicalId.toLowerCase().includes(q) ||
              i.name.toLowerCase().includes(q) ||
              i.description.toLowerCase().includes(q),
          )
          lines.push('', q ? `Matching Capabilities for "${q}":` : 'All Capabilities in VM Snapshot:')
          if (matched.length === 0) {
            lines.push('  (no matching capabilities in this VM snapshot)')
          } else {
            for (const item of matched) {
              lines.push(
                `- ${item.canonicalId} [${item.exposed ? 'ACTIVE' : 'HIDDEN'}] (${item.originLabel}): ${item.description}`,
              )
            }
          }
        }
        return wrapOut(lines.join('\n'))
      }

      if (action === 'inspect_group') {
        const reqIds: string[] = Array.isArray(args?.group_ids) ? args.group_ids.map(String) : []
        const lines: string[] = []
        for (const gid of reqIds) {
          const grp = vm.gateway.groups.find((g) => g.id === gid || g.name === gid)
          if (!grp) {
            lines.push(`Group "${gid}": not found.`)
            continue
          }
          const memberSet = new Set(resolveGroupMembers(grp, allCanonicalIds))
          lines.push(`Group [${grp.id}] ${grp.name}:`)
          for (const item of surface.allItems.filter((i) => memberSet.has(i.canonicalId))) {
            lines.push(`  - ${item.canonicalId} [${item.exposed ? 'ACTIVE' : 'HIDDEN'}]: ${item.description}`)
          }
        }
        return wrapOut(lines.join('\n') || 'Pass non-empty group_ids to inspect_group.')
      }

      if (action === 'add' || action === 'remove' || action === 'switch_template') {
        const res = mutateSessionCapabilityOverlay({
          vm,
          sessionId: rootSessionId,
          action,
          groups: Array.isArray(args?.groups) ? args.groups.map(String) : [],
          items: Array.isArray(args?.items) ? args.items.map(String) : [],
          templateId: typeof args?.template_id === 'string' ? args.template_id : undefined,
          resetOverlay: Boolean(args?.reset_overlay),
          actor: 'agent',
          agentLabel,
          conversationTitle,
        })
        deps.onSurfaceChanged(agent, rootSessionId)
        deps.onPersist()
        const activeNow = [...res.surface.activeCanonicalIds]
        return wrapOut(
          [
            `Updated session "${rootSessionId}" capability exposure (${action}).`,
            `Changed items: ${res.changedIds.length > 0 ? res.changedIds.join(', ') : '(none)'}`,
            `Currently active (${activeNow.length}/${res.surface.totalCount}): ${activeNow.join(', ') || '(core tools only)'}`,
            'These capabilities are immediately available on your next step.',
          ].join('\n'),
        )
      }

      throw new Error(`Unsupported sandbox_router action: ${action}`)
    },
  }
}
