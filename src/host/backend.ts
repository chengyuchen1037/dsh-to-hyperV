import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { cpus, homedir, totalmem } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  AGENT_EXT_GUEST_ROOT,
  DEFAULT_NETWORK_BLOCKLIST,
  DEFAULT_ROUTER_TEMPLATE_FULL,
  DEFAULT_SUBNET_CIDR,
  FREQUENT_TOGGLE_THRESHOLD,
  FREQUENT_TOGGLE_WINDOW_MS,
  GATEWAY_MCPS_GUEST_FILE,
  GATEWAY_PLUGINS_GUEST_ROOT,
  GATEWAY_SKILLS_GUEST_ROOT,
  HELPER_PIPE_PATH,
  HOST_ONLY_INTERNAL_SKILLS,
  PACKAGE_NAME,
  SKILLS_MOUNT_ROOT,
  VM_NAME_PREFIX,
  VSOCK_PORTS,
} from '../shared/constants.ts'
import { guestMountPath, isValidIpv4Cidr, sanitizeMountAlias, workspaceMountAlias } from '../shared/paths.ts'
import type {
  ActiveSessionRef,
  BootPhase,
  BridgeStatusView,
  CapabilityBucket,
  CapabilityGroupRule,
  CapabilityItem,
  DirectoryBrowseEntry,
  DirectoryMount,
  GlobalEgressMode,
  GlobalNetworkConfig,
  GuestPluginItem,
  HealthStatus,
  HypervStateSnapshot,
  InfraComponentStatus,
  InfraItemKey,
  InstanceCapabilities,
  MarketPluginSearchEntry,
  MasterSwitchStatus,
  MasterTransitionStep,
  McpPlacement,
  McpSyncItem,
  MountHealthEntry,
  MountPermissionMode,
  NetworkBlockRule,
  RouterTemplate,
  RuntimeInitLogEntry,
  RuntimeStatusSummary,
  SkillSyncItem,
  StorageUsageInfo,
  VmGatewayState,
  VmInstance,
  VmNetworkMode,
  VmPluginItem,
  VmPowerState,
  VmTemplate,
  VmWakeSummary,
  WorkspaceAutoMount,
} from '../shared/types.ts'
import {
  appendSessionInjectionEvent,
  buildAndPersistVmSnapshotFromHost,
  createDefaultGatewayGroups,
  createDefaultRouterTemplates,
  createDefaultVmGatewayState,
  ensureSessionCapabilityLedger,
  mutateSessionCapabilityOverlay,
  removeVmStandaloneAsset,
  searchPluginsForVmMarket,
  type SeedSkillBundlePayload,
  vmGatewayMirrorDir,
  writeVmStandaloneSkillMarkdown,
} from './capability-gateway.ts'
import { RcLedger } from './rc-enforcer.ts'
import { TelemetryService } from './telemetry-service.ts'

export interface HypervPluginConfig {
  masterEnabled?: boolean
  multiVmMode?: boolean
  workRoot?: string
  subnetCidr?: string
  sandboxMode?: boolean
  demoSeed?: boolean
  daemonScriptPath?: string
  stateFilePath?: string
  runtimeBinDir?: string
  fsTcpAddr?: string
  fsControlUrl?: string
}

export interface RawBinaryChannel {
  input: Readable
  output: Writable
  ended: Promise<Error>
  close(): void
}

export interface ToolExecutionContext {
  sessionId: string
  conversationTitle: string
  workspaceGuestPath: string
  agentLabel: string
  agentRole: string
  toolName: string
  rawCommand: string
  ts: number
}

interface PersistedState {
  masterEnabled: boolean
  multiVmMode: boolean
  defaultVmId: string | null
  workRoot: string
  subnetCidr: string
  network: GlobalNetworkConfig
  blocklistInitialized?: boolean
  initialized: boolean
  infraInitialized: Record<InfraItemKey, boolean>
  runtimeLogs?: RuntimeInitLogEntry[]
  vms: VmInstance[]
  templates: VmTemplate[]
  skills: SkillSyncItem[]
  mcps: McpSyncItem[]
  guestPlugins: GuestPluginItem[]
}

function nowMs(): number {
  return Date.now()
}

function safeSlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return s || 'sandbox'
}

function defaultCatalogSkills(): SkillSyncItem[] {
  return [
    {
      name: 'code-review-checklist',
      description: '静态审查与提交变更影响范围核验指南',
      enabled: true,
      guestPath: `${SKILLS_MOUNT_ROOT}/code-review-checklist`,
    },
    {
      name: 'latex-build-pipeline',
      description: '可复现实验文档与 XeLaTeX / BibTeX 编译流程',
      enabled: true,
      guestPath: `${SKILLS_MOUNT_ROOT}/latex-build-pipeline`,
    },
    {
      name: 'data-pipeline-audit',
      description: 'CSV 与 Parquet 实验数据集模式校验规范',
      enabled: false,
      guestPath: `${SKILLS_MOUNT_ROOT}/data-pipeline-audit`,
    },
  ]
}

function defaultCatalogMcps(): McpSyncItem[] {
  return [
    {
      name: 'web-search',
      transport: 'http',
      enabled: true,
      placement: 'host-bridge',
      toolCount: 3,
      offlineCapable: true,
    },
    {
      name: 'context7-docs',
      transport: 'http',
      enabled: true,
      placement: 'host-bridge',
      toolCount: 2,
      offlineCapable: true,
    },
    {
      name: 'sqlite-inspector',
      transport: 'stdio',
      enabled: false,
      placement: 'vm-internal',
      toolCount: 5,
      offlineCapable: false,
    },
  ]
}

function defaultCatalogPlugins(): GuestPluginItem[] {
  return [
    {
      packageName: 'dsh-supermax',
      displayName: 'SuperMax Review Loop',
      kind: 'host-plugin',
      installedInVm: true,
      status: 'active',
      exportedTools: 2,
      lastSyncedAt: null,
      diagnostic: null,
    },
    {
      packageName: 'dsh-academic-tools',
      displayName: 'Academic Artifact Helpers',
      kind: 'host-plugin',
      installedInVm: false,
      status: 'idle',
      exportedTools: 4,
      lastSyncedAt: null,
      diagnostic: null,
    },
  ]
}

function buildDefaultInstanceCapabilities(
  skills: SkillSyncItem[],
  mcps: McpSyncItem[],
  plugins: GuestPluginItem[],
): InstanceCapabilities {
  return {
    skills: skills.map((s) => ({
      id: `sk-${safeSlug(s.name)}`,
      name: s.name,
      description: s.description,
      source: 'dsh',
      mapped: s.enabled,
      guestPath: s.guestPath,
      exposedConversations: [],
    })),
    mcps: mcps.map((m) => ({
      id: `mcp-${safeSlug(m.name)}`,
      name: m.name,
      description:
        m.placement === 'host-bridge'
          ? '经宿主机受控桥接转发（禁止联网实例亦可使用）'
          : '运行于沙箱实例内部的独立 MCP 进程',
      source: m.placement === 'host-bridge' ? 'host-bridge' : 'vm-internal',
      mapped: m.enabled,
      transport: m.transport,
      placement: m.placement,
      toolCount: m.toolCount,
      exposedConversations: [],
    })),
    plugins: plugins
      .filter((p) => p.kind === 'host-plugin')
      .map((p) => ({
        id: `plg-${safeSlug(p.packageName)}`,
        name: p.packageName,
        description: `${p.displayName}（导出 ${p.exportedTools} 个工具）`,
        source: 'dsh',
        mapped: p.installedInVm,
        toolCount: p.exportedTools,
        exposedConversations: [],
      })),
  }
}

function directoryBytesBounded(dirPath: string, depth = 0): number {
  if (depth > 4 || !existsSync(dirPath)) return 0
  let sum = 0
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })
    for (const ent of entries) {
      const full = join(dirPath, ent.name)
      if (ent.isFile()) {
        try {
          sum += statSync(full).size
        } catch {
          // Ignore transient locked files
        }
      } else if (ent.isDirectory()) {
        sum += directoryBytesBounded(full, depth + 1)
      }
    }
  } catch {
    // Ignore unreadable dirs
  }
  return sum
}

const DEMO_SKILL_NAMES = new Set(['code-review-checklist', 'latex-build-pipeline', 'data-pipeline-audit'])
const DEMO_MCP_NAMES = new Set(['web-search', 'context7-docs', 'sqlite-inspector'])
const DEMO_PLUGIN_NAMES = new Set(['dsh-supermax', 'dsh-academic-tools'])

export interface MasterPreFlightProgress {
  checked: number
  total: number
  archivedSkipped: number
  sessionId: string
  title: string
}

export type MasterPreFlightResult =
  | {
      ok: true
      checked: number
      total: number
      archivedSkipped: number
    }
  | {
      ok: false
      checked: number
      total: number
      archivedSkipped: number
      blockingSessionId: string
      blockingSessionTitle: string
      errorDetail: string
    }

export class HypervManager extends EventEmitter {
  readonly version = '0.1.0'
  readonly telemetry: TelemetryService
  readonly rcLedger: RcLedger
  private readonly sandboxMode: boolean
  private readonly daemonScriptPath: string | null
  private stateFilePath: string | null
  private readonly runtimeBinDir: string | null
  private readonly fsTcpAddr: string
  private readonly fsControlUrl: string
  private readonly toggleTimestamps: number[] = []
  private readonly activeDaemons = new Map<string, ChildProcess>()
  private readonly pendingSubagentCwds = new Map<string, string[]>()
  private readonly lastExecByVm = new Map<string, ToolExecutionContext>()
  private readonly lastShellExecByVm = new Map<string, ToolExecutionContext>()
  private readonly skillHostPaths = new Map<string, string>()
  private readonly skillContentFallbacks = new Map<string, string>()
  private rawMcpConfigs: Record<string, any> = {}
  private latestDshCtx: any = null
  private sessionRouterHook: ((rootSessionId: string) => void) | null = null
  private masterPreFlightAuditor:
    | ((
        target: 'on' | 'off',
        onProgress: (info: MasterPreFlightProgress) => void,
      ) => Promise<MasterPreFlightResult>)
    | null = null
  private masterTransitionState: {
    phase: 'switching' | 'error' | null
    target: 'on' | 'off' | null
    failedTarget: 'on' | 'off' | null
    nonArchivedChecked: number
    nonArchivedTotal: number
    archivedSkipped: number
    blockingSessionId: string | null
    blockingSessionTitle: string | null
    errorDetail: string | null
    steps: MasterTransitionStep[]
    updatedAt: number
  } = {
    phase: null,
    target: null,
    failedTarget: null,
    nonArchivedChecked: 0,
    nonArchivedTotal: 0,
    archivedSkipped: 0,
    blockingSessionId: null,
    blockingSessionTitle: null,
    errorDetail: null,
    steps: [],
    updatedAt: nowMs(),
  }
  private runtimeInitBusy = false
  private lastRuntimeError: string | null = null
  private guestUpgrader: ((vmId: string, binaryBase64: string) => Promise<void>) | null = null
  private fsProcess: ChildProcess | null = null
  private pollingMetrics = false
  private state: PersistedState
  private helperConnected = false
  private vmmsRunning = false
  private bridgeRegistered = false
  private virtualSwitchReady = false
  private egressProxyReady = false
  private pollTimer: ReturnType<typeof setInterval> | null = null

  constructor(config: HypervPluginConfig = {}) {
    super()
    this.sandboxMode =
      config.sandboxMode === true ||
      process.env.DSH_HYPERV_SANDBOX_MODE === '1' ||
      process.platform !== 'win32'
    this.daemonScriptPath = config.daemonScriptPath ?? this.resolveOfficialDaemonPath()
    this.runtimeBinDir = this.resolveRuntimeBinDir(config.runtimeBinDir)
    this.fsTcpAddr = config.fsTcpAddr || '127.0.0.1:15902'
    this.fsControlUrl = config.fsControlUrl || 'http://127.0.0.1:15903'

    const workRoot =
      config.workRoot ||
      process.env.DSH_HYPERV_WORK_ROOT ||
      (this.sandboxMode ? '<WorkRoot>' : resolve(process.cwd(), '.hyperv-data'))
    this.stateFilePath =
      config.stateFilePath ??
      process.env.DSH_HYPERV_STATE_FILE ??
      (workRoot && !workRoot.startsWith('<') ? join(workRoot, 'state.json') : null)
    const dbPath =
      workRoot && !workRoot.startsWith('<') ? join(workRoot, 'metrics', 'telemetry.sqlite') : ':memory:'
    const walPath = workRoot && !workRoot.startsWith('<') ? join(workRoot, 'vms', 'rc-ledger.wal') : null

    this.telemetry = new TelemetryService(dbPath)
    this.rcLedger = new RcLedger(walPath)

    const loaded = this.loadPersistedState()
    if (loaded) {
      this.state = this.migrateState(loaded, workRoot)
      // Ensure power spans match persisted/initial VM state immediately
      for (const vm of this.state.vms) {
        if (vm.initState === 'initialized') {
          const spanState = vm.state === 'running' ? 'running' : vm.state === 'paused' ? 'paused' : 'off'
          this.telemetry.recordPowerTransition(vm.id, spanState)
        }
      }
    } else {
      const skills = this.sandboxMode ? defaultCatalogSkills() : []
      const mcps = this.sandboxMode ? defaultCatalogMcps() : []
      const guestPlugins: GuestPluginItem[] = []
      this.state = {
        masterEnabled: config.masterEnabled ?? false,
        multiVmMode: true,
        defaultVmId: null,
        workRoot,
        subnetCidr: config.subnetCidr || DEFAULT_SUBNET_CIDR,
        network: {
          egressMode: 'vsock-proxy',
          subnetCidr: config.subnetCidr || DEFAULT_SUBNET_CIDR,
          blocklist: DEFAULT_NETWORK_BLOCKLIST.map((r) => ({ ...r, builtin: false })),
        },
        blocklistInitialized: true,
        initialized: false,
        infraInitialized: {
          helper: false,
          hyperv: false,
          bridge: false,
          network: false,
        },
        runtimeLogs: [],
        vms: [],
        templates: [],
        skills,
        mcps,
        guestPlugins,
      }
      if (config.demoSeed || process.env.DSH_HYPERV_DEMO_SEED === '1') {
        this.seedDemoWorkspace()
      }
    }

    if (this.sandboxMode) {
      this.helperConnected = this.state.infraInitialized.helper
      this.vmmsRunning = this.state.infraInitialized.hyperv
      this.bridgeRegistered = this.state.infraInitialized.bridge
      this.virtualSwitchReady = this.state.infraInitialized.network
      this.egressProxyReady = this.state.infraInitialized.network
    }
  }

  isSandboxMode(): boolean {
    return this.sandboxMode
  }

  setGuestUpgrader(fn: ((vmId: string, binaryBase64: string) => Promise<void>) | null): void {
    this.guestUpgrader = fn
  }

  attachDshContext(ctx: any): void {
    this.latestDshCtx = ctx
  }

  setSessionRouterHook(fn: ((rootSessionId: string) => void) | null): void {
    this.sessionRouterHook = fn
  }

  setMasterPreFlightAuditor(
    fn:
      | ((
          target: 'on' | 'off',
          onProgress: (info: MasterPreFlightProgress) => void,
        ) => Promise<MasterPreFlightResult>)
      | null,
  ): void {
    this.masterPreFlightAuditor = fn
  }

  getWorkRoot(): string {
    return this.state.workRoot
  }

  getVmRef(vmId: string): VmInstance | undefined {
    return this.state.vms.find((v) => v.id === vmId)
  }

  persistGatewayQuietly(): void {
    this.persist()
  }

  emitGatewayStateChanged(): void {
    this.emitState()
  }

  private async ensureGuestAgentUpToDate(vm: VmInstance, reportedVersion?: string): Promise<void> {
    const targetGuestAgentVersion = '0.1.0'
    if (this.sandboxMode || !this.guestUpgrader || reportedVersion === targetGuestAgentVersion) return
    if (!this.runtimeBinDir) return
    const binPath = join(this.runtimeBinDir, 'hv-guest-agent')
    if (!existsSync(binPath)) return
    try {
      const bytes = readFileSync(binPath)
      await this.guestUpgrader(vm.id, bytes.toString('base64'))
    } catch {
      // Non-fatal fallback if guest daemon channel is temporarily busy
    }
  }

