export type VmPowerState = 'running' | 'paused' | 'off' | 'starting' | 'stopping'
export type VmInitState = 'uninitialized' | 'initializing' | 'initialized'
export type VmInitPhase = 'disk' | 'network' | 'vsock' | 'mounts' | 'ready'
export type VmNetworkMode = 'offline' | 'online'
export type GlobalEgressMode = 'vsock-proxy' | 'nat-acl'
export type MountPermissionMode = 'ro' | 'rw' | 'rc'
export type McpPlacement = 'host-bridge' | 'vm-internal'
export type TelemetryWindow = '1h' | '1d' | '1w'
export type BootPhase = 'power-on' | 'vsock-ready' | 'mounts-ready'
export type InfraItemKey = 'helper' | 'hyperv' | 'bridge' | 'network'
export type InfraItemState = 'uninitialized' | 'ready' | 'error'
export type CapabilityBucket = 'skills' | 'mcps' | 'plugins'
export type CapabilitySource = 'dsh' | 'workspace' | 'host-bridge' | 'vm-internal' | 'agent'
export type MasterSwitchPhase = 'off' | 'switching' | 'on' | 'error'

export interface MasterTransitionStep {
  id: string
  label: string
  status: 'pending' | 'running' | 'done' | 'error'
  detail?: string
  ts?: number
}

export interface MasterSwitchStatus {
  phase: MasterSwitchPhase
  target: 'on' | 'off' | null
  failedTarget: 'on' | 'off' | null
  canTurnOn: boolean
  canTurnOff: boolean
  canRetry: boolean
  nonArchivedChecked: number
  nonArchivedTotal: number
  archivedSkipped: number
  blockingSessionId?: string | null
  blockingSessionTitle?: string | null
  errorDetail?: string | null
  steps: MasterTransitionStep[]
  updatedAt: number
}

export interface VmSkillSnapshotItem {
  id: string
  name: string
  description: string
  whenToUse?: string
  guestPath: string
  origin: 'host-copied' | 'agent-created' | 'manual'
  copiedAt: number
  sizeBytes: number
}

export interface VmMcpSnapshotItem {
  id: string
  name: string
  description: string
  transport: 'stdio' | 'sse' | 'http'
  command?: string
  args?: string[]
  url?: string
  toolNames: string[]
  toolCount: number
  origin: 'host-copied' | 'agent-installed' | 'manual'
  credentialRequired?: boolean
  copiedAt: number
  status: 'ready' | 'offline-blocked' | 'needs-credential'
}

export interface VmPluginItem {
  id: string
  packageName: string
  version: string
  displayName: string
  description: string
  origin: 'market' | 'agent'
  guestPath: string
  exportedTools: string[]
  exportedSkills: string[]
  installedAt: number
  status: 'active' | 'installing' | 'error'
  diagnostic?: string | null
}

export interface CapabilityGroupRule {
  id: string
  name: string
  description: string
  prefixes: string[]
  explicitItems: string[]
  builtin?: boolean
}

export interface RouterTemplate {
  id: string
  name: string
  description: string
  mode: 'all' | 'selected'
  groups: string[]
  items: string[]
  builtin?: boolean
}

export type SessionInjectionKind =
  | 'catalog_exposed'
  | 'skill_loaded'
  | 'tool_invoked'
  | 'router_mutated'
  | 'panel_mutated'
  | 'template_switched'

export interface SessionInjectionEvent {
  id: string
  ts: number
  turn?: number
  step?: number
  kind: SessionInjectionKind
  targetId: string
  summary: string
  detail: string
  agentLabel: string
}

export interface SessionCapabilityLedger {
  sessionId: string
  vmId: string
  conversationTitle: string
  workspaceGuestPath: string
  turnCount: number
  stepCount: number
  templateId: string
  added: string[]
  removed: string[]
  lastSkillCatalogDigest?: string | null
  history: SessionInjectionEvent[]
  updatedAt: number
}

