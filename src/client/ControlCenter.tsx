import * as React from 'react'
import { GATEWAY_GUEST_ROOT, HOST_ONLY_INTERNAL_SKILLS } from '../shared/constants.ts'
import { computeClientSessionSurface } from '../shared/gateway-view.ts'
import type {
  BridgeStatusView,
  DirectoryBrowseEntry,
  GlobalEgressMode,
  HypervStateSnapshot,
  InterceptionAuditRecord,
  MarketPluginSearchEntry,
  MountPermissionMode,
  SessionInjectionKind,
  TelemetrySeries,
  TelemetryWindow,
  VmInstance,
  VmNetworkMode,
} from '../shared/types.ts'
import { apiPost, clientHub } from './api.ts'
import { TelemetryChartCard } from './TelemetryChart.tsx'

type Win1Tab = 'infra' | 'network' | 'templates'
type Win2Tab = 'router' | 'library' | 'market' | 'mounts'
type Win3Tab = 'metrics' | 'bridge' | 'audit'
type RouterItemFilter = 'all' | 'exposed' | 'hidden' | 'skill' | 'mcp' | 'plugin'
type LibraryFilter = 'all' | 'skills' | 'mcps' | 'agent'

interface PanelProps {
  t?: (key: string, params?: Record<string, unknown>) => string
}

interface ConfirmModalState {
  title: string
  body: React.ReactNode
  confirmText?: string
  confirmClass?: string
  hideCancel?: boolean
  onConfirm?: () => void | Promise<void>
}

interface PopoverState {
  x: number
  y: number
  title: string
  countLabel: string
  items: Array<{ title: string; sub?: string }>
  footnote?: string
}

const PERM_META: Record<MountPermissionMode, { label: string; desc: string; badgeClass: string }> = {
  ro: {
    label: '只读',
    desc: '仅允许读取文件，禁止新建、修改或删除',
    badgeClass: 'hv_badge_subtle',
  },
  rc: {
    label: '仅允许新增文件',
    desc: '允许读取全部内容并新建文件，宿主机原有文件禁止改删',
    badgeClass: 'hv_badge_info',
  },
  rw: {
    label: '完全读写',
    desc: '允许自由读取、新建、修改和删除目录内文件',
    badgeClass: 'hv_badge_violet',
  },
}

const INJECTION_KIND_META: Record<SessionInjectionKind, { label: string; badgeClass: string }> = {
  catalog_exposed: { label: '目录摘要同步', badgeClass: 'hv_badge_blue' },
  skill_loaded: { label: 'Skill 正文注入', badgeClass: 'hv_badge_violet' },
  tool_invoked: { label: '独立工具调用', badgeClass: 'hv_badge_ok' },
  router_mutated: { label: 'Agent 动态路由', badgeClass: 'hv_badge_warn' },
  panel_mutated: { label: '面板手动调控', badgeClass: 'hv_badge_info' },
  template_switched: { label: '切换路由模板', badgeClass: 'hv_badge_violet' },
}

function formatMemGB(memoryMB: number): string {
  const gb = memoryMB / 1024
  return Number.isInteger(gb) ? `${gb} GB` : `${Number(gb.toFixed(1))} GB`
}

function formatClockTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
  } catch {
    return ''
  }
}

