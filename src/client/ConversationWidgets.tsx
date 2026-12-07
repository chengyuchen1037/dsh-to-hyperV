import * as React from 'react'
import { createPortal } from 'react-dom'
import type { HypervStateSnapshot, SessionHypervView } from '../shared/types.ts'
import { apiPost, clientHub } from './api.ts'

interface SessionSlotProps {
  sessionId?: string
  agentId?: string
  session?: { id?: string }
  t?: (key: string, params?: Record<string, unknown>) => string
  remoteExecute?: (sessionId: string, command: string) => Promise<unknown>
}

function resolveSessionKey(props?: SessionSlotProps): string {
  const explicit = props?.sessionId || props?.session?.id || props?.agentId
  if (explicit && explicit.trim()) return explicit.trim()
  if (typeof location !== 'undefined') {
    try {
      const sp = new URLSearchParams(location.search)
      const qSid = sp.get('session') || sp.get('sessionId')
      if (qSid && qSid.trim()) return qSid.trim()
    } catch {
      // Ignore URL parse error
    }
    const m =
      location.pathname.match(/(?:sessions?|chat|s)\/([^/?#]+)/) ||
      location.hash.match(/(?:sessions?|chat|s)\/([^/?#]+)/)
    if (m?.[1]) return m[1]
  }
  return '__active__'
}

function useSessionView(props?: SessionSlotProps): {
  resolvedId: string
  state: HypervStateSnapshot | null
  view: SessionHypervView | null
  reloadSession: () => void
} {
  const resolvedId = resolveSessionKey(props)
  const [state, setState] = React.useState<HypervStateSnapshot | null>(() => clientHub.getCached())
  const [view, setView] = React.useState<SessionHypervView | null>(null)

  React.useEffect(() => clientHub.subscribeState(setState), [])

  const reloadSession = React.useCallback(() => {
    clientHub
      .fetchSession(resolvedId)
      .then((v) => setView(v))
      .catch(() => {})
  }, [resolvedId])

  React.useEffect(() => {
    let alive = true
    clientHub
      .fetchSession(resolvedId)
      .then((v) => {
        if (alive) setView(v)
      })
      .catch(() => {})
    const off = clientHub.subscribeSession((ev) => {
      if ((ev.sessionId === resolvedId || ev.sessionId === '__active__') && alive) {
        setView(ev.view)
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [resolvedId, state?.masterEnabled, state?.defaultVmId])

  return { resolvedId, state, view, reloadSession }
}

export function HeroVmSelector(props: SessionSlotProps): React.ReactElement | null {
  const { resolvedId, state, view } = useSessionView(props)
  const t = typeof props.t === 'function' ? props.t : (k: string) => k

  if (!state) return null
  if (!state.masterEnabled) {
    if (view?.bound && view.vmName) {
      return (
        <span
          className="hv_inline"
          data-hyperv-hero="master-off-locked"
          title="该对话已绑定沙箱实例，当前沙箱总开关已关闭，禁止回退宿主机运行；请重新开启总开关或新建本地对话。"
        >
          <span
            className="hv_hero_chip"
            style={{ borderColor: 'rgba(220,38,38,0.42)', color: 'rgb(220,38,38)' }}
          >
            ⚠ 沙箱总开关已关闭（禁止回退宿主）
          </span>
        </span>
      )
    }
    return null
  }
  const readyVms = state.vms.filter((v) => v.initState === 'initialized')
  if (readyVms.length === 0) return null

  if (view?.localLocked) {
    return (
      <span
        className="hv_inline"
        data-hyperv-hero="local-locked"
        title="该对话已在本地宿主机运行过，禁止中途切换至沙箱；如需进入沙箱运行请新建对话。"
      >
        <span className="hv_hero_chip" style={{ opacity: 0.85, cursor: 'not-allowed' }}>
          本地宿主（已锁定）
        </span>
      </span>
    )
  }

  const currentVmId = view?.vmId ?? state.defaultVmId ?? readyVms[0]?.id ?? ''
  const effectiveBound = view ? view.bound : Boolean(state.masterEnabled && currentVmId)

  return (
    <span className="hv_inline" data-hyperv-hero="instance-select">
      <select
        className="hv_hero_chip"
        aria-label="Sandbox Instance"
        title={t('chat.stayTip')}
        value={effectiveBound ? currentVmId : '__local__'}
        onChange={(e) => {
          const val = e.target.value
          void apiPost('/session/bind', {
            sessionId: resolvedId,
            vmId: val === '__local__' ? null : val,
          })
        }}
      >
        <option value="__local__">{t('chat.localMode')}</option>
        {readyVms.map((v) => (
          <option key={v.id} value={v.id}>
            沙箱 · {v.name} ({v.networkMode === 'offline' ? '禁止联网' : '允许联网'})
          </option>
        ))}
      </select>
    </span>
  )
}

export function SessionHeaderPill(props: SessionSlotProps): React.ReactElement | null {
  const { view } = useSessionView(props)
  const t = typeof props.t === 'function' ? props.t : (k: string) => k

  if (!view) return null
  if (!view.bound && view.localLocked && view.masterEnabled) {
    return (
      <span
        className="hv_header_pill"
        data-hyperv-header-pill="local-locked"
        style={{ opacity: 0.9 }}
        title="该对话已在本地宿主机运行过，禁止中途切换至沙箱；如需在沙箱运行请新建对话。"
      >
        <span className="hv_header_dot hv_header_dot_off" />
        <span>本地宿主（已锁定）</span>
      </span>
    )
  }
  if (!view.bound || !view.vmName) return null
  if (!view.masterEnabled) {
    return (
      <span
        className="hv_header_pill"
        data-hyperv-header-pill="master-off"
        style={{
          borderColor: 'rgba(220,38,38,0.42)',
          color: 'rgb(220,38,38)',
          background: 'rgba(220,38,38,0.1)',
        }}
        title="沙箱总开关已关闭，该对话已锁定禁止回退宿主机"
      >
        <span className="hv_header_dot hv_header_dot_off" />
        <span>沙箱 · {view.vmName} · 总开关已关闭（已锁定防回退）</span>
      </span>
    )
  }
  const netLabel = view.networkMode === 'offline' ? '禁止联网' : '允许联网'
  const dotClass =
    view.vmState === 'running'
      ? 'hv_header_dot'
      : view.vmState === 'paused'
        ? 'hv_header_dot hv_header_dot_paused'
        : 'hv_header_dot hv_header_dot_off'

  return (
    <span className="hv_header_pill" data-hyperv-header-pill="" title={t('chat.stayTip')}>
      <span className={dotClass} />
      <span>
        沙箱 · {view.vmName} · {netLabel}
      </span>
    </span>
  )
}

export function ComposerRouterCapsule(props: SessionSlotProps): React.ReactElement | null {
  const { view, reloadSession } = useSessionView(props)
  const [open, setOpen] = React.useState(false)
  const [coords, setCoords] = React.useState<{ left: number; bottom: number } | null>(null)
  const btnRef = React.useRef<HTMLButtonElement | null>(null)
  const menuRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    if (!open) return
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDocDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!view?.bound || !view.masterEnabled || !view.vmId || !view.router) {
    return null
  }
  const router = view.router

  const toggleMenu = () => {
    if (open) {
      setOpen(false)
      return
    }
    const rect = btnRef.current?.getBoundingClientRect()
    if (rect && typeof window !== 'undefined') {
      const left = Math.min(window.innerWidth - 292, Math.max(12, rect.left))
      const bottom = Math.max(16, window.innerHeight - rect.top + 8)
      setCoords({ left, bottom })
    }
    setOpen(true)
  }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="hv_router_capsule"
        data-hyperv-router-capsule=""
        title={`当前会话智能能力网关模板：${router.templateName}（暴露 ${router.exposedCount}/${router.totalCount} 项，预估节省 ${router.estimatedSavingsPct}% Schema Token）`}
        onClick={toggleMenu}
      >
        <span>◈</span>
        <span>
          能力路由: {router.templateName.replace(/（默认）$/, '')} ({router.exposedCount}/{router.totalCount})
        </span>
      </button>
      {open && coords && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              className="hv_router_portal_menu"
              data-hyperv-router-portal=""
              style={{ left: coords.left, bottom: coords.bottom }}
            >
              <div
                style={{
                  padding: '4px 8px 7px',
                  borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.06))',
                  marginBottom: 4,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <strong style={{ fontSize: 12 }}>当前会话能力网关模板</strong>
                <span style={{ fontSize: 11, opacity: 0.72 }}>
                  暴露 {router.exposedCount}/{router.totalCount}
                </span>
              </div>
              {router.templates.map((tpl) => {
                const active = tpl.id === router.templateId
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    data-hyperv-router-tpl={tpl.id}
                    className={`hv_router_menu_item ${active ? 'hv_router_menu_item_active' : ''}`}
                    onClick={() => {
                      setOpen(false)
                      void apiPost('/gateway/session/mutate', {
                        vmId: view.vmId,
                        sessionId: router.sessionId,
                        action: 'switch_template',
                        templateId: tpl.id,
                      }).then(() => {
                        reloadSession()
                        void clientHub.refresh()
                      })
                    }}
                  >
                    <span>{tpl.name}</span>
                    <span style={{ fontSize: 11, opacity: 0.7 }}>
                      {active ? '✓ 当前' : tpl.mode === 'all' ? '全量' : '按需'}
                    </span>
                  </button>
                )
              })}
              <div
                style={{
                  marginTop: 5,
                  padding: '6px 8px 2px',
                  borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.06))',
                  fontSize: 11,
                  opacity: 0.74,
                  lineHeight: 1.45,
                }}
              >
                Agent 亦可在本会话内调用 <code>sandbox_router</code> 按需挂载或撤回独立 Skill / MCP /
                沙箱插件。
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

export function HypervPermissionSlot(props: SessionSlotProps): React.ReactElement | null {
  const { state, view } = useSessionView(props)
  const [preset, setPreset] = React.useState('default')

  if (view?.bound) {
    return null
  }
  if (!view && Boolean(state?.masterEnabled && state?.defaultVmId)) {
    return null
  }

  return (
    <select
      className="hv_hero_chip"
      data-hyperv-local-permission=""
      aria-label="Permission Preset"
      value={preset}
      onChange={(e) => {
        const next = e.target.value
        setPreset(next)
        if (props.sessionId && props.remoteExecute) {
          void props.remoteExecute(props.sessionId, `/permission ${next}`)
        }
      }}
    >
      <option value="default">Ask on Write</option>
      <option value="workspace-write">Workspace Write</option>
      <option value="danger-full-access">Full Access</option>
    </select>
  )
}

export function SessionBootInlineRow(props: SessionSlotProps): React.ReactElement | null {
  const { view } = useSessionView(props)
  const t = typeof props.t === 'function' ? props.t : (k: string) => k

  const boot = view?.boot
  if (!boot) return null

  if (boot.status === 'blocked-master-off') {
    if (view?.masterEnabled) return null
    return (
      <div className="hv_boot_row hv_boot_row_blocked" data-hyperv-boot-row="blocked" role="status">
        <span>⚠</span>
        <span>{boot.detail || t('boot.blocked')}</span>
      </div>
    )
  }

  if (boot.status === 'booting') {
    const phaseLabel = t(`boot.phase.${boot.phase}`)
    const text = t('boot.running', { vm: boot.vmName, phase: phaseLabel })
    return (
      <div className="hv_boot_row" data-hyperv-boot-row="booting" role="status">
        <span className="hv_spin">⟳</span>
        <span>{text}</span>
      </div>
    )
  }

  if (boot.status === 'ready') {
    const sec = ((boot.durationMs ?? 0) / 1000).toFixed(1)
    const text = t('boot.ready', { vm: boot.vmName, sec, count: boot.mountCount })
    return (
      <div className="hv_boot_row hv_boot_row_ready" data-hyperv-boot-row="ready" role="status">
        <span>✓</span>
        <span>{text}</span>
      </div>
    )
  }

  return (
    <div className="hv_boot_row hv_boot_row_blocked" data-hyperv-boot-row={boot.status} role="status">
      <span>✕</span>
      <span>{boot.detail || `VM ${boot.vmName}: ${boot.status}`}</span>
    </div>
  )
}