export interface VmGatewayState {
  seededAt: number | null
  autoSeedOnInit: boolean
  defaultTemplateId: string
  skills: VmSkillSnapshotItem[]
  mcps: VmMcpSnapshotItem[]
  plugins: VmPluginItem[]
  groups: CapabilityGroupRule[]
  templates: RouterTemplate[]
  sessions: Record<string, SessionCapabilityLedger>
}

export interface MarketPluginSearchEntry {
  packageName: string
  version: string
  title: string
  description: string
  author?: string
  keywords: string[]
  installSpec: string
  installedInVm: boolean
}

export interface RuntimeInitLogEntry {
  id: string
  ts: number
  step: string
  status: 'ok' | 'error' | 'info'
  detail: string
  durationMs?: number
}

export interface RuntimeStatusSummary {
  initialized: boolean
  state: 'uninitialized' | 'initializing' | 'ready' | 'error'
  detail: string
  logs: RuntimeInitLogEntry[]
}

export interface VmWakeSummary {
  initializedCount: number
  awakeCount: number
  pausedCount: number
  offCount: number
  connectedCount: number
}

export interface DirectoryBrowseEntry {
  name: string
  path: string
}

export interface InfraComponentStatus {
  key: InfraItemKey
  state: InfraItemState
  detail: string
}

export interface StorageUsageInfo {
  drive: string
  totalGB: number
  usedGB: number
  freeGB: number
  sandboxGB: number
}

export interface NetworkBlockRule {
  id: string
  name: string
  cidr: string
  builtin: boolean
}

export interface GlobalNetworkConfig {
  egressMode: GlobalEgressMode
  subnetCidr: string
  blocklist: NetworkBlockRule[]
}

export interface DirectoryMount {
  id: string
  hostPath: string
  alias: string
  mode: MountPermissionMode
  mounted: boolean
  createdCount?: number
  lastError?: string | null
}

export interface ActiveSessionRef {
  sessionId: string
  title: string
  workspaceTitle?: string | null
}

export interface WorkspaceAutoMount {
  id: string
  workspaceTitle: string
  hostPath: string
  alias: string
  guestPath: string
  mounted: boolean
  activeSessions: ActiveSessionRef[]
}

export interface ExposedConversationRecord {
  sessionId: string
  title: string
  exposedAt: number
}

export interface CapabilityItem {
  id: string
  name: string
  description: string
  source: CapabilitySource
  mapped: boolean
  exposedConversations: ExposedConversationRecord[]
  guestPath?: string
  transport?: 'stdio' | 'sse' | 'http'
  placement?: McpPlacement
  toolCount?: number
}

export interface InstanceCapabilities {
  skills: CapabilityItem[]
  mcps: CapabilityItem[]
  plugins: CapabilityItem[]
}

export interface VmInstance {
  id: string
  name: string
  hypervName: string
  hypervGuid?: string
  templateId: string
  templateName: string
  cpuCount: number
  memoryMB: number
  diskGB: number
  diskUsedGB: number
  state: VmPowerState
  initState: VmInitState
  initPhase: VmInitPhase
  networkMode: VmNetworkMode
  allowAgentInstall: boolean
  mounts: DirectoryMount[]
  workspaceMounts: WorkspaceAutoMount[]
  activeSessions: ActiveSessionRef[]
  capabilities: InstanceCapabilities
  gateway: VmGatewayState
  createdAt: number
  lastStartedAt: number | null
  daemonConnected: boolean
  vsockLatencyMs: number | null
}

export interface VmTemplate {
  id: string
  name: string
  osLabel: string
  nodeVersion: string
  sizeGB: number
  sha256: string
  readonly: boolean
  source: 'official' | 'cloned' | 'imported'
  createdAt: number
}

export interface SkillSyncItem {
  name: string
  description: string
  enabled: boolean
  guestPath: string
  hostPath?: string
}

export interface McpSyncItem {
  name: string
  transport: 'stdio' | 'sse' | 'http'
  enabled: boolean
  placement: McpPlacement
  toolCount: number
  offlineCapable: boolean
}