function formatBytesKB(bytes: number): string {
  if (!bytes || bytes <= 0) return '1 KB'
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

export function HypervControlCenter(_props: PanelProps): React.ReactElement {
  const [state, setState] = React.useState<HypervStateSnapshot | null>(() => clientHub.getCached())

  // Independent sub-page navigation for each of the 3 color-coded management windows
  const [win1Tab, setWin1Tab] = React.useState<Win1Tab>('infra')
  const [win2Tab, setWin2Tab] = React.useState<Win2Tab>('router')
  const [win3Tab, setWin3Tab] = React.useState<Win3Tab>('metrics')

  // Top-level instance selectors for Window 2 & Window 3
  const [manageVmId, setManageVmId] = React.useState<string>('')
  const [monitorVmId, setMonitorVmId] = React.useState<string>('')

  // Window 1 inputs & Master Switch Progress Modal
  const [storageInput, setStorageInput] = React.useState<string>('')
  const [subnetInput, setSubnetInput] = React.useState<string>('')
  const [newRuleName, setNewRuleName] = React.useState<string>('')
  const [newRuleCidr, setNewRuleCidr] = React.useState<string>('')
  const [transitionModalOpen, setTransitionModalOpen] = React.useState<boolean>(false)

  // Window 2 — Tab 1: Per-Session Router states
  const [selectedSessionId, setSelectedSessionId] = React.useState<string>('')
  const [routerSearch, setRouterSearch] = React.useState<string>('')
  const [routerFilter, setRouterFilter] = React.useState<RouterItemFilter>('all')

  // Window 2 — Tab 2: Standalone Snapshot Library & Group/Template Config Modal states
  const [libSearch, setLibSearch] = React.useState<string>('')
  const [libFilter, setLibFilter] = React.useState<LibraryFilter>('all')
  const [seedHostModalOpen, setSeedHostModalOpen] = React.useState<boolean>(false)
  const [seedSelectedSkills, setSeedSelectedSkills] = React.useState<string[]>([])
  const [seedSelectedMcps, setSeedSelectedMcps] = React.useState<string[]>([])
  const [routerConfigOpen, setRouterConfigOpen] = React.useState<boolean>(false)
  const [newGrpName, setNewGrpName] = React.useState<string>('')
  const [newGrpPrefixes, setNewGrpPrefixes] = React.useState<string>('')
  const [newGrpDesc, setNewGrpDesc] = React.useState<string>('')
  const [newTplName, setNewTplName] = React.useState<string>('')
  const [newTplDesc, setNewTplDesc] = React.useState<string>('')
  const [newTplGroups, setNewTplGroups] = React.useState<string[]>([])

  // Window 2 — Tab 3: VM Plugin Market states
  const [marketQuery, setMarketQuery] = React.useState<string>('')
  const [marketResults, setMarketResults] = React.useState<MarketPluginSearchEntry[]>([])
  const [marketLoading, setMarketLoading] = React.useState<boolean>(false)
  const [directPluginSpec, setDirectPluginSpec] = React.useState<string>('')

  // Window 3 telemetry, bridge & audit states
  const [telemetryWindow, setTelemetryWindow] = React.useState<TelemetryWindow>('1h')
  const [series, setSeries] = React.useState<TelemetrySeries | null>(null)
  const [bridgeView, setBridgeView] = React.useState<BridgeStatusView | null>(null)
  const [auditItems, setAuditItems] = React.useState<InterceptionAuditRecord[]>([])
  const [auditSearch, setAuditSearch] = React.useState<string>('')

  // Shared dialogs, popovers, status messages
  const [confirmModal, setConfirmModal] = React.useState<ConfirmModalState | null>(null)
  const [runtimeLogsOpen, setRuntimeLogsOpen] = React.useState(false)
  const [browseModal, setBrowseModal] = React.useState<{
    target: 'storage' | 'mount'
    currentPath: string
    parentPath: string | null
    entries: DirectoryBrowseEntry[]
    nativeAvailable?: boolean
    loading: boolean
    mkdirName: string
    error?: string | null
  } | null>(null)
  const [createVmOpen, setCreateVmOpen] = React.useState(false)
  const [importTplOpen, setImportTplOpen] = React.useState(false)
  const [mountModal, setMountModal] = React.useState<{
    mode: 'add' | 'edit'
    mountId?: string
    hostPath: string
    alias: string
    perm: MountPermissionMode
  } | null>(null)
  const [popover, setPopover] = React.useState<PopoverState | null>(null)
  const [busyMsg, setBusyMsg] = React.useState<string | null>(null)
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)

  // Create VM modal fields
  const [newVmName, setNewVmName] = React.useState('sandbox-1')
  const [newVmTplId, setNewVmTplId] = React.useState('')
  const [newVmCpuStr, setNewVmCpuStr] = React.useState('4')
  const [newVmMemGBStr, setNewVmMemGBStr] = React.useState('8')
  const [newVmDiskGBStr, setNewVmDiskGBStr] = React.useState('64')
  const [newVmNet, setNewVmNet] = React.useState<VmNetworkMode>('online')
  const [newVmAutoSeed, setNewVmAutoSeed] = React.useState<boolean>(true)

  // Import Template modal fields
  const [impMode, setImpMode] = React.useState<'local' | 'official'>('local')
  const [impName, setImpName] = React.useState('ubuntu-24.04-custom')
  const [impOsLabel, setImpOsLabel] = React.useState('Ubuntu 24.04 LTS · Node v24 + Python 3.12')

  React.useEffect(() => {
    return clientHub.subscribeState((next) => {
      setState(next)
      setStorageInput((prev) => prev || next.workRoot || '')
      setSubnetInput((prev) => prev || next.network?.subnetCidr || next.subnetCidr || '')
      setManageVmId((cur) => {
        if (cur && next.vms.some((v) => v.id === cur)) return cur
        return next.defaultVmId || next.vms[0]?.id || ''
      })
      const ready = next.vms.filter((v) => v.initState === 'initialized')
      setMonitorVmId((cur) => {
        if (cur && ready.some((v) => v.id === cur)) return cur
        return ready.find((v) => v.id === next.defaultVmId)?.id || ready[0]?.id || ''
      })
      if (next.masterSwitch?.phase === 'switching') {
        setTransitionModalOpen(true)
      }
    })
  }, [])

  const managedVm: VmInstance | undefined = state?.vms.find((v) => v.id === manageVmId) ?? state?.vms[0]
  const initializedVms: VmInstance[] = (state?.vms ?? []).filter((v) => v.initState === 'initialized')
  const monitoredVm: VmInstance | undefined =
    initializedVms.find((v) => v.id === monitorVmId) ?? initializedVms[0]

  // Build ordered list of distinct sessionIds on `managedVm`
  const vmSessionsList = React.useMemo(() => {
    if (!managedVm) return []
    const map = new Map<
      string,
      {
        sessionId: string
        title: string
        isActive: boolean
        workspaceTitle?: string | null
        updatedAt: number
      }
    >()
    for (const act of managedVm.activeSessions ?? []) {
      map.set(act.sessionId, {
        sessionId: act.sessionId,
        title: act.title,
        isActive: true,
        workspaceTitle: act.workspaceTitle,
        updatedAt: Date.now(),
      })
    }
    for (const [sid, led] of Object.entries(managedVm.gateway?.sessions ?? {})) {
      const prev = map.get(sid)
      map.set(sid, {
        sessionId: sid,
        title: led.conversationTitle || prev?.title || `对话 ${sid.slice(0, 8)}`,
        isActive: prev?.isActive ?? false,
        workspaceTitle: prev?.workspaceTitle,
        updatedAt: led.updatedAt || prev?.updatedAt || 0,
      })
    }
    return [...map.values()].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }, [managedVm])

  React.useEffect(() => {
    if (vmSessionsList.length === 0) {
      if (selectedSessionId !== '') setSelectedSessionId('')
      return
    }
    if (!selectedSessionId || !vmSessionsList.some((s) => s.sessionId === selectedSessionId)) {
      setSelectedSessionId(vmSessionsList[0].sessionId)
    }
  }, [vmSessionsList, selectedSessionId])

  // Auto-load initial market search when opening Tab 3 (`market`)
  const triggerMarketSearch = React.useCallback(async (vmId: string, q: string) => {
    if (!vmId) return
    setMarketLoading(true)
    try {
      const res = await clientHub.searchPluginMarket(vmId, q)
      setMarketResults(res)
    } catch {
      setMarketResults([])
    } finally {
      setMarketLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (win2Tab === 'market' && managedVm?.id) {
      void triggerMarketSearch(managedVm.id, marketQuery)
    }
  }, [win2Tab, managedVm?.id, managedVm?.gateway?.plugins?.length])

  // Auto-refresh Window 3 telemetry / bridge / audit every 5s
  React.useEffect(() => {
    if (!monitoredVm) {
      setSeries(null)
      setBridgeView(null)
      setAuditItems([])
      return
    }
    let alive = true
    const load = () => {
      if (win3Tab === 'metrics') {
        clientHub
          .fetchTelemetry(monitoredVm.id, telemetryWindow)
          .then((res) => {
            if (alive) setSeries(res)
          })
          .catch(() => {})
      } else if (win3Tab === 'bridge') {
        clientHub
          .fetchBridgeStatus(monitoredVm.id)
          .then((res) => {
            if (alive) setBridgeView(res)
          })
          .catch(() => {})
      } else {
        clientHub
          .fetchAuditLogs(monitoredVm.id, auditSearch)
          .then((items) => {
            if (alive) setAuditItems(items)
          })
          .catch(() => {})
      }
    }
    load()
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [monitoredVm?.id, monitoredVm?.state, state?.masterEnabled, win3Tab, telemetryWindow, auditSearch])

  // Close modals on Escape (except while actively switching master switch)
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConfirmModal(null)
        setRuntimeLogsOpen(false)
        setBrowseModal(null)
        setCreateVmOpen(false)
        setImportTplOpen(false)
        setMountModal(null)
        setSeedHostModalOpen(false)
        setRouterConfigOpen(false)
        if (state?.masterSwitch?.phase !== 'switching') {
          setTransitionModalOpen(false)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [state?.masterSwitch?.phase])

  const openDirectoryBrowser = async (target: 'storage' | 'mount', initialPath: string) => {
    const seedPath = initialPath && !initialPath.startsWith('<') ? initialPath : ''
    setBrowseModal({
      target,
      currentPath: seedPath,
      parentPath: null,
      entries: [],
      loading: true,
      mkdirName: '',
      error: null,
    })
    try {
      const res = await clientHub.browseDirectories(seedPath)
      setBrowseModal((prev) =>
        prev
          ? {
              ...prev,
              currentPath: res.currentPath,
              parentPath: res.parentPath,
              entries: res.entries,
              nativeAvailable: res.nativeAvailable,
              loading: false,
              error: null,
            }
          : null,
      )
    } catch {
      try {
        const rootRes = await clientHub.browseDirectories('')
        setBrowseModal((prev) =>
          prev
            ? {
                ...prev,
                currentPath: rootRes.currentPath,
                parentPath: rootRes.parentPath,
                entries: rootRes.entries,
                nativeAvailable: rootRes.nativeAvailable,
                loading: false,
                error: null,
              }
            : null,
        )
      } catch (err) {
        setBrowseModal((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                error: err instanceof Error ? err.message : String(err),
              }
            : null,
        )
      }
    }
  }

  const navigateDirectoryBrowser = async (nextPath: string, mkdirName = '') => {
    setBrowseModal((prev) => (prev ? { ...prev, loading: true, error: null } : null))
    try {
      const res = await clientHub.browseDirectories(nextPath, mkdirName)
      setBrowseModal((prev) =>
        prev
          ? {
              ...prev,
              currentPath: res.currentPath,
              parentPath: res.parentPath,
              entries: res.entries,
              nativeAvailable: res.nativeAvailable,
              loading: false,
              mkdirName: '',
              error: null,
            }
          : null,
      )
    } catch (err) {
      setBrowseModal((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            }
          : null,
      )
    }
  }

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    setBusyMsg(label)
    setErrorMsg(null)
    try {
      await fn()
      await clientHub.refresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyMsg(null)
    }
  }

  const showHoverPopover = (e: React.MouseEvent, payload: Omit<PopoverState, 'x' | 'y'>) => {
    const x = Math.min(window.innerWidth - 336, Math.max(8, e.clientX + 14))
    const y = Math.min(window.innerHeight - 180, Math.max(8, e.clientY + 14))
    setPopover({ ...payload, x, y })
  }

  if (!state) {
    return (
      <div className="hv_root" data-hyperv-panel="loading">
        <div className="hv_container">
          <div className="hv_card">正在加载沙箱管理…</div>
        </div>
      </div>
    )
  }

  const runtimeStatus = state.runtimeStatus ?? {
    initialized: state.initialized,
    state: state.initialized ? 'ready' : 'uninitialized',
    detail: state.initialized ? 'Runtime 已初始化' : '尚未初始化 Runtime',
    logs: [],
  }
  const masterSwitch = state.masterSwitch ?? {
    phase: state.masterEnabled ? 'on' : 'off',
    target: null,
    failedTarget: null,
    canTurnOn: !state.masterEnabled && runtimeStatus.initialized,
    canTurnOff: state.masterEnabled,
    canRetry: false,
    nonArchivedChecked: 0,
    nonArchivedTotal: 0,
    archivedSkipped: 0,
    steps: [],
    updatedAt: Date.now(),
  }
  const wakeSummary = state.vmWakeSummary ?? {
    initializedCount: initializedVms.length,
    awakeCount: state.masterEnabled ? initializedVms.filter((v) => v.state === 'running').length : 0,
    pausedCount: state.masterEnabled ? initializedVms.filter((v) => v.state === 'paused').length : 0,
    offCount: state.masterEnabled
      ? initializedVms.filter((v) => v.state !== 'running' && v.state !== 'paused').length
      : initializedVms.length,
    connectedCount: state.masterEnabled
      ? initializedVms.filter((v) => v.state === 'running' && v.daemonConnected).length
      : 0,
  }
  const totalRoutedSessions = state.vms.reduce(
    (acc, v) =>
      acc +
      new Set([...v.activeSessions.map((s) => s.sessionId), ...Object.keys(v.gateway?.sessions ?? {})]).size,
    0,
  )
  const selectedCreateTpl = state.templates.find((t) => t.id === newVmTplId) ?? state.templates[0]
  const minCreateDiskGB = Math.max(8, Math.ceil(selectedCreateTpl?.sizeGB ?? 8))
  const maxHostCores = Math.min(128, Math.max(2, state.hostLogicalCores || 64))
  const maxHostMemGB = Math.min(512, Math.max(4, state.hostTotalMemoryGB || 64))
  const storageChanged = storageInput.trim() !== '' && storageInput.trim() !== state.workRoot
  const canWakeVms =
    state.masterEnabled &&
    wakeSummary.initializedCount > 0 &&
    wakeSummary.awakeCount < wakeSummary.initializedCount
  const canHibernateVms = state.masterEnabled && wakeSummary.awakeCount > 0

  // ===========================================================================
  // Window 1 Handlers — Master Switch 3-Button FSM (`关闭` · `开启` · `重试`)
  // ===========================================================================
  const executeMasterTransition = async (target: 'on' | 'off') => {
    setTransitionModalOpen(true)
    setErrorMsg(null)
    try {
      await apiPost('/master/transition', { target })
      await clientHub.refresh()
    } catch {
      await clientHub.refresh().catch(() => {})
    }
  }

  const executeMasterRetry = async () => {
    setTransitionModalOpen(true)
    setErrorMsg(null)
    try {
      await apiPost('/master/retry', {})
      await clientHub.refresh()
    } catch {
      await clientHub.refresh().catch(() => {})
    }
  }

  const requestMasterSwitchTransition = (target: 'on' | 'off') => {
    // If currently in `error` state and user clicks the steady-state button to dismiss the error,
    // immediately clear the error state without a redundant modal.
    if (
      masterSwitch.phase === 'error' &&
      ((target === 'off' && !state.masterEnabled) || (target === 'on' && state.masterEnabled))
    ) {
      void runAction('恢复总开关状态', () => apiPost('/master/transition', { target }))
      return
    }

    const toOn = target === 'on'
    setConfirmModal({
      title: toOn ? '确认开启 Hyper-V 沙箱运行' : '确认关闭 Hyper-V 沙箱运行',
      body: (
        <div className="hv_stack">
          <div className="hv_banner hv_banner_warn">
            <div>
              <strong>开启或关闭沙箱运行前，程序将对所有非归档活跃对话逐一排查。</strong>
              <br />
              若存在正在执行推理或工具调用的活跃对话，切换将自动中止并解锁「重试」按钮，确保不会因跨环境切换导致上下文或文件状态损坏。
            </div>
          </div>
          <div className="hv_muted">
            {toOn
              ? '开启后：历史本地对话自动锁定在宿主机防劫持，新会话接入沙箱实例与双层智能能力网关；全局存储目录与网络策略将进入运行期锁定。'
              : '关闭后：所有正在运行的虚拟机将安全停机（实例磁盘与独立 Skill/MCP 副本完整保留），已运行过的沙箱会话自动锁定防回退宿主，空白草稿会话自动释放。'}
          </div>
        </div>
      ),
      confirmText: toOn ? '确认并开始排查切换' : '确认并开始排查关闭',
      confirmClass: toOn ? 'hv_btn_primary' : 'hv_btn_danger',
      onConfirm: () => executeMasterTransition(target),
    })
  }

  // ===========================================================================
  // Window 2 Handlers
  // ===========================================================================
  const guardPostInitChange = (
    vm: VmInstance,
    opts: { title: string; message: React.ReactNode; confirmText?: string; confirmClass?: string },
    action: () => Promise<unknown>,
  ) => {
    if (vm.initState === 'uninitialized') {
      void runAction(opts.title, action)
      return
    }
    setConfirmModal({
      title: opts.title,
      body: (
        <div className="hv_banner hv_banner_warn">
          <div>
            <strong>
              实例「{vm.name}」已完成初始化（当前有 {vm.activeSessions.length} 个对话正在使用）
            </strong>
            <br />
            {opts.message}
          </div>
        </div>
      ),
      confirmText: opts.confirmText || '确认修改',
      confirmClass: opts.confirmClass || 'hv_btn_primary',
      onConfirm: () => runAction(opts.title, action),
    })
  }

  const handleOpenCreateInstance = () => {
    if (state.templates.length === 0) {
      setConfirmModal({
        title: '尚无可用虚拟机模板',
        body: (
          <div className="hv_banner hv_banner_info">
            <div>
              添加实例前，请先开启沙箱总开关，并在上方「全局环境与运行总控 →
              虚拟机模板」中导入至少一个虚拟机模板。
            </div>
          </div>
        ),
        confirmText: '前往虚拟机模板页',
        onConfirm: () => {
          setWin1Tab('templates')
        },
      })
      return
    }
    const firstTpl = state.templates[0]
    setNewVmName(`sandbox-${state.vms.length + 1}`)
    setNewVmTplId(firstTpl.id)
    setNewVmAutoSeed(true)
    setNewVmDiskGBStr((cur) => {
      const n = Number(cur)
      const minD = Math.max(8, Math.ceil(firstTpl.sizeGB))
      return !Number.isFinite(n) || n < minD ? String(Math.max(32, minD)) : cur
    })
    setCreateVmOpen(true)
  }

  const handleConfirmInitializeInstance = (vm: VmInstance) => {
    if (!state.masterEnabled) {
      setConfirmModal({
        title: '沙箱总开关尚未开启',
        body: (
          <div className="hv_banner hv_banner_warn">
            <div>请先在上方「全局环境与运行总控」点击「开启」启动沙箱总开关，再执行实例初始化启动。</div>
          </div>
        ),
        confirmText: '知道了',
        hideCancel: true,
        onConfirm: () => {},
      })
      return
    }
    setConfirmModal({
      title: `确认初始化启动实例：${vm.name}`,
      body: (
        <div className="hv_stack">
          <div className="hv_banner hv_banner_info">
            <div>
              <strong>初始化过程中，该实例下的全部设置将处于禁用状态，等待初始化完成后恢复操作。</strong>
              <br />
              初始化启动将同步物理写入独立 Skill 与 MCP 快照副本至沙箱内部{' '}
              <code className="hv_code">{GATEWAY_GUEST_ROOT}</code>，与宿主机目录彻底解耦。
            </div>
          </div>
          <div className="hv_subtle_box hv_stack">
            <div className="hv_row">
              <span className="hv_muted">锁定硬件规格</span>
              <strong>
                {vm.cpuCount} 核 · {formatMemGB(vm.memoryMB)} · {vm.diskGB} GB ·{' '}
                {vm.networkMode === 'online' ? '允许联网' : '禁止联网'}
              </strong>
            </div>
            <div className="hv_row">
              <span className="hv_muted">独立能力快照副本</span>
              <strong>
                Skill {vm.gateway.skills.length} 项 · MCP {vm.gateway.mcps.length} 项（与宿主解耦）
              </strong>
            </div>
            <div className="hv_row">
              <span className="hv_muted">基础目录映射</span>
              <strong>{vm.mounts.length} 条</strong>
            </div>
            <div className="hv_row">
              <span className="hv_muted">允许 Agent 沙箱内自主安装扩展</span>
              <strong>{vm.allowAgentInstall ? '允许' : '禁止'}</strong>
            </div>
          </div>
        </div>
      ),
      confirmText: '确认初始化启动',
      confirmClass: 'hv_btn_ok',
      onConfirm: () => runAction('初始化启动实例', () => apiPost('/vms/initialize', { vmId: vm.id })),
    })
  }

  const openSeedFromHostModal = (vm: VmInstance) => {
    const existingSkills = new Set(vm.gateway.skills.map((s) => s.name))
    const existingMcps = new Set(vm.gateway.mcps.map((m) => m.name))
    const candidateSkills = state.skills
      .filter((s) => !HOST_ONLY_INTERNAL_SKILLS.has(s.name))
      .map((s) => s.name)
    const missingSkills = candidateSkills.filter((n) => !existingSkills.has(n))
    const missingMcps = state.mcps.map((m) => m.name).filter((n) => !existingMcps.has(n))
    setSeedSelectedSkills(missingSkills)
    setSeedSelectedMcps(missingMcps)
    setSeedHostModalOpen(true)
  }

  // Storage bar calculations
  const disk = state.storageUsage
  const totalGB = Math.max(0.1, disk.totalGB)
  const otherUsedGB = Math.max(0, disk.usedGB - disk.sandboxGB)
  const sysPct = Math.min(95, (otherUsedGB / totalGB) * 100).toFixed(1)
  const sbPct = Math.max(disk.sandboxGB > 0 ? 1.2 : 0, (disk.sandboxGB / totalGB) * 100).toFixed(1)

  const latestMetricPoint = [...(series?.points ?? [])].reverse().find((p) => p.cpuPct !== null)
  const isMonitoredRunning = Boolean(state.masterEnabled && monitoredVm && monitoredVm.state === 'running')

  // Selected session surface for Window 2 Tab 1
  const selectedSessionMeta = vmSessionsList.find((s) => s.sessionId === selectedSessionId)
  const selectedSessionSurface =
    managedVm && selectedSessionMeta
      ? computeClientSessionSurface(
          managedVm.gateway,
          managedVm.networkMode,
          selectedSessionMeta.sessionId,
          selectedSessionMeta.title,
        )
      : null

  const filteredRouterItems = (selectedSessionSurface?.items ?? []).filter((item) => {
    const q = routerSearch.trim().toLowerCase()
    if (
      q &&
      !`${item.canonicalId} ${item.name} ${item.description} ${item.originLabel}`.toLowerCase().includes(q)
    ) {
      return false
    }
    if (routerFilter === 'exposed') return item.exposed
    if (routerFilter === 'hidden') return !item.exposed
    if (routerFilter === 'skill') return item.kind === 'skill'
    if (routerFilter === 'mcp') return item.kind === 'mcp'
    if (routerFilter === 'plugin') return item.kind === 'plugin'
    return true
  })

  return (
    <div className="hv_root" data-hyperv-panel="ready">
      <div className="hv_container">
        {/* Global Page Header — Title strictly "沙箱管理" */}
        <header className="hv_header">
          <div className="hv_inline" style={{ gap: 10 }}>
            <span className={`hv_status_dot ${state.masterEnabled ? 'hv_status_dot_on' : ''}`} />
            <h1 className="hv_title">沙箱管理</h1>
            <span
              className={`hv_badge ${
                masterSwitch.phase === 'error'
                  ? 'hv_badge_danger'
                  : masterSwitch.phase === 'switching'
                    ? 'hv_badge_info'
                    : state.masterEnabled
                      ? 'hv_badge_ok'
                      : 'hv_badge_subtle'
              }`}
            >
              {masterSwitch.phase === 'error'
                ? '● 总开关：切换受阻（可点击重试）'
                : masterSwitch.phase === 'switching'
                  ? '⟳ 总开关：模式排查切换中…'
                  : state.masterEnabled
                    ? '● 总开关：运行中'
                    : '○ 总开关：已关闭'}
            </span>
          </div>
          <div className="hv_inline">
            {busyMsg ? <span className="hv_badge hv_badge_blue">{busyMsg}…</span> : null}
            <span className={`hv_badge ${runtimeStatus.initialized ? 'hv_badge_blue' : 'hv_badge_warn'}`}>
              Runtime：{runtimeStatus.initialized ? '已初始化' : '未初始化'}
            </span>
            <span className={`hv_badge ${wakeSummary.awakeCount > 0 ? 'hv_badge_ok' : 'hv_badge_subtle'}`}>
              已唤醒虚拟机：{wakeSummary.awakeCount} / {wakeSummary.initializedCount} 台
            </span>
            <span className="hv_badge hv_badge_violet">
              智能能力网关：{totalRoutedSessions} 个沙箱会话独立路由
            </span>
          </div>
        </header>

        {errorMsg ? (
          <div className="hv_banner hv_banner_danger" role="alert" style={{ marginBottom: 14 }}>
            <span>{errorMsg}</span>
            <button type="button" className="hv_btn hv_btn_xs" onClick={() => setErrorMsg(null)}>
              关闭
            </button>
          </div>
        ) : null}

        <div className="hv_windows_stack">
          {/* ============================================================== */}
          {/* WINDOW 1 (DeepSeek Blue): 全局环境与运行总控                   */}
          {/* ============================================================== */}
          <section className="hv_window hv_tier_ctrl" data-hyperv-window="master">
            <div className="hv_win_titlebar">
              <div className="hv_win_title_group">
                <span className="hv_win_icon" aria-hidden="true">
                  ⚡
                </span>
                <div>
                  <h2 className="hv_win_title">全局环境与运行总控</h2>
                  <p className="hv_win_desc">
                    管理 Hyper-V 沙箱全局运行状态（切换前逐一排查全部非归档对话）、本地
                    Runtime、存储目录与出网屏蔽策略
                  </p>
                </div>
              </div>
              {masterSwitch.steps.length > 0 ? (
                <button
                  type="button"
                  className="hv_btn hv_btn_xs"
                  onClick={() => setTransitionModalOpen(true)}
                >
                  查看最近切换进度记录
                </button>
              ) : null}
            </div>

            {/* Top Control: Master Switch Three-Button FSM (`关闭` · `开启` · `重试`) */}
            <div className="hv_win_top">
              <div className="hv_master_bar" data-hyperv-master-bar={masterSwitch.phase}>
                <div style={{ flex: '1 1 360px', minWidth: 0 }}>
                  <div className="hv_inline">
                    <strong style={{ fontSize: 14 }}>Hyper-V 沙箱运行总开关</strong>
                    <span
                      className={`hv_badge ${
                        masterSwitch.phase === 'error'
                          ? 'hv_badge_danger'
                          : masterSwitch.phase === 'switching'
                            ? 'hv_badge_info'
                            : state.masterEnabled
                              ? 'hv_badge_ok'
                              : 'hv_badge_subtle'
                      }`}
                    >
                      {masterSwitch.phase === 'error'
                        ? `切换至「${masterSwitch.failedTarget === 'on' ? '开启' : '关闭'}」待重试`
                        : masterSwitch.phase === 'switching'
                          ? '正在排查非归档对话…'
                          : state.masterEnabled
                            ? '● 当前已开启'
                            : '○ 当前已关闭'}
                    </span>
                  </div>
                  <div className="hv_muted" style={{ marginTop: 3 }}>
                    {masterSwitch.phase === 'error'
                      ? masterSwitch.errorDetail || '模式切换前预检未通过，请解决冲突后点击右侧「重试」。'
                      : state.masterEnabled
                        ? '运行状态下新对话自动接入沙箱与智能能力网关；点击「关闭」将逐一排查非归档对话后安全停机（不删除实例与独立能力副本）。'
                        : runtimeStatus.initialized
                          ? '当前所有虚拟机停止运行；点击「开启」将逐一排查所有非归档活跃对话并正式切入沙箱运行状态。'
                          : '请先在下方「Runtime 状态」卡片点击「初始化」，初始化就绪后「开启」按钮将自动解锁可点。'}
                  </div>
                </div>

                <div className="hv_master_btns" role="group" aria-label="Hyper-V 沙箱总开关控制">
                  <button
                    type="button"
                    data-hyperv-master-btn="off"
                    disabled={!masterSwitch.canTurnOff}
                    className={`hv_btn ${
                      masterSwitch.canTurnOff && state.masterEnabled ? 'hv_btn_danger' : ''
                    }`}
                    onClick={() => requestMasterSwitchTransition('off')}
                  >
                    关闭
                  </button>
                  <button
                    type="button"
                    data-hyperv-master-btn="on"
                    disabled={!masterSwitch.canTurnOn}
                    className={`hv_btn ${
                      masterSwitch.canTurnOn && !state.masterEnabled ? 'hv_btn_primary' : ''
                    }`}
                    onClick={() => requestMasterSwitchTransition('on')}
                  >
                    开启
                  </button>
                  <button
                    type="button"
                    data-hyperv-master-btn="retry"
                    disabled={!masterSwitch.canRetry}
                    className={`hv_btn ${masterSwitch.canRetry ? 'hv_btn_warn' : ''}`}
                    title={
                      masterSwitch.canRetry
                        ? '重新执行非归档活跃对话排查并继续切换'
                        : '正常状态下无需重试；仅当切换预检冲突或异常时可点击'
                    }
                    onClick={() => void executeMasterRetry()}
                  >
                    重试
                  </button>
                </div>
              </div>
            </div>

            {/* Window 1 Sub-Page Navigation */}
            <nav className="hv_win_subnav" role="tablist">
              {(
                [
                  ['infra', `运行环境与存储 (${runtimeStatus.initialized ? '已初始化' : '未初始化'})`],
                  ['network', `虚拟机网络 (${state.network.blocklist.length} 条屏蔽规则)`],
                  ['templates', `虚拟机模板 (${state.templates.length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  data-hyperv-win1-tab={key}
                  aria-selected={win1Tab === key}
                  className={`hv_win_tab ${win1Tab === key ? 'hv_win_tab_active' : ''}`}
                  onClick={() => setWin1Tab(key)}
                >
                  {label}
                </button>
              ))}
            </nav>

            <div className="hv_win_body">
              {win1Tab === 'infra' ? (
                <div className="hv_grid_2">
                  {/* Left: Runtime 状态 + 虚拟机连接状态 */}
                  <div className="hv_stack" style={{ gap: 12 }}>
                    <div className="hv_status_board" data-hyperv-board="runtime">
                      <div className="hv_row">
                        <div className="hv_inline">
                          <strong style={{ fontSize: 13.5 }}>Runtime 状态</strong>
                          <span
                            className={`hv_badge ${
                              runtimeStatus.initialized
                                ? 'hv_badge_ok'
                                : runtimeStatus.state === 'error'
                                  ? 'hv_badge_danger'
                                  : runtimeStatus.state === 'initializing'
                                    ? 'hv_badge_info'
                                    : 'hv_badge_warn'
                            }`}
                          >
                            {runtimeStatus.initialized
                              ? '已初始化'
                              : runtimeStatus.state === 'initializing'
                                ? '初始化中…'
                                : '未初始化'}
                          </span>
                        </div>
                        <div className="hv_inline">
                          <button
                            type="button"
                            data-hyperv-runtime-logs=""
                            className="hv_btn hv_btn_xs"
                            onClick={() => setRuntimeLogsOpen(true)}
                          >
                            显示执行日志
                            {runtimeStatus.logs.length > 0 ? ` (${runtimeStatus.logs.length})` : ''}
                          </button>
                          <button
                            type="button"
                            data-hyperv-runtime-init=""
                            disabled={runtimeStatus.state === 'initializing'}
                            className={`hv_btn hv_btn_xs ${
                              runtimeStatus.initialized ? '' : 'hv_btn_primary'
                            }`}
                            onClick={() =>
                              runAction('初始化 Runtime', () =>
                                apiPost('/infra/init', {
                                  item: 'all',
                                  workRoot: storageInput || state.workRoot,
                                }),
                              )
                            }
                          >
                            初始化
                          </button>
                        </div>
                      </div>
                      <div className="hv_muted">{runtimeStatus.detail}</div>
                    </div>

                    <div className="hv_status_board" data-hyperv-board="vm-wake">
                      <div className="hv_row">
                        <div className="hv_inline">
                          <strong style={{ fontSize: 13.5 }}>虚拟机连接状态</strong>
                          <span
                            className={`hv_badge ${
                              wakeSummary.initializedCount === 0
                                ? 'hv_badge_subtle'
                                : !state.masterEnabled
                                  ? 'hv_badge_subtle'
                                  : wakeSummary.awakeCount > 0 &&
                                      wakeSummary.awakeCount === wakeSummary.initializedCount
                                    ? 'hv_badge_ok'
                                    : wakeSummary.awakeCount > 0
                                      ? 'hv_badge_info'
                                      : 'hv_badge_warn'
                            }`}
                          >
                            {wakeSummary.initializedCount === 0
                              ? '暂无已初始化实例'
                              : !state.masterEnabled
                                ? '总开关关闭'
                                : wakeSummary.awakeCount > 0 &&
                                    wakeSummary.awakeCount === wakeSummary.initializedCount
                                  ? '已连接'
                                  : wakeSummary.awakeCount > 0
                                    ? '部分已唤醒'
                                    : '已休眠'}
                          </span>
                        </div>
                        <div className="hv_inline">
                          <button
                            type="button"
                            data-hyperv-vm-wake=""
                            className={`hv_btn hv_btn_xs ${canWakeVms ? 'hv_btn_ok' : ''}`}
                            disabled={!canWakeVms || Boolean(busyMsg)}
                            onClick={() =>
                              runAction('唤醒虚拟机', () =>
                                apiPost('/vms/power-batch', { action: 'wake-all' }),
                              )
                            }
                          >
                            唤醒
                          </button>
                          <button
                            type="button"
                            data-hyperv-vm-hibernate-all=""
                            className="hv_btn hv_btn_xs"
                            disabled={!canHibernateVms || Boolean(busyMsg)}
                            onClick={() =>
                              runAction('休眠全部运行中虚拟机', () =>
                                apiPost('/vms/power-batch', { action: 'hibernate-all' }),
                              )
                            }
                          >
                            全部休眠
                          </button>
                        </div>
                      </div>

                      <div className="hv_row" style={{ alignItems: 'baseline' }}>
                        <div>
                          <span className="hv_muted" style={{ marginRight: 8 }}>
                            虚拟机唤醒数量
                          </span>
                          <span className="hv_board_metric" style={{ color: 'var(--tier-ctrl-accent)' }}>
                            {wakeSummary.awakeCount} / {wakeSummary.initializedCount}
                          </span>
                          <span className="hv_muted" style={{ marginLeft: 6 }}>
                            台运行中
                          </span>
                        </div>
                        <div className="hv_muted">
                          桥梁已连接 {wakeSummary.connectedCount} 台 · 已休眠 {wakeSummary.pausedCount} 台 ·
                          已停机 {wakeSummary.offCount} 台
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Right: Storage Directory with 「浏览」 & 「应用」 */}
                  <div className="hv_card hv_stack">
                    <div className="hv_section_title">
                      <span>虚拟机存储目录</span>
                      <span className={`hv_badge ${state.masterEnabled ? 'hv_badge_subtle' : 'hv_badge_ok'}`}>
                        {state.masterEnabled ? '关闭总开关后可修改' : '可编辑'}
                      </span>
                    </div>
                    <div className="hv_input_row">
                      <input
                        className="hv_input hv_mono"
                        data-hyperv-storage-input=""
                        title={storageInput}
                        value={storageInput}
                        disabled={state.masterEnabled || Boolean(busyMsg)}
                        onChange={(e) => setStorageInput(e.target.value)}
                      />
                      <button
                        type="button"
                        data-hyperv-storage-browse=""
                        className="hv_btn hv_btn_sm"
                        disabled={state.masterEnabled || Boolean(busyMsg)}
                        onClick={() => void openDirectoryBrowser('storage', storageInput || state.workRoot)}
                      >
                        浏览
                      </button>
                      <button
                        type="button"
                        data-hyperv-storage-apply=""
                        className={`hv_btn hv_btn_sm ${storageChanged ? 'hv_btn_primary' : ''}`}
                        disabled={state.masterEnabled || !storageInput.trim() || Boolean(busyMsg)}
                        onClick={() =>
                          runAction('应用存储目录', () => apiPost('/storage', { workRoot: storageInput }))
                        }
                      >
                        应用
                      </button>
                    </div>
                    <div className="hv_subtle_box hv_stack" style={{ gap: 7 }}>
                      <div className="hv_row" style={{ fontSize: 12 }}>
                        <strong>所在磁盘（{disk.drive}）当前用量</strong>
                        <span className="hv_mono">
                          可用 {disk.freeGB} GB / 总计 {disk.totalGB} GB
                        </span>
                      </div>
                      <div className="hv_bar_track">
                        <div className="hv_bar_main" style={{ width: `${sysPct}%` }} />
                        <div className="hv_bar_sandbox" style={{ width: `${sbPct}%` }} />
                      </div>
                      <div className="hv_inline hv_muted" style={{ fontSize: 11.5 }}>
                        <span>■ 系统及其他已用 {otherUsedGB.toFixed(1)} GB</span>
                        <span style={{ color: 'var(--tier-gw-accent)' }}>
                          ■ 沙箱模板、差分盘与独立网关快照占用 {disk.sandboxGB} GB
                        </span>
                      </div>
                    </div>
                    <div className="hv_muted">
                      点击「浏览」选择目录后，点击「应用」正式生效；所有虚拟机模板镜像、实例差分磁盘与独立能力快照副本均存放在此目录中。
                    </div>
                  </div>
                </div>
              ) : null}

              {win1Tab === 'network' ? (
                <div className="hv_stack">
                  {state.masterEnabled ? (
                    <div className="hv_banner hv_banner_info">
                      <div>
                        当前处于运行状态，全局出网方式与网段屏蔽规则已锁定；如需调整请先点击上方「关闭」总开关。
                      </div>
                    </div>
                  ) : null}
                  <div className="hv_grid_2">
                    <div className="hv_card hv_stack">
                      <div className="hv_section_title">
                        <span>虚拟机出网方式</span>
                        <span
                          className={`hv_badge ${state.masterEnabled ? 'hv_badge_subtle' : 'hv_badge_ok'}`}
                        >
                          {state.masterEnabled ? '运行期锁定' : '可配置'}
                        </span>
                      </div>
                      {(
                        [
                          [
                            'vsock-proxy',
                            '受控直连通道（vsock 宿主代理网关 · 推荐）',
                            '不挂载二层虚拟网卡、不走 WinNAT 路由转发；Agent 出网流量经 vsock 直连宿主网关并在 DNS 解析后校验目标 IP，彻底杜绝访问宿主机及局域网路由器。',
                          ],
                          [
                            'nat-acl',
                            '隔离虚拟交换机 NAT（Hyper-V 交换机端口 ACL）',
                            '接入独立内部虚拟交换机，并在 Hyper-V 交换机端口层下发网段阻断规则（位于 WinNAT 转发前生效）。',
                          ],
                        ] as const
                      ).map(([mode, title, desc]) => (
                        <div
                          key={mode}
                          className={`hv_radio_card ${
                            state.network.egressMode === mode ? 'hv_radio_card_selected' : ''
                          } ${state.masterEnabled ? 'hv_radio_card_disabled' : ''}`}
                          onClick={() => {
                            if (state.masterEnabled || state.network.egressMode === mode) return
                            void runAction('切换出网架构', () =>
                              apiPost('/network/config', { egressMode: mode as GlobalEgressMode }),
                            )
                          }}
                        >
                          <input
                            type="radio"
                            checked={state.network.egressMode === mode}
                            disabled={state.masterEnabled}
                            readOnly
                          />
                          <div>
                            <div style={{ fontWeight: 600 }}>{title}</div>
                            <div className="hv_muted">{desc}</div>
                          </div>
                        </div>
                      ))}

                      {state.network.egressMode === 'nat-acl' ? (
                        <div className="hv_row" style={{ flexWrap: 'nowrap' }}>
                          <input
                            className="hv_input hv_mono"
                            value={subnetInput}
                            disabled={state.masterEnabled}
                            onChange={(e) => setSubnetInput(e.target.value)}
                          />
                          <button
                            type="button"
                            className="hv_btn hv_btn_sm"
                            disabled={state.masterEnabled}
                            onClick={() =>
                              runAction('更新虚拟子网', () =>
                                apiPost('/network/config', { subnetCidr: subnetInput }),
                              )
                            }
                          >
                            保存子网
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <div className="hv_card hv_stack" data-hyperv-blocklist-card="">
                      <div className="hv_section_title">
                        <span>网段访问屏蔽清单</span>
                        <div className="hv_inline">
                          <span className="hv_badge hv_badge_blue">
                            {state.network.blocklist.length} 条规则
                          </span>
                          <button
                            type="button"
                            className="hv_btn hv_btn_xs"
                            disabled={state.masterEnabled || Boolean(busyMsg)}
                            onClick={() =>
                              runAction('恢复默认推荐网段', () =>
                                apiPost('/network/config', { resetDefaults: true }),
                              )
                            }
                          >
                            恢复推荐规则
                          </button>
                        </div>
                      </div>
                      {state.network.blocklist.length === 0 ? (
                        <div className="hv_subtle_box hv_muted" style={{ textAlign: 'center', padding: 14 }}>
                          当前屏蔽清单为空，可在下方输入框添加需要阻断的 IPv4 CIDR 网段。
                        </div>
                      ) : (
                        <div className="hv_stack">
                          {state.network.blocklist.map((r) => (
                            <div key={r.id} className="hv_infra_row" data-hyperv-blocklist-row={r.cidr}>
                              <div>
                                <strong style={{ fontSize: 12.5 }}>{r.name}</strong>
                                <span className="hv_mono hv_muted" style={{ marginLeft: 8 }}>
                                  {r.cidr}
                                </span>
                              </div>
                              <button
                                type="button"
                                data-hyperv-blocklist-delete={r.id}
                                className="hv_btn hv_btn_xs hv_btn_danger"
                                disabled={state.masterEnabled || Boolean(busyMsg)}
                                onClick={() =>
                                  runAction('移除屏蔽网段', () =>
                                    apiPost('/network/config', { removeRuleId: r.id }),
                                  )
                                }
                              >
                                删除
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      <div
                        className="hv_input_row"
                        style={{
                          paddingTop: 6,
                          borderTop: '1px dashed var(--hv-border)',
                        }}
                      >
                        <input
                          className="hv_input"
                          style={{ flex: '0.9 1 0' }}
                          placeholder="规则名称"
                          value={newRuleName}
                          disabled={state.masterEnabled || Boolean(busyMsg)}
                          onChange={(e) => setNewRuleName(e.target.value)}
                        />
                        <input
                          className="hv_input hv_mono"
                          style={{ flex: '1.1 1 0' }}
                          placeholder="CIDR 网段 (如 198.51.100.0/24)"
                          value={newRuleCidr}
                          disabled={state.masterEnabled || Boolean(busyMsg)}
                          onChange={(e) => setNewRuleCidr(e.target.value)}
                        />
                        <button
                          type="button"
                          className="hv_btn hv_btn_sm hv_btn_primary"
                          disabled={state.masterEnabled || Boolean(busyMsg) || !newRuleCidr.trim()}
                          onClick={() =>
                            runAction('添加屏蔽网段', async () => {
                              await apiPost('/network/config', {
                                addRule: { name: newRuleName, cidr: newRuleCidr },
                              })
                              setNewRuleName('')
                              setNewRuleCidr('')
                            })
                          }
                        >
                          添加
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              {win1Tab === 'templates' ? (
                <div className="hv_stack">
                  {!state.masterEnabled ? (
                    <div className="hv_banner hv_banner_info">
                      <div>请先点击上方「开启」启动沙箱运行总开关，在运行状态下导入或删除虚拟机模板。</div>
                    </div>
                  ) : (
                    <div className="hv_row">
                      <span className="hv_section_title">虚拟机模板列表</span>
                      <button
                        type="button"
                        className="hv_btn hv_btn_sm hv_btn_primary"
                        onClick={() => setImportTplOpen(true)}
                      >
                        + 导入模板
                      </button>
                    </div>
                  )}

                  {state.templates.length === 0 ? (
                    <div className="hv_empty_state">
                      <div style={{ fontWeight: 600 }}>当前尚无虚拟机模板</div>
                      <div className="hv_muted">
                        {state.masterEnabled
                          ? '点击右上角「+ 导入模板」导入本地镜像或构建官方基础模板。'
                          : '开启沙箱运行总开关后可在此导入模板。'}
                      </div>
                    </div>
                  ) : (
                    <div className="hv_table_wrap">
                      <table className="hv_table">
                        <thead>
                          <tr>
                            <th>模板名称</th>
                            <th>系统与运行时</th>
                            <th>体积</th>
                            <th>实例引用状态</th>
                            <th style={{ textAlign: 'right' }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {state.templates.map((tpl) => {
                            const refVms = state.vms.filter((v) => v.templateId === tpl.id)
                            return (
                              <tr key={tpl.id}>
                                <td>
                                  <strong>{tpl.name}</strong>
                                </td>
                                <td>
                                  {tpl.osLabel} · Node {tpl.nodeVersion}
                                </td>
                                <td className="hv_mono">{tpl.sizeGB} GB</td>
                                <td>
                                  <span
                                    className={`hv_badge ${
                                      refVms.length > 0 ? 'hv_badge_info hv_exposed_tag' : 'hv_badge_subtle'
                                    }`}
                                    onMouseEnter={(e) => {
                                      if (refVms.length === 0) return
                                      showHoverPopover(e, {
                                        title: `正在引用模板「${tpl.name}」的实例`,
                                        countLabel: `${refVms.length} 个实例`,
                                        items: refVms.map((v) => ({
                                          title: v.name,
                                          sub: `${v.cpuCount} 核 · ${Math.round(v.memoryMB / 1024)} GB`,
                                        })),
                                        footnote: '被引用的模板不得删除',
                                      })
                                    }}
                                    onMouseLeave={() => setPopover(null)}
                                  >
                                    {refVms.length > 0 ? `被 ${refVms.length} 个实例引用` : '未被引用'}
                                  </span>
                                </td>
                                <td style={{ textAlign: 'right' }}>
                                  {refVms.length > 0 ? (
                                    <button type="button" className="hv_btn hv_btn_xs" disabled>
                                      引用中不可删除
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="hv_btn hv_btn_xs hv_btn_danger"
                                      disabled={!state.masterEnabled}
                                      onClick={() =>
                                        setConfirmModal({
                                          title: '确认删除虚拟机模板',
                                          body: (
                                            <div>
                                              确定删除未被引用的模板 <strong>{tpl.name}</strong>（{tpl.sizeGB}{' '}
                                              GB）吗？删除后无法恢复。
                                            </div>
                                          ),
                                          confirmText: '确认删除',
                                          confirmClass: 'hv_btn_danger',
                                          onConfirm: () =>
                                            runAction('删除模板', () =>
                                              apiPost('/templates/delete', { templateId: tpl.id }),
                                            ),
                                        })
                                      }
                                    >
                                      删除
                                    </button>
                                  )}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </section>

          {/* ============================================================== */}
          {/* WINDOW 2 (DSH Violet): 沙箱实例与智能能力网关                  */}
          {/* ============================================================== */}
          <section className="hv_window hv_tier_gw" data-hyperv-window="instances">
            <div className="hv_win_titlebar">
              <div className="hv_win_title_group">
                <span className="hv_win_icon" aria-hidden="true">
                  ◈
                </span>
                <div>
                  <h2 className="hv_win_title">沙箱实例与智能能力网关</h2>
                  <p className="hv_win_desc">
                    创建时自动物理复制独立 Skill / MCP 副本入 VM（与宿主解耦），按单个对话 ID
                    调控暴露面与历史注入，并在沙箱内直装插件
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="hv_btn hv_btn_sm hv_btn_violet"
                onClick={handleOpenCreateInstance}
              >
                + 添加实例
              </button>
            </div>

            {!managedVm ? (
              <div className="hv_win_body">
                <div className="hv_empty_state">
                  <div style={{ fontSize: 15, fontWeight: 650 }}>当前没有任何沙箱实例</div>
                  <div className="hv_muted" style={{ maxWidth: 480 }}>
                    点击「+ 添加实例」创建虚拟机：系统默认将当前宿主机的 Skill 与 MCP
                    配置独立复制一份存入沙箱快照（后续宿主机增删改均不影响沙箱实例），并启用按会话 ID
                    隔离的智能能力网关。
                  </div>
                  <button type="button" className="hv_btn hv_btn_violet" onClick={handleOpenCreateInstance}>
                    + 添加实例
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Top Control: Instance Selector + Locked Spec & Init Gate */}
                <div className="hv_win_top">
                  <div className="hv_row">
                    <div className="hv_inline">
                      <span className="hv_muted" style={{ fontWeight: 600 }}>
                        当前实例：
                      </span>
                      <div className="hv_inst_pills">
                        {state.vms.map((v) => {
                          const dotCls =
                            v.initState !== 'initialized'
                              ? 'hv_inst_dot_uninit'
                              : state.masterEnabled && v.state === 'running'
                                ? 'hv_inst_dot_running'
                                : 'hv_inst_dot_paused'
                          return (
                            <button
                              key={v.id}
                              type="button"
                              data-hyperv-manage-vm={v.id}
                              className={`hv_inst_pill ${v.id === managedVm.id ? 'hv_inst_pill_active' : ''}`}
                              onClick={() => {
                                setManageVmId(v.id)
                                setSelectedSessionId('')
                              }}
                            >
                              <span className={`hv_inst_dot ${dotCls}`} />
                              <span>{v.name}</span>
                              <span className="hv_muted" style={{ fontSize: 11.5 }}>
                                ({v.activeSessions.length} 个活跃对话)
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    {managedVm.initState === 'uninitialized' ? (
                      <button
                        type="button"
                        className="hv_btn hv_btn_xs hv_btn_danger"
                        onClick={() =>
                          setConfirmModal({
                            title: `确认删除实例：${managedVm.name}`,
                            body: <div>确认删除尚未初始化的实例「{managedVm.name}」及其独立能力快照吗？</div>,
                            confirmText: '确认删除',
                            confirmClass: 'hv_btn_danger',
                            onConfirm: () =>
                              runAction('删除实例', () => apiPost('/vms/delete', { vmId: managedVm.id })),
                          })
                        }
                      >
                        删除未初始化实例
                      </button>
                    ) : null}
                  </div>

                  <div className="hv_subtle_box hv_stack" style={{ gap: 8 }}>
                    <div className="hv_row">
                      <div className="hv_inline">
                        <span className="hv_badge hv_badge_subtle">模板：{managedVm.templateName}</span>
                        <span className="hv_badge hv_badge_subtle">{managedVm.cpuCount} 核 CPU</span>
                        <span className="hv_badge hv_badge_subtle">
                          {formatMemGB(managedVm.memoryMB)} 内存
                        </span>
                        <span className="hv_badge hv_badge_subtle">{managedVm.diskGB} GB 磁盘</span>
                        <span
                          className={`hv_badge ${
                            managedVm.networkMode === 'online' ? 'hv_badge_info' : 'hv_badge_subtle'
                          }`}
                        >
                          {managedVm.networkMode === 'online' ? '允许联网' : '禁止联网'}
                        </span>
                        <span className="hv_badge hv_badge_violet">
                          独立副本：{managedVm.gateway.skills.length} Skill · {managedVm.gateway.mcps.length}{' '}
                          MCP · {managedVm.gateway.plugins.length} VM插件
                        </span>
                      </div>

                      <span
                        className={`hv_badge ${
                          managedVm.activeSessions.length > 0
                            ? 'hv_badge_violet hv_exposed_tag'
                            : 'hv_badge_subtle'
                        }`}
                        onMouseEnter={(e) => {
                          if (managedVm.activeSessions.length === 0) return
                          showHoverPopover(e, {
                            title: `正在使用实例「${managedVm.name}」的对话`,
                            countLabel: `${managedVm.activeSessions.length} 个对话`,
                            items: managedVm.activeSessions.map((s) => ({
                              title: `${s.title} (${s.sessionId.slice(0, 8)})`,
                              sub: s.workspaceTitle ? `工作区：${s.workspaceTitle}` : undefined,
                            })),
                            footnote: '存在活跃对话使用时，禁止删除实例及对应工作区目录',
                          })
                        }}
                        onMouseLeave={() => setPopover(null)}
                      >
                        当前有 {managedVm.activeSessions.length} 个对话正在使用
                      </span>
                    </div>

                    {managedVm.initState === 'uninitialized' ? (
                      <div className="hv_banner hv_banner_info">
                        <div>
                          <strong>实例尚未初始化</strong>
                          ：独立 Skill/MCP
                          副本已就绪，可自由裁剪独立能力库、配置路由模板或添加目录映射；确认后点击右侧按钮初始化启动。
                        </div>
                        <button
                          type="button"
                          data-hyperv-init-instance=""
                          className="hv_btn hv_btn_ok"
                          onClick={() => handleConfirmInitializeInstance(managedVm)}
                        >
                          确认初始化启动
                        </button>
                      </div>
                    ) : managedVm.initState === 'initializing' ? (
                      <div className="hv_banner hv_banner_warn hv_stack" style={{ alignItems: 'stretch' }}>
                        <div className="hv_row">
                          <div>
                            <strong>
                              正在初始化启动实例并写入独立能力网关快照（阶段：{managedVm.initPhase}）…
                            </strong>
                            <span className="hv_muted" style={{ marginLeft: 8 }}>
                              初始化过程中该实例下的全部设置已暂时禁用
                            </span>
                          </div>
                        </div>
                        <div className="hv_bar_track">
                          <div
                            className="hv_bar_ok"
                            style={{
                              width:
                                managedVm.initPhase === 'disk'
                                  ? '25%'
                                  : managedVm.initPhase === 'network'
                                    ? '50%'
                                    : managedVm.initPhase === 'vsock'
                                      ? '75%'
                                      : '92%',
                            }}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="hv_row">
                        <div className="hv_inline">
                          {!state.masterEnabled ? (
                            <span className="hv_badge hv_badge_subtle">
                              ○ 已停机（总开关关闭，实例与独立能力库已保留）
                            </span>
                          ) : managedVm.state === 'running' ? (
                            <span className="hv_badge hv_badge_ok">● 已初始化 · 运行中</span>
                          ) : (
                            <span className="hv_badge hv_badge_warn">⏸ 已初始化 · 已休眠/停机</span>
                          )}
                          {initializedVms.length > 1 ? (
                            state.defaultVmId === managedVm.id ? (
                              <span className="hv_badge hv_badge_violet">新对话默认实例</span>
                            ) : (
                              <button
                                type="button"
                                className="hv_btn hv_btn_xs"
                                onClick={() =>
                                  runAction('设为默认实例', () =>
                                    apiPost('/default-vm', { vmId: managedVm.id }),
                                  )
                                }
                              >
                                设为默认实例
                              </button>
                            )
                          ) : null}
                        </div>
                        <div className="hv_inline">
                          {state.masterEnabled ? (
                            <button
                              type="button"
                              className="hv_btn hv_btn_xs"
                              onClick={() => {
                                const toPause = managedVm.state === 'running'
                                guardPostInitChange(
                                  managedVm,
                                  {
                                    title: toPause
                                      ? `确认休眠实例：${managedVm.name}`
                                      : `确认唤醒启动实例：${managedVm.name}`,
                                    message: toPause
                                      ? '休眠将冻结保存当前实例内存状态，后续对话调用工具时将自动唤醒。'
                                      : '将立即恢复启动该沙箱实例并同步所有目录挂载。',
                                    confirmText: toPause ? '确认休眠' : '确认启动',
                                  },
                                  () =>
                                    apiPost('/vms/power', {
                                      vmId: managedVm.id,
                                      action: toPause
                                        ? 'pause'
                                        : managedVm.state === 'paused'
                                          ? 'resume'
                                          : 'start',
                                    }),
                                )
                              }}
                            >
                              {managedVm.state === 'running' ? '休眠实例' : '唤醒实例'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="hv_btn hv_btn_xs hv_btn_danger"
                            disabled={managedVm.activeSessions.length > 0}
                            onClick={() =>
                              setConfirmModal({
                                title: `确认删除实例：${managedVm.name}`,
                                body: (
                                  <div>
                                    确定删除沙箱实例 <strong>{managedVm.name}</strong>{' '}
                                    吗？实例虚拟盘与该实例内部独立能力副本将被清理，宿主机原文件与宿主全局
                                    Skill 不受任何影响。
                                  </div>
                                ),
                                confirmText: '确认删除',
                                confirmClass: 'hv_btn_danger',
                                onConfirm: () =>
                                  runAction('删除实例', () => apiPost('/vms/delete', { vmId: managedVm.id })),
                              })
                            }
                          >
                            {managedVm.activeSessions.length > 0 ? '对话使用中不可删除' : '删除实例'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Window 2 4-Tab Intelligent Gateway Sub-Navigation */}
                <nav className="hv_win_subnav" role="tablist">
                  {(
                    [
                      ['router', `按对话路由与注入审计 (${vmSessionsList.length} 个会话)`],
                      [
                        'library',
                        `实例独立能力库 (${managedVm.gateway.skills.length} Skill · ${managedVm.gateway.mcps.length} MCP)`,
                      ],
                      ['market', `沙箱插件市场与自安装 (${managedVm.gateway.plugins.length})`],
                      [
                        'mounts',
                        `工作区与基础目录映射 (${managedVm.mounts.length + managedVm.workspaceMounts.length})`,
                      ],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      data-hyperv-win2-tab={key}
                      disabled={managedVm.initState === 'initializing'}
                      aria-selected={win2Tab === key}
                      className={`hv_win_tab ${win2Tab === key ? 'hv_win_tab_active' : ''}`}
                      onClick={() => setWin2Tab(key)}
                    >
                      {label}
                    </button>
                  ))}
                </nav>

                <div
                  className={`hv_win_body ${managedVm.initState === 'initializing' ? 'hv_init_lock' : ''}`}
                >
                  {/* ========================================================== */}
                  {/* TAB 1: 按对话路由与注入审计 (Strictly Per-Session ID!)     */}
                  {/* ========================================================== */}
                  {win2Tab === 'router' ? (
                    <div className="hv_stack" style={{ gap: 14 }}>
                      <div className="hv_subtle_box hv_row">
                        <div>
                          <strong style={{ fontSize: 12.5 }}>新沙箱对话默认能力路由模板</strong>
                          <span className="hv_muted" style={{ marginLeft: 8 }}>
                            新建沙箱对话自动继承该初始模板；Agent 可在会话内随时调用{' '}
                            <code className="hv_code">sandbox_router</code> 自助增减暴露面
                          </span>
                        </div>
                        <div className="hv_inline">
                          <select
                            className="hv_select"
                            style={{ width: 'auto', minWidth: 220 }}
                            aria-label="新沙箱对话默认能力路由模板"
                            data-hyperv-default-tpl-select=""
                            value={managedVm.gateway.defaultTemplateId}
                            onChange={(e) => {
                              const nextTpl = e.target.value
                              void runAction('更新默认路由模板', () =>
                                apiPost('/gateway/default-template', {
                                  vmId: managedVm.id,
                                  templateId: nextTpl,
                                }),
                              )
                            }}
                          >
                            {managedVm.gateway.templates.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.name}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="hv_btn hv_btn_xs"
                            onClick={() => setRouterConfigOpen(true)}
                          >
                            分组与模板管理
                          </button>
                        </div>
                      </div>

                      {vmSessionsList.length === 0 ? (
                        <div className="hv_empty_state">
                          <div style={{ fontWeight: 650, fontSize: 14 }}>
                            该实例当前尚无已建立的对话路由账本
                          </div>
                          <div className="hv_muted" style={{ maxWidth: 520 }}>
                            当您开启沙箱并新建对话后，每个对话将按独立的 <code>Session ID</code>{' '}
                            在此生成专属路由卡片：您可以按单个对话查看和实时开关 Skill / MCP /
                            插件暴露面，并审计该对话完整、不串台的历史注入流水。
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="hv_stack" style={{ gap: 7 }}>
                            <div className="hv_section_title">
                              <span>选择对话 ID 查看与调控（不同对话严格隔离，绝不混杂）</span>
                              <span className="hv_badge hv_badge_violet">
                                共 {vmSessionsList.length} 个独立会话账本
                              </span>
                            </div>
                            <div className="hv_session_strip">
                              {vmSessionsList.map((sess) => {
                                const surf = computeClientSessionSurface(
                                  managedVm.gateway,
                                  managedVm.networkMode,
                                  sess.sessionId,
                                  sess.title,
                                )
                                const isSel = sess.sessionId === selectedSessionId
                                return (
                                  <button
                                    key={sess.sessionId}
                                    type="button"
                                    data-hyperv-session-card={sess.sessionId}
                                    className={`hv_sess_card ${isSel ? 'hv_sess_card_selected' : ''}`}
                                    onClick={() => setSelectedSessionId(sess.sessionId)}
                                  >
                                    <div className="hv_row" style={{ width: '100%' }}>
                                      <strong
                                        style={{
                                          fontSize: 13,
                                          overflow: 'hidden',
                                          textOverflow: 'ellipsis',
                                          whiteSpace: 'nowrap',
                                        }}
                                      >
                                        {surf.title}
                                      </strong>
                                      <span
                                        className={`hv_badge ${
                                          sess.isActive ? 'hv_badge_ok' : 'hv_badge_subtle'
                                        }`}
                                      >
                                        {sess.isActive ? '● 活跃连接' : '历史账本'}
                                      </span>
                                    </div>
                                    <div className="hv_mono hv_muted">Session ID: {sess.sessionId}</div>
                                    <div className="hv_row" style={{ width: '100%', marginTop: 2 }}>
                                      <span className="hv_badge hv_badge_violet">
                                        {surf.template.name.replace(/（默认）$/, '')} · 暴露{' '}
                                        {surf.exposedCount}/{surf.totalCount}
                                      </span>
                                      {surf.estimatedSavingsPct > 0 ? (
                                        <span className="hv_badge hv_badge_ok">
                                          省 {surf.estimatedSavingsPct}% Token
                                        </span>
                                      ) : (
                                        <span className="hv_muted">
                                          注入记录 {surf.ledger?.history.length ?? 0} 条
                                        </span>
                                      )}
                                    </div>
                                  </button>
                                )
                              })}
                            </div>
                          </div>

                          {selectedSessionSurface ? (
                            <div className="hv_grid_2">
                              {/* Left Column: Current Exposure Surface strictly for selectedSessionId */}
                              <div className="hv_card hv_stack" data-hyperv-session-exposure="">
                                <div className="hv_row">
                                  <div>
                                    <div className="hv_inline">
                                      <strong style={{ fontSize: 13.5 }}>当前对话实时暴露面</strong>
                                      <span className="hv_badge hv_badge_violet">
                                        {selectedSessionSurface.exposedCount} /{' '}
                                        {selectedSessionSurface.totalCount} 项已暴露
                                      </span>
                                    </div>
                                    <div className="hv_mono hv_muted" style={{ marginTop: 2 }}>
                                      仅作用于 Session: {selectedSessionSurface.sessionId} · 工作目录{' '}
                                      {selectedSessionSurface.workspaceGuestPath}
                                    </div>
                                  </div>
                                </div>

                                <div className="hv_subtle_box hv_row">
                                  <div className="hv_inline" style={{ flex: 1 }}>
                                    <span className="hv_muted" style={{ fontWeight: 600 }}>
                                      本对话基座模板：
                                    </span>
                                    <select
                                      className="hv_select"
                                      style={{ width: 'auto', flex: '1 1 180px' }}
                                      data-hyperv-session-tpl-select=""
                                      value={selectedSessionSurface.template.id}
                                      onChange={(e) => {
                                        const tplId = e.target.value
                                        void runAction('切换会话路由模板', () =>
                                          apiPost('/gateway/session/mutate', {
                                            vmId: managedVm.id,
                                            sessionId: selectedSessionSurface.sessionId,
                                            action: 'switch_template',
                                            templateId: tplId,
                                            conversationTitle: selectedSessionSurface.title,
                                          }),
                                        )
                                      }}
                                    >
                                      {managedVm.gateway.templates.map((t) => (
                                        <option key={t.id} value={t.id}>
                                          {t.name}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                  {(selectedSessionSurface.ledger?.added.length ?? 0) > 0 ||
                                  (selectedSessionSurface.ledger?.removed.length ?? 0) > 0 ? (
                                    <button
                                      type="button"
                                      className="hv_btn hv_btn_xs"
                                      onClick={() =>
                                        void runAction('重置会话临时增删覆盖层', () =>
                                          apiPost('/gateway/session/mutate', {
                                            vmId: managedVm.id,
                                            sessionId: selectedSessionSurface.sessionId,
                                            action: 'switch_template',
                                            templateId: selectedSessionSurface.template.id,
                                            resetOverlay: true,
                                            conversationTitle: selectedSessionSurface.title,
                                          }),
                                        )
                                      }
                                    >
                                      重置临时增删
                                    </button>
                                  ) : null}
                                </div>

                                <div className="hv_cap_toolbar">
                                  <input
                                    className="hv_input"
                                    placeholder="搜索本实例内 Skill、MCP 或沙箱插件…"
                                    value={routerSearch}
                                    onChange={(e) => setRouterSearch(e.target.value)}
                                  />
                                  <div className="hv_filter_pills">
                                    {(
                                      [
                                        ['all', `全部 (${selectedSessionSurface.items.length})`],
                                        ['exposed', `当前暴露 (${selectedSessionSurface.exposedCount})`],
                                        [
                                          'hidden',
                                          `当前隐藏 (${selectedSessionSurface.totalCount - selectedSessionSurface.exposedCount})`,
                                        ],
                                        [
                                          'skill',
                                          `Skill (${selectedSessionSurface.items.filter((i) => i.kind === 'skill').length})`,
                                        ],
                                        [
                                          'mcp',
                                          `MCP (${selectedSessionSurface.items.filter((i) => i.kind === 'mcp').length})`,
                                        ],
                                        [
                                          'plugin',
                                          `沙箱插件 (${selectedSessionSurface.items.filter((i) => i.kind === 'plugin').length})`,
                                        ],
                                      ] as const
                                    ).map(([fk, flabel]) => (
                                      <button
                                        key={fk}
                                        type="button"
                                        className={`hv_filter_pill ${
                                          routerFilter === fk ? 'hv_filter_pill_active' : ''
                                        }`}
                                        onClick={() => setRouterFilter(fk)}
                                      >
                                        {flabel}
                                      </button>
                                    ))}
                                  </div>
                                </div>

                                {filteredRouterItems.length === 0 ? (
                                  <div
                                    className="hv_subtle_box hv_muted"
                                    style={{ textAlign: 'center', padding: 16 }}
                                  >
                                    当前筛选条件下暂无匹配能力项
                                  </div>
                                ) : (
                                  <div
                                    className="hv_stack"
                                    style={{ maxHeight: 420, overflowY: 'auto', paddingRight: 2 }}
                                  >
                                    {filteredRouterItems.map((item) => (
                                      <div
                                        key={item.canonicalId}
                                        data-hyperv-router-item={item.canonicalId}
                                        className="hv_cap_item"
                                      >
                                        <div className="hv_cap_main hv_stack" style={{ gap: 3 }}>
                                          <div className="hv_row">
                                            <div className="hv_inline">
                                              <span className="hv_code">{item.canonicalId}</span>
                                              <span
                                                className={`hv_badge ${
                                                  item.exposed ? 'hv_badge_ok' : 'hv_badge_subtle'
                                                }`}
                                              >
                                                {item.exposed ? '● 当前暴露' : '○ 当前隐藏'}
                                              </span>
                                              <span className="hv_badge hv_badge_subtle">
                                                {item.originLabel}
                                              </span>
                                            </div>
                                          </div>
                                          <div className="hv_muted">{item.description}</div>
                                        </div>
                                        <button
                                          type="button"
                                          data-hyperv-router-toggle={item.canonicalId}
                                          className={`hv_btn hv_btn_xs ${
                                            item.exposed ? '' : 'hv_btn_violet'
                                          }`}
                                          onClick={() =>
                                            void runAction(
                                              item.exposed ? '撤回对话能力暴露' : '开启对话能力暴露',
                                              () =>
                                                apiPost('/gateway/session/mutate', {
                                                  vmId: managedVm.id,
                                                  sessionId: selectedSessionSurface.sessionId,
                                                  action: item.exposed ? 'remove' : 'add',
                                                  items: [item.canonicalId],
                                                  conversationTitle: selectedSessionSurface.title,
                                                }),
                                            )
                                          }
                                        >
                                          {item.exposed ? '撤回暴露' : '开启暴露'}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>

                              {/* Right Column: Immutable Historical Injection Ledger strictly for selectedSessionId */}
                              <div className="hv_card hv_stack" data-hyperv-session-ledger="">
                                <div className="hv_row">
                                  <div>
                                    <div className="hv_inline">
                                      <strong style={{ fontSize: 13.5 }}>该对话历史注入流水</strong>
                                      <span className="hv_badge hv_badge_blue">
                                        {selectedSessionSurface.ledger?.history.length ?? 0} 条记录
                                      </span>
                                    </div>
                                    <div className="hv_mono hv_muted" style={{ marginTop: 2 }}>
                                      严格归属 Session: {selectedSessionSurface.sessionId} · 累计{' '}
                                      {selectedSessionSurface.turnCount} 轮 /{' '}
                                      {selectedSessionSurface.stepCount} 步
                                    </div>
                                  </div>
                                </div>

                                {(selectedSessionSurface.ledger?.history.length ?? 0) === 0 ? (
                                  <div className="hv_empty_state" style={{ padding: '24px 16px' }}>
                                    <div style={{ fontWeight: 600 }}>该对话尚无上下文注入流水</div>
                                    <div className="hv_muted">
                                      当模型在该对话中接收 <code>&lt;available_skills&gt;</code>{' '}
                                      目录、加载独立 Skill 正文、调用 <code>sandbox_router</code> 或执行独立
                                      MCP 工具时，将实时按步记录于此。
                                    </div>
                                  </div>
                                ) : (
                                  <div className="hv_timeline">
                                    {(selectedSessionSurface.ledger?.history ?? []).map((ev) => {
                                      const meta = INJECTION_KIND_META[ev.kind] || {
                                        label: ev.kind,
                                        badgeClass: 'hv_badge_subtle',
                                      }
                                      return (
                                        <div key={ev.id} className="hv_tl_row">
                                          <div className="hv_row">
                                            <div className="hv_inline">
                                              <span className={`hv_badge ${meta.badgeClass}`}>
                                                {meta.label}
                                              </span>
                                              <span className="hv_badge hv_badge_subtle">
                                                {ev.agentLabel}
                                              </span>
                                              {ev.turn || ev.step ? (
                                                <span className="hv_mono hv_muted">
                                                  {ev.turn ? `T${ev.turn}` : ''}
                                                  {ev.step ? `·S${ev.step}` : ''}
                                                </span>
                                              ) : null}
                                            </div>
                                            <span className="hv_mono hv_muted">{formatClockTime(ev.ts)}</span>
                                          </div>
                                          <div style={{ fontWeight: 600, fontSize: 12.5 }}>{ev.summary}</div>
                                          <div className="hv_muted">{ev.detail}</div>
                                        </div>
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  ) : null}

                  {/* ========================================================== */}
                  {/* TAB 2: 实例独立能力库 (Physical Standalone Skill & MCP)    */}
                  {/* ========================================================== */}
                  {win2Tab === 'library' ? (
                    <div className="hv_stack" style={{ gap: 14 }}>
                      <div className="hv_banner hv_banner_info">
                        <div>
                          <strong>物理独立副本隔离架构：</strong>
                          本列表中的所有 Skill 与 MCP 配置在创建实例时已完整复制一份至沙箱内部{' '}
                          <code className="hv_code">{GATEWAY_GUEST_ROOT}</code>
                          。宿主机后续删除、修改任何 Skill 或 MCP 均<strong>不会影响</strong>
                          本沙箱实例；从本列表移除副本同样不会影响宿主机。
                        </div>
                        <div className="hv_inline" style={{ flexShrink: 0 }}>
                          <button
                            type="button"
                            className="hv_btn hv_btn_sm"
                            onClick={() => setRouterConfigOpen(true)}
                          >
                            分组与路由模板
                          </button>
                          <button
                            type="button"
                            data-hyperv-open-seed-host=""
                            className="hv_btn hv_btn_sm hv_btn_violet"
                            onClick={() => openSeedFromHostModal(managedVm)}
                          >
                            + 从宿主补复制副本
                          </button>
                        </div>
                      </div>

                      <div className="hv_cap_toolbar">
                        <div className="hv_row">
                          <input
                            className="hv_input"
                            style={{ maxWidth: 360 }}
                            placeholder="搜索本实例独立 Skill 副本或 MCP 服务名称…"
                            value={libSearch}
                            onChange={(e) => setLibSearch(e.target.value)}
                          />
                          <div className="hv_filter_pills">
                            {(
                              [
                                [
                                  'all',
                                  `全部独立副本 (${managedVm.gateway.skills.length + managedVm.gateway.mcps.length})`,
                                ],
                                ['skills', `Skill 副本 (${managedVm.gateway.skills.length})`],
                                ['mcps', `MCP 副本 (${managedVm.gateway.mcps.length})`],
                                [
                                  'agent',
                                  `Agent 沙箱自建 (${
                                    managedVm.gateway.skills.filter((s) => s.origin === 'agent-created')
                                      .length +
                                    managedVm.gateway.mcps.filter((m) => m.origin === 'agent-installed')
                                      .length
                                  })`,
                                ],
                              ] as const
                            ).map(([k, text]) => (
                              <button
                                key={k}
                                type="button"
                                className={`hv_filter_pill ${libFilter === k ? 'hv_filter_pill_active' : ''}`}
                                onClick={() => setLibFilter(k)}
                              >
                                {text}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {libFilter === 'all' || libFilter === 'skills' || libFilter === 'agent' ? (
                        <div className="hv_stack">
                          <div className="hv_section_title">
                            <span>
                              独立 Skill 副本清单（沙箱路径{' '}
                              <code className="hv_code">{`${GATEWAY_GUEST_ROOT}/skills/`}</code>）
                            </span>
                            <span className="hv_badge hv_badge_violet">
                              {managedVm.gateway.skills.length} 项
                            </span>
                          </div>
                          {managedVm.gateway.skills.filter((sk) => {
                            if (libFilter === 'agent' && sk.origin !== 'agent-created') return false
                            const q = libSearch.trim().toLowerCase()
                            return !q || `${sk.name} ${sk.description}`.toLowerCase().includes(q)
                          }).length === 0 ? (
                            <div
                              className="hv_subtle_box hv_muted"
                              style={{ textAlign: 'center', padding: 14 }}
                            >
                              暂无匹配的独立 Skill 副本
                            </div>
                          ) : (
                            <div className="hv_stack">
                              {managedVm.gateway.skills
                                .filter((sk) => {
                                  if (libFilter === 'agent' && sk.origin !== 'agent-created') return false
                                  const q = libSearch.trim().toLowerCase()
                                  return !q || `${sk.name} ${sk.description}`.toLowerCase().includes(q)
                                })
                                .map((sk) => (
                                  <div key={sk.id} className="hv_cap_item" data-hyperv-vm-skill={sk.name}>
                                    <div className="hv_cap_main hv_stack" style={{ gap: 3 }}>
                                      <div className="hv_row">
                                        <div className="hv_inline">
                                          <strong style={{ fontSize: 13 }}>{sk.name}</strong>
                                          <span
                                            className={`hv_badge ${
                                              sk.origin === 'agent-created'
                                                ? 'hv_badge_warn'
                                                : 'hv_badge_violet'
                                            }`}
                                          >
                                            {sk.origin === 'agent-created'
                                              ? 'Agent 沙箱自建'
                                              : sk.origin === 'manual'
                                                ? '手动补复制副本'
                                                : 'VM 独立副本'}
                                          </span>
                                          <span className="hv_mono hv_muted">{sk.guestPath}</span>
                                          <span className="hv_muted">({formatBytesKB(sk.sizeBytes)})</span>
                                        </div>
                                      </div>
                                      <div className="hv_muted">{sk.description}</div>
                                    </div>
                                    <button
                                      type="button"
                                      className="hv_btn hv_btn_xs hv_btn_danger"
                                      onClick={() =>
                                        setConfirmModal({
                                          title: `从沙箱实例移除独立 Skill 副本：${sk.name}`,
                                          body: (
                                            <div>
                                              确定从实例「{managedVm.name}」的独立能力库中删除{' '}
                                              <strong>{sk.name}</strong>（
                                              <code className="hv_code">{sk.guestPath}</code>
                                              ）吗？宿主机上的同名 Skill 不会受到任何影响。
                                            </div>
                                          ),
                                          confirmText: '确认从实例移除',
                                          confirmClass: 'hv_btn_danger',
                                          onConfirm: () =>
                                            runAction('移除沙箱 Skill 副本', () =>
                                              apiPost('/gateway/assets/remove', {
                                                vmId: managedVm.id,
                                                kind: 'skill',
                                                name: sk.name,
                                              }),
                                            ),
                                        })
                                      }
                                    >
                                      从实例移除
                                    </button>
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>
                      ) : null}

                      {libFilter === 'all' || libFilter === 'mcps' || libFilter === 'agent' ? (
                        <div className="hv_stack" style={{ marginTop: 6 }}>
                          <div className="hv_section_title">
                            <span>
                              独立 MCP 服务配置副本（沙箱路径{' '}
                              <code className="hv_code">{`${GATEWAY_GUEST_ROOT}/mcps.json`}</code>）
                            </span>
                            <span className="hv_badge hv_badge_blue">{managedVm.gateway.mcps.length} 项</span>
                          </div>
                          {managedVm.gateway.mcps.filter((m) => {
                            if (libFilter === 'agent' && m.origin !== 'agent-installed') return false
                            const q = libSearch.trim().toLowerCase()
                            return !q || `${m.name} ${m.description}`.toLowerCase().includes(q)
                          }).length === 0 ? (
                            <div
                              className="hv_subtle_box hv_muted"
                              style={{ textAlign: 'center', padding: 14 }}
                            >
                              暂无匹配的独立 MCP 服务配置副本
                            </div>
                          ) : (
                            <div className="hv_stack">
                              {managedVm.gateway.mcps
                                .filter((m) => {
                                  if (libFilter === 'agent' && m.origin !== 'agent-installed') return false
                                  const q = libSearch.trim().toLowerCase()
                                  return !q || `${m.name} ${m.description}`.toLowerCase().includes(q)
                                })
                                .map((mcp) => (
                                  <div key={mcp.id} className="hv_cap_item" data-hyperv-vm-mcp={mcp.name}>
                                    <div className="hv_cap_main hv_stack" style={{ gap: 3 }}>
                                      <div className="hv_row">
                                        <div className="hv_inline">
                                          <strong style={{ fontSize: 13 }}>{mcp.name}</strong>
                                          <span className="hv_badge hv_badge_blue">
                                            {mcp.transport.toUpperCase()} · {mcp.toolCount} 个工具
                                          </span>
                                          <span
                                            className={`hv_badge ${
                                              mcp.status === 'ready' ? 'hv_badge_ok' : 'hv_badge_warn'
                                            }`}
                                          >
                                            {mcp.status === 'ready'
                                              ? '独立副本就绪'
                                              : mcp.status === 'offline-blocked'
                                                ? '离线实例已阻断'
                                                : '待注入凭据'}
                                          </span>
                                        </div>
                                      </div>
                                      <div className="hv_muted">{mcp.description}</div>
                                    </div>
                                    <button
                                      type="button"
                                      className="hv_btn hv_btn_xs hv_btn_danger"
                                      onClick={() =>
                                        setConfirmModal({
                                          title: `从沙箱实例移除独立 MCP 配置：${mcp.name}`,
                                          body: (
                                            <div>
                                              确定从实例「{managedVm.name}」的独立 MCP 配置中移除{' '}
                                              <strong>{mcp.name}</strong> 吗？宿主机 MCP 配置不受影响。
                                            </div>
                                          ),
                                          confirmText: '确认从实例移除',
                                          confirmClass: 'hv_btn_danger',
                                          onConfirm: () =>
                                            runAction('移除沙箱 MCP 副本', () =>
                                              apiPost('/gateway/assets/remove', {
                                                vmId: managedVm.id,
                                                kind: 'mcp',
                                                name: mcp.name,
                                              }),
                                            ),
                                        })
                                      }
                                    >
                                      从实例移除
                                    </button>
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* ========================================================== */}
                  {/* TAB 3: 沙箱插件市场与自安装 (Zero Host Plugin Mapping!)    */}
                  {/* ========================================================== */}
                  {win2Tab === 'market' ? (
                    <div className="hv_stack" style={{ gap: 14 }}>
                      <div className="hv_banner hv_banner_info">
                        <div>
                          <strong>零宿主插件映射（纯净沙箱原生环境）：</strong>
                          为彻底避免 Windows 宿主机与 Linux
                          沙箱的二进制原生依赖冲突，系统不做任何宿主插件目录映射。所有插件均在沙箱内部（
                          <code className="hv_code">{GATEWAY_GUEST_ROOT}/plugins</code>
                          ）通过下方插件市场直装或由 Agent 在沙箱内自主安装。
                        </div>
                      </div>

                      <div className="hv_subtle_box hv_row">
                        <div>
                          <strong style={{ fontSize: 12.5 }}>
                            允许 Agent 在沙箱内自主安装插件、Skill 与 MCP
                          </strong>
                          <span className="hv_muted" style={{ marginLeft: 8 }}>
                            开启后，Agent 在沙箱内部安装的插件与自建技能会自动扫描并纳入智能能力网关
                          </span>
                        </div>
                        <button
                          type="button"
                          className={`hv_switch ${managedVm.allowAgentInstall ? 'hv_switch_on' : ''}`}
                          aria-label="允许 Agent 在沙箱内安装扩展"
                          onClick={() => {
                            const next = !managedVm.allowAgentInstall
                            guardPostInitChange(
                              managedVm,
                              {
                                title: next ? '确认允许 Agent 自主安装扩展' : '确认禁止 Agent 自主安装扩展',
                                message: next
                                  ? '开启后，Agent 可在沙箱 Linux 环境内自主安装所需插件、Skill 与 MCP。'
                                  : '关闭后，沙箱网关将锁定扩展写入目录，拒绝 Agent 新增扩展。',
                                confirmText: next ? '确认允许' : '确认禁止',
                              },
                              () =>
                                apiPost('/vms/agent-install-policy', {
                                  vmId: managedVm.id,
                                  allow: next,
                                }),
                            )
                          }}
                        />
                      </div>

                      <div className="hv_grid_2">
                        {/* Left: Search Plugin Market & Install Directly into VM */}
                        <div className="hv_card hv_stack">
                          <div className="hv_section_title">
                            <span>搜索插件市场并安装到沙箱 VM</span>
                            <span className="hv_badge hv_badge_violet">Linux VM 原生安装</span>
                          </div>
                          <div className="hv_input_row">
                            <input
                              className="hv_input"
                              data-hyperv-market-search-input=""
                              placeholder="搜索插件关键字或包名…"
                              value={marketQuery}
                              onChange={(e) => setMarketQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  void triggerMarketSearch(managedVm.id, marketQuery)
                                }
                              }}
                            />
                            <button
                              type="button"
                              data-hyperv-market-search-btn=""
                              className="hv_btn hv_btn_sm hv_btn_violet"
                              disabled={marketLoading}
                              onClick={() => void triggerMarketSearch(managedVm.id, marketQuery)}
                            >
                              {marketLoading ? '搜索中…' : '搜索市场'}
                            </button>
                          </div>

                          <div
                            className="hv_input_row"
                            style={{ paddingTop: 4, borderTop: '1px dashed var(--hv-border)' }}
                          >
                            <input
                              className="hv_input hv_mono"
                              data-hyperv-direct-plugin-input=""
                              placeholder="直装包名，如 is-odd"
                              value={directPluginSpec}
                              onChange={(e) => setDirectPluginSpec(e.target.value)}
                            />
                            <button
                              type="button"
                              data-hyperv-direct-plugin-btn=""
                              className="hv_btn hv_btn_sm"
                              disabled={!directPluginSpec.trim() || Boolean(busyMsg)}
                              onClick={() =>
                                void runAction(`在沙箱 VM 内安装 ${directPluginSpec}`, async () => {
                                  await apiPost('/gateway/plugins/install', {
                                    vmId: managedVm.id,
                                    spec: directPluginSpec.trim(),
                                  })
                                  setDirectPluginSpec('')
                                })
                              }
                            >
                              直装到沙箱 VM
                            </button>
                          </div>

                          {marketLoading ? (
                            <div className="hv_muted" style={{ padding: 18, textAlign: 'center' }}>
                              正在检索 DSH 插件市场目录…
                            </div>
                          ) : marketResults.length === 0 ? (
                            <div className="hv_subtle_box hv_muted" style={{ textAlign: 'center' }}>
                              暂无搜索结果，可输入任意 npm / DSH 插件包名直接安装到沙箱虚拟机内部。
                            </div>
                          ) : (
                            <div
                              className="hv_stack"
                              style={{ maxHeight: 360, overflowY: 'auto', paddingRight: 2 }}
                            >
                              {marketResults.map((entry) => (
                                <div key={entry.packageName} className="hv_cap_item">
                                  <div className="hv_cap_main hv_stack" style={{ gap: 2 }}>
                                    <div className="hv_inline">
                                      <strong style={{ fontSize: 12.5 }}>{entry.title}</strong>
                                      <span className="hv_code">
                                        {entry.packageName}@{entry.version}
                                      </span>
                                    </div>
                                    <div className="hv_muted">{entry.description}</div>
                                  </div>
                                  {entry.installedInVm ? (
                                    <span className="hv_badge hv_badge_ok">✓ 已装入 VM</span>
                                  ) : (
                                    <button
                                      type="button"
                                      data-hyperv-market-install={entry.packageName}
                                      className="hv_btn hv_btn_xs hv_btn_violet"
                                      disabled={Boolean(busyMsg)}
                                      onClick={() =>
                                        void runAction(`安装插件 ${entry.packageName} 到沙箱 VM`, () =>
                                          apiPost('/gateway/plugins/install', {
                                            vmId: managedVm.id,
                                            spec: entry.installSpec,
                                            title: entry.title,
                                            description: entry.description,
                                          }),
                                        )
                                      }
                                    >
                                      安装到沙箱 VM
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Right: Installed Plugins inside this Sandbox VM */}
                        <div className="hv_card hv_stack">
                          <div className="hv_section_title">
                            <span>本沙箱实例已安装插件</span>
                            <span className="hv_badge hv_badge_ok">
                              {managedVm.gateway.plugins.length} 个插件
                            </span>
                          </div>
                          {managedVm.gateway.plugins.length === 0 ? (
                            <div className="hv_empty_state" style={{ padding: '26px 16px' }}>
                              <div style={{ fontWeight: 600 }}>本沙箱 VM 尚未安装任何插件</div>
                              <div className="hv_muted">
                                可在左侧搜索插件市场点击「安装到沙箱 VM」，或在对话中让 Agent
                                自主安装到虚拟机内部。
                              </div>
                            </div>
                          ) : (
                            <div className="hv_stack">
                              {managedVm.gateway.plugins.map((plg) => (
                                <div
                                  key={plg.id}
                                  className="hv_cap_item"
                                  data-hyperv-installed-plugin={plg.packageName}
                                >
                                  <div className="hv_cap_main hv_stack" style={{ gap: 3 }}>
                                    <div className="hv_inline">
                                      <strong style={{ fontSize: 13 }}>{plg.displayName}</strong>
                                      <span className="hv_code">
                                        {plg.packageName}@{plg.version}
                                      </span>
                                      <span
                                        className={`hv_badge ${
                                          plg.status === 'active'
                                            ? 'hv_badge_ok'
                                            : plg.status === 'installing'
                                              ? 'hv_badge_info'
                                              : 'hv_badge_danger'
                                        }`}
                                      >
                                        {plg.status === 'active'
                                          ? plg.origin === 'agent'
                                            ? 'Agent 沙箱自装'
                                            : '市场直装入 VM'
                                          : plg.status === 'installing'
                                            ? '安装中…'
                                            : '安装失败'}
                                      </span>
                                    </div>
                                    <div className="hv_muted">{plg.description}</div>
                                    <div className="hv_mono hv_muted">{plg.guestPath}</div>
                                    {plg.diagnostic ? (
                                      <div style={{ color: 'var(--hv-danger)', fontSize: 11.5 }}>
                                        {plg.diagnostic}
                                      </div>
                                    ) : null}
                                  </div>
                                  <button
                                    type="button"
                                    className="hv_btn hv_btn_xs hv_btn_danger"
                                    disabled={plg.status === 'installing' || Boolean(busyMsg)}
                                    onClick={() =>
                                      void runAction(`卸载沙箱插件 ${plg.packageName}`, () =>
                                        apiPost('/gateway/plugins/uninstall', {
                                          vmId: managedVm.id,
                                          packageName: plg.packageName,
                                        }),
                                      )
                                    }
                                  >
                                    从沙箱卸载
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {/* ========================================================== */}
                  {/* TAB 4: 工作区与基础目录映射                                */}
                  {/* ========================================================== */}
                  {win2Tab === 'mounts' ? (
                    <div className="hv_stack" style={{ gap: 16 }}>
                      <div className="hv_stack">
                        <div className="hv_section_title">
                          <span>基础目录映射（可按条添加、编辑、删除）</span>
                          <button
                            type="button"
                            className="hv_btn hv_btn_sm hv_btn_violet"
                            disabled={managedVm.initState === 'initializing'}
                            onClick={() =>
                              setMountModal({
                                mode: 'add',
                                hostPath: '',
                                alias: '',
                                perm: 'rc',
                              })
                            }
                          >
                            + 添加映射目录
                          </button>
                        </div>

                        {managedVm.mounts.length === 0 ? (
                          <div
                            className="hv_subtle_box hv_muted"
                            style={{ textAlign: 'center', padding: 16 }}
                          >
                            尚未添加基础目录映射，点击右上角「+ 添加映射目录」添加。
                          </div>
                        ) : (
                          <div className="hv_table_wrap">
                            <table className="hv_table">
                              <thead>
                                <tr>
                                  <th>沙箱内路径</th>
                                  <th>宿主机目录</th>
                                  <th>访问权限</th>
                                  <th>状态</th>
                                  <th style={{ textAlign: 'right' }}>操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {managedVm.mounts.map((m) => {
                                  const pm = PERM_META[m.mode]
                                  return (
                                    <tr key={m.id}>
                                      <td className="hv_mono" style={{ fontWeight: 700 }}>
                                        /workspace/{m.alias}
                                      </td>
                                      <td className="hv_mono hv_muted">{m.hostPath}</td>
                                      <td>
                                        <span className={`hv_badge ${pm.badgeClass}`}>{pm.label}</span>{' '}
                                        <span className="hv_muted" style={{ fontSize: 11 }}>
                                          {pm.desc}
                                        </span>
                                      </td>
                                      <td>
                                        <span
                                          className={`hv_badge ${
                                            m.mounted ? 'hv_badge_ok' : 'hv_badge_subtle'
                                          }`}
                                        >
                                          {m.mounted ? '已挂载' : '未挂载'}
                                        </span>
                                      </td>
                                      <td style={{ textAlign: 'right' }}>
                                        <div
                                          className="hv_inline"
                                          style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}
                                        >
                                          <button
                                            type="button"
                                            className="hv_btn hv_btn_xs"
                                            onClick={() =>
                                              setMountModal({
                                                mode: 'edit',
                                                mountId: m.id,
                                                hostPath: m.hostPath,
                                                alias: m.alias,
                                                perm: m.mode,
                                              })
                                            }
                                          >
                                            编辑
                                          </button>
                                          <button
                                            type="button"
                                            className="hv_btn hv_btn_xs hv_btn_danger"
                                            onClick={() =>
                                              setConfirmModal({
                                                title: '确认删除基础目录映射',
                                                body: (
                                                  <div className="hv_banner hv_banner_warn">
                                                    <div>
                                                      确定要从实例「{managedVm.name}」移除目录映射{' '}
                                                      <strong className="hv_mono">
                                                        /workspace/{m.alias}
                                                      </strong>{' '}
                                                      吗？宿主机原文件不受影响。
                                                    </div>
                                                  </div>
                                                ),
                                                confirmText: '确认删除',
                                                confirmClass: 'hv_btn_danger',
                                                onConfirm: () =>
                                                  runAction('删除目录映射', () =>
                                                    apiPost('/mounts/remove', {
                                                      vmId: managedVm.id,
                                                      mountId: m.id,
                                                    }),
                                                  ),
                                              })
                                            }
                                          >
                                            删除
                                          </button>
                                        </div>
                                      </td>
                                    </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>

                      <div className="hv_stack">
                        <div className="hv_section_title">
                          <span>
                            当前已挂载的对话工作区（多会话共享实例时各自独立挂载，正在引用时不可删除）
                          </span>
                          <span className="hv_badge hv_badge_violet">
                            {managedVm.workspaceMounts.length} 个工作区
                          </span>
                        </div>
                        {managedVm.workspaceMounts.length === 0 ? (
                          <div
                            className="hv_subtle_box hv_muted"
                            style={{ textAlign: 'center', padding: 14 }}
                          >
                            当前没有已挂载的对话工作区；在 DSH
                            工作区发起对话时后台将自动挂载至此处并对模型隐藏宿主机真实绝对路径。
                          </div>
                        ) : (
                          <div className="hv_table_wrap">
                            <table className="hv_table">
                              <thead>
                                <tr>
                                  <th>DSH 工作区名称</th>
                                  <th>沙箱内独立路径</th>
                                  <th>引用状态</th>
                                  <th style={{ textAlign: 'right' }}>保护状态</th>
                                </tr>
                              </thead>
                              <tbody>
                                {managedVm.workspaceMounts.map((ws) => {
                                  const isReferenced = ws.activeSessions.length > 0
                                  return (
                                    <tr key={ws.id}>
                                      <td>
                                        <strong>{ws.workspaceTitle}</strong>
                                      </td>
                                      <td className="hv_mono">{ws.guestPath}</td>
                                      <td>
                                        {isReferenced ? (
                                          <span
                                            className="hv_badge hv_badge_violet hv_exposed_tag"
                                            onMouseEnter={(e) =>
                                              showHoverPopover(e, {
                                                title: `正在引用工作区「${ws.workspaceTitle}」的对话`,
                                                countLabel: `${ws.activeSessions.length} 个对话`,
                                                items: ws.activeSessions.map((s) => ({
                                                  title: `${s.title} (${s.sessionId.slice(0, 8)})`,
                                                })),
                                                footnote:
                                                  '为确保对话界面正常，管理页面无法删除正在引用的对话目录',
                                              })
                                            }
                                            onMouseLeave={() => setPopover(null)}
                                          >
                                            {ws.activeSessions.length} 个对话正在引用
                                          </span>
                                        ) : (
                                          <span className="hv_badge hv_badge_subtle">当前无活跃对话引用</span>
                                        )}
                                      </td>
                                      <td style={{ textAlign: 'right' }}>
                                        {isReferenced ? (
                                          <button type="button" className="hv_btn hv_btn_xs" disabled>
                                            正在引用 · 不可删除
                                          </button>
                                        ) : (
                                          <button
                                            type="button"
                                            className="hv_btn hv_btn_xs hv_btn_danger"
                                            disabled={Boolean(busyMsg)}
                                            onClick={() =>
                                              setConfirmModal({
                                                title: '确认移除空闲工作区挂载',
                                                body: (
                                                  <div>
                                                    确定从实例「{managedVm.name}
                                                    」卸载当前无对话引用的工作区目录{' '}
                                                    <strong className="hv_mono">{ws.guestPath}</strong>{' '}
                                                    吗？宿主机原目录不受影响。
                                                  </div>
                                                ),
                                                confirmText: '确认移除',
                                                confirmClass: 'hv_btn_danger',
                                                onConfirm: () =>
                                                  runAction('移除工作区挂载', () =>
                                                    apiPost('/mounts/remove-workspace', {
                                                      vmId: managedVm.id,
                                                      wsMountId: ws.id,
                                                    }),
                                                  ),
                                              })
                                            }
                                          >
                                            移除卸载
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </section>

          {/* ============================================================== */}
          {/* WINDOW 3 (DSH Emerald): 运行观测与安全审计                     */}
          {/* ============================================================== */}
          <section className="hv_window hv_tier_obs" data-hyperv-window="telemetry">
            <div className="hv_win_titlebar">
              <div className="hv_win_title_group">
                <span className="hv_win_icon" aria-hidden="true">
                  ◉
                </span>
                <div>
                  <h2 className="hv_win_title">运行观测与安全审计</h2>
                  <p className="hv_win_desc">
                    选择具体实例查看实时资源曲线、AF_HYPERV 桥梁通道状态与出网网段拦截原始指令详情
                  </p>
                </div>
              </div>
            </div>

            {!monitoredVm ? (
              <div className="hv_win_body">
                <div className="hv_empty_state">
                  <div style={{ fontSize: 15, fontWeight: 650 }}>暂无已初始化的实例可供观测</div>
                  <div className="hv_muted" style={{ maxWidth: 440 }}>
                    在上方「沙箱实例与智能能力网关」窗口添加实例并完成「确认初始化启动」后，即可在此选择具体实例查看资源曲线、桥梁对账与安全拦截审计。
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="hv_win_top">
                  <div className="hv_row">
                    <div className="hv_inline">
                      <span className="hv_muted" style={{ fontWeight: 600 }}>
                        选择查看实例：
                      </span>
                      <div className="hv_inst_pills">
                        {initializedVms.map((v) => {
                          const live = state.masterEnabled && v.state === 'running'
                          return (
                            <button
                              key={v.id}
                              type="button"
                              className={`hv_inst_pill ${
                                v.id === monitoredVm.id ? 'hv_inst_pill_active' : ''
                              }`}
                              onClick={() => setMonitorVmId(v.id)}
                            >
                              <span
                                className={`hv_inst_dot ${
                                  live ? 'hv_inst_dot_running' : 'hv_inst_dot_paused'
                                }`}
                              />
                              <span>{v.name}</span>
                              <span className="hv_muted" style={{ fontSize: 11 }}>
                                ({live ? '运行中' : !state.masterEnabled ? '已停机' : '已休眠'})
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <span className={`hv_badge ${isMonitoredRunning ? 'hv_badge_ok' : 'hv_badge_warn'}`}>
                      {isMonitoredRunning
                        ? '● 每 5 秒自动采样'
                        : !state.masterEnabled
                          ? '○ 总开关关闭（展示历史记录）'
                          : '⏸ 实例休眠（展示历史记录）'}
                    </span>
                  </div>
                </div>

                <nav className="hv_win_subnav" role="tablist">
                  {(
                    [
                      ['metrics', '资源监控'],
                      ['bridge', '桥梁状态'],
                      ['audit', '拦截审计'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      data-hyperv-win3-tab={key}
                      aria-selected={win3Tab === key}
                      className={`hv_win_tab ${win3Tab === key ? 'hv_win_tab_active' : ''}`}
                      onClick={() => setWin3Tab(key)}
                    >
                      {label}
                    </button>
                  ))}
                </nav>

                <div className="hv_win_body">
                  {win3Tab === 'metrics' ? (
                    <div className="hv_stack" style={{ gap: 12 }}>
                      <div className="hv_row">
                        <span className="hv_muted">
                          当前实例：<strong>{monitoredVm.name}</strong> · {monitoredVm.cpuCount} 核 CPU ·{' '}
                          {formatMemGB(monitoredVm.memoryMB)} 内存 · {monitoredVm.diskGB} GB 磁盘
                        </span>
                        <div className="hv_inline">
                          {(
                            [
                              ['1h', '近 1 小时'],
                              ['1d', '近 24 小时'],
                              ['1w', '近 7 天'],
                            ] as const
                          ).map(([w, label]) => (
                            <button
                              key={w}
                              type="button"
                              className={`hv_btn hv_btn_xs ${telemetryWindow === w ? 'hv_btn_primary' : ''}`}
                              onClick={() => setTelemetryWindow(w)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="hv_kpi_grid_4">
                        <div className="hv_kpi_tile">
                          <div className="hv_kpi_label">CPU 使用率</div>
                          <div className="hv_kpi_val" style={{ color: 'var(--tier-ctrl-accent)' }}>
                            {latestMetricPoint?.cpuPct !== null && latestMetricPoint?.cpuPct !== undefined
                              ? `${latestMetricPoint.cpuPct}%`
                              : '—'}
                          </div>
                          <div className="hv_kpi_sub">{monitoredVm.cpuCount} 核分配</div>
                        </div>
                        <div className="hv_kpi_tile">
                          <div className="hv_kpi_label">Guest 实际活跃内存</div>
                          <div className="hv_kpi_val" style={{ color: 'var(--tier-gw-accent)' }}>
                            {latestMetricPoint?.memUsedMB !== null &&
                            latestMetricPoint?.memUsedMB !== undefined
                              ? `${(latestMetricPoint.memUsedMB / 1024).toFixed(2)} GB`
                              : '—'}
                          </div>
                          <div className="hv_kpi_sub">上限 {formatMemGB(monitoredVm.memoryMB)}</div>
                        </div>
                        <div className="hv_kpi_tile">
                          <div className="hv_kpi_label">磁盘读写与占用</div>
                          <div className="hv_kpi_val">
                            {latestMetricPoint?.diskReadBps !== null &&
                            latestMetricPoint?.diskReadBps !== undefined
                              ? `${(latestMetricPoint.diskReadBps / 1024 / 1024).toFixed(1)} MB/s`
                              : '—'}
                          </div>
                          <div className="hv_kpi_sub">
                            虚拟盘已用 {monitoredVm.diskUsedGB} / {monitoredVm.diskGB} GB
                          </div>
                        </div>
                        <div className="hv_kpi_tile">
                          <div className="hv_kpi_label">网络吞吐</div>
                          <div className="hv_kpi_val" style={{ color: 'var(--tier-obs-accent)' }}>
                            {monitoredVm.networkMode === 'offline'
                              ? '禁止联网'
                              : latestMetricPoint?.netRxBps !== null &&
                                  latestMetricPoint?.netRxBps !== undefined
                                ? `${Math.round(latestMetricPoint.netRxBps / 1024)} KB/s`
                                : '—'}
                          </div>
                          <div className="hv_kpi_sub">
                            {monitoredVm.vsockLatencyMs
                              ? `vsock 延迟 ${monitoredVm.vsockLatencyMs} ms`
                              : '按需采样'}
                          </div>
                        </div>
                      </div>

                      {series ? (
                        <div className="hv_grid_2_eq">
                          <TelemetryChartCard
                            title="CPU 使用率趋势 (%)"
                            series={series}
                            extract={(p) => p.cpuPct}
                            maxHint={100}
                            color="rgb(65, 118, 230)"
                            summaryText={
                              latestMetricPoint?.cpuPct !== null && latestMetricPoint?.cpuPct !== undefined
                                ? `${latestMetricPoint.cpuPct}%`
                                : '未运行'
                            }
                            offLabel="已停机"
                            pausedLabel="已休眠"
                          />
                          <TelemetryChartCard
                            title="Guest 实际活跃内存 (MB)"
                            series={series}
                            extract={(p) => p.memUsedMB}
                            maxHint={monitoredVm.memoryMB}
                            color="rgb(124, 58, 237)"
                            summaryText={
                              latestMetricPoint?.memUsedMB !== null &&
                              latestMetricPoint?.memUsedMB !== undefined
                                ? `${latestMetricPoint.memUsedMB} / ${monitoredVm.memoryMB} MB`
                                : '未运行'
                            }
                            offLabel="已停机"
                            pausedLabel="已休眠"
                          />
                          <TelemetryChartCard
                            title="磁盘吞吐（实线读 / 虚线写 MB/s）"
                            series={series}
                            extract={(p) =>
                              p.diskReadBps === null ? null : Number((p.diskReadBps / 1024 / 1024).toFixed(2))
                            }
                            extractSecondary={(p) =>
                              p.diskWriteBps === null
                                ? null
                                : Number((p.diskWriteBps / 1024 / 1024).toFixed(2))
                            }
                            color="rgb(16, 158, 92)"
                            secondaryColor="rgb(245, 158, 11)"
                            summaryText={
                              latestMetricPoint?.diskReadBps !== null &&
                              latestMetricPoint?.diskReadBps !== undefined
                                ? `读 ${(latestMetricPoint.diskReadBps / 1024 / 1024).toFixed(1)} · 写 ${((latestMetricPoint.diskWriteBps ?? 0) / 1024 / 1024).toFixed(1)}`
                                : '未运行'
                            }
                            offLabel="已停机"
                            pausedLabel="已休眠"
                          />
                          <TelemetryChartCard
                            title="网络吞吐（实线下行 / 虚线上行 KB/s）"
                            series={series}
                            extract={(p) => (p.netRxBps === null ? null : Math.round(p.netRxBps / 1024))}
                            extractSecondary={(p) =>
                              p.netTxBps === null ? null : Math.round(p.netTxBps / 1024)
                            }
                            color="rgb(16, 158, 92)"
                            secondaryColor="var(--hv-muted)"
                            summaryText={
                              monitoredVm.networkMode === 'offline'
                                ? '禁止联网'
                                : latestMetricPoint?.netRxBps !== null &&
                                    latestMetricPoint?.netRxBps !== undefined
                                  ? `↓${Math.round(latestMetricPoint.netRxBps / 1024)} · ↑${Math.round((latestMetricPoint.netTxBps ?? 0) / 1024)} KB/s`
                                  : '未运行'
                            }
                            offLabel="已停机"
                            pausedLabel="已休眠"
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {win3Tab === 'bridge' ? (
                    <div className="hv_stack" style={{ gap: 14 }}>
                      <div className="hv_card hv_stack">
                        <div className="hv_section_title">
                          <span>AF_HYPERV 桥梁通道状态（{monitoredVm.name}）</span>
                          <span
                            className={`hv_badge ${isMonitoredRunning ? 'hv_badge_ok' : 'hv_badge_warn'}`}
                          >
                            {isMonitoredRunning ? '握手正常' : '随实例挂起'}
                          </span>
                        </div>
                        <div className="hv_table_wrap">
                          <table className="hv_table">
                            <thead>
                              <tr>
                                <th>通道端口</th>
                                <th>服务职责</th>
                                <th>连接状态</th>
                                <th>延迟</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(bridgeView?.channels ?? []).map((ch) => (
                                <tr key={ch.port}>
                                  <td className="hv_mono" style={{ fontWeight: 700 }}>
                                    vsock:{ch.port}
                                  </td>
                                  <td>
                                    <div>{ch.name}</div>
                                    <div className="hv_muted" style={{ fontSize: 11 }}>
                                      {ch.detail}
                                    </div>
                                  </td>
                                  <td>
                                    <span
                                      className={`hv_badge ${
                                        ch.connected ? 'hv_badge_ok' : 'hv_badge_subtle'
                                      }`}
                                    >
                                      {ch.stateLabel}
                                    </span>
                                  </td>
                                  <td className="hv_mono">
                                    {ch.latencyMs !== null ? `${ch.latencyMs} ms` : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      <div className="hv_card hv_stack">
                        <div className="hv_section_title">
                          <span>沙箱内 /proc/mounts 工作区挂载对账</span>
                          <span className="hv_badge hv_badge_info">
                            {bridgeView?.mounts.length ?? 0} 个挂载点
                          </span>
                        </div>
                        {(bridgeView?.mounts.length ?? 0) === 0 ? (
                          <div className="hv_muted">
                            当前实例暂无 9P 目录挂载点（Skill 与 MCP 已作为独立物理副本内置于沙箱磁盘{' '}
                            <code>{GATEWAY_GUEST_ROOT}</code>）。
                          </div>
                        ) : (
                          <div className="hv_table_wrap">
                            <table className="hv_table">
                              <thead>
                                <tr>
                                  <th>沙箱内路径</th>
                                  <th>来源类型</th>
                                  <th>访问权限</th>
                                  <th>状态</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(bridgeView?.mounts ?? []).map((m) => (
                                  <tr key={m.guestPath}>
                                    <td className="hv_mono">{m.guestPath}</td>
                                    <td>{m.sourceLabel}</td>
                                    <td>{PERM_META[m.mode].label}</td>
                                    <td>
                                      <span
                                        className={`hv_badge ${
                                          m.healthy ? 'hv_badge_ok' : 'hv_badge_subtle'
                                        }`}
                                      >
                                        {m.healthy ? '读写正常' : '未挂载'}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {win3Tab === 'audit' ? (
                    <div className="hv_stack">
                      <div className="hv_row">
                        <input
                          className="hv_input"
                          style={{ maxWidth: 420 }}
                          placeholder="搜索具体事件、对话名称、调用的 Agent、命中规则名或指令内容…"
                          value={auditSearch}
                          onChange={(e) => setAuditSearch(e.target.value)}
                        />
                        <span className="hv_muted">
                          实例 <strong>{monitoredVm.name}</strong> 共记录 {auditItems.length} 条拦截事件
                        </span>
                      </div>

                      {auditItems.length === 0 ? (
                        <div className="hv_empty_state">
                          <div style={{ fontWeight: 600 }}>暂无拦截审计记录</div>
                          <div className="hv_muted">
                            实例「{monitoredVm.name}」下尚未发生命中网段屏蔽规则或越界外联阻断事件。
                          </div>
                        </div>
                      ) : (
                        <div className="hv_table_wrap">
                          <table className="hv_table">
                            <thead>
                              <tr>
                                <th>时间</th>
                                <th>具体拦截事件</th>
                                <th>所属对话</th>
                                <th>调用的 Agent</th>
                                <th>命中规则</th>
                                <th style={{ textAlign: 'right' }}>原指令详情</th>
                              </tr>
                            </thead>
                            <tbody>
                              {auditItems.map((log) => (
                                <tr key={log.id}>
                                  <td className="hv_mono">{formatClockTime(log.ts)}</td>
                                  <td>
                                    <div style={{ fontWeight: 600, color: 'var(--hv-danger)' }}>
                                      {log.event}
                                    </div>
                                    <div className="hv_mono hv_muted">{log.target}</div>
                                  </td>
                                  <td>
                                    <div style={{ fontWeight: 600 }}>{log.conversationTitle}</div>
                                    <div className="hv_mono hv_muted">{log.workspaceGuestPath}</div>
                                  </td>
                                  <td>
                                    <div>{log.agentLabel}</div>
                                    <div className="hv_muted" style={{ fontSize: 11 }}>
                                      {log.toolName}
                                    </div>
                                  </td>
                                  <td>
                                    <span className="hv_badge hv_badge_danger">{log.ruleName}</span>
                                    <div className="hv_mono hv_muted" style={{ marginTop: 2 }}>
                                      {log.ruleCidr}
                                    </div>
                                  </td>
                                  <td style={{ textAlign: 'right' }}>
                                    <button
                                      type="button"
                                      className="hv_btn hv_btn_xs hv_btn_primary"
                                      onClick={() =>
                                        setConfirmModal({
                                          title: `拦截详情 — ${log.event}`,
                                          hideCancel: true,
                                          confirmText: '关闭',
                                          body: (
                                            <div className="hv_stack">
                                              <div className="hv_subtle_box">
                                                <div className="hv_kv_grid">
                                                  <div className="hv_kv_key">所属实例</div>
                                                  <div>
                                                    <strong>{monitoredVm.name}</strong>
                                                  </div>
                                                  <div className="hv_kv_key">发生时间</div>
                                                  <div className="hv_mono">
                                                    {new Date(log.ts).toLocaleString('zh-CN', {
                                                      hour12: false,
                                                    })}
                                                  </div>
                                                  <div className="hv_kv_key">具体事件</div>
                                                  <div>
                                                    <strong style={{ color: 'var(--hv-danger)' }}>
                                                      {log.event}
                                                    </strong>{' '}
                                                    (<span className="hv_mono">{log.target}</span>)
                                                  </div>
                                                  <div className="hv_kv_key">所属对话</div>
                                                  <div>
                                                    <strong>{log.conversationTitle}</strong> (
                                                    <span className="hv_mono">{log.sessionId}</span>)
                                                  </div>
                                                  <div className="hv_kv_key">工作区路径</div>
                                                  <div className="hv_mono">{log.workspaceGuestPath}</div>
                                                  <div className="hv_kv_key">调用的 Agent</div>
                                                  <div>
                                                    <strong>{log.agentLabel}</strong> ·{' '}
                                                    <span className="hv_muted">{log.agentRole}</span>
                                                  </div>
                                                  <div className="hv_kv_key">命中规则</div>
                                                  <div>
                                                    <span className="hv_badge hv_badge_danger">
                                                      {log.ruleName}
                                                    </span>{' '}
                                                    <span className="hv_mono">{log.ruleCidr}</span>
                                                  </div>
                                                  <div className="hv_kv_key">拦截位置</div>
                                                  <div>{log.layer}</div>
                                                </div>
                                              </div>
                                              <div className="hv_stack" style={{ gap: 6 }}>
                                                <div style={{ fontWeight: 650, fontSize: 12.5 }}>
                                                  被拦截的原始指令本身
                                                </div>
                                                <pre className="hv_cmd_pre">{log.rawCommand}</pre>
                                              </div>
                                              <div className="hv_stack" style={{ gap: 3 }}>
                                                <div
                                                  style={{
                                                    fontWeight: 600,
                                                    fontSize: 11.5,
                                                    color: 'var(--hv-muted)',
                                                  }}
                                                >
                                                  沙箱内进程调用链
                                                </div>
                                                <div className="hv_mono hv_muted">{log.processChain}</div>
                                              </div>
                                            </div>
                                          ),
                                          onConfirm: () => {},
                                        })
                                      }
                                    >
                                      查看指令
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </section>
        </div>

        {/* ================================================================ */}
        {/* Modal 1: Live Master Switch Mode-Switch Progress Modal           */}
        {/* ================================================================ */}
        {transitionModalOpen ? (
          <div
            className="hv_modal_backdrop"
            role="dialog"
            aria-modal="true"
            data-hyperv-master-progress-modal={masterSwitch.phase}
          >
            <div className="hv_modal_box" style={{ maxWidth: 580 }}>
              <div className="hv_modal_head">
                <span>
                  {masterSwitch.phase === 'switching'
                    ? `正在切换至「${masterSwitch.target === 'on' ? '开启沙箱' : '关闭沙箱'}」模式…`
                    : masterSwitch.phase === 'error'
                      ? '沙箱模式切换预检未通过（已安全中止）'
                      : `已正式切入「${state.masterEnabled ? '开启沙箱' : '关闭沙箱'}」状态`}
                </span>
                {masterSwitch.phase !== 'switching' ? (
                  <button
                    type="button"
                    className="hv_btn hv_btn_xs"
                    onClick={() => setTransitionModalOpen(false)}
                  >
                    关闭
                  </button>
                ) : null}
              </div>
              <div className="hv_modal_body">
                <div className="hv_subtle_box hv_row">
                  <span>非归档活跃对话排查进度</span>
                  <span className="hv_mono">
                    已排查 {masterSwitch.nonArchivedChecked} / {masterSwitch.nonArchivedTotal}{' '}
                    个（自动跳过已归档 {masterSwitch.archivedSkipped} 个）
                  </span>
                </div>

                <div className="hv_stack">
                  {masterSwitch.steps.map((step) => {
                    const rowCls =
                      step.status === 'done'
                        ? 'hv_step_row hv_step_row_done'
                        : step.status === 'running'
                          ? 'hv_step_row hv_step_row_running'
                          : step.status === 'error'
                            ? 'hv_step_row hv_step_row_error'
                            : 'hv_step_row'
                    const icon =
                      step.status === 'done'
                        ? '✓'
                        : step.status === 'running'
                          ? '⟳'
                          : step.status === 'error'
                            ? '✕'
                            : '○'
                    return (
                      <div key={step.id} className={rowCls} data-hyperv-transition-step={step.status}>
                        <div className="hv_row">
                          <div className="hv_inline">
                            <strong className={step.status === 'running' ? 'hv_spin' : ''}>{icon}</strong>
                            <strong>
                              {step.status === 'done' && !step.label.includes('已完成')
                                ? `目前：${step.label}已完成`
                                : `目前：${step.label}`}
                            </strong>
                          </div>
                          {step.status !== 'done' ? (
                            <span className="hv_muted">
                              {step.status === 'running'
                                ? '执行中…'
                                : step.status === 'error'
                                  ? '已阻断'
                                  : '等待中'}
                            </span>
                          ) : null}
                        </div>
                        {step.detail ? <div className="hv_muted">{step.detail}</div> : null}
                      </div>
                    )
                  })}
                </div>

                {masterSwitch.phase === 'error' && masterSwitch.errorDetail ? (
                  <div className="hv_banner hv_banner_danger">
                    <div>
                      <strong>切换已中止（未变更当前运行状态）：</strong>
                      <br />
                      {masterSwitch.errorDetail}
                    </div>
                  </div>
                ) : null}
              </div>
              <div className="hv_modal_foot">
                {masterSwitch.phase === 'error' ? (
                  <>
                    <button type="button" className="hv_btn" onClick={() => setTransitionModalOpen(false)}>
                      稍后在面板重试
                    </button>
                    <button
                      type="button"
                      data-hyperv-modal-retry-btn=""
                      className="hv_btn hv_btn_warn"
                      onClick={() => void executeMasterRetry()}
                    >
                      立即重试
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    data-hyperv-transition-done-btn=""
                    className="hv_btn hv_btn_primary"
                    disabled={masterSwitch.phase === 'switching'}
                    onClick={() => setTransitionModalOpen(false)}
                  >
                    {masterSwitch.phase === 'switching' ? '正在逐一排查切换中…' : '完成'}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : null}

        {/* ================================================================ */}
        {/* Modal 2: Selective Host Skill/MCP Copy Modal (`+ 从宿主补复制`)  */}
        {/* ================================================================ */}
        {seedHostModalOpen && managedVm ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true" data-hyperv-seed-host-modal="">
            <div className="hv_modal_box" style={{ maxWidth: 620 }}>
              <div className="hv_modal_head">
                <span>从宿主机复制独立 Skill / MCP 副本到「{managedVm.name}」</span>
                <button
                  type="button"
                  className="hv_btn hv_btn_xs"
                  onClick={() => setSeedHostModalOpen(false)}
                >
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                <div className="hv_banner hv_banner_info">
                  <div>
                    选中的项目将以<strong>完整物理副本</strong>形式写入沙箱内部{' '}
                    <code className="hv_code">{GATEWAY_GUEST_ROOT}</code>
                    ；复制完成后与宿主机彻底独立，后续宿主机删改不会影响沙箱内的副本。
                  </div>
                </div>

                <div className="hv_stack">
                  <div className="hv_section_title">
                    <span>宿主机当前可用 Skill</span>
                    <div className="hv_inline">
                      <button
                        type="button"
                        className="hv_btn hv_btn_xs"
                        onClick={() =>
                          setSeedSelectedSkills(
                            state.skills
                              .filter((s) => !HOST_ONLY_INTERNAL_SKILLS.has(s.name))
                              .map((s) => s.name),
                          )
                        }
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        className="hv_btn hv_btn_xs"
                        onClick={() => setSeedSelectedSkills([])}
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="hv_stack" style={{ maxHeight: 210, overflowY: 'auto' }}>
                    {state.skills
                      .filter((s) => !HOST_ONLY_INTERNAL_SKILLS.has(s.name))
                      .map((sk) => {
                        const alreadyInVm = managedVm.gateway.skills.some((vs) => vs.name === sk.name)
                        const checked = seedSelectedSkills.includes(sk.name)
                        return (
                          <label
                            key={sk.name}
                            className="hv_infra_row"
                            style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSeedSelectedSkills((prev) =>
                                  prev.includes(sk.name)
                                    ? prev.filter((x) => x !== sk.name)
                                    : [...prev, sk.name],
                                )
                              }
                            />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="hv_inline">
                                <strong>{sk.name}</strong>
                                {alreadyInVm ? (
                                  <span className="hv_badge hv_badge_subtle">
                                    已在实例中（勾选将刷新副本）
                                  </span>
                                ) : (
                                  <span className="hv_badge hv_badge_violet">新增副本</span>
                                )}
                              </div>
                              <div className="hv_muted">{sk.description}</div>
                            </div>
                          </label>
                        )
                      })}
                  </div>
                </div>

                <div className="hv_stack">
                  <div className="hv_section_title">
                    <span>宿主机当前可用 MCP 服务</span>
                  </div>
                  {state.mcps.length === 0 ? (
                    <div className="hv_muted">宿主机当前未配置外部 MCP 服务。</div>
                  ) : (
                    <div className="hv_stack" style={{ maxHeight: 160, overflowY: 'auto' }}>
                      {state.mcps.map((m) => {
                        const alreadyInVm = managedVm.gateway.mcps.some((vmM) => vmM.name === m.name)
                        const checked = seedSelectedMcps.includes(m.name)
                        return (
                          <label
                            key={m.name}
                            className="hv_infra_row"
                            style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSeedSelectedMcps((prev) =>
                                  prev.includes(m.name)
                                    ? prev.filter((x) => x !== m.name)
                                    : [...prev, m.name],
                                )
                              }
                            />
                            <div className="hv_inline">
                              <strong>{m.name}</strong>
                              <span className="hv_badge hv_badge_blue">
                                {m.transport.toUpperCase()} · {m.toolCount} 个工具
                              </span>
                              {alreadyInVm ? (
                                <span className="hv_badge hv_badge_subtle">已在实例中</span>
                              ) : (
                                <span className="hv_badge hv_badge_violet">新增副本</span>
                              )}
                            </div>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
              <div className="hv_modal_foot">
                <button type="button" className="hv_btn" onClick={() => setSeedHostModalOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  data-hyperv-seed-host-confirm=""
                  className="hv_btn hv_btn_violet"
                  disabled={seedSelectedSkills.length === 0 && seedSelectedMcps.length === 0}
                  onClick={() => {
                    setSeedHostModalOpen(false)
                    void runAction('复制独立能力副本入沙箱', () =>
                      apiPost('/gateway/seed-from-host', {
                        vmId: managedVm.id,
                        skills: seedSelectedSkills,
                        mcps: seedSelectedMcps,
                      }),
                    )
                  }}
                >
                  确认复制独立副本 ({seedSelectedSkills.length + seedSelectedMcps.length} 项)
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* ================================================================ */}
        {/* Modal 3: Capability Prefix Groups & Router Templates Editor      */}
        {/* ================================================================ */}
        {routerConfigOpen && managedVm ? (
          <div
            className="hv_modal_backdrop"
            role="dialog"
            aria-modal="true"
            data-hyperv-router-config-modal=""
          >
            <div className="hv_modal_box" style={{ maxWidth: 650 }}>
              <div className="hv_modal_head">
                <span>智能能力网关 — 分组规则与路由模板管理（{managedVm.name}）</span>
                <button type="button" className="hv_btn hv_btn_xs" onClick={() => setRouterConfigOpen(false)}>
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                <div className="hv_stack">
                  <div className="hv_section_title">
                    <span>能力前缀分组规则（供模板及 Agent sandbox_router 按组挂载）</span>
                    <span className="hv_badge hv_badge_violet">{managedVm.gateway.groups.length} 个分组</span>
                  </div>
                  <div className="hv_stack">
                    {managedVm.gateway.groups.map((grp) => (
                      <div key={grp.id} className="hv_infra_row">
                        <div>
                          <div className="hv_inline">
                            <strong>{grp.name}</strong>
                            <span className="hv_code">{grp.id}</span>
                            {grp.prefixes.map((p) => (
                              <span key={p} className="hv_badge hv_badge_blue">
                                前缀: {p}
                              </span>
                            ))}
                          </div>
                          <div className="hv_muted">{grp.description}</div>
                        </div>
                        {grp.builtin ? (
                          <span className="hv_badge hv_badge_subtle">系统内置</span>
                        ) : (
                          <button
                            type="button"
                            className="hv_btn hv_btn_xs hv_btn_danger"
                            onClick={() =>
                              void runAction('删除能力分组', () =>
                                apiPost('/gateway/groups/delete', {
                                  vmId: managedVm.id,
                                  groupId: grp.id,
                                }),
                              )
                            }
                          >
                            删除
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="hv_input_row">
                    <input
                      className="hv_input"
                      placeholder="新分组名称，如 OpenCLI 工具链"
                      value={newGrpName}
                      onChange={(e) => setNewGrpName(e.target.value)}
                    />
                    <input
                      className="hv_input hv_mono"
                      placeholder="匹配前缀（逗号分隔，如 opencli-,skill:smart-）"
                      value={newGrpPrefixes}
                      onChange={(e) => setNewGrpPrefixes(e.target.value)}
                    />
                    <button
                      type="button"
                      className="hv_btn hv_btn_sm hv_btn_violet"
                      disabled={!newGrpName.trim() || !newGrpPrefixes.trim()}
                      onClick={() =>
                        void runAction('添加能力分组', async () => {
                          await apiPost('/gateway/groups/upsert', {
                            vmId: managedVm.id,
                            name: newGrpName,
                            description: newGrpDesc || undefined,
                            prefixes: newGrpPrefixes
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                          setNewGrpName('')
                          setNewGrpPrefixes('')
                          setNewGrpDesc('')
                        })
                      }
                    >
                      + 添加分组
                    </button>
                  </div>
                </div>

                <div
                  className="hv_stack"
                  style={{ marginTop: 8, paddingTop: 10, borderTop: '1px solid var(--hv-border)' }}
                >
                  <div className="hv_section_title">
                    <span>会话路由模板（支持对话输入框胶囊一键切换）</span>
                    <span className="hv_badge hv_badge_violet">
                      {managedVm.gateway.templates.length} 个模板
                    </span>
                  </div>
                  <div className="hv_stack">
                    {managedVm.gateway.templates.map((tpl) => (
                      <div key={tpl.id} className="hv_infra_row">
                        <div>
                          <div className="hv_inline">
                            <strong>{tpl.name}</strong>
                            <span className="hv_code">{tpl.id}</span>
                            {managedVm.gateway.defaultTemplateId === tpl.id ? (
                              <span className="hv_badge hv_badge_ok">新对话默认</span>
                            ) : null}
                          </div>
                          <div className="hv_muted">{tpl.description}</div>
                        </div>
                        {tpl.builtin ? (
                          <span className="hv_badge hv_badge_subtle">系统内置</span>
                        ) : (
                          <button
                            type="button"
                            className="hv_btn hv_btn_xs hv_btn_danger"
                            onClick={() =>
                              void runAction('删除路由模板', () =>
                                apiPost('/gateway/templates/delete', {
                                  vmId: managedVm.id,
                                  templateId: tpl.id,
                                }),
                              )
                            }
                          >
                            删除
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="hv_subtle_box hv_stack">
                    <strong style={{ fontSize: 12 }}>新建自定义按需路由模板</strong>
                    <div className="hv_input_row">
                      <input
                        className="hv_input"
                        placeholder="模板名称，如 科研写作精简模板"
                        value={newTplName}
                        onChange={(e) => setNewTplName(e.target.value)}
                      />
                      <input
                        className="hv_input"
                        placeholder="模板用途说明（可选）"
                        value={newTplDesc}
                        onChange={(e) => setNewTplDesc(e.target.value)}
                      />
                    </div>
                    <div className="hv_inline">
                      <span className="hv_muted">默认包含分组：</span>
                      {managedVm.gateway.groups.map((g) => {
                        const sel = newTplGroups.includes(g.id)
                        return (
                          <button
                            key={g.id}
                            type="button"
                            className={`hv_preset_pill ${sel ? 'hv_preset_pill_active' : ''}`}
                            onClick={() =>
                              setNewTplGroups((prev) =>
                                prev.includes(g.id) ? prev.filter((x) => x !== g.id) : [...prev, g.id],
                              )
                            }
                          >
                            {sel ? '✓ ' : '+ '}
                            {g.name}
                          </button>
                        )
                      })}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="hv_btn hv_btn_sm hv_btn_violet"
                        disabled={!newTplName.trim()}
                        onClick={() =>
                          void runAction('新建路由模板', async () => {
                            await apiPost('/gateway/templates/upsert', {
                              vmId: managedVm.id,
                              name: newTplName,
                              description: newTplDesc || undefined,
                              mode: 'selected',
                              groups: newTplGroups,
                            })
                            setNewTplName('')
                            setNewTplDesc('')
                            setNewTplGroups([])
                          })
                        }
                      >
                        + 保存新模板
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              <div className="hv_modal_foot">
                <button
                  type="button"
                  className="hv_btn hv_btn_primary"
                  onClick={() => setRouterConfigOpen(false)}
                >
                  完成
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* ================================================================ */}
        {/* Shared Confirmation, Create VM, Import Template, Mount, Log & Dir */}
        {/* ================================================================ */}
        {confirmModal ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true">
            <div className="hv_modal_box">
              <div className="hv_modal_head">
                <span>{confirmModal.title}</span>
                <button
                  type="button"
                  aria-label="关闭弹窗"
                  className="hv_btn hv_btn_xs"
                  onClick={() => setConfirmModal(null)}
                >
                  ✕
                </button>
              </div>
              <div className="hv_modal_body">{confirmModal.body}</div>
              <div className="hv_modal_foot">
                {!confirmModal.hideCancel ? (
                  <button type="button" className="hv_btn" onClick={() => setConfirmModal(null)}>
                    取消
                  </button>
                ) : null}
                <button
                  type="button"
                  data-hyperv-confirm-ok=""
                  className={`hv_btn ${confirmModal.confirmClass || 'hv_btn_primary'}`}
                  onClick={async () => {
                    const cb = confirmModal.onConfirm
                    setConfirmModal(null)
                    if (cb) await cb()
                  }}
                >
                  {confirmModal.confirmText || '确认'}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {createVmOpen ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true">
            <div className="hv_modal_box">
              <div className="hv_modal_head">
                <span>添加沙箱实例</span>
                <button type="button" className="hv_btn hv_btn_xs" onClick={() => setCreateVmOpen(false)}>
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                <div className="hv_banner hv_banner_warn">
                  <div>
                    <strong>参数锁定提示：</strong>
                    实例添加后，名称、模板、CPU/内存/磁盘规格及联网状态均<strong>不可变更</strong>
                    。新实例默认自动复制一份独立 Skill 与 MCP 副本（与宿主机后续增删彻底解耦）。
                  </div>
                </div>
                <div className="hv_field">
                  <label>实例名称</label>
                  <input
                    className="hv_input"
                    value={newVmName}
                    onChange={(e) => setNewVmName(e.target.value)}
                  />
                </div>
                <div className="hv_field">
                  <label>选择虚拟机模板</label>
                  <select
                    className="hv_select"
                    value={newVmTplId}
                    onChange={(e) => setNewVmTplId(e.target.value)}
                  >
                    {state.templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.sizeGB} GB)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="hv_field_grid">
                  <div className="hv_field">
                    <label>CPU 核数（自定义）</label>
                    <div className="hv_unit_input_wrap">
                      <input
                        type="number"
                        min={1}
                        max={maxHostCores}
                        step={1}
                        data-hyperv-create-cpu=""
                        className="hv_input hv_mono"
                        value={newVmCpuStr}
                        onChange={(e) => setNewVmCpuStr(e.target.value)}
                      />
                      <span className="hv_unit_suffix">核</span>
                    </div>
                    <div className="hv_preset_pills">
                      {[2, 4, 8, 16]
                        .filter((n) => n <= maxHostCores)
                        .map((n) => (
                          <button
                            key={n}
                            type="button"
                            className={`hv_preset_pill ${Number(newVmCpuStr) === n ? 'hv_preset_pill_active' : ''}`}
                            onClick={() => setNewVmCpuStr(String(n))}
                          >
                            {n}核
                          </button>
                        ))}
                    </div>
                    <span className="hv_muted" style={{ fontSize: 11 }}>
                      范围 1 ~ {maxHostCores} 核
                    </span>
                  </div>

                  <div className="hv_field">
                    <label>内存容量（自定义）</label>
                    <div className="hv_unit_input_wrap">
                      <input
                        type="number"
                        min={0.5}
                        max={maxHostMemGB}
                        step={0.5}
                        data-hyperv-create-mem=""
                        className="hv_input hv_mono"
                        value={newVmMemGBStr}
                        onChange={(e) => setNewVmMemGBStr(e.target.value)}
                      />
                      <span className="hv_unit_suffix">GB</span>
                    </div>
                    <div className="hv_preset_pills">
                      {[2, 4, 8, 16]
                        .filter((n) => n <= maxHostMemGB)
                        .map((n) => (
                          <button
                            key={n}
                            type="button"
                            className={`hv_preset_pill ${Number(newVmMemGBStr) === n ? 'hv_preset_pill_active' : ''}`}
                            onClick={() => setNewVmMemGBStr(String(n))}
                          >
                            {n}G
                          </button>
                        ))}
                    </div>
                    <span className="hv_muted" style={{ fontSize: 11 }}>
                      范围 0.5 ~ {maxHostMemGB} GB
                    </span>
                  </div>

                  <div className="hv_field">
                    <label>磁盘上限（自定义）</label>
                    <div className="hv_unit_input_wrap">
                      <input
                        type="number"
                        min={minCreateDiskGB}
                        max={4096}
                        step={1}
                        data-hyperv-create-disk=""
                        className="hv_input hv_mono"
                        value={newVmDiskGBStr}
                        onChange={(e) => setNewVmDiskGBStr(e.target.value)}
                      />
                      <span className="hv_unit_suffix">GB</span>
                    </div>
                    <div className="hv_preset_pills">
                      {[32, 48, 64, 128]
                        .filter((n) => n >= minCreateDiskGB)
                        .map((n) => (
                          <button
                            key={n}
                            type="button"
                            className={`hv_preset_pill ${Number(newVmDiskGBStr) === n ? 'hv_preset_pill_active' : ''}`}
                            onClick={() => setNewVmDiskGBStr(String(n))}
                          >
                            {n}G
                          </button>
                        ))}
                    </div>
                    <span className="hv_muted" style={{ fontSize: 11 }}>
                      范围 {minCreateDiskGB} ~ 4096 GB
                    </span>
                  </div>
                </div>
                <div className="hv_field">
                  <label>联网状态（添加后不可变更）</label>
                  <select
                    className="hv_select"
                    value={newVmNet}
                    onChange={(e) => setNewVmNet(e.target.value as VmNetworkMode)}
                  >
                    <option value="online">允许联网（受总控网段屏蔽规则保护）</option>
                    <option value="offline">禁止联网（完全离线隔离）</option>
                  </select>
                </div>
                <label
                  className="hv_subtle_box"
                  style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={newVmAutoSeed}
                    onChange={(e) => setNewVmAutoSeed(e.target.checked)}
                  />
                  <div>
                    <strong style={{ fontSize: 12.5 }}>
                      创建时自动复制宿主 Skill 与 MCP 独立副本到沙箱（推荐）
                    </strong>
                    <div className="hv_muted">
                      完整复制一份存入 VM
                      独立能力库，不做本地目录回连映射，确保宿主机后续删除或修改不影响本实例
                    </div>
                  </div>
                </label>
              </div>
              <div className="hv_modal_foot">
                <button type="button" className="hv_btn" onClick={() => setCreateVmOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  data-hyperv-create-submit=""
                  className="hv_btn hv_btn_violet"
                  onClick={() => {
                    const cpuVal = Math.floor(Number(newVmCpuStr))
                    const memGBVal = Number(newVmMemGBStr)
                    const diskGBVal = Math.round(Number(newVmDiskGBStr))
                    if (!Number.isFinite(cpuVal) || cpuVal < 1 || cpuVal > maxHostCores) {
                      setErrorMsg(`请输入有效的 CPU 核数（1 ~ ${maxHostCores} 核）`)
                      return
                    }
                    if (!Number.isFinite(memGBVal) || memGBVal < 0.5 || memGBVal > maxHostMemGB) {
                      setErrorMsg(`请输入有效的内存容量（0.5 ~ ${maxHostMemGB} GB）`)
                      return
                    }
                    if (!Number.isFinite(diskGBVal) || diskGBVal < minCreateDiskGB || diskGBVal > 4096) {
                      setErrorMsg(`请输入有效的磁盘上限（${minCreateDiskGB} ~ 4096 GB）`)
                      return
                    }
                    setCreateVmOpen(false)
                    void runAction('添加实例', async () => {
                      const created = await apiPost<VmInstance>('/vms', {
                        name: newVmName,
                        templateId: newVmTplId,
                        cpuCount: cpuVal,
                        memoryMB: Math.round(memGBVal * 1024),
                        diskGB: diskGBVal,
                        networkMode: newVmNet,
                        autoSeedHostCapabilities: newVmAutoSeed,
                      })
                      if (created?.id) setManageVmId(created.id)
                    })
                  }}
                >
                  确认添加（未初始化）
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {importTplOpen ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true">
            <div className="hv_modal_box">
              <div className="hv_modal_head">
                <span>导入虚拟机模板</span>
                <button type="button" className="hv_btn hv_btn_xs" onClick={() => setImportTplOpen(false)}>
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                <div className="hv_field">
                  <label>导入方式</label>
                  <select
                    className="hv_select"
                    value={impMode}
                    onChange={(e) => setImpMode(e.target.value as 'local' | 'official')}
                  >
                    <option value="local">导入本地模板包（.tar.zst / .zip / .vhdx / .dshvm）</option>
                    <option value="official">构建官方 Ubuntu 24.04 LTS 基础模板</option>
                  </select>
                </div>
                <div className="hv_field">
                  <label>模板名称</label>
                  <input className="hv_input" value={impName} onChange={(e) => setImpName(e.target.value)} />
                </div>
                {impMode === 'local' ? (
                  <div className="hv_field">
                    <label>环境说明</label>
                    <input
                      className="hv_input"
                      value={impOsLabel}
                      onChange={(e) => setImpOsLabel(e.target.value)}
                    />
                  </div>
                ) : null}
              </div>
              <div className="hv_modal_foot">
                <button type="button" className="hv_btn" onClick={() => setImportTplOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="hv_btn hv_btn_primary"
                  onClick={() => {
                    setImportTplOpen(false)
                    void runAction('导入模板', () =>
                      impMode === 'official'
                        ? apiPost('/templates/build', { name: impName })
                        : apiPost('/templates/import', {
                            archiveName: impName,
                            osLabel: impOsLabel,
                          }),
                    )
                  }}
                >
                  确认导入
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {mountModal && managedVm ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true">
            <div className="hv_modal_box">
              <div className="hv_modal_head">
                <span>{mountModal.mode === 'edit' ? '编辑基础目录映射' : '添加基础目录映射'}</span>
                <button type="button" className="hv_btn hv_btn_xs" onClick={() => setMountModal(null)}>
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                {managedVm.initState === 'initialized' ? (
                  <div className="hv_banner hv_banner_warn">
                    <div>
                      {mountModal.mode === 'edit'
                        ? '实例已完成初始化：为防止运行中进程的文件句柄与路径失效，宿主机目录与沙箱内名称已锁定不可修改，仅支持调整访问权限（确认后热重载生效）。'
                        : '实例已完成初始化：新增目录确认后将通过 9P 通道热挂载至沙箱内，不影响正在运行的对话。'}
                    </div>
                  </div>
                ) : null}
                <div className="hv_field">
                  <label>宿主机目录路径</label>
                  <div className="hv_row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                    <input
                      className="hv_input hv_mono"
                      disabled={mountModal.mode === 'edit' && managedVm.initState === 'initialized'}
                      value={mountModal.hostPath}
                      onChange={(e) => setMountModal({ ...mountModal, hostPath: e.target.value })}
                    />
                    <button
                      type="button"
                      className="hv_btn hv_btn_sm"
                      disabled={mountModal.mode === 'edit' && managedVm.initState === 'initialized'}
                      onClick={() => void openDirectoryBrowser('mount', mountModal.hostPath)}
                    >
                      浏览
                    </button>
                  </div>
                </div>
                <div className="hv_field">
                  <label>沙箱内挂载目录名（挂载至 /workspace/&lt;名称&gt;）</label>
                  <input
                    className="hv_input hv_mono"
                    disabled={mountModal.mode === 'edit' && managedVm.initState === 'initialized'}
                    value={mountModal.alias}
                    onChange={(e) => setMountModal({ ...mountModal, alias: e.target.value })}
                  />
                </div>
                <div className="hv_field">
                  <label>访问权限</label>
                  <select
                    className="hv_select"
                    value={mountModal.perm}
                    onChange={(e) =>
                      setMountModal({
                        ...mountModal,
                        perm: e.target.value as MountPermissionMode,
                      })
                    }
                  >
                    <option value="ro">只读 — 仅允许读取，禁止新建、修改或删除</option>
                    <option value="rc">仅允许新增文件 — 允许读取和新建文件，宿主机原有文件禁止改删</option>
                    <option value="rw">完全读写 — 允许自由读取、新建、修改和删除</option>
                  </select>
                </div>
              </div>
              <div className="hv_modal_foot">
                <button type="button" className="hv_btn" onClick={() => setMountModal(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="hv_btn hv_btn_violet"
                  onClick={() => {
                    const cur = mountModal
                    setMountModal(null)
                    if (cur.mode === 'add') {
                      void runAction('添加基础目录映射', () =>
                        apiPost('/mounts/add', {
                          vmId: managedVm.id,
                          hostPath: cur.hostPath,
                          alias: cur.alias,
                          mode: cur.perm,
                        }),
                      )
                    } else if (cur.mountId) {
                      void runAction('更新基础目录映射', () =>
                        apiPost('/mounts/update', {
                          vmId: managedVm.id,
                          mountId: cur.mountId,
                          hostPath: cur.hostPath,
                          alias: cur.alias,
                          mode: cur.perm,
                        }),
                      )
                    }
                  }}
                >
                  {mountModal.mode === 'edit'
                    ? managedVm.initState === 'initialized'
                      ? '确认修改权限'
                      : '保存修改'
                    : managedVm.initState === 'initialized'
                      ? '确认添加并挂载'
                      : '添加映射'}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {runtimeLogsOpen ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true" data-hyperv-runtime-log-modal="">
            <div className="hv_modal_box" style={{ maxWidth: 640 }}>
              <div className="hv_modal_head">
                <span>Runtime 初始化执行日志</span>
                <button type="button" className="hv_btn hv_btn_xs" onClick={() => setRuntimeLogsOpen(false)}>
                  关闭
                </button>
              </div>
              <div className="hv_modal_body">
                {runtimeStatus.logs.length === 0 ? (
                  <div className="hv_empty_state">
                    <div style={{ fontWeight: 600 }}>暂无执行日志</div>
                    <div className="hv_muted">
                      点击「Runtime 状态」卡片上的「初始化」按钮后，此处将展示完整的步骤日志。
                    </div>
                  </div>
                ) : (
                  <div className="hv_log_list">
                    {runtimeStatus.logs.map((entry) => (
                      <div key={entry.id} className="hv_log_item">
                        <div className="hv_row">
                          <div className="hv_inline">
                            <span
                              className={`hv_badge ${
                                entry.status === 'ok'
                                  ? 'hv_badge_ok'
                                  : entry.status === 'error'
                                    ? 'hv_badge_danger'
                                    : 'hv_badge_info'
                              }`}
                            >
                              {entry.status === 'ok' ? '成功' : entry.status === 'error' ? '失败' : '信息'}
                            </span>
                            <strong>{entry.step}</strong>
                          </div>
                          <span className="hv_mono hv_muted">
                            {formatClockTime(entry.ts)}
                            {typeof entry.durationMs === 'number' ? ` · ${entry.durationMs}ms` : ''}
                          </span>
                        </div>
                        <div className="hv_mono hv_muted" style={{ marginTop: 4 }}>
                          {entry.detail}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="hv_modal_foot">
                <button
                  type="button"
                  className="hv_btn hv_btn_primary"
                  onClick={() => setRuntimeLogsOpen(false)}
                >
                  关闭
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {browseModal ? (
          <div className="hv_modal_backdrop" role="dialog" aria-modal="true" data-hyperv-dir-browser="">
            <div className="hv_modal_box" style={{ maxWidth: 600 }}>
              <div className="hv_modal_head">
                <span>
                  {browseModal.target === 'storage' ? '浏览选择虚拟机存储目录' : '浏览选择宿主机映射目录'}
                </span>
                <div className="hv_inline">
                  {browseModal.nativeAvailable ? (
                    <button
                      type="button"
                      className="hv_btn hv_btn_xs"
                      onClick={async () => {
                        try {
                          const res = await apiPost<{
                            mode: string
                            cancelled: boolean
                            path: string | null
                          }>('/fs/pick-directory', {})
                          if (res?.path) {
                            const target = browseModal.target
                            setBrowseModal(null)
                            if (target === 'storage') {
                              setStorageInput(res.path)
                            } else {
                              setMountModal((prev) => (prev ? { ...prev, hostPath: res.path! } : null))
                            }
                          }
                        } catch (err) {
                          setBrowseModal((prev) =>
                            prev
                              ? { ...prev, error: err instanceof Error ? err.message : String(err) }
                              : null,
                          )
                        }
                      }}
                    >
                      使用系统窗口选择
                    </button>
                  ) : null}
                  <button type="button" className="hv_btn hv_btn_xs" onClick={() => setBrowseModal(null)}>
                    关闭
                  </button>
                </div>
              </div>
              <div className="hv_modal_body">
                <div className="hv_row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                  <button
                    type="button"
                    className="hv_btn hv_btn_sm"
                    disabled={browseModal.loading || browseModal.parentPath === null}
                    onClick={() => {
                      if (browseModal.parentPath !== null) {
                        void navigateDirectoryBrowser(browseModal.parentPath)
                      }
                    }}
                  >
                    ↑ 上级
                  </button>
                  <input
                    className="hv_input hv_mono"
                    placeholder="选择盘符或输入目标目录路径…"
                    value={browseModal.currentPath}
                    onChange={(e) =>
                      setBrowseModal((prev) => (prev ? { ...prev, currentPath: e.target.value } : null))
                    }
                  />
                  <button
                    type="button"
                    className="hv_btn hv_btn_sm"
                    disabled={browseModal.loading}
                    onClick={() => void navigateDirectoryBrowser(browseModal.currentPath)}
                  >
                    跳转
                  </button>
                </div>

                {browseModal.error ? (
                  <div className="hv_banner hv_banner_danger">{browseModal.error}</div>
                ) : null}

                <div className="hv_dir_list">
                  {browseModal.loading ? (
                    <div className="hv_muted" style={{ padding: 16, textAlign: 'center' }}>
                      正在读取目录…
                    </div>
                  ) : browseModal.entries.length === 0 ? (
                    <div className="hv_muted" style={{ padding: 16, textAlign: 'center' }}>
                      当前目录下暂无子文件夹，可直接点击下方「选择当前目录」或新建子文件夹。
                    </div>
                  ) : (
                    browseModal.entries.map((ent) => (
                      <button
                        key={ent.path}
                        type="button"
                        className="hv_dir_row"
                        onClick={() => void navigateDirectoryBrowser(ent.path)}
                      >
                        <span className="hv_inline">
                          <span>📁</span>
                          <strong>{ent.name}</strong>
                        </span>
                        <span className="hv_mono hv_muted">{ent.path}</span>
                      </button>
                    ))
                  )}
                </div>

                {browseModal.currentPath ? (
                  <div className="hv_row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                    <input
                      className="hv_input"
                      placeholder="在当前位置新建文件夹名称…"
                      value={browseModal.mkdirName}
                      onChange={(e) =>
                        setBrowseModal((prev) => (prev ? { ...prev, mkdirName: e.target.value } : null))
                      }
                    />
                    <button
                      type="button"
                      className="hv_btn hv_btn_sm"
                      disabled={browseModal.loading || !browseModal.mkdirName.trim()}
                      onClick={() =>
                        void navigateDirectoryBrowser(browseModal.currentPath, browseModal.mkdirName)
                      }
                    >
                      + 新建文件夹
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="hv_modal_foot">
                <button type="button" className="hv_btn" onClick={() => setBrowseModal(null)}>
                  取消
                </button>
                <button
                  type="button"
                  data-hyperv-dir-select-confirm=""
                  className="hv_btn hv_btn_primary"
                  disabled={!browseModal.currentPath.trim()}
                  onClick={() => {
                    const chosen = browseModal.currentPath.trim()
                    const target = browseModal.target
                    setBrowseModal(null)
                    if (target === 'storage') {
                      setStorageInput(chosen)
                    } else {
                      setMountModal((prev) => (prev ? { ...prev, hostPath: chosen } : null))
                    }
                  }}
                >
                  选择当前目录
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {popover ? (
          <div className="hv_popover" style={{ left: popover.x, top: popover.y }}>
            <div className="hv_pop_title">
              <span>{popover.title}</span>
              <span className="hv_badge hv_badge_violet">{popover.countLabel}</span>
            </div>
            {popover.items.map((it, idx) => (
              <div key={idx} className="hv_pop_item">
                <div style={{ fontWeight: 600 }}>{it.title}</div>
                {it.sub ? <div className="hv_muted">{it.sub}</div> : null}
              </div>
            ))}
            {popover.footnote ? (
              <div
                className="hv_muted"
                style={{
                  marginTop: 6,
                  paddingTop: 6,
                  borderTop: '1px dashed var(--hv-border)',
                }}
              >
                {popover.footnote}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