  /**
   * Synchronizes real host-installed Skills and MCP servers from the live DSH Context into
   * `this.state` as the host seed catalog for newly created VMs or manual `+ 从宿主补复制副本`.
   * Zero Host Plugin Mapping: host plugins are NEVER mapped into VMs.
   * Host-Delete/Edit Immunity: existing VMs' standalone `vm.gateway` snapshots are NEVER overwritten
   * or pruned when host skills/MCPs are deleted or edited!
   */
  async syncHostCatalogFromDsh(ctx: any): Promise<void> {
    this.latestDshCtx = ctx
    if (this.sandboxMode) return

    let changed = false
    // 1. Discover live Skills from BOTH `ctx.skills.list` AND user filesystem roots (`~/.agents/skills`, `$DSH_HOME/skills`)
    const discoveredSkills = new Map<
      string,
      { name: string; description: string; hostPath?: string; hostOnly?: boolean }
    >()
    let skillsSvc: any
    try {
      skillsSvc = typeof ctx?.get === 'function' ? ctx.get('skills') : ctx?.skills
    } catch {
      skillsSvc = undefined
    }
    try {
      if (typeof skillsSvc?.list === 'function') {
        const list = await skillsSvc.list({ cwd: process.cwd() })
        if (Array.isArray(list)) {
          for (const entry of list) {
            const name = String(entry?.name ?? '').trim()
            if (!name) continue
            let hostDir: string | undefined
            try {
              if (typeof skillsSvc?.get === 'function') {
                const def = await skillsSvc.get(name)
                if (def?.resourceBase?.kind === 'directory' && typeof def.resourceBase.path === 'string') {
                  hostDir = def.resourceBase.path
                }
                if (typeof def?.content === 'string' && def.content.trim()) {
                  this.skillContentFallbacks.set(
                    name,
                    `---\nname: ${name}\ndescription: ${String(def.description || entry?.description || name).replace(/\r?\n/g, ' ')}\n---\n\n${def.content}`,
                  )
                }
              }
            } catch {
              // Ignore per-skill lookup failure
            }
            if (hostDir) this.skillHostPaths.set(name, hostDir)
            const hostOnly = HOST_ONLY_INTERNAL_SKILLS.has(name)
            discoveredSkills.set(name, {
              name,
              description:
                (hostOnly ? '[宿主专属 · 默认不复制] ' : '') +
                (String(entry?.description ?? '').trim() || `DSH 技能 · ${name}`),
              hostPath: hostDir,
              hostOnly,
            })
          }
        }
      }
    } catch {
      // Ignore skill discovery error before service init
    }

    // Always scan `~/.agents/skills` and `$DSH_HOME/skills` so user-installed filesystem skills
    // are never skipped when global runtime skills (`discoveredSkills.size > 0`) already registered.
    const fsRoots = [
      join(process.env.AGENTS_HOME || join(homedir(), '.agents'), 'skills'),
      join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills'),
    ]
    for (const root of fsRoots) {
      if (!existsSync(root)) continue
      try {
        for (const ent of readdirSync(root, { withFileTypes: true })) {
          if (!ent.isDirectory() && !ent.isSymbolicLink()) continue
          const dirFull = join(root, ent.name)
          const mdPath = join(dirFull, 'SKILL.md')
          if (!existsSync(mdPath)) continue
          this.skillHostPaths.set(ent.name, dirFull)
          const existing = discoveredSkills.get(ent.name)
          if (existing) {
            existing.hostPath = existing.hostPath || dirFull
            continue
          }
          let desc = `宿主已安装技能 · ${ent.name}`
          try {
            const raw = readFileSync(mdPath, 'utf8')
            const m = raw.match(/^description:\s*["']?([^\r\n"']+)/m)
            if (m?.[1]?.trim()) desc = m[1].trim().slice(0, 140)
          } catch {
            // Ignore malformed frontmatter
          }
          const hostOnly = HOST_ONLY_INTERNAL_SKILLS.has(ent.name)
          discoveredSkills.set(ent.name, {
            name: ent.name,
            description: (hostOnly ? '[宿主专属 · 默认不复制] ' : '') + desc,
            hostPath: dirFull,
            hostOnly,
          })
        }
      } catch {
        // Ignore unreadable skill directory
      }
    }

    const prevMap = new Map(this.state.skills.map((s) => [s.name, s]))
    const nextSkills: SkillSyncItem[] = [...discoveredSkills.values()].map((s) => {
      const prev = prevMap.get(s.name)
      const defaultEnabled = !s.hostOnly
      return {
        name: s.name,
        description: s.description,
        enabled: prev ? (s.hostOnly && prev.guestPath === '' ? false : prev.enabled) : defaultEnabled,
        guestPath: `${GATEWAY_SKILLS_GUEST_ROOT}/${sanitizeMountAlias(s.name, s.name)}`,
        hostPath: s.hostPath,
      }
    })
    if (JSON.stringify(nextSkills) !== JSON.stringify(this.state.skills)) {
      this.state.skills = nextSkills
      changed = true
    }

    // 2. Discover live MCP servers + raw configs from `ctx.mcpManager`
    try {
      const mcpSvc = typeof ctx?.get === 'function' ? ctx.get('mcpManager') : ctx?.mcpManager
      try {
        const cfgServers =
          mcpSvc?.config?.servers?.get?.() ?? mcpSvc?.config?.get?.()?.servers ?? mcpSvc?.servers
        if (cfgServers && typeof cfgServers === 'object' && !Array.isArray(cfgServers)) {
          this.rawMcpConfigs = { ...cfgServers }
        }
      } catch {
        // Ignore raw config inspection failure
      }

      if (typeof mcpSvc?.list === 'function') {
        const list = mcpSvc.list()
        if (Array.isArray(list)) {
          let allTools: Array<{ name?: string }> = []
          try {
            const toolsSvc = typeof ctx?.get === 'function' ? ctx.get('tools') : ctx?.tools
            if (typeof toolsSvc?.getAll === 'function') {
              allTools = toolsSvc.getAll(ctx)
            }
          } catch {
            allTools = []
          }
          const prevMcpMap = new Map(this.state.mcps.map((m) => [m.name, m]))
          const nextMcps: McpSyncItem[] = list.map((srv: any) => {
            const name = String(srv?.name ?? '')
            const lower = name.toLowerCase()
            const toolCount = allTools.filter((t) =>
              String(t?.name ?? '')
                .toLowerCase()
                .startsWith(`mcp__${lower}__`),
            ).length
            const prev = prevMcpMap.get(name)
            const rawCfg = this.rawMcpConfigs[name] ?? {}
            const inferredTransport: 'stdio' | 'sse' | 'http' = rawCfg?.command
              ? 'stdio'
              : rawCfg?.transport === 'sse'
                ? 'sse'
                : (prev?.transport ?? 'http')
            const placement: McpPlacement = prev?.placement ?? 'host-bridge'
            return {
              name,
              transport: inferredTransport,
              enabled: prev?.enabled ?? srv?.status?.state !== 'disabled',
              placement,
              toolCount,
              offlineCapable: placement === 'host-bridge' || inferredTransport === 'stdio',
            }
          })
          if (JSON.stringify(nextMcps) !== JSON.stringify(this.state.mcps)) {
            this.state.mcps = nextMcps
            changed = true
          }
        }
      }
    } catch {
      // Ignore MCP discovery failure
    }

    // 3. Zero Host Plugin Mapping (`彻底取消宿主插件映射`): never map host plugins!
    if (this.state.guestPlugins.length > 0) {
      this.state.guestPlugins = []
      changed = true
    }

    if (changed) this.emitState()
  }

  private normalizeVmGatewayState(rawGw: Partial<VmGatewayState> | undefined): VmGatewayState {
    const base = createDefaultVmGatewayState(rawGw?.autoSeedOnInit !== false)
    if (!rawGw || typeof rawGw !== 'object') return base
    const groups =
      Array.isArray(rawGw.groups) && rawGw.groups.length > 0 ? rawGw.groups : createDefaultGatewayGroups()
    const templates =
      Array.isArray(rawGw.templates) && rawGw.templates.length > 0
        ? rawGw.templates
        : createDefaultRouterTemplates()
    return {
      seededAt: typeof rawGw.seededAt === 'number' ? rawGw.seededAt : null,
      autoSeedOnInit: rawGw.autoSeedOnInit !== false,
      defaultTemplateId:
        typeof rawGw.defaultTemplateId === 'string' && templates.some((t) => t.id === rawGw.defaultTemplateId)
          ? rawGw.defaultTemplateId
          : DEFAULT_ROUTER_TEMPLATE_FULL,
      skills: Array.isArray(rawGw.skills) ? rawGw.skills : [],
      mcps: Array.isArray(rawGw.mcps) ? rawGw.mcps : [],
      plugins: Array.isArray(rawGw.plugins) ? rawGw.plugins : [],
      groups,
      templates,
      sessions: rawGw.sessions && typeof rawGw.sessions === 'object' ? rawGw.sessions : {},
    }
  }

  private migrateState(raw: Partial<PersistedState>, fallbackWorkRoot: string): PersistedState {
    const rawSkills = Array.isArray(raw.skills) ? raw.skills : []
    const rawMcps = Array.isArray(raw.mcps) ? raw.mcps : []

    const skills = this.sandboxMode
      ? rawSkills.length
        ? rawSkills
        : defaultCatalogSkills()
      : rawSkills.filter((s) => !DEMO_SKILL_NAMES.has(s.name))
    const mcps = this.sandboxMode
      ? rawMcps.length
        ? rawMcps
        : defaultCatalogMcps()
      : rawMcps.filter((m) => !DEMO_MCP_NAMES.has(m.name))
    const guestPlugins: GuestPluginItem[] = []
    const wasInit = Boolean(raw.initialized)
    const infraInitialized: Record<InfraItemKey, boolean> = raw.infraInitialized ?? {
      helper: wasInit,
      hyperv: wasInit,
      bridge: wasInit,
      network: wasInit,
    }
    const subnetCidr = raw.network?.subnetCidr || raw.subnetCidr || DEFAULT_SUBNET_CIDR
    let finalRules: NetworkBlockRule[]
    if (raw.blocklistInitialized === true && Array.isArray(raw.network?.blocklist)) {
      finalRules = raw.network.blocklist
        .filter((r) => r && isValidIpv4Cidr(r.cidr))
        .map((r) => ({ ...r, builtin: false }))
    } else if (Array.isArray(raw.network?.blocklist) && raw.network.blocklist.length > 0) {
      finalRules = raw.network.blocklist
        .filter((r) => r && isValidIpv4Cidr(r.cidr))
        .map((r) => ({ ...r, builtin: false }))
    } else {
      finalRules = DEFAULT_NETWORK_BLOCKLIST.map((r) => ({ ...r, builtin: false }))
    }

    for (const sk of skills) {
      if (sk.hostPath) this.skillHostPaths.set(sk.name, sk.hostPath)
    }

    let workRoot = raw.workRoot || fallbackWorkRoot
    if (fallbackWorkRoot && !fallbackWorkRoot.startsWith('<') && workRoot.startsWith('<')) {
      workRoot = fallbackWorkRoot
    }

    const vms: VmInstance[] = (raw.vms ?? []).map((v) => {
      const normalized: VmInstance = {
        ...v,
        initState: v.initState ?? 'initialized',
        initPhase: v.initPhase ?? 'ready',
        allowAgentInstall: v.allowAgentInstall ?? true,
        mounts: Array.isArray(v.mounts) ? v.mounts : [],
        workspaceMounts: Array.isArray(v.workspaceMounts)
          ? v.workspaceMounts.map((w) => ({
              ...w,
              activeSessions: this.sandboxMode && Array.isArray(w.activeSessions) ? w.activeSessions : [],
            }))
          : [],
        activeSessions: this.sandboxMode && Array.isArray(v.activeSessions) ? v.activeSessions : [],
        capabilities: v.capabilities ?? buildDefaultInstanceCapabilities(skills, mcps, guestPlugins),
        gateway: this.normalizeVmGatewayState((v as any).gateway),
      }
      // Migrate legacy pre-v0.1.0 VMs that had no gateway snapshot yet
      if (
        normalized.gateway.seededAt === null &&
        normalized.gateway.skills.length === 0 &&
        normalized.capabilities.skills.length > 0
      ) {
        buildAndPersistVmSnapshotFromHost({
          workRoot,
          vm: normalized,
          hostSkills: skills,
          getHostSkillDir: (n) => this.getSkillHostPath(n),
          getHostSkillContentFallback: (n) => this.skillContentFallbacks.get(n),
          hostMcps: mcps,
          rawMcpConfigs: this.rawMcpConfigs,
        })
      }
      return normalized
    })

    return {
      masterEnabled: Boolean(raw.masterEnabled),
      multiVmMode: true,
      defaultVmId: raw.defaultVmId ?? vms.find((x) => x.initState === 'initialized')?.id ?? null,
      workRoot,
      subnetCidr,
      network: {
        egressMode: raw.network?.egressMode === 'nat-acl' ? 'nat-acl' : 'vsock-proxy',
        subnetCidr,
        blocklist: finalRules,
      },
      blocklistInitialized: true,
      initialized: Object.values(infraInitialized).every(Boolean),
      infraInitialized,
      runtimeLogs: Array.isArray(raw.runtimeLogs) ? raw.runtimeLogs.slice(-120) : [],
      vms,
      templates: Array.isArray(raw.templates) ? raw.templates : [],
      skills,
      mcps,
      guestPlugins,
    }
  }

  private resolveRuntimeBinDir(override?: string): string | null {
    const here = dirname(fileURLToPath(import.meta.url))
    const candidates = [
      override,
      process.env.DSH_HYPERV_RUNTIME_BIN,
      resolve(here, '..', 'runtime', 'bin'),
      resolve(here, '..', '..', 'runtime', 'bin'),
      resolve(process.cwd(), 'runtime', 'bin'),
    ].filter((v): v is string => Boolean(v))
    for (const dir of candidates) {
      if (existsSync(join(dir, 'hv-fsd.exe'))) return dir
    }
    return candidates[0] ?? null
  }

  private resolveOfficialDaemonPath(): string | null {
    const candidates = [
      process.env.DSH_ENVIRONMENT_DAEMON_PATH,
      '/opt/dsh-lab/node_modules/@deepseek-ai/dsh-environment/lib/daemon.js',
    ].filter((v): v is string => Boolean(v))
    for (const p of candidates) {
      if (existsSync(p)) return p
    }
    return null
  }

  private loadPersistedState(): PersistedState | null {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return null
    try {
      return JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as PersistedState
    } catch {
      return null
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return
    mkdirSync(dirname(this.stateFilePath), { recursive: true })
    writeFileSync(this.stateFilePath, JSON.stringify(this.state, null, 2), 'utf8')
  }

  private computeStorageUsage(): StorageUsageInfo {
    const wr = this.state.workRoot
    if (!wr || wr.startsWith('<')) {
      const tplGB = this.state.templates.reduce((acc, t) => acc + t.sizeGB, 0)
      const vmGB = this.state.vms.reduce((acc, v) => acc + v.diskUsedGB, 0)
      const sb = Number((tplGB + vmGB).toFixed(1))
      return {
        drive: 'Sandbox Volume',
        totalGB: 512,
        usedGB: Number((148.4 + sb).toFixed(1)),
        freeGB: Number((512 - 148.4 - sb).toFixed(1)),
        sandboxGB: sb,
      }
    }

    try {
      const abs = resolve(wr)
      const rootDrive = parse(abs).root || abs.slice(0, 3)
      const probePath = existsSync(abs) ? abs : existsSync(dirname(abs)) ? dirname(abs) : rootDrive
      const st = statfsSync(probePath)
      const totalBytes = Number(st.bsize) * Number(st.blocks)
      const freeBytes = Number(st.bsize) * Number(st.bavail)
      const usedBytes = Math.max(0, totalBytes - freeBytes)
      const sbBytes =
        directoryBytesBounded(join(abs, 'templates')) +
        directoryBytesBounded(join(abs, 'vms')) +
        directoryBytesBounded(join(abs, 'metrics'))
      const gb = 1024 * 1024 * 1024
      return {
        drive: rootDrive,
        totalGB: Number((totalBytes / gb).toFixed(1)),
        usedGB: Number((usedBytes / gb).toFixed(1)),
        freeGB: Number((freeBytes / gb).toFixed(1)),
        sandboxGB: Number((sbBytes / gb).toFixed(2)),
      }
    } catch {
      return {
        drive: wr.slice(0, 3) || '/',
        totalGB: 0,
        usedGB: 0,
        freeGB: 0,
        sandboxGB: 0,
      }
    }
  }

  private computeInfraSnapshot(): Record<InfraItemKey, InfraComponentStatus> {
    const init = this.state.infraInitialized
    const mk = (
      key: InfraItemKey,
      liveOk: boolean,
      readyDetail: string,
      uninitDetail: string,
      errDetail: string,
    ): InfraComponentStatus => {
      if (!init[key]) {
        return { key, state: 'uninitialized', detail: uninitDetail }
      }
      if (liveOk) {
        return { key, state: 'ready', detail: readyDetail }
      }
      return { key, state: 'error', detail: errDetail }
    }

    const netOk =
      this.state.network.egressMode === 'vsock-proxy'
        ? this.egressProxyReady || this.helperConnected
        : this.virtualSwitchReady

    return {
      helper: mk(
        'helper',
        this.helperConnected,
        '本地特权命名管道服务已建立',
        '尚未初始化本地特权管道服务',
        'Helper 服务未响应，请点击初始化修复',
      ),
      hyperv: mk(
        'hyperv',
        this.vmmsRunning,
        'Hyper-V 虚拟化服务连接测试正常',
        '尚未执行本地 Hyper-V 服务连接测试',
        '未检测到运行中的 Hyper-V 引擎服务，请点击初始化自检',
      ),
      bridge: mk(
        'bridge',
        this.bridgeRegistered,
        'AF_HYPERV 5001–5005 沙箱桥梁已注册',
        '尚未建立宿主机与沙箱通信桥梁',
        'vsock 通信服务注册缺失，请点击初始化重建',
      ),
      network: mk(
        'network',
        netOk,
        `${this.state.network.egressMode === 'vsock-proxy' ? 'vsock 受控直连网关' : 'Hyper-V 交换机端口 ACL'}（${this.state.network.blocklist.length} 条屏蔽规则）已建立`,
        '尚未初始化沙箱隔离网络与网段屏蔽策略',
        '隔离网络组件异常，请点击初始化重建',
      ),
    }
  }

  private seedDemoWorkspace(): void {
    const now = nowMs()
    const skills = defaultCatalogSkills()
    const mcps = defaultCatalogMcps()
    const guestPlugins = defaultCatalogPlugins()

    const baseTemplate: VmTemplate = {
      id: 'tpl-ubuntu-2404-base',
      name: 'ubuntu-24.04-dsh-base',
      osLabel: 'Ubuntu 24.04 LTS Cloud (Gen2 UEFI)',
      nodeVersion: 'v24.23.0',
      sizeGB: 3.5,
      sha256: createHash('sha256').update('ubuntu-24.04-dsh-base-0.0.3').digest('hex').slice(0, 12),
      readonly: true,
      source: 'official',
      createdAt: now - 3 * 24 * 3600 * 1000,
    }
    const mlTemplate: VmTemplate = {
      id: 'tpl-python-sci',
      name: 'ubuntu-24.04-python-sci',
      osLabel: 'Ubuntu 24.04 LTS · Python 3.12 + TeX',
      nodeVersion: 'v24.23.0',
      sizeGB: 5.4,
      sha256: createHash('sha256').update('ubuntu-24.04-python-sci-0.0.3').digest('hex').slice(0, 12),
      readonly: true,
      source: 'imported',
      createdAt: now - 24 * 3600 * 1000,
    }

    const primaryCaps = buildDefaultInstanceCapabilities(skills, mcps, guestPlugins)
    primaryCaps.skills[0].exposedConversations = [
      { sessionId: 'sess-demo-verify', title: '工作区目录与网络连通性验证', exposedAt: now - 15 * 60_000 },
      { sessionId: 'sess-demo-audit', title: '依赖包安全与环境探测检查', exposedAt: now - 45 * 60_000 },
    ]
    primaryCaps.skills.push({
      id: 'sk-agent-table',
      name: 'latex-table-formatter',
      description: '由 Agent 在沙箱内自主安装的表格规范化 Skill',
      source: 'agent',
      mapped: true,
      guestPath: `${AGENT_EXT_GUEST_ROOT}/skills/latex-table-formatter`,
      exposedConversations: [
        { sessionId: 'sess-demo-verify', title: '工作区目录与网络连通性验证', exposedAt: now - 8 * 60_000 },
      ],
    })
    primaryCaps.mcps[0].exposedConversations = [
      { sessionId: 'sess-demo-verify', title: '工作区目录与网络连通性验证', exposedAt: now - 14 * 60_000 },
    ]
    primaryCaps.mcps.push({
      id: 'mcp-agent-bibtex',
      name: 'arxiv-bibtex-helper',
      description: '由 Agent 在沙箱内安装的文献引用校验 MCP 服务',
      source: 'agent',
      mapped: true,
      transport: 'stdio',
      placement: 'vm-internal',
      toolCount: 3,
      exposedConversations: [
        { sessionId: 'sess-demo-audit', title: '依赖包安全与环境探测检查', exposedAt: now - 22 * 60_000 },
      ],
    })
    primaryCaps.plugins[0].exposedConversations = [
      { sessionId: 'sess-demo-verify', title: '工作区目录与网络连通性验证', exposedAt: now - 12 * 60_000 },
    ]
    primaryCaps.plugins.push({
      id: 'plg-agent-profiler',
      name: 'agent-ext/csv-profiler',
      description: '由 Agent 在沙箱内安装的数据分布统计插件（导出 2 个工具）',
      source: 'agent',
      mapped: true,
      toolCount: 2,
      exposedConversations: [
        { sessionId: 'sess-demo-verify', title: '工作区目录与网络连通性验证', exposedAt: now - 6 * 60_000 },
      ],
    })

    const primaryVm: VmInstance = {
      id: 'vm-ubuntu-dev',
      name: 'ubuntu-dev',
      hypervName: `${VM_NAME_PREFIX}ubuntu-dev`,
      templateId: baseTemplate.id,
      templateName: baseTemplate.name,
      cpuCount: 4,
      memoryMB: 8192,
      diskGB: 64,
      diskUsedGB: 6.4,
      state: 'running',
      initState: 'initialized',
      initPhase: 'ready',
      networkMode: 'online',
      allowAgentInstall: true,
      mounts: [
        {
          id: 'mnt-webapp',
          hostPath: '<WorkRoot>/projects/webapp',
          alias: 'webapp',
          mode: 'rw',
          mounted: true,
        },
        {
          id: 'mnt-corpus',
          hostPath: '<WorkRoot>/datasets/corpus',
          alias: 'corpus',
          mode: 'rc',
          mounted: true,
          createdCount: 4,
        },
        {
          id: 'mnt-specs',
          hostPath: '<WorkRoot>/docs/reference-specs',
          alias: 'specs',
          mode: 'ro',
          mounted: true,
        },
      ],
      workspaceMounts: [
        {
          id: 'ws-demo-1',
          workspaceTitle: 'webapp-workspace',
          hostPath: '<WorkRoot>/workspaces/webapp',
          alias: 'ws-webapp-4b2e81',
          guestPath: '/workspace/ws-webapp-4b2e81',
          mounted: true,
          activeSessions: [
            {
              sessionId: 'sess-demo-verify',
              title: '工作区目录与网络连通性验证',
              workspaceTitle: 'webapp-workspace',
            },
            {
              sessionId: 'sess-demo-audit',
              title: '依赖包安全与环境探测检查',
              workspaceTitle: 'webapp-workspace',
            },
          ],
        },
      ],
      activeSessions: [
        {
          sessionId: 'sess-demo-verify',
          title: '工作区目录与网络连通性验证',
          workspaceTitle: 'webapp-workspace',
        },
        {
          sessionId: 'sess-demo-audit',
          title: '依赖包安全与环境探测检查',
          workspaceTitle: 'webapp-workspace',
        },
      ],
      capabilities: primaryCaps,
      gateway: createDefaultVmGatewayState(true),
      createdAt: now - 2 * 24 * 3600 * 1000,
      lastStartedAt: now - 12 * 60 * 1000,
      daemonConnected: true,
      vsockLatencyMs: 0.4,
    }
    buildAndPersistVmSnapshotFromHost({
      workRoot: '<WorkRoot>',
      vm: primaryVm,
      hostSkills: skills,
      getHostSkillDir: () => undefined,
      hostMcps: mcps,
    })
    writeVmStandaloneSkillMarkdown(
      '<WorkRoot>',
      primaryVm,
      'latex-table-formatter',
      '---\nname: latex-table-formatter\ndescription: 由 Agent 在沙箱内自主安装的表格规范化 Skill\n---\n\n# latex-table-formatter\n\nFormat academic tables cleanly.\n',
      'agent-created',
    )
    primaryVm.gateway.plugins.push({
      id: 'plg-sandbox-git-helper',
      packageName: 'dsh-sandbox-git-helper',
      version: '0.2.1',
      displayName: 'Sandbox Git Workflow Helper',
      description: '在沙箱 VM 内部直装的 Git 审查与变更分析插件',
      origin: 'market',
      guestPath: `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/dsh-sandbox-git-helper`,
      exportedTools: ['sandbox_git_summary'],
      exportedSkills: [],
      installedAt: now - 12 * 60_000,
      status: 'active',
      diagnostic: null,
    })
    const demoLedger1 = ensureSessionCapabilityLedger(
      primaryVm,
      'sess-demo-verify',
      '工作区目录与网络连通性验证',
      '/workspace/ws-webapp-4b2e81',
    )
    demoLedger1.turnCount = 2
    demoLedger1.stepCount = 4
    appendSessionInjectionEvent(demoLedger1, {
      kind: 'catalog_exposed',
      targetId: 'skill:code-review-checklist, skill:latex-build-pipeline',
      summary: '向会话同步 <available_skills> 目录（2 项）',
      detail: '已暴露：code-review-checklist, latex-build-pipeline',
      turn: 1,
      step: 1,
    })
    const demoLedger2 = ensureSessionCapabilityLedger(
      primaryVm,
      'sess-demo-audit',
      '依赖包安全与环境探测检查',
      '/workspace/ws-webapp-4b2e81',
    )
    demoLedger2.templateId = 'tpl-router-minimal'
    demoLedger2.added = ['skill:data-pipeline-audit']
    appendSessionInjectionEvent(demoLedger2, {
      kind: 'router_mutated',
      targetId: 'skill:data-pipeline-audit',
      summary: 'Agent 调用 sandbox_router 开启暴露 (1 项)',
      detail: '已加入 Δ+：skill:data-pipeline-audit',
      turn: 1,
      step: 2,
    })

    const secondaryVm: VmInstance = {
      id: 'vm-sec-audit',
      name: 'sec-audit-offline',
      hypervName: `${VM_NAME_PREFIX}sec-audit-offline`,
      templateId: baseTemplate.id,
      templateName: baseTemplate.name,
      cpuCount: 2,
      memoryMB: 4096,
      diskGB: 40,
      diskUsedGB: 4.1,
      state: 'paused',
      initState: 'initialized',
      initPhase: 'ready',
      networkMode: 'offline',
      allowAgentInstall: false,
      mounts: [
        {
          id: 'mnt-samples',
          hostPath: '<WorkRoot>/datasets/readonly-samples',
          alias: 'samples',
          mode: 'ro',
          mounted: false,
        },
      ],
      workspaceMounts: [],
      activeSessions: [],
      capabilities: buildDefaultInstanceCapabilities(skills, mcps, []),
      gateway: createDefaultVmGatewayState(true),
      createdAt: now - 18 * 3600 * 1000,
      lastStartedAt: now - 2 * 3600 * 1000,
      daemonConnected: false,
      vsockLatencyMs: null,
    }
    buildAndPersistVmSnapshotFromHost({
      workRoot: '<WorkRoot>',
      vm: secondaryVm,
      hostSkills: skills,
      getHostSkillDir: () => undefined,
      hostMcps: mcps,
    })

    this.state = {
      masterEnabled: true,
      multiVmMode: true,
      defaultVmId: primaryVm.id,
      workRoot: '<WorkRoot>',
      subnetCidr: DEFAULT_SUBNET_CIDR,
      network: {
        egressMode: 'vsock-proxy',
        subnetCidr: DEFAULT_SUBNET_CIDR,
        blocklist: DEFAULT_NETWORK_BLOCKLIST.map((r) => ({ ...r })),
      },
      initialized: true,
      infraInitialized: {
        helper: true,
        hyperv: true,
        bridge: true,
        network: true,
      },
      vms: [primaryVm, secondaryVm],
      templates: [baseTemplate, mlTemplate],
      skills,
      mcps,
      guestPlugins: [],
    }

    this.telemetry.seedSandboxHistory(primaryVm.id, primaryVm.memoryMB, now)
    this.telemetry.seedSandboxHistory(secondaryVm.id, secondaryVm.memoryMB, now)
  }

  stashPendingSubagentGuestCwd(parentSessionId: string, guestCwd: string): void {
    const list = this.pendingSubagentCwds.get(parentSessionId) ?? []
    list.push(guestCwd)
    this.pendingSubagentCwds.set(parentSessionId, list)
  }

  consumePendingSubagentGuestCwd(parentSessionId: string): string | undefined {
    const list = this.pendingSubagentCwds.get(parentSessionId)
    if (!list || list.length === 0) return undefined
    const next = list.shift()
    if (list.length === 0) this.pendingSubagentCwds.delete(parentSessionId)
    return next
  }

  recordToolExecutionContext(vmId: string, ctx: Omit<ToolExecutionContext, 'ts'>): void {
    const stamped = { ...ctx, ts: nowMs() }
    this.lastExecByVm.set(vmId, stamped)
    if (
      ctx.toolName === 'bash' ||
      ctx.toolName === 'persistent_bash' ||
      ctx.toolName === 'run_code' ||
      ctx.toolName.startsWith('mcp__')
    ) {
      this.lastShellExecByVm.set(vmId, stamped)
    }
  }

  recordSessionExposure(vmId: string, sessionId: string, title: string): void {
    const vm = this.getVm(vmId)
    if (!vm || !sessionId || sessionId === 'unknown') return
    let changed = false
    const now = nowMs()
    for (const bucket of ['skills', 'mcps', 'plugins'] as const) {
      for (const item of vm.capabilities[bucket]) {
        if (!item.mapped) continue
        const hit = item.exposedConversations.find((e) => e.sessionId === sessionId)
        if (!hit) {
          item.exposedConversations.push({ sessionId, title, exposedAt: now })
          changed = true
        } else if (title && hit.title !== title) {
          hit.title = title
          changed = true
        }
      }
    }
    if (changed) this.emitState()
  }

  updateSessionTitle(sessionId: string, title: string): void {
    if (!sessionId || !title) return
    let changed = false
    for (const vm of this.state.vms) {
      for (const s of vm.activeSessions) {
        if (s.sessionId === sessionId && s.title !== title) {
          s.title = title
          changed = true
        }
      }
      for (const ws of vm.workspaceMounts) {
        for (const s of ws.activeSessions) {
          if (s.sessionId === sessionId && s.title !== title) {
            s.title = title
            changed = true
          }
        }
      }
      for (const bucket of ['skills', 'mcps', 'plugins'] as const) {
        for (const item of vm.capabilities[bucket]) {
          for (const ex of item.exposedConversations) {
            if (ex.sessionId === sessionId && ex.title !== title) {
              ex.title = title
              changed = true
            }
          }
        }
      }
      if (vm.gateway?.sessions?.[sessionId] && vm.gateway.sessions[sessionId].conversationTitle !== title) {
        vm.gateway.sessions[sessionId].conversationTitle = title
        changed = true
      }
      const lastExec = this.lastExecByVm.get(vm.id)
      if (lastExec && lastExec.sessionId === sessionId) {
        lastExec.conversationTitle = title
      }
      const lastShell = this.lastShellExecByVm.get(vm.id)
      if (lastShell && lastShell.sessionId === sessionId) {
        lastShell.conversationTitle = title
      }
    }
    this.telemetry.updateInterceptionSessionTitle(sessionId, title)
    if (changed) this.emitState()
  }

  registerActiveSession(vmId: string, ref: ActiveSessionRef): void {
    const vm = this.getVm(vmId)
    if (!vm || !ref.sessionId) return
    let changed = false
    for (const other of this.state.vms) {
      if (other.id !== vmId) {
        const before = other.activeSessions.length
        other.activeSessions = other.activeSessions.filter((s) => s.sessionId !== ref.sessionId)
        if (other.activeSessions.length !== before) changed = true
      }
    }
    const existing = vm.activeSessions.find((s) => s.sessionId === ref.sessionId)
    if (!existing) {
      vm.activeSessions.push(ref)
      changed = true
    } else if (existing.title !== ref.title) {
      existing.title = ref.title
      changed = true
    }
    if (changed) this.emitState()
  }

  unregisterActiveSession(sessionId: string): void {
    let changed = false
    for (const vm of this.state.vms) {
      const before = vm.activeSessions.length
      vm.activeSessions = vm.activeSessions.filter((s) => s.sessionId !== sessionId)
      if (vm.activeSessions.length !== before) changed = true
      for (const ws of vm.workspaceMounts) {
        const wb = ws.activeSessions.length
        ws.activeSessions = ws.activeSessions.filter((s) => s.sessionId !== sessionId)
        if (ws.activeSessions.length !== wb) changed = true
      }
    }
    if (changed) this.emitState()
  }

  startTelemetryPolling(intervalMs = 5000): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      if (!this.sandboxMode) {
        void this.pollWindowsMetrics()
        return
      }
      if (!this.state.masterEnabled) return
      const ts = nowMs()
      for (const vm of this.state.vms) {
        if (vm.initState !== 'initialized' || vm.state !== 'running') continue
        const phase = (ts / 1000) * 0.08
        this.telemetry.recordSample({
          vmId: vm.id,
          ts,
          cpuPct: Number((18 + 14 * Math.abs(Math.sin(phase))).toFixed(1)),
          memUsedMB: Math.round(vm.memoryMB * 0.36),
          memQuotaMB: vm.memoryMB,
          diskReadBps: Math.round(3.8 * 1024 * 1024),
          diskWriteBps: Math.round(1.6 * 1024 * 1024),
          diskUsedGB: vm.diskUsedGB,
          netRxBps: vm.networkMode === 'online' ? 142 * 1024 : 0,
          netTxBps: vm.networkMode === 'online' ? 54 * 1024 : 0,
        })
      }
    }, intervalMs)
    this.pollTimer.unref?.()
  }