export interface GuestPluginItem {
  packageName: string
  displayName: string
  kind: 'ui-only' | 'host-plugin'
  installedInVm: boolean
  status: 'active' | 'idle' | 'error' | 'host-only'
  exportedTools: number
  lastSyncedAt: number | null
  diagnostic?: string | null
}

export interface HealthStatus {
  helperConnected: boolean
  vmmsRunning: boolean
  virtualSwitchReady: boolean
  daemonHandshakeOk: boolean
  driverMode: 'windows-hyperv' | 'sandbox-loopback'
  protocolVersion: string
}

export interface HypervStateSnapshot {
  version: string
  masterEnabled: boolean
  masterSwitch: MasterSwitchStatus
  multiVmMode: boolean
  defaultVmId: string | null
  workRoot: string
  storageUsage: StorageUsageInfo
  network: GlobalNetworkConfig
  subnetCidr: string
  initialized: boolean
  infra: Record<InfraItemKey, InfraComponentStatus>
  runtimeStatus: RuntimeStatusSummary
  vmWakeSummary: VmWakeSummary
  hostLogicalCores: number
  hostTotalMemoryGB: number
  health: HealthStatus
  vms: VmInstance[]
  templates: VmTemplate[]
  skills: SkillSyncItem[]
  mcps: McpSyncItem[]
  guestPlugins: GuestPluginItem[]
  frequentToggleWarning: boolean
}

export interface TelemetryPoint {
  ts: number
  cpuPct: number | null
  memUsedMB: number | null
  memQuotaMB: number | null
  diskReadBps: number | null
  diskWriteBps: number | null
  diskUsedGB: number | null
  netRxBps: number | null
  netTxBps: number | null
}

export interface PowerSpan {
  state: 'running' | 'paused' | 'off'
  startTs: number
  endTs: number
}

export interface TelemetrySeries {
  vmId: string
  window: TelemetryWindow
  stepMs: number
  startTs: number
  endTs: number
  points: TelemetryPoint[]
  spans: PowerSpan[]
}

export interface BridgeChannelStatus {
  port: number
  name: string
  detail: string
  connected: boolean
  stateLabel: string
  latencyMs: number | null
}

export interface MountHealthEntry {
  guestPath: string
  kind: 'base' | 'workspace' | 'skill'
  sourceLabel: string
  mode: MountPermissionMode
  healthy: boolean
}

export interface BridgeStatusView {
  vmId: string
  vmName: string
  vmState: VmPowerState
  channels: BridgeChannelStatus[]
  mounts: MountHealthEntry[]
}

export interface InterceptionAuditRecord {
  id: string
  vmId: string
  ts: number
  event: string
  target: string
  sessionId: string
  conversationTitle: string
  workspaceGuestPath: string
  agentLabel: string
  agentRole: string
  toolName: string
  ruleName: string
  ruleCidr: string
  layer: string
  rawCommand: string
  processChain: string
}

export interface SessionBootRecord {
  bootId: string
  vmId: string
  vmName: string
  fromState: 'off' | 'paused'
  status: 'booting' | 'ready' | 'aborted' | 'failed' | 'blocked-master-off'
  phase: BootPhase
  startedAt: number
  durationMs: number | null
  mountCount: number
  detail?: string
}

export interface SessionHypervView {
  bound: boolean
  localLocked?: boolean
  sandboxLocked?: boolean
  masterEnabled: boolean
  vmId: string | null
  vmName: string | null
  vmState: VmPowerState | null
  networkMode: VmNetworkMode | null
  cwd: string | null
  mounts: Array<{ alias: string; guestPath: string; mode: MountPermissionMode }>
  boot: SessionBootRecord | null
  router?: {
    sessionId: string
    templateId: string
    templateName: string
    templates: Array<{ id: string; name: string; mode: 'all' | 'selected' }>
    exposedCount: number
    totalCount: number
    estimatedSavingsPct: number
  } | null
}