  private recordDrainedAuditItems(
    items: Array<{
      id: string
      ts: number
      vmName: string
      event: string
      target: string
      ruleName: string
      ruleCidr: string
      layer: string
      cmdline: string
      processChain: string
    }>,
    fallbackVm?: VmInstance,
  ): void {
    for (const item of items) {
      const vm =
        this.state.vms.find((v) => v.hypervName === item.vmName || v.name === item.vmName) ??
        fallbackVm ??
        this.getDefaultVm()
      if (!vm) continue
      const execCtx = this.lastShellExecByVm.get(vm.id) ?? this.lastExecByVm.get(vm.id)
      const activeChat = vm.activeSessions[vm.activeSessions.length - 1]
      const chainStr = item.processChain || 'daemon.js → bash'
      const inferredTool =
        /\bbash\b/i.test(chainStr) && execCtx?.toolName !== 'bash' && execCtx?.toolName !== 'persistent_bash'
          ? 'bash'
          : execCtx?.toolName || 'bash'
      this.telemetry.recordInterception({
        id: item.id,
        vmId: vm.id,
        ts: item.ts || nowMs(),
        event: item.event,
        target: item.target,
        sessionId: execCtx?.sessionId || activeChat?.sessionId || 'sandbox-session',
        conversationTitle: execCtx?.conversationTitle || activeChat?.title || '沙箱运行会话',
        workspaceGuestPath: execCtx?.workspaceGuestPath || this.getPrimaryGuestCwd(vm.id),
        agentLabel: execCtx?.agentLabel || '主 Agent (lead)',
        agentRole: execCtx?.agentRole || '主对话 Agent',
        toolName: inferredTool,
        ruleName: item.ruleName,
        ruleCidr: item.ruleCidr,
        layer: item.layer || 'vsock:5005 宿主受控出网网关',
        rawCommand: item.cmdline || execCtx?.rawCommand || '(unknown command)',
        processChain: chainStr,
      })
    }
  }

  async drainAllAudits(): Promise<void> {
    if (this.sandboxMode || !this.helperConnected) return
    try {
      const drained = await this.callWindowsHelper<any[]>('audit.drain')
      if (Array.isArray(drained) && drained.length > 0) {
        this.recordDrainedAuditItems(drained)
      }
    } catch {
      // Ignore if helper is older version without audit.drain
    }

    for (const vm of this.state.vms) {
      if (vm.state !== 'running' || !vm.hypervGuid) continue
      try {
        const gDrained = await this.callGuestAgent<any[]>(vm, 'audit.drain', {}, 2500)
        if (Array.isArray(gDrained) && gDrained.length > 0) {
          this.recordDrainedAuditItems(gDrained, vm)
        }
      } catch {
        // Ignore transient guest audit drain error
      }
    }
  }

  private async pollWindowsMetrics(): Promise<void> {
    if (this.pollingMetrics || !this.helperConnected) return
    this.pollingMetrics = true
    try {
      await this.drainAllAudits()
      const items = await this.callWindowsHelper<
        Array<{
          name: string
          id: string
          state: string
          cpuPct: number
          memUsedMB: number
          memQuotaMB: number
          ts: number
        }>
      >('metrics.poll')
      if (!Array.isArray(items)) return
      for (const item of items) {
        const vm = this.state.vms.find((v) => v.hypervName === item.name)
        if (!vm || vm.initState !== 'initialized') continue
        const mapped = this.mapHypervPowerState(item.state)
        const spanState = mapped === 'running' ? 'running' : mapped === 'paused' ? 'paused' : 'off'
        this.telemetry.recordPowerTransition(vm.id, spanState)
        if (mapped !== 'running') continue

        let cpuPct = Number(item.cpuPct || 0)
        let memUsedMB = Math.round(item.memUsedMB || 0)
        let memQuotaMB = Math.round(item.memQuotaMB || vm.memoryMB)
        let diskReadBps = 0
        let diskWriteBps = 0
        let diskUsedGB = vm.diskUsedGB
        let netRxBps = 0
        let netTxBps = 0

        if (vm.hypervGuid) {
          try {
            const t0 = nowMs()
            const gm = await this.callGuestAgent<{
              cpuPct?: number
              memUsedMB?: number
              memQuotaMB?: number
              diskReadBps?: number
              diskWriteBps?: number
              diskUsedGB?: number
              netRxBps?: number
              netTxBps?: number
            }>(vm, 'metrics.guest', {}, 2500)
            vm.daemonConnected = true
            vm.vsockLatencyMs = Math.max(0.2, Number((nowMs() - t0).toFixed(1)))
            if (typeof gm?.cpuPct === 'number') cpuPct = Number(Math.max(cpuPct, gm.cpuPct).toFixed(1))
            if (typeof gm?.memUsedMB === 'number' && gm.memUsedMB > 0) memUsedMB = Math.round(gm.memUsedMB)
            if (typeof gm?.memQuotaMB === 'number' && gm.memQuotaMB > 0)
              memQuotaMB = Math.round(gm.memQuotaMB)
            if (typeof gm?.diskReadBps === 'number') diskReadBps = Math.round(gm.diskReadBps)
            if (typeof gm?.diskWriteBps === 'number') diskWriteBps = Math.round(gm.diskWriteBps)
            if (typeof gm?.diskUsedGB === 'number' && gm.diskUsedGB > 0) {
              diskUsedGB = Number(gm.diskUsedGB.toFixed(2))
              vm.diskUsedGB = diskUsedGB
            }
            if (typeof gm?.netRxBps === 'number') netRxBps = Math.round(gm.netRxBps)
            if (typeof gm?.netTxBps === 'number') netTxBps = Math.round(gm.netTxBps)
          } catch {
            // Fall back to Hyper-V host metrics if guest agent is temporarily busy
          }

          // Scan for Agent-installed extensions inside the VM
          void this.syncDiscoveredAgentExtensions(vm).catch(() => {})
        }

        this.telemetry.recordSample({
          vmId: vm.id,
          ts: item.ts || nowMs(),
          cpuPct,
          memUsedMB,
          memQuotaMB,
          diskReadBps,
          diskWriteBps,
          diskUsedGB,
          netRxBps,
          netTxBps,
        })
      }
    } catch {
      // Ignore transient telemetry polling failures
    } finally {
      this.pollingMetrics = false
    }
  }

  private async syncDiscoveredAgentExtensions(vm: VmInstance): Promise<void> {
    if (this.sandboxMode || vm.state !== 'running' || !vm.hypervGuid) return
    let changed = false
    try {
      const gwScan = await this.callGuestAgent<{
        skills?: Array<{
          name: string
          description?: string
          whenToUse?: string
          guestPath: string
          origin?: string
          sizeBytes?: number
          skillMd?: string
          content?: string
        }>
        plugins?: Array<{
          packageName: string
          version: string
          displayName?: string
          description: string
          guestPath: string
          exportedTools?: string[]
          exportedSkills?: string[]
        }>
      }>(vm, 'gateway.scan', { allowInstall: vm.allowAgentInstall }, 4000)

      const knownSkillNames = new Set(vm.gateway.skills.map((s) => s.name))
      for (const sk of gwScan?.skills ?? []) {
        if (!sk?.name) continue
        if (!knownSkillNames.has(sk.name) || sk.origin === 'agent-created') {
          if (!knownSkillNames.has(sk.name)) {
            writeVmStandaloneSkillMarkdown(
              this.state.workRoot,
              vm,
              sk.name,
              sk.content ||
                sk.skillMd ||
                `---\nname: ${sk.name}\ndescription: ${sk.description || sk.name}\n---\n\n# ${sk.name}\n`,
              sk.origin === 'agent-created' ? 'agent-created' : 'host-copied',
            )
            changed = true
          }
        }
      }

      const knownPluginNames = new Set(vm.gateway.plugins.map((p) => p.packageName))
      for (const plg of gwScan?.plugins ?? []) {
        if (!plg?.packageName || knownPluginNames.has(plg.packageName)) continue
        vm.gateway.plugins.push({
          id: `plg-${safeSlug(plg.packageName)}`,
          packageName: plg.packageName,
          version: plg.version || '0.0.0',
          displayName: plg.displayName || plg.packageName,
          description: plg.description || `沙箱内安装插件 · ${plg.packageName}`,
          origin: 'agent',
          guestPath: plg.guestPath || `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/${plg.packageName}`,
          exportedTools: Array.isArray(plg.exportedTools) ? plg.exportedTools : [],
          exportedSkills: Array.isArray(plg.exportedSkills) ? plg.exportedSkills : [],
          installedAt: nowMs(),
          status: 'active',
          diagnostic: null,
        })
        changed = true
      }
      if (changed) this.emitState()
      return
    } catch {
      // Fallback for pre-0.1.0 guest agent during hot-upgrade window
    }

    const res = await this.callGuestAgent<{
      items?: Array<{ bucket: CapabilityBucket; name: string; guestPath: string }>
    }>(vm, 'extensions.scan', { allowInstall: vm.allowAgentInstall }, 3000)
    if (!Array.isArray(res?.items)) return
    for (const ext of res.items) {
      if (ext.bucket === 'skills' && !vm.gateway.skills.some((x) => x.name === ext.name)) {
        writeVmStandaloneSkillMarkdown(
          this.state.workRoot,
          vm,
          ext.name,
          `---\nname: ${ext.name}\ndescription: 由 Agent 在沙箱内自建的 Skill\n---\n\n# ${ext.name}\n`,
          'agent-created',
        )
        changed = true
      }
    }
    if (changed) this.emitState()
  }

  dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    for (const child of this.activeDaemons.values()) {
      child.kill('SIGTERM')
    }
    this.activeDaemons.clear()
    if (this.fsProcess && !this.fsProcess.killed) {
      this.fsProcess.kill('SIGTERM')
      this.fsProcess = null
    }
    this.telemetry.close()
  }

  private isFrequentToggle(): boolean {
    const cutoff = nowMs() - FREQUENT_TOGGLE_WINDOW_MS
    while (this.toggleTimestamps.length > 0 && this.toggleTimestamps[0] < cutoff) {
      this.toggleTimestamps.shift()
    }
    return this.toggleTimestamps.length >= FREQUENT_TOGGLE_THRESHOLD
  }

  private recordToggleEvent(): boolean {
    this.toggleTimestamps.push(nowMs())
    return this.isFrequentToggle()
  }

  private emitState(): void {
    this.persist()
    this.emit('state', this.getSnapshot())
  }

  async callWindowsHelper<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.sandboxMode) {
      throw new Error('Windows helper pipe is unavailable in sandbox loopback mode')
    }
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const sock = connect(HELPER_PIPE_PATH)
      const id = randomUUID()
      let buf = ''
      let settled = false
      const done = (err: Error | null, value?: T) => {
        if (settled) return
        settled = true
        sock.destroy()
        if (err) rejectPromise(err)
        else resolvePromise(value as T)
      }
      sock.setTimeout(20000, () => done(new Error(`Helper IPC timeout for ${method}`)))
      sock.on('error', (err) => done(err))
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ id, method, params })}\n`)
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\n')
        if (idx === -1) return
        const line = buf.slice(0, idx)
        try {
          const parsed = JSON.parse(line) as { result?: T; error?: { message: string } }
          if (parsed.error) done(new Error(parsed.error.message))
          else done(null, parsed.result)
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }

  async ensureFsDaemon(): Promise<void> {
    if (this.sandboxMode) return
    try {
      const res = await fetch(`${this.fsControlUrl}/health`, { signal: AbortSignal.timeout(800) })
      if (res.ok) return
    } catch {
      // Spawn hv-fsd.exe below
    }
    if (!this.runtimeBinDir) {
      throw new Error('hv-fsd.exe directory is not configured')
    }
    const exePath = join(this.runtimeBinDir, 'hv-fsd.exe')
    if (!existsSync(exePath)) {
      throw new Error(`hv-fsd.exe not found at ${exePath}`)
    }
    const ctrlHost = new URL(this.fsControlUrl).host
    const ledgerPath =
      this.state.workRoot && !this.state.workRoot.startsWith('<')
        ? join(this.state.workRoot, 'vms', 'rc-ledger.wal')
        : ''
    const args = ['--tcp', this.fsTcpAddr, '--control', ctrlHost]
    if (ledgerPath) args.push('--ledger', ledgerPath)

    const child = spawn(exePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.fsProcess = child
    child.once('exit', () => {
      if (this.fsProcess === child) this.fsProcess = null
    })

    const deadline = nowMs() + 5000
    while (nowMs() < deadline) {
      try {
        const res = await fetch(`${this.fsControlUrl}/health`, { signal: AbortSignal.timeout(500) })
        if (res.ok) return
      } catch {
        // Retry until ready
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    throw new Error('hv-fsd.exe failed to become healthy within 5s')
  }

  private async fsControlPost(path: string, body: Record<string, unknown>): Promise<void> {
    const res = await fetch(`${this.fsControlUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`hv-fsd ${path} failed (${res.status}): ${txt}`)
    }
  }

  async callGuestAgent<T = any>(
    vm: VmInstance,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<T> {
    if (this.sandboxMode) {
      throw new Error('Guest agent vsock RPC is unavailable in sandbox loopback mode')
    }
    const bridge = await this.callWindowsHelper<{ pipePath: string }>('vsock.openBridge', {
      vmGuid: vm.hypervGuid || vm.id,
      port: VSOCK_PORTS.guestAgent,
    })
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const sock = connect(bridge.pipePath)
      const id = randomUUID()
      let buf = ''
      let settled = false
      const done = (err: Error | null, value?: T) => {
        if (settled) return
        settled = true
        sock.destroy()
        if (err) rejectPromise(err)
        else resolvePromise(value as T)
      }
      sock.setTimeout(timeoutMs, () => done(new Error(`Guest agent IPC timeout for ${method}`)))
      sock.on('error', (err) => done(err))
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ id, method, params })}\n`)
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\n')
        if (idx === -1) return
        const line = buf.slice(0, idx)
        try {
          const parsed = JSON.parse(line) as { result?: T; error?: string | { message?: string } }
          if (parsed.error) {
            const msg =
              typeof parsed.error === 'string' ? parsed.error : parsed.error.message || 'guest error'
            done(new Error(msg))
          } else {
            done(null, parsed.result)
          }
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }

  private discoverLocalTemplates(): void {
    if (!this.state.workRoot || this.state.workRoot.startsWith('<')) return
    const tplRoot = join(this.state.workRoot, 'templates')
    if (!existsSync(tplRoot)) return
    let dirs: string[] = []
    try {
      dirs = readdirSync(tplRoot)
    } catch {
      return
    }
    for (const entry of dirs) {
      const manifestPath = join(tplRoot, entry, 'manifest.json')
      const vhdxPath = join(tplRoot, entry, 'root.vhdx')
      if (!existsSync(manifestPath) || !existsSync(vhdxPath)) continue
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<VmTemplate>
        const id = parsed.id || entry
        if (this.state.templates.some((t) => t.id === id)) continue
        this.state.templates.push({
          id,
          name: parsed.name || entry,
          osLabel: parsed.osLabel || 'Ubuntu 24.04 LTS Cloud (Gen2)',
          nodeVersion: parsed.nodeVersion || 'v24.23.0',
          sizeGB: parsed.sizeGB || 3.5,
          sha256: parsed.sha256 || '',
          readonly: true,
          source: parsed.source || 'official',
          createdAt: parsed.createdAt || nowMs(),
        })
      } catch {
        // Ignore malformed manifest files
      }
    }
  }

  private mapHypervPowerState(raw: string): VmPowerState {
    switch (String(raw || '').toLowerCase()) {
      case 'running':
        return 'running'
      case 'saved':
      case 'paused':
        return 'paused'
      case 'starting':
        return 'starting'
      case 'stopping':
      case 'saving':
        return 'stopping'
      default:
        return 'off'
    }
  }

  getSkillHostPath(skillName: string): string | undefined {
    const cached = this.skillHostPaths.get(skillName)
    if (cached) return cached
    return this.state.skills.find((s) => s.name === skillName)?.hostPath
  }

  recordSingleCapabilityExposure(
    vmId: string,
    bucket: CapabilityBucket,
    name: string,
    sessionId: string,
    title?: string,
  ): void {
    const vm = this.getVm(vmId)
    if (!vm || !sessionId || sessionId === 'unknown') return
    const item = vm.capabilities[bucket].find((x) => x.name.toLowerCase() === name.toLowerCase())
    if (!item) return
    const resolvedTitle =
      title ||
      vm.activeSessions.find((s) => s.sessionId === sessionId)?.title ||
      `对话 ${sessionId.slice(0, 8)}`
    const existing = item.exposedConversations.find((e) => e.sessionId === sessionId)
    if (!existing) {
      item.exposedConversations.push({ sessionId, title: resolvedTitle, exposedAt: nowMs() })
      this.emitState()
    } else if (title && existing.title !== title) {
      existing.title = title
      this.emitState()
    }
  }

  async ensureSkillDirectoryMounted(vmId: string, skillName: string, hostDir: string): Promise<void> {
    if (!hostDir || hostDir.startsWith('<') || !existsSync(hostDir)) return
    this.skillHostPaths.set(skillName, hostDir)
    const sk = this.state.skills.find((s) => s.name === skillName)
    if (sk && !sk.hostPath) sk.hostPath = hostDir

    const vm = this.getVm(vmId)
    if (!vm || this.sandboxMode || vm.state !== 'running' || vm.initState !== 'initialized') return
    await this.syncAllVmMounts(vm, true)
  }

  private effectiveHelperBlocklist(): Array<{ id: string; name: string; cidr: string }> {
    if (this.state.network.blocklist.length > 0) {
      return this.state.network.blocklist.map((r) => ({ id: r.id, name: r.name, cidr: r.cidr }))
    }
    // Non-empty sentinel prevents Helper / hv-guest-agent `len(blocklist) == 0` fallback from
    // silently re-enabling deleted default rules when the user intentionally clears the blocklist.
    return [{ id: 'rule-empty-sentinel', name: '无屏蔽规则占位', cidr: '255.255.255.255/32' }]
  }

  private appendRuntimeLog(entry: Omit<RuntimeInitLogEntry, 'id' | 'ts'>): void {
    const list = this.state.runtimeLogs ?? []
    list.push({
      id: `rlog-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      ts: nowMs(),
      ...entry,
    })
    this.state.runtimeLogs = list.slice(-120)
  }

  private computeRuntimeStatus(infra: Record<InfraItemKey, InfraComponentStatus>): RuntimeStatusSummary {
    const items = Object.values(infra)
    const readyCount = items.filter((i) => i.state === 'ready').length
    const errItem = items.find((i) => i.state === 'error')
    if (this.runtimeInitBusy) {
      return {
        initialized: false,
        state: 'initializing',
        detail: '正在执行 Runtime 本地环境自检、Hyper-V 连接与沙箱桥梁初始化…',
        logs: structuredClone(this.state.runtimeLogs ?? []),
      }
    }
    if (readyCount === 4) {
      return {
        initialized: true,
        state: 'ready',
        detail: 'Runtime 已初始化（特权守护、Hyper-V 服务、AF_HYPERV 桥梁与受控出网网关均已就绪）',
        logs: structuredClone(this.state.runtimeLogs ?? []),
      }
    }
    if (this.lastRuntimeError || errItem) {
      return {
        initialized: false,
        state: 'error',
        detail: this.lastRuntimeError || errItem?.detail || 'Runtime 组件状态异常，请点击「初始化」修复',
        logs: structuredClone(this.state.runtimeLogs ?? []),
      }
    }
    return {
      initialized: false,
      state: 'uninitialized',
      detail: '插件默认不会自动初始化本地环境，请点击「初始化」完成 Hyper-V 连接测试与桥梁准备',
      logs: structuredClone(this.state.runtimeLogs ?? []),
    }
  }

  private computeVmWakeSummary(): VmWakeSummary {
    const inited = this.state.vms.filter((v) => v.initState === 'initialized')
    const awake = this.state.masterEnabled ? inited.filter((v) => v.state === 'running') : []
    const paused = this.state.masterEnabled ? inited.filter((v) => v.state === 'paused') : []
    const off = this.state.masterEnabled
      ? inited.filter((v) => v.state !== 'running' && v.state !== 'paused')
      : inited
    const connected = awake.filter((v) => v.daemonConnected)
    return {
      initializedCount: inited.length,
      awakeCount: awake.length,
      pausedCount: paused.length,
      offCount: off.length,
      connectedCount: connected.length,
    }
  }

  browseHostDirectories(
    rawTargetPath?: string,
    createSubdir?: string,
  ): {
    currentPath: string
    parentPath: string | null
    entries: DirectoryBrowseEntry[]
  } {
    const trimmed = (rawTargetPath || '').trim()
    if (!trimmed && process.platform === 'win32') {
      const drives: DirectoryBrowseEntry[] = []
      for (let code = 67; code <= 90; code++) {
        const letter = String.fromCharCode(code)
        const root = `${letter}:\\`
        if (existsSync(root)) {
          drives.push({ name: `${letter}: 盘 (${root})`, path: root })
        }
      }
      // Always include A/B if mounted, fallback to cwd root if empty
      if (drives.length === 0) {
        const fallbackRoot = parse(process.cwd()).root || 'C:\\'
        drives.push({ name: fallbackRoot, path: fallbackRoot })
      }
      return { currentPath: '', parentPath: null, entries: drives }
    }

    const baseDir = trimmed ? resolve(trimmed) : resolve(process.cwd())
    if (createSubdir && createSubdir.trim()) {
      const safeLeaf = createSubdir.trim().replace(/[<>:"/\\|?*]+/g, '-')
      if (!safeLeaf || safeLeaf === '.' || safeLeaf === '..') {
        throw new Error('无效的新建文件夹名称')
      }
      const createdPath = join(baseDir, safeLeaf)
      mkdirSync(createdPath, { recursive: true })
      return this.browseHostDirectories(createdPath)
    }

    if (!existsSync(baseDir)) {
      mkdirSync(baseDir, { recursive: true })
    }

    const parsed = parse(baseDir)
    const isRoot = resolve(baseDir) === resolve(parsed.root)
    const parentPath = isRoot ? (process.platform === 'win32' ? '' : null) : dirname(baseDir)

    const entries: DirectoryBrowseEntry[] = []
    try {
      for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        if (ent.name === '$RECYCLE.BIN' || ent.name === 'System Volume Information') continue
        entries.push({
          name: ent.name,
          path: join(baseDir, ent.name),
        })
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    } catch (err) {
      throw new Error(`无法读取目录 "${baseDir}"：${err instanceof Error ? err.message : String(err)}`)
    }

    return {
      currentPath: baseDir,
      parentPath,
      entries,
    }
  }

  private guestNetworkParams(vm: VmInstance, vmIndex: number): Record<string, unknown> {
    const [baseIp, prefixRaw] = (this.state.network.subnetCidr || DEFAULT_SUBNET_CIDR).split('/')
    const octets = baseIp.split('.').map((n) => Number(n))
    const prefix = prefixRaw || '24'
    let cidr = '100.64.240.10/24'
    let gateway = '100.64.240.1'
    if (octets.length === 4 && octets.every((n) => Number.isFinite(n))) {
      const net = `${octets[0]}.${octets[1]}.${octets[2]}`
      const hostOctet = Math.min(250, 10 + Math.max(0, vmIndex))
      cidr = `${net}.${hostOctet}/${prefix}`
      gateway = `${net}.1`
    }
    return {
      online: vm.networkMode === 'online',
      egressMode: this.state.network.egressMode,
      vmName: vm.hypervName,
      cidr,
      gateway,
      dns: ['1.1.1.1', '8.8.8.8'],
      blocklist: this.effectiveHelperBlocklist(),
    }
  }

  /**
   * Synchronizes ALL desired exports (base mounts + active workspace mounts + mapped skill dirs)
   * for a VM, always invoking `mount.sync` so stale `/proc/mounts` entries are cleaned.
   */
  private async syncAllVmMounts(vm: VmInstance, guestReady = false): Promise<void> {
    if (this.sandboxMode) {
      const mounted = (vm.state === 'running' || guestReady) && this.state.masterEnabled
      for (const m of vm.mounts) m.mounted = mounted
      for (const w of vm.workspaceMounts) w.mounted = mounted
      return
    }
    await this.ensureFsDaemon()
    const desiredSpecs: Array<{
      id: string
      alias: string
      mode: MountPermissionMode
      kind: 'workspace' | 'skill'
    }> = []

    for (const m of vm.mounts) {
      if (!m.hostPath || m.hostPath.startsWith('<')) continue
      await this.fsControlPost('/exports/upsert', {
        id: m.id,
        alias: m.alias,
        hostPath: m.hostPath,
        mode: m.mode,
        quotaGB: vm.diskGB,
      })
      desiredSpecs.push({ id: m.id, alias: m.alias, mode: m.mode, kind: 'workspace' })
    }

    for (const w of vm.workspaceMounts) {
      if (!w.hostPath || w.hostPath.startsWith('<')) continue
      await this.fsControlPost('/exports/upsert', {
        id: w.id,
        alias: w.alias,
        hostPath: w.hostPath,
        mode: 'rw',
        quotaGB: vm.diskGB,
      })
      desiredSpecs.push({ id: w.id, alias: w.alias, mode: 'rw', kind: 'workspace' })
    }

    if (vm.state !== 'running' && !guestReady) return

    const syncRes = await this.callGuestAgent<{
      results?: Array<{ alias: string; ok: boolean; error?: string }>
    }>(vm, 'mount.sync', { mounts: desiredSpecs }, 15_000)

    for (const m of vm.mounts) {
      const hit = syncRes?.results?.find((r) => r.alias === m.alias)
      m.mounted = hit ? Boolean(hit.ok) : false
      m.lastError = hit && !hit.ok ? hit.error || 'mount failed' : null
    }
    for (const w of vm.workspaceMounts) {
      const hit = syncRes?.results?.find((r) => r.alias === w.alias)
      w.mounted = hit ? Boolean(hit.ok) : false
    }
  }

  private async reconcileWindowsVms(): Promise<void> {
    if (!this.state.initialized) return
    const list = await this.callWindowsHelper<
      Array<{
        name: string
        id: string
        state: string
        cpuCount: number
        memoryMB: number
        switchConnected?: boolean
      }>
    >('vm.list')
    if (!Array.isArray(list)) return
    let changed = false
    for (const item of list) {
      const vm = this.state.vms.find((v) => v.hypervName === item.name)
      // Only reconcile instances managed in `this.state.vms`; never auto-import external or leftover VMs
      if (!vm) continue
      const mappedState = this.mapHypervPowerState(item.state)
      if (vm.hypervGuid !== item.id) {
        vm.hypervGuid = item.id
        changed = true
      }
      if (vm.state !== mappedState) {
        vm.state = mappedState
        changed = true
      }

      // Always keep vm_power_spans aligned with reconciled Hyper-V VM state
      if (vm.initState === 'initialized') {
        const spanState = mappedState === 'running' ? 'running' : mappedState === 'paused' ? 'paused' : 'off'
        this.telemetry.recordPowerTransition(vm.id, spanState)
      }

      if (vm.state === 'running' && vm.hypervGuid) {
        try {
          const t0 = nowMs()
          const pingRes = await this.callGuestAgent<{ version?: string }>(vm, 'ping', {}, 2500)
          await this.ensureGuestAgentUpToDate(vm, pingRes?.version)
          if (vm.mounts.some((m) => !m.mounted) || vm.workspaceMounts.some((w) => !w.mounted)) {
            await this.syncAllVmMounts(vm, true).catch(() => {})
          }
          vm.daemonConnected = true
          vm.vsockLatencyMs = Math.max(0.2, Number((nowMs() - t0).toFixed(1)))
          changed = true
        } catch {
          vm.daemonConnected = false
        }
      } else if (vm.state !== 'running') {
        vm.daemonConnected = false
        vm.vsockLatencyMs = null
      }
    }
    if (changed) this.persist()
  }

  async refreshHealth(): Promise<HealthStatus> {
    if (!this.sandboxMode) {
      try {
        const res = await this.callWindowsHelper<{
          vmmsRunning: boolean
          bridgeRegistered?: boolean
          virtualSwitchReady: boolean
          egressProxyReady?: boolean
          workRoot?: string
        }>('system.status')
        this.helperConnected = true
        this.vmmsRunning = Boolean(res?.vmmsRunning)
        this.bridgeRegistered = Boolean(res?.bridgeRegistered ?? res?.virtualSwitchReady)
        this.virtualSwitchReady = Boolean(res?.virtualSwitchReady)
        this.egressProxyReady = Boolean(res?.egressProxyReady ?? true)
        if (this.state.initialized) {
          this.discoverLocalTemplates()
          await this.reconcileWindowsVms().catch(() => {})
        }
      } catch {
        this.helperConnected = false
      }
    }
    const defaultVm = this.getDefaultVm()
    return {
      helperConnected: this.helperConnected,
      vmmsRunning: this.vmmsRunning,
      virtualSwitchReady: this.virtualSwitchReady || this.egressProxyReady,
      daemonHandshakeOk: Boolean(defaultVm && defaultVm.state === 'running' && defaultVm.daemonConnected),
      driverMode: this.sandboxMode ? 'sandbox-loopback' : 'windows-hyperv',
      protocolVersion: '1.0',
    }
  }

  private computeMasterSwitchStatus(infra: Record<InfraItemKey, InfraComponentStatus>): MasterSwitchStatus {
    const infraReady = Object.values(infra).every((i) => i.state === 'ready')
    const rt = this.masterTransitionState
    if (rt.phase === 'switching') {
      return {
        phase: 'switching',
        target: rt.target,
        failedTarget: null,
        canTurnOn: false,
        canTurnOff: false,
        canRetry: false,
        nonArchivedChecked: rt.nonArchivedChecked,
        nonArchivedTotal: rt.nonArchivedTotal,
        archivedSkipped: rt.archivedSkipped,
        blockingSessionId: null,
        blockingSessionTitle: null,
        errorDetail: null,
        steps: structuredClone(rt.steps),
        updatedAt: rt.updatedAt,
      }
    }
    if (rt.phase === 'error') {
      const failedTarget = rt.failedTarget ?? (this.state.masterEnabled ? 'off' : 'on')
      return {
        phase: 'error',
        target: null,
        failedTarget,
        canTurnOn: failedTarget === 'off' && infraReady,
        canTurnOff: failedTarget === 'on',
        canRetry: failedTarget === 'on' ? infraReady : true,
        nonArchivedChecked: rt.nonArchivedChecked,
        nonArchivedTotal: rt.nonArchivedTotal,
        archivedSkipped: rt.archivedSkipped,
        blockingSessionId: rt.blockingSessionId,
        blockingSessionTitle: rt.blockingSessionTitle,
        errorDetail: rt.errorDetail,
        steps: structuredClone(rt.steps),
        updatedAt: rt.updatedAt,
      }
    }
    const steadyPhase = this.state.masterEnabled ? 'on' : 'off'
    return {
      phase: steadyPhase,
      target: null,
      failedTarget: null,
      canTurnOn: !this.state.masterEnabled && infraReady,
      canTurnOff: this.state.masterEnabled,
      canRetry: false,
      nonArchivedChecked: rt.nonArchivedChecked,
      nonArchivedTotal: rt.nonArchivedTotal,
      archivedSkipped: rt.archivedSkipped,
      blockingSessionId: null,
      blockingSessionTitle: null,
      errorDetail: null,
      steps: structuredClone(rt.steps),
      updatedAt: rt.updatedAt,
    }
  }

  getSnapshot(): HypervStateSnapshot {
    const defaultVm = this.getDefaultVm()
    const infra = this.computeInfraSnapshot()
    const sanitizedSkills: SkillSyncItem[] = this.state.skills.map(({ hostPath: _hp, ...rest }) => ({
      ...rest,
    }))
    return {
      version: this.version,
      masterEnabled: this.state.masterEnabled,
      masterSwitch: this.computeMasterSwitchStatus(infra),
      multiVmMode: true,
      defaultVmId: this.state.defaultVmId,
      workRoot: this.state.workRoot,
      storageUsage: this.computeStorageUsage(),
      network: structuredClone(this.state.network),
      subnetCidr: this.state.network.subnetCidr,
      initialized: this.state.initialized,
      infra,
      runtimeStatus: this.computeRuntimeStatus(infra),
      vmWakeSummary: this.computeVmWakeSummary(),
      hostLogicalCores: Math.max(2, cpus().length || 8),
      hostTotalMemoryGB: Math.max(4, Math.round(totalmem() / (1024 * 1024 * 1024))),
      health: {
        helperConnected: this.helperConnected,
        vmmsRunning: this.vmmsRunning,
        virtualSwitchReady: this.virtualSwitchReady || this.egressProxyReady,
        daemonHandshakeOk: Boolean(defaultVm && defaultVm.state === 'running' && defaultVm.daemonConnected),
        driverMode: this.sandboxMode ? 'sandbox-loopback' : 'windows-hyperv',
        protocolVersion: '1.0',
      },
      vms: structuredClone(this.state.vms),
      templates: structuredClone(this.state.templates),
      skills: sanitizedSkills,
      mcps: structuredClone(this.state.mcps),
      guestPlugins: structuredClone(this.state.guestPlugins),
      frequentToggleWarning: this.isFrequentToggle(),
    }
  }

  isMasterEnabled(): boolean {
    return this.state.masterEnabled
  }

  isMultiVmMode(): boolean {
    return true
  }

  getVm(vmId: string): VmInstance | undefined {
    return this.state.vms.find((v) => v.id === vmId)
  }

  getDefaultVm(): VmInstance | undefined {
    if (this.state.defaultVmId) {
      const found = this.getVm(this.state.defaultVmId)
      if (found && found.initState === 'initialized') return found
    }
    return this.state.vms.find((v) => v.initState === 'initialized') ?? this.state.vms[0]
  }

  getPrimaryGuestCwd(vmId: string): string {
    const vm = this.getVm(vmId)
    const firstWs = vm?.workspaceMounts?.[0]
    if (firstWs) return firstWs.guestPath
    const firstBase = vm?.mounts?.[0]
    return firstBase ? `/workspace/${firstBase.alias}` : '/workspace'
  }

  async transitionMasterSwitch(
    target: 'on' | 'off',
  ): Promise<{ snapshot: HypervStateSnapshot; frequentToggleWarning: boolean }> {
    if (this.masterTransitionState.phase === 'switching') {
      throw new Error('总开关正在执行模式切换排查，请勿重复提交。')
    }

    // If currently in `error` state and user clicks the steady-state button (opposite of failedTarget),
    // treat it as dismissing the failed transition and returning cleanly to steady state.
    if (
      this.masterTransitionState.phase === 'error' &&
      ((target === 'off' && !this.state.masterEnabled) || (target === 'on' && this.state.masterEnabled))
    ) {
      this.masterTransitionState = {
        phase: null,
        target: null,
        failedTarget: null,
        nonArchivedChecked: 0,
        nonArchivedTotal: 0,
        archivedSkipped: 0,
        blockingSessionId: null,
        blockingSessionTitle: null,
        errorDetail: null,
        steps: [],
        updatedAt: nowMs(),
      }
      this.emitState()
      return { snapshot: this.getSnapshot(), frequentToggleWarning: this.isFrequentToggle() }
    }

    if (target === 'on') {
      const infra = this.computeInfraSnapshot()
      const notReady = Object.values(infra).filter((i) => i.state !== 'ready')
      if (notReady.length > 0) {
        throw new Error('本地环境基建尚未全部就绪，请先在「全局环境与运行总控」点击初始化本地环境。')
      }
    }

    const steps: MasterTransitionStep[] = [
      {
        id: 'step-runtime',
        label: target === 'on' ? '校验本地 Runtime 守护管道与隔离网关状态' : '冻结新建会话沙箱自动绑定入口',
        status: 'running',
        ts: nowMs(),
      },
      {
        id: 'step-sessions',
        label: '逐一排查所有非归档活跃对话运行态并固化环境边界',
        status: 'pending',
      },
      {
        id: 'step-vms',
        label:
          target === 'on'
            ? '同步虚拟机模板清单与独立能力网关句柄'
            : '安全停机运行中沙箱实例（保留磁盘与独立能力副本）',
        status: 'pending',
      },
      {
        id: 'step-commit',
        label: target === 'on' ? '正式切入 Hyper-V 沙箱开启状态' : '正式切入 Hyper-V 沙箱关闭状态',
        status: 'pending',
      },
    ]

    this.masterTransitionState = {
      phase: 'switching',
      target,
      failedTarget: null,
      nonArchivedChecked: 0,
      nonArchivedTotal: 0,
      archivedSkipped: 0,
      blockingSessionId: null,
      blockingSessionTitle: null,
      errorDetail: null,
      steps,
      updatedAt: nowMs(),
    }
    this.emitState()

    const failStep = (
      stepIdx: number,
      msg: string,
      blocker?: { sessionId?: string; title?: string },
    ): never => {
      steps[stepIdx].status = 'error'
      steps[stepIdx].detail = msg
      steps[stepIdx].ts = nowMs()
      this.masterTransitionState = {
        ...this.masterTransitionState,
        phase: 'error',
        target: null,
        failedTarget: target,
        blockingSessionId: blocker?.sessionId ?? null,
        blockingSessionTitle: blocker?.title ?? null,
        errorDetail: msg,
        steps,
        updatedAt: nowMs(),
      }
      this.emitState()
      throw new Error(msg)
    }

    // Step 1: Runtime check / freeze
    try {
      if (target === 'on' && !this.sandboxMode) {
        await this.refreshHealth()
        if (!this.helperConnected || !this.vmmsRunning) {
          return failStep(0, '本地特权守护或 Hyper-V 虚拟化服务未响应，请检查 Runtime 状态后点击「重试」。')
        }
      }
      steps[0].status = 'done'
      steps[0].label =
        target === 'on' ? '本地 Runtime 守护管道与隔离网关校验已完成' : '新建会话沙箱自动绑定入口冻结已完成'
      steps[0].ts = nowMs()
      steps[1].status = 'running'
      steps[1].ts = nowMs()
      this.masterTransitionState.updatedAt = nowMs()
      this.emitState()
    } catch (err) {
      if (this.masterTransitionState.phase === 'error') throw err
      return failStep(0, err instanceof Error ? err.message : String(err))
    }

    // Step 2: Non-archived active conversation pre-flight check one by one
    try {
      if (this.masterPreFlightAuditor) {
        const auditRes = await this.masterPreFlightAuditor(target, (prog) => {
          this.masterTransitionState.nonArchivedChecked = prog.checked
          this.masterTransitionState.nonArchivedTotal = prog.total
          this.masterTransitionState.archivedSkipped = prog.archivedSkipped
          steps[1].detail = `已排查 ${prog.checked}/${prog.total} 个非归档对话（跳过已归档 ${prog.archivedSkipped} 个）：「${prog.title}」已完成`
          this.masterTransitionState.updatedAt = nowMs()
          this.emitState()
        })
        this.masterTransitionState.nonArchivedChecked = auditRes.checked
        this.masterTransitionState.nonArchivedTotal = auditRes.total
        this.masterTransitionState.archivedSkipped = auditRes.archivedSkipped
        if (!auditRes.ok) {
          return failStep(1, auditRes.errorDetail, {
            sessionId: auditRes.blockingSessionId,
            title: auditRes.blockingSessionTitle,
          })
        }
        steps[1].label = `非归档活跃对话逐一排查已完成（共 ${auditRes.total} 个，跳过已归档 ${auditRes.archivedSkipped} 个）`
        steps[1].detail =
          auditRes.total > 0
            ? `全部 ${auditRes.total} 个非归档对话均无在途推理任务且环境边界已安全固化`
            : '当前无非归档历史对话冲突'
      } else {
        steps[1].label = '非归档活跃对话环境一致性排查已完成'
      }
      steps[1].status = 'done'
      steps[1].ts = nowMs()
      steps[2].status = 'running'
      steps[2].ts = nowMs()
      this.masterTransitionState.updatedAt = nowMs()
      this.emitState()
    } catch (err) {
      if (this.masterTransitionState.phase === 'error') throw err
      return failStep(1, err instanceof Error ? err.message : String(err))
    }

    // Step 3: Template discovery / VM graceful stop
    try {
      if (target === 'on') {
        this.discoverLocalTemplates()
        if (!this.sandboxMode) {
          await this.reconcileWindowsVms().catch(() => {})
        }
        steps[2].label = `虚拟机模板清单与独立能力网关同步已完成（模板 ${this.state.templates.length} 个，实例 ${this.state.vms.length} 个）`
      } else {
        let stoppedCount = 0
        for (const vm of this.state.vms) {
          if (vm.state === 'running' || vm.state === 'starting') {
            if (!this.sandboxMode) {
              await this.callWindowsHelper('vm.power', { name: vm.hypervName, action: 'shutdown' }).catch(
                () => {},
              )
            }
            vm.state = 'off'
            vm.daemonConnected = false
            vm.vsockLatencyMs = null
            for (const m of vm.mounts) m.mounted = false
            for (const w of vm.workspaceMounts) w.mounted = false
            if (vm.initState === 'initialized') {
              this.telemetry.recordPowerTransition(vm.id, 'off')
            }
            stoppedCount++
          }
        }
        steps[2].label = `运行中沙箱实例安全停机已完成（已停机 ${stoppedCount} 台，磁盘与独立能力副本完整保留）`
      }
      steps[2].status = 'done'
      steps[2].ts = nowMs()
      steps[3].status = 'running'
      steps[3].ts = nowMs()
      this.masterTransitionState.updatedAt = nowMs()
      this.emitState()
    } catch (err) {
      if (this.masterTransitionState.phase === 'error') throw err
      return failStep(2, err instanceof Error ? err.message : String(err))
    }

    // Step 4: Commit masterEnabled
    const warned = this.recordToggleEvent()
    this.state.masterEnabled = target === 'on'
    steps[3].status = 'done'
    steps[3].label =
      target === 'on' ? '正式切入 Hyper-V 沙箱开启状态已完成' : '正式切入 Hyper-V 沙箱关闭状态已完成'
    steps[3].ts = nowMs()
    this.masterTransitionState = {
      ...this.masterTransitionState,
      phase: null,
      target: null,
      failedTarget: null,
      blockingSessionId: null,
      blockingSessionTitle: null,
      errorDetail: null,
      steps,
      updatedAt: nowMs(),
    }
    this.emitState()
    return { snapshot: this.getSnapshot(), frequentToggleWarning: warned }
  }

  async retryMasterSwitch(): Promise<{ snapshot: HypervStateSnapshot; frequentToggleWarning: boolean }> {
    if (this.masterTransitionState.phase !== 'error' || !this.masterTransitionState.failedTarget) {
      throw new Error('当前总开关处于正常状态，无需执行重试。')
    }
    return this.transitionMasterSwitch(this.masterTransitionState.failedTarget)
  }

  async setMasterEnabledAsync(
    enabled: boolean,
  ): Promise<{ snapshot: HypervStateSnapshot; frequentToggleWarning: boolean }> {
    return this.transitionMasterSwitch(enabled ? 'on' : 'off')
  }

  setMasterEnabled(enabled: boolean): { snapshot: HypervStateSnapshot; frequentToggleWarning: boolean } {
    if (enabled) {
      // Allow synchronous toggle in unit tests if already initialized
      if (!this.state.initialized) {
        throw new Error('本地环境基建尚未全部就绪，请先初始化本地环境。')
      }
    } else {
      for (const vm of this.state.vms) {
        if (vm.state === 'running' && this.sandboxMode) {
          vm.state = 'off'
          vm.daemonConnected = false
          for (const m of vm.mounts) m.mounted = false
          for (const w of vm.workspaceMounts) w.mounted = false
          if (vm.initState === 'initialized') {
            this.telemetry.recordPowerTransition(vm.id, 'off')
          }
        }
      }
    }
    const warned = this.recordToggleEvent()
    this.state.masterEnabled = enabled
    this.emitState()
    return { snapshot: this.getSnapshot(), frequentToggleWarning: warned }
  }

  setMultiVmMode(_multiVmMode: boolean): HypervStateSnapshot {
    return this.getSnapshot()
  }

  setDefaultVm(vmId: string): HypervStateSnapshot {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (vm.initState !== 'initialized') {
      throw new Error('仅可将已完成初始化的实例设为默认实例')
    }
    this.state.defaultVmId = vmId
    this.emitState()
    return this.getSnapshot()
  }

  updateStorageDirectory(workRoot: string): HypervStateSnapshot {
    if (this.state.masterEnabled) {
      throw new Error('沙箱运行状态下不可更改虚拟机存储目录，请先关闭总开关。')
    }
    const trimmed = workRoot.trim()
    if (!trimmed) throw new Error('存储目录路径不能为空')
    if (!trimmed.startsWith('<')) {
      for (const sub of ['templates', 'vms', 'tmp', 'metrics']) {
        mkdirSync(join(trimmed, sub), { recursive: true })
      }
      this.stateFilePath = join(trimmed, 'state.json')
    }
    this.state.workRoot = trimmed
    this.discoverLocalTemplates()
    this.emitState()
    return this.getSnapshot()
  }

  async updateNetworkConfig(patch: {
    egressMode?: GlobalEgressMode
    subnetCidr?: string
    addRule?: { name: string; cidr: string }
    removeRuleId?: string
    resetDefaults?: boolean
  }): Promise<HypervStateSnapshot> {
    if (this.state.masterEnabled) {
      throw new Error('沙箱运行状态下不可更改全局网络设置，请先关闭总开关。')
    }
    if (patch.egressMode) {
      this.state.network.egressMode = patch.egressMode === 'nat-acl' ? 'nat-acl' : 'vsock-proxy'
    }
    if (patch.subnetCidr) {
      if (!isValidIpv4Cidr(patch.subnetCidr)) {
        throw new Error(`无效的 IPv4 CIDR 网段：${patch.subnetCidr}`)
      }
      this.state.network.subnetCidr = patch.subnetCidr.trim()
      this.state.subnetCidr = this.state.network.subnetCidr
    }
    if (patch.resetDefaults) {
      this.state.network.blocklist = DEFAULT_NETWORK_BLOCKLIST.map((r) => ({ ...r, builtin: false }))
      this.state.blocklistInitialized = true
    }
    if (patch.addRule) {
      const cidr = patch.addRule.cidr.trim()
      const name = patch.addRule.name.trim() || '自定义屏蔽网段'
      if (!isValidIpv4Cidr(cidr)) {
        throw new Error(`请输入合法的 IPv4 CIDR 网段（例如 198.51.100.0/24）`)
      }
      if (this.state.network.blocklist.some((r) => r.cidr === cidr)) {
        throw new Error(`网段 ${cidr} 已在屏蔽清单中`)
      }
      this.state.network.blocklist.push({
        id: `rule-${Date.now().toString(36)}`,
        name,
        cidr,
        builtin: false,
      })
      this.state.blocklistInitialized = true
    }
    if (patch.removeRuleId) {
      const before = this.state.network.blocklist.length
      this.state.network.blocklist = this.state.network.blocklist.filter((r) => r.id !== patch.removeRuleId)
      if (this.state.network.blocklist.length === before) {
        throw new Error('未找到指定的网段屏蔽规则')
      }
      this.state.blocklistInitialized = true
    }

    if (!this.sandboxMode && this.helperConnected) {
      await this.callWindowsHelper('network.updatePolicy', {
        subnetCidr: this.state.network.subnetCidr,
        egressMode: this.state.network.egressMode,
        blocklist: this.effectiveHelperBlocklist().map((r) => ({ name: r.name, cidr: r.cidr })),
      }).catch(() => {})
    }

    this.emitState()
    return this.getSnapshot()
  }

  async initializeInfrastructure(
    item: InfraItemKey | 'all' = 'all',
    workRootOverride?: string,
  ): Promise<HypervStateSnapshot> {
    if (workRootOverride && workRootOverride.trim() && !this.state.masterEnabled) {
      this.state.workRoot = workRootOverride.trim()
    }
    const wr = this.state.workRoot
    const tStart = nowMs()
    this.runtimeInitBusy = true
    this.lastRuntimeError = null
    this.appendRuntimeLog({
      step: item === 'all' ? '开始初始化 Runtime 本地运行环境' : `开始初始化组件 (${item})`,
      status: 'info',
      detail: `目标存储目录：${wr}`,
    })
    this.emitState()

    try {
      if (wr && !wr.startsWith('<')) {
        for (const sub of ['templates', 'vms', 'tmp', 'metrics']) {
          mkdirSync(join(wr, sub), { recursive: true })
        }
        this.appendRuntimeLog({
          step: '准备沙箱存储目录结构',
          status: 'ok',
          detail: 'templates / vms / tmp / metrics 子目录校验就绪',
          durationMs: nowMs() - tStart,
        })
      }

      if (!this.sandboxMode) {
        const tHelper = nowMs()
        await this.refreshHealth()
        if (!this.helperConnected) {
          throw new Error('未能连接 DshToHypervHelper 命名管道服务，请确认已安装并以管理员权限启动服务。')
        }
        this.appendRuntimeLog({
          step: '连接本地特权守护管道 (DshToHypervHelper)',
          status: 'ok',
          detail: '命名管道握手成功',
          durationMs: nowMs() - tHelper,
        })

        if (item !== 'helper') {
          const tWs = nowMs()
          await this.callWindowsHelper('workspace.init', {
            workRoot: wr,
            subnetCidr: this.state.network.subnetCidr,
            egressMode: this.state.network.egressMode,
            blocklist: this.effectiveHelperBlocklist().map((r) => ({ name: r.name, cidr: r.cidr })),
            item,
          })
          this.appendRuntimeLog({
            step: '验证 Hyper-V 引擎、注册 AF_HYPERV 桥梁与网络隔离策略',
            status: 'ok',
            detail: `出网方式：${this.state.network.egressMode} · 屏蔽规则：${this.state.network.blocklist.length} 条`,
            durationMs: nowMs() - tWs,
          })

          const tFs = nowMs()
          await this.ensureFsDaemon()
          this.appendRuntimeLog({
            step: '启动单根受限 9P2000.L 文件系统守护 (hv-fsd)',
            status: 'ok',
            detail: `控制面 ${this.fsControlUrl} 健康检查通过`,
            durationMs: nowMs() - tFs,
          })
        }

        if (item === 'all') {
          this.state.infraInitialized = { helper: true, hyperv: true, bridge: true, network: true }
        } else {
          this.state.infraInitialized[item] = true
          if (this.helperConnected) this.state.infraInitialized.helper = true
        }
        this.state.initialized = Object.values(this.state.infraInitialized).every(Boolean)
        await this.refreshHealth()
        this.discoverLocalTemplates()
      } else {
        if (item === 'all') {
          this.state.infraInitialized = { helper: true, hyperv: true, bridge: true, network: true }
        } else {
          this.state.infraInitialized[item] = true
        }
        this.helperConnected = this.state.infraInitialized.helper
        this.vmmsRunning = this.state.infraInitialized.hyperv
        this.bridgeRegistered = this.state.infraInitialized.bridge
        this.virtualSwitchReady = this.state.infraInitialized.network
        this.egressProxyReady = this.state.infraInitialized.network
        this.state.initialized = Object.values(this.state.infraInitialized).every(Boolean)
        this.appendRuntimeLog({
          step: '完成沙箱回环 Runtime 初始化',
          status: 'ok',
          detail: `当前状态：${this.state.initialized ? '已初始化' : '部分组件已就绪'}`,
          durationMs: nowMs() - tStart,
        })
      }

      this.appendRuntimeLog({
        step: 'Runtime 初始化执行完毕',
        status: 'ok',
        detail: `总耗时 ${nowMs() - tStart} ms · 发现模板 ${this.state.templates.length} 个`,
        durationMs: nowMs() - tStart,
      })
      this.runtimeInitBusy = false
      this.emitState()
      return this.getSnapshot()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.lastRuntimeError = msg
      this.runtimeInitBusy = false
      this.appendRuntimeLog({
        step: 'Runtime 初始化失败',
        status: 'error',
        detail: msg,
        durationMs: nowMs() - tStart,
      })
      this.emitState()
      throw err
    }
  }

  async initializeWorkspace(
    workRoot: string,
    subnetCidr = DEFAULT_SUBNET_CIDR,
  ): Promise<HypervStateSnapshot> {
    if (!this.state.masterEnabled && subnetCidr && isValidIpv4Cidr(subnetCidr)) {
      this.state.network.subnetCidr = subnetCidr
      this.state.subnetCidr = subnetCidr
    }
    return this.initializeInfrastructure('all', workRoot)
  }

  async buildOfficialTemplate(name = 'ubuntu-24.04-dsh-base'): Promise<VmTemplate> {
    if (!this.state.masterEnabled) {
      throw new Error('请先开启沙箱运行总开关，在运行状态下导入或构建模板。')
    }
    this.discoverLocalTemplates()
    const existing = this.state.templates.find((t) => t.name === name)
    if (existing) {
      this.emitState()
      return structuredClone(existing)
    }
    const tpl: VmTemplate = {
      id: `tpl-${safeSlug(name)}-${Date.now().toString(36)}`,
      name,
      osLabel: 'Ubuntu 24.04 LTS Cloud (Gen2 UEFI)',
      nodeVersion: process.version,
      sizeGB: 3.5,
      sha256: createHash('sha256').update(`${name}:${Date.now()}`).digest('hex').slice(0, 12),
      readonly: true,
      source: 'official',
      createdAt: nowMs(),
    }
    this.state.templates.push(tpl)
    this.emitState()
    return structuredClone(tpl)
  }

  async cloneTemplateFromVm(vmId: string, name: string): Promise<VmTemplate> {
    if (!this.state.masterEnabled) {
      throw new Error('请先开启沙箱运行总开关，在运行状态下操作模板。')
    }
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const tpl: VmTemplate = {
      id: `tpl-${safeSlug(name)}-${Date.now().toString(36)}`,
      name,
      osLabel: `Cloned from ${vm.name}`,
      nodeVersion: process.version,
      sizeGB: Number(Math.max(2.4, vm.diskUsedGB * 0.6).toFixed(1)),
      sha256: createHash('sha256').update(`${vm.id}:${name}:${Date.now()}`).digest('hex').slice(0, 12),
      readonly: true,
      source: 'cloned',
      createdAt: nowMs(),
    }
    this.state.templates.push(tpl)
    this.emitState()
    return structuredClone(tpl)
  }

  async importTemplateArchive(archiveName: string, osLabel?: string): Promise<VmTemplate> {
    if (!this.state.masterEnabled) {
      throw new Error('请先开启沙箱运行总开关，在运行状态下导入虚拟机模板。')
    }
    const trimmedArchive = archiveName.trim()
    const realWorkRoot =
      !this.sandboxMode && this.state.workRoot && !this.state.workRoot.startsWith('<')
        ? resolve(this.state.workRoot)
        : null

    if (realWorkRoot && trimmedArchive && existsSync(trimmedArchive)) {
      const absArchive = resolve(trimmedArchive)
      const tplRoot = join(realWorkRoot, 'templates')
      mkdirSync(tplRoot, { recursive: true })
      const beforeIds = new Set(this.state.templates.map((t) => t.id))

      if (/\.(?:tar\.zst|tar\.zstd|tar\.gz|tgz|zip)$/i.test(absArchive)) {
        execFileSync('tar', ['-xf', absArchive, '-C', tplRoot], { stdio: 'ignore' })
        this.discoverLocalTemplates()
        const discovered =
          this.state.templates.find((t) => !beforeIds.has(t.id)) ??
          this.state.templates[this.state.templates.length - 1]
        if (discovered) {
          this.emitState()
          return structuredClone(discovered)
        }
      } else if (/\.vhdx$/i.test(absArchive)) {
        const rawBase =
          absArchive
            .replace(/^.*[\\/]/, '')
            .replace(/\.vhdx$/i, '')
            .trim() || 'imported-template'
        const id = `tpl-${safeSlug(rawBase)}-${Date.now().toString(36)}`
        const destDir = join(tplRoot, id)
        mkdirSync(destDir, { recursive: true })
        const destVhdx = join(destDir, 'root.vhdx')
        copyFileSync(absArchive, destVhdx)
        const st = statSync(destVhdx)
        const sizeGB = Number(Math.max(0.1, st.size / (1024 * 1024 * 1024)).toFixed(2))
        const tpl: VmTemplate = {
          id,
          name: rawBase,
          osLabel: osLabel?.trim() || 'Ubuntu 24.04 LTS (Imported Gen2)',
          nodeVersion: process.version,
          sizeGB,
          sha256: createHash('sha256').update(`import:${rawBase}:${st.size}`).digest('hex').slice(0, 12),
          readonly: true,
          source: 'imported',
          createdAt: nowMs(),
        }
        writeFileSync(join(destDir, 'manifest.json'), JSON.stringify(tpl, null, 2), 'utf8')
        this.state.templates.push(tpl)
        this.emitState()
        return structuredClone(tpl)
      }
    }

    const baseName =
      trimmedArchive
        .replace(/^.*[\\/]/, '')
        .replace(/\.(?:tar\.zst|tar\.zstd|tar\.gz|tgz|zip|dshvm|vhdx)$/i, '')
        .trim() || 'imported-template'
    const tpl: VmTemplate = {
      id: `tpl-${safeSlug(baseName)}-${Date.now().toString(36)}`,
      name: baseName,
      osLabel: osLabel?.trim() || 'Ubuntu 24.04 LTS (Imported Gen2)',
      nodeVersion: process.version,
      sizeGB: 3.8,
      sha256: createHash('sha256').update(`import:${archiveName}:${Date.now()}`).digest('hex').slice(0, 12),
      readonly: true,
      source: 'imported',
      createdAt: nowMs(),
    }
    this.state.templates.push(tpl)
    this.emitState()
    return structuredClone(tpl)
  }

  deleteTemplate(templateId: string): HypervStateSnapshot {
    if (!this.state.masterEnabled) {
      throw new Error('请先开启沙箱运行总开关，在运行状态下管理模板。')
    }
    const tpl = this.state.templates.find((t) => t.id === templateId)
    if (!tpl) throw new Error('模板不存在')
    const refs = this.state.vms.filter((v) => v.templateId === templateId)
    if (refs.length > 0) {
      throw new Error(`模板“${tpl.name}”正在被 ${refs.length} 个实例引用，不得删除。`)
    }
    this.state.templates = this.state.templates.filter((t) => t.id !== templateId)
    this.emitState()
    return this.getSnapshot()
  }

  private buildGatewaySeedPayloadsFromMirror(vm: VmInstance): {
    skillPayloads: SeedSkillBundlePayload[]
    mcpsJson: string
  } {
    const mirrorRoot = vmGatewayMirrorDir(this.state.workRoot, vm.id)
    const skillPayloads: SeedSkillBundlePayload[] = []
    for (const sk of vm.gateway.skills) {
      const safeName = sanitizeMountAlias(sk.name, sk.name)
      if (!safeName) continue
      const dir = mirrorRoot ? join(mirrorRoot, 'skills', safeName) : ''
      const files: Array<{ relPath: string; contentB64: string }> = []
      if (dir && existsSync(dir)) {
        const walk = (cur: string, prefix = '') => {
          for (const ent of readdirSync(cur, { withFileTypes: true })) {
            const full = join(cur, ent.name)
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name
            if (ent.isDirectory()) walk(full, rel)
            else if (ent.isFile()) {
              files.push({ relPath: rel, contentB64: readFileSync(full).toString('base64') })
            }
          }
        }
        try {
          walk(dir)
        } catch {
          // Fallback below if unreadable
        }
      }
      if (files.length === 0) {
        const md = `---\nname: ${sk.name}\ndescription: ${sk.description}\n---\n\n# ${sk.name}\n\n${sk.description}\n`
        files.push({ relPath: 'SKILL.md', contentB64: Buffer.from(md, 'utf8').toString('base64') })
      }
      skillPayloads.push({ name: safeName, files })
    }
    let mcpsJson = ''
    if (mirrorRoot && existsSync(join(mirrorRoot, 'mcps.json'))) {
      try {
        mcpsJson = readFileSync(join(mirrorRoot, 'mcps.json'), 'utf8')
      } catch {
        mcpsJson = ''
      }
    }
    if (!mcpsJson) {
      mcpsJson = JSON.stringify(
        {
          vmId: vm.id,
          vmName: vm.name,
          generatedAt: nowMs(),
          guestFile: GATEWAY_MCPS_GUEST_FILE,
          servers: Object.fromEntries(vm.gateway.mcps.map((m) => [m.name, m])),
        },
        null,
        2,
      )
    }
    return { skillPayloads, mcpsJson }
  }

  /**
   * Creates an instance in `uninitialized` state. Hardware & network parameters are
   * locked upon creation; host Skills & MCPs are immediately copied into a standalone
   * snapshot for this VM (completely decoupled from subsequent host edits/deletions).
   */
  async createVm(input: {
    name: string
    templateId?: string
    cpuCount?: number
    memoryMB?: number
    diskGB?: number
    networkMode?: VmNetworkMode
    autoSeedHostCapabilities?: boolean
  }): Promise<VmInstance> {
    const trimmedName = input.name.trim()
    if (!trimmedName) throw new Error('请填写实例名称')
    const slug = safeSlug(trimmedName)
    const hypervName = `${VM_NAME_PREFIX}${slug}`
    if (this.state.vms.some((v) => v.name === trimmedName || v.hypervName === hypervName)) {
      throw new Error(`实例名称“${trimmedName}”已存在`)
    }
    const tpl = this.state.templates.find((t) => t.id === input.templateId) ?? this.state.templates[0]
    if (!tpl) {
      throw new Error('请先在「沙箱总控 → 虚拟机模板」中导入至少一个虚拟机模板')
    }

    const rawCpu = Number(input.cpuCount ?? 4)
    const rawMemMB = Number(input.memoryMB ?? 8192)
    const rawDiskGB = Number(input.diskGB ?? 64)
    if (!Number.isFinite(rawCpu) || Math.floor(rawCpu) < 1 || Math.floor(rawCpu) > 128) {
      throw new Error('自定义 CPU 核数必须在 1 ~ 128 核之间')
    }
    if (!Number.isFinite(rawMemMB) || rawMemMB < 512 || rawMemMB > 524288) {
      throw new Error('自定义内存容量必须在 0.5 GB (512 MB) ~ 512 GB 之间')
    }
    const minDiskGB = Math.max(8, Math.ceil(tpl.sizeGB))
    if (!Number.isFinite(rawDiskGB) || rawDiskGB < minDiskGB || rawDiskGB > 4096) {
      throw new Error(`自定义磁盘上限必须在 ${minDiskGB} GB（不小于模板体积）~ 4096 GB 之间`)
    }
    const alignedMemMB = Math.max(512, Math.round(rawMemMB / 2) * 2)
    const autoSeed = input.autoSeedHostCapabilities !== false

    const vm: VmInstance = {
      id: `vm-${slug}-${Date.now().toString(36)}`,
      name: trimmedName,
      hypervName,
      templateId: tpl.id,
      templateName: tpl.name,
      cpuCount: Math.floor(rawCpu),
      memoryMB: alignedMemMB,
      diskGB: Math.round(rawDiskGB),
      diskUsedGB: tpl.sizeGB,
      state: 'off',
      initState: 'uninitialized',
      initPhase: 'disk',
      networkMode: input.networkMode === 'offline' ? 'offline' : 'online',
      allowAgentInstall: true,
      mounts: [],
      workspaceMounts: [],
      activeSessions: [],
      capabilities: buildDefaultInstanceCapabilities(this.state.skills, this.state.mcps, []),
      gateway: createDefaultVmGatewayState(autoSeed),
      createdAt: nowMs(),
      lastStartedAt: null,
      daemonConnected: false,
      vsockLatencyMs: null,
    }
    if (autoSeed) {
      buildAndPersistVmSnapshotFromHost({
        workRoot: this.state.workRoot,
        vm,
        hostSkills: this.state.skills,
        getHostSkillDir: (n) => this.getSkillHostPath(n),
        getHostSkillContentFallback: (n) => this.skillContentFallbacks.get(n),
        hostMcps: this.state.mcps,
        rawMcpConfigs: this.rawMcpConfigs,
      })
    }
    this.state.vms.push(vm)
    this.emitState()
    return structuredClone(vm)
  }

  /**
   * Confirms and executes full two-stage instance initialization (`uninitialized -> initializing -> initialized`),
   * locking all instance settings while provisioning disk, network isolation, vsock bridge, and mounts.
   */
  async initializeInstance(vmId: string): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (vm.initState === 'initializing') {
      throw new Error('实例正在初始化中，请勿重复提交')
    }
    if (vm.initState === 'initialized') {
      return structuredClone(vm)
    }
    if (!this.state.masterEnabled) {
      throw new Error('请先在「沙箱总控」开启 Hyper-V 沙箱运行总开关，再执行实例初始化启动。')
    }

    vm.initState = 'initializing'
    vm.initPhase = 'disk'
    vm.state = 'starting'
    this.emitState()

    try {
      if (!this.sandboxMode) {
        const created = await this.callWindowsHelper<{ id?: string }>('vm.create', {
          name: vm.hypervName,
          templateId: vm.templateId,
          cpuCount: vm.cpuCount,
          memoryMB: vm.memoryMB,
          diskGB: vm.diskGB,
          netMode: vm.networkMode,
          egressMode: this.state.network.egressMode,
        })
        vm.hypervGuid = created?.id
        vm.initPhase = 'network'
        this.emitState()

        await this.callWindowsHelper('vm.power', { name: vm.hypervName, action: 'start' })
        if (!vm.hypervGuid) {
          const list = await this.callWindowsHelper<Array<{ name: string; id: string }>>('vm.list')
          vm.hypervGuid = list?.find((x) => x.name === vm.hypervName)?.id
        }

        vm.initPhase = 'vsock'
        this.emitState()

        const deadline = nowMs() + 90_000
        let pingOk = false
        let pingVersion: string | undefined
        let measuredLatencyMs = 0.4
        let lastErr: unknown = null
        while (nowMs() < deadline) {
          const t0 = nowMs()
          try {
            const pingRes = await this.callGuestAgent<{ version?: string }>(vm, 'ping', {}, 4000)
            pingVersion = pingRes?.version
            measuredLatencyMs = Math.max(0.2, Number((nowMs() - t0).toFixed(1)))
            pingOk = true
            break
          } catch (err) {
            lastErr = err
            await sleepAbortable(1000)
          }
        }
        if (!pingOk) {
          throw new Error(`沙箱桥梁握手超时：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`)
        }

        await this.ensureGuestAgentUpToDate(vm, pingVersion)
        await this.callGuestAgent(vm, 'disk.configure', { diskGB: vm.diskGB }, 15_000).catch(() => {})

        const vmIndex = Math.max(
          0,
          this.state.vms.findIndex((v) => v.id === vm.id),
        )
        await this.callGuestAgent(vm, 'net.configure', this.guestNetworkParams(vm, vmIndex), 10_000)

        vm.initPhase = 'mounts'
        this.emitState()
        await this.syncAllVmMounts(vm, true)

        // Seed standalone Skill & MCP physical copies into `/var/lib/dsh-hv/gateway/` inside the Linux VM!
        const seedPayload =
          vm.gateway.seededAt !== null
            ? this.buildGatewaySeedPayloadsFromMirror(vm)
            : vm.gateway.autoSeedOnInit
              ? buildAndPersistVmSnapshotFromHost({
                  workRoot: this.state.workRoot,
                  vm,
                  hostSkills: this.state.skills,
                  getHostSkillDir: (n) => this.getSkillHostPath(n),
                  getHostSkillContentFallback: (n) => this.skillContentFallbacks.get(n),
                  hostMcps: this.state.mcps,
                  rawMcpConfigs: this.rawMcpConfigs,
                })
              : { skillPayloads: [], mcpsJson: '' }
        await this.callGuestAgent(
          vm,
          'gateway.seed',
          {
            skills: seedPayload.skillPayloads,
            mcpsJson: seedPayload.mcpsJson,
            allowInstall: vm.allowAgentInstall,
          },
          30_000,
        ).catch(() => {})
        await this.syncDiscoveredAgentExtensions(vm).catch(() => {})

        vm.vsockLatencyMs = measuredLatencyMs
      } else {
        if (vm.gateway.seededAt === null && vm.gateway.autoSeedOnInit) {
          buildAndPersistVmSnapshotFromHost({
            workRoot: this.state.workRoot,
            vm,
            hostSkills: this.state.skills,
            getHostSkillDir: (n) => this.getSkillHostPath(n),
            getHostSkillContentFallback: (n) => this.skillContentFallbacks.get(n),
            hostMcps: this.state.mcps,
            rawMcpConfigs: this.rawMcpConfigs,
          })
        }
        for (const phase of ['network', 'vsock', 'mounts'] as const) {
          vm.initPhase = phase
          this.emitState()
          await sleepAbortable(120)
        }
        for (const m of vm.mounts) m.mounted = true
        for (const w of vm.workspaceMounts) w.mounted = true
        vm.vsockLatencyMs = 0.4
      }

      vm.initState = 'initialized'
      vm.initPhase = 'ready'
      vm.state = 'running'
      vm.daemonConnected = true
      vm.lastStartedAt = nowMs()
      if (!this.state.defaultVmId) {
        this.state.defaultVmId = vm.id
      }
      this.telemetry.recordPowerTransition(vm.id, 'running')
      this.emitState()
      return structuredClone(vm)
    } catch (err) {
      vm.initState = 'uninitialized'
      vm.initPhase = 'disk'
      vm.state = 'off'
      vm.daemonConnected = false
      this.emitState()
      throw err
    }
  }

  async deleteVm(vmId: string): Promise<HypervStateSnapshot> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (vm.initState === 'initializing') {
      throw new Error('实例正在初始化中，暂不可删除')
    }
    if (vm.activeSessions.length > 0) {
      throw new Error(`实例“${vm.name}”当前有 ${vm.activeSessions.length} 个对话正在使用，禁止删除。`)
    }
    if (!this.sandboxMode && vm.initState === 'initialized') {
      await this.callWindowsHelper('vm.delete', { name: vm.hypervName }).catch(() => {})
    }
    if (this.state.workRoot && !this.state.workRoot.startsWith('<')) {
      try {
        rmSync(join(this.state.workRoot, 'vms', vmId), { recursive: true, force: true })
      } catch {
        // Ignore cleanup error if directory was not created
      }
    }
    this.telemetry.deleteVmHistory(vmId)
    this.state.vms = this.state.vms.filter((v) => v.id !== vmId)
    if (this.state.defaultVmId === vmId) {
      this.state.defaultVmId = this.state.vms.find((v) => v.initState === 'initialized')?.id ?? null
    }
    this.emitState()
    return this.getSnapshot()
  }

  private assertEditableInstance(vm: VmInstance): void {
    if (vm.initState === 'initializing') {
      throw new Error('实例正在初始化中，所有设置已禁用，请等待初始化完成。')
    }
  }

  async powerAction(
    vmId: string,
    action: 'start' | 'pause' | 'resume' | 'restart' | 'shutdown' | 'turnoff',
    onPhase?: (phase: BootPhase) => void,
    signal?: AbortSignal,
  ): Promise<{ vm: VmInstance; frequentToggleWarning: boolean }> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (vm.initState !== 'initialized') {
      throw new Error('实例尚未完成初始化启动，请先点击「确认初始化启动」。')
    }
    const warned = this.recordToggleEvent()

    if (action === 'start' || action === 'resume' || action === 'restart') {
      if (!this.state.masterEnabled) {
        throw new Error('沙箱运行总开关已关闭，请先开启总开关后再启动或唤醒实例。')
      }
      const fromPaused = vm.state === 'paused' && action !== 'restart'
      vm.state = 'starting'
      this.emitState()
      onPhase?.('power-on')

      let measuredLatencyMs = 0.4
      if (!this.sandboxMode) {
        await this.callWindowsHelper('vm.power', { name: vm.hypervName, action })
        // Ensure Hyper-V vNIC matches current global egress policy
        await this.callWindowsHelper('vm.setNetwork', {
          name: vm.hypervName,
          mode: vm.networkMode,
          egressMode: this.state.network.egressMode,
        }).catch(() => {})
        if (!vm.hypervGuid) {
          await this.reconcileWindowsVms().catch(() => {})
        }
        onPhase?.('vsock-ready')
        const deadline = nowMs() + 90_000
        let pingOk = false
        let pingVersion: string | undefined
        let lastErr: unknown = null
        while (nowMs() < deadline) {
          if (signal?.aborted) {
            throw signal.reason ?? new Error('Aborted')
          }
          const t0 = nowMs()
          try {
            const pingRes = await this.callGuestAgent<{ version?: string }>(vm, 'ping', {}, 4000)
            pingVersion = pingRes?.version
            measuredLatencyMs = Math.max(0.2, Number((nowMs() - t0).toFixed(1)))
            pingOk = true
            break
          } catch (err) {
            lastErr = err
            await sleepAbortable(1000, signal)
          }
        }
        if (!pingOk) {
          throw new Error(
            `Guest agent AF_HYPERV handshake timed out for ${vm.name}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
          )
        }

        await this.ensureGuestAgentUpToDate(vm, pingVersion)
        await this.callGuestAgent(vm, 'disk.configure', { diskGB: vm.diskGB }, 15_000).catch(() => {})

        const vmIndex = Math.max(
          0,
          this.state.vms.findIndex((v) => v.id === vm.id),
        )
        await this.callGuestAgent(vm, 'net.configure', this.guestNetworkParams(vm, vmIndex), 10_000).catch(
          () => {},
        )

        onPhase?.('mounts-ready')
        await this.syncAllVmMounts(vm, true)
      } else {
        await sleepAbortable(fromPaused ? 120 : 220, signal)
        onPhase?.('vsock-ready')
        await sleepAbortable(90, signal)
        onPhase?.('mounts-ready')
        await sleepAbortable(60, signal)
        for (const m of vm.mounts) m.mounted = true
        for (const w of vm.workspaceMounts) w.mounted = true
      }

      vm.state = 'running'
      vm.lastStartedAt = nowMs()
      vm.daemonConnected = true
      vm.vsockLatencyMs = measuredLatencyMs
      this.telemetry.recordPowerTransition(vm.id, 'running')
    } else if (action === 'pause') {
      if (!this.sandboxMode) {
        await this.callWindowsHelper('vm.power', { name: vm.hypervName, action: 'pause' })
      }
      vm.state = 'paused'
      vm.daemonConnected = false
      vm.vsockLatencyMs = null
      this.telemetry.recordPowerTransition(vm.id, 'paused')
    } else {
      if (!this.sandboxMode) {
        await this.callWindowsHelper('vm.power', { name: vm.hypervName, action })
      }
      vm.state = 'off'
      vm.daemonConnected = false
      vm.vsockLatencyMs = null
      for (const m of vm.mounts) m.mounted = false
      for (const w of vm.workspaceMounts) w.mounted = false
      this.telemetry.recordPowerTransition(vm.id, 'off')
    }

    this.emitState()
    return { vm: structuredClone(vm), frequentToggleWarning: warned }
  }

  async batchPowerInitializedVms(action: 'hibernate-all' | 'wake-all'): Promise<HypervStateSnapshot> {
    const inited = this.state.vms.filter((v) => v.initState === 'initialized')
    if (inited.length === 0) {
      throw new Error('当前暂无已初始化的虚拟机实例')
    }
    if (action === 'hibernate-all') {
      const running = inited.filter((v) => v.state === 'running')
      for (const vm of running) {
        await this.powerAction(vm.id, 'pause')
      }
      return this.getSnapshot()
    }
    if (!this.state.masterEnabled) {
      throw new Error('请先在上方开启「Hyper-V 沙箱运行总开关」，再唤醒虚拟机。')
    }
    const sleeping = inited.filter((v) => v.state !== 'running')
    for (const vm of sleeping) {
      await this.powerAction(vm.id, vm.state === 'paused' ? 'resume' : 'start')
    }
    return this.getSnapshot()
  }

  async setNetworkMode(_vmId: string, _mode: VmNetworkMode): Promise<VmInstance> {
    throw new Error('实例添加后，联网状态等核心参数已锁定不可变更。')
  }

  async addMount(
    vmId: string,
    hostPath: string,
    aliasInput: string | undefined,
    mode: MountPermissionMode,
  ): Promise<DirectoryMount> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    const trimmedHost = hostPath.trim()
    if (!trimmedHost) throw new Error('请填写宿主机目录路径')
    const alias = sanitizeMountAlias(aliasInput || trimmedHost, `mount-${vm.mounts.length + 1}`)
    if (vm.mounts.some((m) => m.alias === alias) || vm.workspaceMounts.some((w) => w.alias === alias)) {
      throw new Error(`挂载目录名 "/workspace/${alias}" 已存在`)
    }
    const mount: DirectoryMount = {
      id: `mnt-${alias}-${Date.now().toString(36)}`,
      hostPath: trimmedHost,
      alias,
      mode,
      mounted: this.sandboxMode ? vm.state === 'running' && this.state.masterEnabled : false,
      createdCount: mode === 'rc' ? 0 : undefined,
      lastError: null,
    }
    vm.mounts.push(mount)
    await this.syncAllVmMounts(vm)
    this.emitState()
    return structuredClone(mount)
  }

  async updateMount(
    vmId: string,
    mountId: string,
    patch: { hostPath?: string; alias?: string; mode: MountPermissionMode },
  ): Promise<DirectoryMount> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    const m = vm.mounts.find((x) => x.id === mountId)
    if (!m) throw new Error(`Unknown mount: ${mountId}`)

    if (vm.initState === 'initialized') {
      if (
        (patch.hostPath !== undefined && patch.hostPath.trim() !== m.hostPath) ||
        (patch.alias !== undefined && patch.alias.trim() !== m.alias)
      ) {
        throw new Error('实例初始化完成后，宿主机目录与沙箱内路径已锁定不可修改，仅允许调整访问权限。')
      }
    } else {
      if (patch.hostPath !== undefined && patch.hostPath.trim()) {
        m.hostPath = patch.hostPath.trim()
      }
      if (patch.alias !== undefined && patch.alias.trim()) {
        const nextAlias = sanitizeMountAlias(patch.alias.trim(), m.alias)
        if (
          nextAlias !== m.alias &&
          (vm.mounts.some((x) => x.id !== mountId && x.alias === nextAlias) ||
            vm.workspaceMounts.some((w) => w.alias === nextAlias))
        ) {
          throw new Error(`挂载目录名 "/workspace/${nextAlias}" 已存在`)
        }
        m.alias = nextAlias
      }
    }

    m.mode = patch.mode
    if (patch.mode === 'rc' && m.createdCount === undefined) {
      m.createdCount = this.rcLedger.count(m.id)
    }
    await this.syncAllVmMounts(vm)
    this.emitState()
    return structuredClone(m)
  }

  async updateMountMode(vmId: string, mountId: string, mode: MountPermissionMode): Promise<DirectoryMount> {
    return this.updateMount(vmId, mountId, { mode })
  }

  async removeMount(vmId: string, mountId: string): Promise<void> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    if (vm.workspaceMounts.some((w) => w.id === mountId)) {
      throw new Error('正在引用的对话工作区目录不可在管理页删除')
    }
    const target = vm.mounts.find((m) => m.id === mountId)
    vm.mounts = vm.mounts.filter((m) => m.id !== mountId)
    if (!this.sandboxMode && target) {
      await this.fsControlPost('/exports/remove', { id: target.id }).catch(() => {})
    }
    await this.syncAllVmMounts(vm)
    this.emitState()
  }

  registerWorkspaceMountSync(
    vmId: string,
    input: {
      sessionId: string
      sessionTitle: string
      workspaceTitle: string
      hostPath: string
    },
  ): WorkspaceAutoMount {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const alias = workspaceMountAlias(input.hostPath, input.workspaceTitle)
    const gPath = guestMountPath(alias)

    this.registerActiveSession(vm.id, {
      sessionId: input.sessionId,
      title: input.sessionTitle,
      workspaceTitle: input.workspaceTitle,
    })

    let ws = vm.workspaceMounts.find((w) => w.alias === alias)
    if (!ws) {
      ws = {
        id: `wsm-${alias}`,
        workspaceTitle: input.workspaceTitle,
        hostPath: input.hostPath,
        alias,
        guestPath: gPath,
        mounted: this.sandboxMode ? vm.state === 'running' && this.state.masterEnabled : false,
        activeSessions: [],
      }
      vm.workspaceMounts.push(ws)
    }
    if (!ws.activeSessions.some((s) => s.sessionId === input.sessionId)) {
      ws.activeSessions.push({
        sessionId: input.sessionId,
        title: input.sessionTitle,
        workspaceTitle: input.workspaceTitle,
      })
    }
    this.emitState()
    return structuredClone(ws)
  }

  async ensureWorkspaceMount(
    vmId: string,
    input: {
      sessionId: string
      sessionTitle: string
      workspaceTitle: string
      hostPath: string
    },
  ): Promise<WorkspaceAutoMount> {
    const ws = this.registerWorkspaceMountSync(vmId, input)
    const vm = this.getVm(vmId)
    if (vm && vm.state === 'running' && vm.initState === 'initialized') {
      await this.syncAllVmMounts(vm).catch(() => {})
      this.emitState()
    }
    return structuredClone(vm?.workspaceMounts.find((w) => w.id === ws.id) ?? ws)
  }

  removeWorkspaceMount(vmId: string, wsMountId: string): void {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const ws = vm.workspaceMounts.find((w) => w.id === wsMountId)
    if (!ws) throw new Error('工作区挂载不存在')
    if (ws.activeSessions.length > 0) {
      throw new Error('管理页面无法删除正在被引用的对话工作区目录')
    }
    vm.workspaceMounts = vm.workspaceMounts.filter((w) => w.id !== wsMountId)
    this.emitState()
  }

  async removeWorkspaceMountAsync(vmId: string, wsMountId: string): Promise<void> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const ws = vm.workspaceMounts.find((w) => w.id === wsMountId)
    if (!ws) throw new Error('工作区挂载不存在')
    if (ws.activeSessions.length > 0) {
      throw new Error('管理页面无法删除正在被引用的对话工作区目录')
    }
    vm.workspaceMounts = vm.workspaceMounts.filter((w) => w.id !== wsMountId)
    if (!this.sandboxMode) {
      await this.fsControlPost('/exports/remove', { id: ws.id }).catch(() => {})
      if (vm.state === 'running' && vm.initState === 'initialized') {
        await this.syncAllVmMounts(vm).catch(() => {})
      }
    }
    this.emitState()
  }

  async setInstanceCapabilityMapping(
    vmId: string,
    bucket: CapabilityBucket,
    ids: string[],
    mapped: boolean,
  ): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    const idSet = new Set(ids)
    for (const item of vm.capabilities[bucket]) {
      if (idSet.has(item.id)) {
        item.mapped = mapped
        // Immutable audit invariant: `exposedConversations` is NEVER cleared when unmapping!
      }
    }
    if (bucket === 'skills' && vm.state === 'running' && vm.initState === 'initialized') {
      await this.syncAllVmMounts(vm).catch(() => {})
    }
    this.emitState()
    return structuredClone(vm)
  }

  async setInstanceAllowAgentInstall(vmId: string, allow: boolean): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    vm.allowAgentInstall = allow
    if (!this.sandboxMode && vm.state === 'running' && vm.hypervGuid) {
      await this.callGuestAgent(vm, 'extensions.scan', { allowInstall: allow }, 5000).catch(() => {})
    }
    this.emitState()
    return structuredClone(vm)
  }

  registerAgentInstalledCapability(
    vmId: string,
    bucket: CapabilityBucket,
    input: { name: string; description?: string; guestPath?: string; toolCount?: number },
  ): CapabilityItem {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (!vm.allowAgentInstall) {
      throw new Error('当前实例已禁止 Agent 在沙箱内安装扩展')
    }
    const item: CapabilityItem = {
      id: `agent-${bucket}-${safeSlug(input.name)}-${Date.now().toString(36)}`,
      name: input.name,
      description:
        input.description ||
        `由 Agent 在沙箱内自主安装的 ${bucket === 'skills' ? 'Skill' : bucket === 'mcps' ? 'MCP 服务' : '插件'}`,
      source: 'agent',
      mapped: true,
      guestPath: input.guestPath || `${AGENT_EXT_GUEST_ROOT}/${bucket}/${safeSlug(input.name)}`,
      transport: bucket === 'mcps' ? 'stdio' : undefined,
      placement: bucket === 'mcps' ? 'vm-internal' : undefined,
      toolCount: bucket === 'skills' ? undefined : (input.toolCount ?? 2),
      exposedConversations: vm.activeSessions.map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        exposedAt: nowMs(),
      })),
    }
    vm.capabilities[bucket].unshift(item)
    this.emitState()
    return structuredClone(item)
  }

  async getBridgeStatus(vmId: string): Promise<BridgeStatusView> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const isRunning = this.state.masterEnabled && vm.state === 'running' && vm.initState === 'initialized'
    let liveMountMap = new Map<string, boolean>()

    if (!this.sandboxMode && isRunning && vm.hypervGuid) {
      try {
        const inspected = await this.callGuestAgent<{
          mounts?: Array<{ guestPath: string; healthy: boolean }>
        }>(vm, 'mounts.inspect', {}, 3500)
        for (const m of inspected?.mounts ?? []) {
          liveMountMap.set(m.guestPath, Boolean(m.healthy))
        }
      } catch {
        // Fallback to cached mount flags
      }
    }

    const rtt = isRunning ? (vm.vsockLatencyMs ?? 0.4) : null
    const egressActive =
      isRunning && vm.networkMode === 'online' && this.state.network.egressMode === 'vsock-proxy'

    const channels = [
      {
        port: VSOCK_PORTS.daemon,
        name: 'DSH 工具执行守护 (daemon.js)',
        detail: '承载 bash / read / write / edit / grep 二进制帧流',
        connected: isRunning && vm.daemonConnected,
        stateLabel: isRunning && vm.daemonConnected ? '已连接' : '未连接（实例未运行）',
        latencyMs: rtt,
      },
      {
        port: VSOCK_PORTS.ninep,
        name: '9P2000.L 目录映射桥 (hv-fsd)',
        detail: `活跃挂载点 ${vm.mounts.length + vm.workspaceMounts.length} 个`,
        connected: isRunning,
        stateLabel: isRunning ? '已连接' : '未连接（实例未运行）',
        latencyMs: rtt,
      },
      {
        port: VSOCK_PORTS.guestAgent,
        name: 'Guest Agent 控制通道',
        detail: '负责挂载对账、扩展扫描与 Guest 真实指标采集',
        connected: isRunning && vm.daemonConnected,
        stateLabel: isRunning && vm.daemonConnected ? '心跳正常' : '未连接（实例未运行）',
        latencyMs: rtt,
      },
      {
        port: VSOCK_PORTS.cordisHost,
        name: '智能能力网关与沙箱插件宿主 (hv-gateway)',
        detail: `独立 Skill ${vm.gateway.skills.length} · MCP ${vm.gateway.mcps.length} · 沙箱插件 ${vm.gateway.plugins.length}`,
        connected: isRunning,
        stateLabel: isRunning ? '已连接' : '未连接（实例未运行）',
        latencyMs: rtt ? Number((rtt + 0.1).toFixed(1)) : null,
      },
      {
        port: VSOCK_PORTS.egressProxy,
        name: '受控直连出网网关 (hv-egress-proxy)',
        detail:
          vm.networkMode === 'offline'
            ? '实例联网策略为禁止联网'
            : `执行 ${this.state.network.blocklist.length} 条网段屏蔽校验`,
        connected: egressActive,
        stateLabel:
          vm.networkMode === 'offline'
            ? '未启用（实例禁止联网）'
            : this.state.network.egressMode !== 'vsock-proxy'
              ? '未启用（当前使用交换机端口 ACL）'
              : isRunning
                ? '已连接'
                : '未连接（实例未运行）',
        latencyMs: egressActive && rtt ? Number((rtt + 0.2).toFixed(1)) : null,
      },
    ]

    const mounts: MountHealthEntry[] = [
      ...vm.workspaceMounts.map((w) => {
        const healthy = liveMountMap.has(w.guestPath)
          ? Boolean(liveMountMap.get(w.guestPath))
          : isRunning && w.mounted
        return {
          guestPath: w.guestPath,
          kind: 'workspace' as const,
          sourceLabel: `对话工作区 (${w.workspaceTitle})`,
          mode: 'rw' as const,
          healthy,
        }
      }),
      ...vm.mounts.map((m) => {
        const gp = `/workspace/${m.alias}`
        const healthy = liveMountMap.has(gp) ? Boolean(liveMountMap.get(gp)) : isRunning && m.mounted
        return {
          guestPath: gp,
          kind: 'base' as const,
          sourceLabel: '基础目录映射',
          mode: m.mode,
          healthy,
        }
      }),
    ]

    return {
      vmId: vm.id,
      vmName: vm.name,
      vmState: vm.state,
      channels,
      mounts,
    }
  }

  private notifyAllVmSessionsChanged(vm: VmInstance): void {
    if (!this.sessionRouterHook) return
    const sessionIds = new Set<string>([
      ...vm.activeSessions.map((s) => s.sessionId),
      ...Object.keys(vm.gateway.sessions),
    ])
    for (const sid of sessionIds) {
      this.sessionRouterHook(sid)
    }
  }

  async seedGatewayAssetsFromHost(
    vmId: string,
    onlyNames?: { skills?: string[]; mcps?: string[] },
  ): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    if (this.latestDshCtx && !this.sandboxMode) {
      await this.syncHostCatalogFromDsh(this.latestDshCtx).catch(() => {})
    }
    const targetNames = onlyNames ?? {
      skills: this.state.skills
        .filter(
          (s) =>
            !HOST_ONLY_INTERNAL_SKILLS.has(s.name) && !vm.gateway.skills.some((vs) => vs.name === s.name),
        )
        .map((s) => s.name),
      mcps: this.state.mcps
        .filter((m) => !vm.gateway.mcps.some((vmM) => vmM.name === m.name))
        .map((m) => m.name),
    }
    const seeded = buildAndPersistVmSnapshotFromHost({
      workRoot: this.state.workRoot,
      vm,
      hostSkills: this.state.skills,
      getHostSkillDir: (n) => this.getSkillHostPath(n),
      getHostSkillContentFallback: (n) => this.skillContentFallbacks.get(n),
      hostMcps: this.state.mcps,
      rawMcpConfigs: this.rawMcpConfigs,
      onlyNames: targetNames,
      origin: 'manual',
    })
    if (!this.sandboxMode && vm.state === 'running' && vm.hypervGuid) {
      await this.callGuestAgent(
        vm,
        'gateway.seed',
        { skills: seeded.skillPayloads, mcpsJson: seeded.mcpsJson },
        30_000,
      ).catch(() => {})
    }
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  async removeGatewayAsset(vmId: string, kind: 'skill' | 'mcp', name: string): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    const mcpsJson = removeVmStandaloneAsset(this.state.workRoot, vm, kind, name)
    const canonicalId = `${kind}:${name}`
    for (const ledger of Object.values(vm.gateway.sessions)) {
      ledger.added = ledger.added.filter((x) => x !== canonicalId)
      ledger.removed = ledger.removed.filter((x) => x !== canonicalId)
    }
    if (!this.sandboxMode && vm.state === 'running' && vm.hypervGuid) {
      await this.callGuestAgent(vm, 'gateway.removeAsset', { kind, name, mcpsJson }, 12_000).catch(() => {})
    }
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  async searchVmPluginMarket(vmId: string, query: string): Promise<MarketPluginSearchEntry[]> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    return searchPluginsForVmMarket(this.latestDshCtx, vm, query)
  }

  private parseBarePackageName(spec: string): string {
    const trimmed = spec.trim()
    if (trimmed.startsWith('@')) {
      const slashIdx = trimmed.indexOf('/')
      if (slashIdx > 0) {
        const verAt = trimmed.indexOf('@', slashIdx + 1)
        return verAt > 0 ? trimmed.slice(0, verAt) : trimmed
      }
      return trimmed
    }
    const verAt = trimmed.indexOf('@')
    return verAt > 0 ? trimmed.slice(0, verAt) : trimmed
  }

  async installVmPlugin(
    vmId: string,
    spec: string,
    meta?: { title?: string; description?: string; origin?: 'market' | 'agent' },
  ): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    const cleanSpec = spec.trim()
    if (!cleanSpec) throw new Error('请输入要安装到沙箱 VM 的插件包名')
    if (vm.networkMode === 'offline') {
      throw new Error('该沙箱实例处于「禁止联网」离线状态，无法从插件仓库下载安装扩展。')
    }
    const pkgName = this.parseBarePackageName(cleanSpec)
    const origin = meta?.origin ?? 'market'

    if (!this.sandboxMode) {
      if (!this.state.masterEnabled || vm.initState !== 'initialized') {
        throw new Error('请先开启沙箱总开关并完成实例初始化启动，再执行沙箱内插件安装。')
      }
      if (vm.state !== 'running') {
        await this.powerAction(vm.id, vm.state === 'paused' ? 'resume' : 'start')
      }
      const placeholder: VmPluginItem = {
        id: `plg-${safeSlug(pkgName)}`,
        packageName: pkgName,
        version: 'installing',
        displayName: meta?.title || pkgName,
        description: meta?.description || `正在沙箱 VM 内部安装 ${cleanSpec}…`,
        origin,
        guestPath: `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/${pkgName}`,
        exportedTools: [],
        exportedSkills: [],
        installedAt: nowMs(),
        status: 'installing',
        diagnostic: null,
      }
      const existIdx = vm.gateway.plugins.findIndex((p) => p.packageName === pkgName)
      if (existIdx >= 0) vm.gateway.plugins[existIdx] = placeholder
      else vm.gateway.plugins.unshift(placeholder)
      this.emitState()

      try {
        const res = await this.callGuestAgent<{
          ok?: boolean
          packageName?: string
          version?: string
          displayName?: string
          description?: string
          guestPath?: string
          exportedTools?: string[]
          exportedSkills?: string[]
          plugins?: Array<{
            packageName: string
            version: string
            displayName?: string
            description?: string
            guestPath: string
            exportedTools?: string[]
            exportedSkills?: string[]
          }>
        }>(vm, 'gateway.installPlugin', { spec: cleanSpec }, 95_000)

        const scannedEntry = Array.isArray(res?.plugins)
          ? (res.plugins.find((p) => p.packageName === pkgName) ?? res.plugins[0])
          : undefined
        const specVersionHint =
          cleanSpec.includes('@') && !cleanSpec.startsWith('@')
            ? cleanSpec.split('@')[1]
            : cleanSpec.startsWith('@') && cleanSpec.indexOf('@', 1) > 0
              ? cleanSpec.slice(cleanSpec.indexOf('@', 1) + 1)
              : ''
        const finalName = scannedEntry?.packageName || res?.packageName || pkgName
        const finalVer = scannedEntry?.version || res?.version || specVersionHint || 'latest'
        const installed: VmPluginItem = {
          id: `plg-${safeSlug(finalName)}`,
          packageName: finalName,
          version: finalVer,
          displayName: meta?.title || scannedEntry?.displayName || res?.displayName || finalName,
          description:
            scannedEntry?.description ||
            res?.description ||
            meta?.description ||
            `沙箱 VM 原生安装插件 · ${finalName}`,
          origin,
          guestPath:
            scannedEntry?.guestPath ||
            res?.guestPath ||
            `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/${finalName}`,
          exportedTools: Array.isArray(scannedEntry?.exportedTools)
            ? scannedEntry.exportedTools
            : Array.isArray(res?.exportedTools)
              ? res.exportedTools
              : [],
          exportedSkills: Array.isArray(scannedEntry?.exportedSkills)
            ? scannedEntry.exportedSkills
            : Array.isArray(res?.exportedSkills)
              ? res.exportedSkills
              : [],
          installedAt: nowMs(),
          status: 'active',
          diagnostic: null,
        }
        vm.gateway.plugins = vm.gateway.plugins.filter(
          (p) => p.packageName !== pkgName && p.packageName !== finalName,
        )
        vm.gateway.plugins.unshift(installed)
        await this.syncDiscoveredAgentExtensions(vm).catch(() => {})
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const target = vm.gateway.plugins.find((p) => p.packageName === pkgName)
        if (target) {
          target.status = 'error'
          target.diagnostic = errMsg
        }
        this.emitState()
        throw new Error(`沙箱内安装插件 "${cleanSpec}" 失败：${errMsg}`)
      }
    } else {
      const installed: VmPluginItem = {
        id: `plg-${safeSlug(pkgName)}`,
        packageName: pkgName,
        version: cleanSpec.includes('@') && !cleanSpec.startsWith('@') ? cleanSpec.split('@')[1] : '1.0.0',
        displayName: meta?.title || pkgName,
        description: meta?.description || `沙箱 VM 原生隔离安装插件 · ${pkgName}`,
        origin,
        guestPath: `${GATEWAY_PLUGINS_GUEST_ROOT}/node_modules/${pkgName}`,
        exportedTools: [`${safeSlug(pkgName).replace(/-/g, '_')}_tool`],
        exportedSkills: [],
        installedAt: nowMs(),
        status: 'active',
        diagnostic: null,
      }
      const idx = vm.gateway.plugins.findIndex((p) => p.packageName === pkgName)
      if (idx >= 0) vm.gateway.plugins[idx] = installed
      else vm.gateway.plugins.unshift(installed)
    }

    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  async uninstallVmPlugin(vmId: string, packageName: string): Promise<VmInstance> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    this.assertEditableInstance(vm)
    if (!this.sandboxMode && vm.state === 'running' && vm.hypervGuid) {
      await this.callGuestAgent(vm, 'gateway.uninstallPlugin', { packageName }, 30_000)
    }
    vm.gateway.plugins = vm.gateway.plugins.filter((p) => p.packageName !== packageName)
    const canonicalId = `plugin:${packageName}`
    for (const ledger of Object.values(vm.gateway.sessions)) {
      ledger.added = ledger.added.filter((x) => x !== canonicalId)
      ledger.removed = ledger.removed.filter((x) => x !== canonicalId)
    }
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  upsertGatewayGroup(
    vmId: string,
    input: {
      id?: string
      name: string
      description?: string
      prefixes?: string[]
      explicitItems?: string[]
    },
  ): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const name = input.name.trim()
    if (!name) throw new Error('分组名称不能为空')
    const id = input.id?.trim() || `grp-${safeSlug(name)}-${Date.now().toString(36)}`
    const existing = vm.gateway.groups.find((g) => g.id === id)
    const next: CapabilityGroupRule = {
      id,
      name,
      description: input.description?.trim() || `按前缀规则匹配的沙箱能力分组 (${name})`,
      prefixes: (input.prefixes ?? []).map((p) => p.trim()).filter(Boolean),
      explicitItems: (input.explicitItems ?? []).map((p) => p.trim()).filter(Boolean),
      builtin: existing?.builtin ?? false,
    }
    if (existing) Object.assign(existing, next)
    else vm.gateway.groups.push(next)
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  deleteGatewayGroup(vmId: string, groupId: string): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const target = vm.gateway.groups.find((g) => g.id === groupId)
    if (!target) throw new Error('能力分组不存在')
    if (target.builtin) throw new Error('系统内置能力分组不可删除')
    vm.gateway.groups = vm.gateway.groups.filter((g) => g.id !== groupId)
    for (const tpl of vm.gateway.templates) {
      tpl.groups = tpl.groups.filter((g) => g !== groupId)
    }
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  upsertGatewayTemplate(
    vmId: string,
    input: {
      id?: string
      name: string
      description?: string
      mode?: 'all' | 'selected'
      groups?: string[]
      items?: string[]
    },
  ): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const name = input.name.trim()
    if (!name) throw new Error('路由模板名称不能为空')
    const id = input.id?.trim() || `tpl-${safeSlug(name)}-${Date.now().toString(36)}`
    const existing = vm.gateway.templates.find((t) => t.id === id)
    const next: RouterTemplate = {
      id,
      name,
      description: input.description?.trim() || `自定义沙箱能力路由模板 (${name})`,
      mode: input.mode === 'all' ? 'all' : 'selected',
      groups: (input.groups ?? []).map((g) => g.trim()).filter(Boolean),
      items: (input.items ?? []).map((i) => i.trim()).filter(Boolean),
      builtin: existing?.builtin ?? false,
    }
    if (existing) Object.assign(existing, next)
    else vm.gateway.templates.push(next)
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  deleteGatewayTemplate(vmId: string, templateId: string): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    const target = vm.gateway.templates.find((t) => t.id === templateId)
    if (!target) throw new Error('路由模板不存在')
    if (target.builtin) throw new Error('系统内置路由模板不可删除')
    vm.gateway.templates = vm.gateway.templates.filter((t) => t.id !== templateId)
    if (vm.gateway.defaultTemplateId === templateId) {
      vm.gateway.defaultTemplateId = DEFAULT_ROUTER_TEMPLATE_FULL
    }
    for (const ledger of Object.values(vm.gateway.sessions)) {
      if (ledger.templateId === templateId) {
        ledger.templateId = vm.gateway.defaultTemplateId
      }
    }
    this.notifyAllVmSessionsChanged(vm)
    this.emitState()
    return structuredClone(vm)
  }

  setGatewayDefaultTemplate(vmId: string, templateId: string): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (!vm.gateway.templates.some((t) => t.id === templateId)) {
      throw new Error(`未找到路由模板：${templateId}`)
    }
    vm.gateway.defaultTemplateId = templateId
    this.emitState()
    return structuredClone(vm)
  }

  mutateGatewaySession(
    vmId: string,
    sessionId: string,
    input: {
      action: 'add' | 'remove' | 'switch_template'
      groups?: string[]
      items?: string[]
      templateId?: string
      resetOverlay?: boolean
      conversationTitle?: string
    },
  ): VmInstance {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown VM: ${vmId}`)
    if (!sessionId.trim()) throw new Error('缺少目标对话 Session ID')
    mutateSessionCapabilityOverlay({
      vm,
      sessionId: sessionId.trim(),
      action: input.action,
      groups: input.groups,
      items: input.items,
      templateId: input.templateId,
      resetOverlay: input.resetOverlay,
      actor: 'panel',
      conversationTitle: input.conversationTitle,
    })
    this.sessionRouterHook?.(sessionId.trim())
    this.emitState()
    return structuredClone(vm)
  }

  toggleSkill(name: string, enabled: boolean): SkillSyncItem {
    const s = this.state.skills.find((x) => x.name === name)
    if (!s) throw new Error(`Unknown skill: ${name}`)
    s.enabled = enabled
    this.emitState()
    return structuredClone(s)
  }

  updateMcp(name: string, patch: { enabled?: boolean; placement?: McpPlacement }): McpSyncItem {
    const m = this.state.mcps.find((x) => x.name === name)
    if (!m) throw new Error(`Unknown MCP server: ${name}`)
    if (typeof patch.enabled === 'boolean') m.enabled = patch.enabled
    if (patch.placement) {
      m.placement = patch.placement
      m.offlineCapable = patch.placement === 'host-bridge'
    }
    this.emitState()
    return structuredClone(m)
  }

  async syncGuestPlugin(packageName: string, install: boolean): Promise<GuestPluginItem> {
    const p = this.state.guestPlugins.find((x) => x.packageName === packageName)
    if (!p) throw new Error(`Unknown plugin: ${packageName}`)
    if (p.kind === 'ui-only') {
      throw new Error(`${packageName} is a client UI plugin and runs directly on the host`)
    }
    p.installedInVm = install
    p.status = install ? 'active' : 'idle'
    p.lastSyncedAt = install ? nowMs() : p.lastSyncedAt
    p.diagnostic = null
    this.emitState()
    return structuredClone(p)
  }

  async openDaemonChannel(vmId: string, signal: AbortSignal): Promise<RawBinaryChannel> {
    const vm = this.getVm(vmId)
    if (!vm) throw new Error(`Unknown Hyper-V VM: ${vmId}`)
    const allowDuringBootstrap =
      !this.sandboxMode &&
      ((vm.initState === 'initializing' && vm.initPhase === 'vsock') || vm.state === 'starting')
    if (!allowDuringBootstrap && (vm.initState !== 'initialized' || vm.state !== 'running')) {
      throw new Error(`Hyper-V VM "${vm.name}" is not running (state: ${vm.state})`)
    }

    if (!this.sandboxMode) {
      const bridge = await this.callWindowsHelper<{ pipePath: string }>('vsock.openBridge', {
        vmGuid: vm.hypervGuid || vm.id,
        port: VSOCK_PORTS.daemon,
      })
      const sock = connect(bridge.pipePath)
      const ended = new Promise<Error>((resolveEnded) => {
        sock.once('close', () => resolveEnded(new Error(`vsock channel closed for ${vm.name}`)))
        sock.once('error', (err) => resolveEnded(err))
      })
      const onAbort = () => sock.destroy()
      signal.addEventListener('abort', onAbort, { once: true })
      return {
        input: sock,
        output: sock,
        ended,
        close: () => {
          signal.removeEventListener('abort', onAbort)
          sock.destroy()
        },
      }
    }

    if (this.daemonScriptPath && existsSync(this.daemonScriptPath)) {
      const guestCwd =
        this.state.workRoot && !this.state.workRoot.startsWith('<')
          ? resolve(this.state.workRoot, 'vms', vm.id, 'workspace')
          : '/tmp/dsh-hv-sandbox-workspace'
      mkdirSync(guestCwd, { recursive: true })
      const args = [this.daemonScriptPath, 'serve', '--stdio']
      const rgPath = '/usr/bin/rg'
      if (existsSync(rgPath)) args.push('--ripgrep', rgPath)

      const child = spawn(process.execPath, args, {
        cwd: guestCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: guestCwd,
          DSH_HV_SANDBOX_VM: vm.name,
        },
      })
      this.activeDaemons.set(vm.id, child)
      const ended = new Promise<Error>((resolveEnded) => {
        child.once('exit', (code, sig) => {
          this.activeDaemons.delete(vm.id)
          resolveEnded(new Error(`daemon exited (code=${code}, signal=${sig})`))
        })
        child.once('error', (err) => {
          this.activeDaemons.delete(vm.id)
          resolveEnded(err)
        })
      })
      const close = () => {
        signal.removeEventListener('abort', close)
        if (!child.killed) child.kill('SIGTERM')
      }
      signal.addEventListener('abort', close, { once: true })
      return {
        input: child.stdout,
        output: child.stdin,
        ended,
        close,
      }
    }

    const input = new PassThrough()
    const output = new PassThrough()
    const ended = new Promise<Error>((resolveEnded) => {
      input.once('close', () => resolveEnded(new Error(`${PACKAGE_NAME}: loopback channel closed`)))
    })
    return {
      input,
      output,
      ended,
      close: () => {
        input.destroy()
        output.destroy()
      },
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
