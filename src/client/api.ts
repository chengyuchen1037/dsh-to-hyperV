import { API_BASE } from '../shared/constants.ts'
import type {
  BridgeStatusView,
  DirectoryBrowseEntry,
  HypervStateSnapshot,
  InterceptionAuditRecord,
  MarketPluginSearchEntry,
  SessionHypervView,
  TelemetrySeries,
  TelemetryWindow,
} from '../shared/types.ts'

function apiUrl(subPath: string): string {
  return `${API_BASE}${subPath}`
}

export async function apiGet<T>(subPath: string): Promise<T> {
  const res = await fetch(apiUrl(subPath), { cache: 'no-store' })
  if (!res.ok) throw new Error(`GET ${subPath} failed (${res.status})`)
  return (await res.json()) as T
}

export async function apiPost<T>(subPath: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(apiUrl(subPath), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(errBody.error || `POST ${subPath} failed (${res.status})`)
  }
  return (await res.json()) as T
}

type StateListener = (s: HypervStateSnapshot) => void
type SessionListener = (payload: { sessionId: string; view: SessionHypervView }) => void

class ClientHub {
  private state: HypervStateSnapshot | null = null
  private readonly stateListeners = new Set<StateListener>()
  private readonly sessionListeners = new Set<SessionListener>()
  private es: EventSource | null = null

  private ensureStream(): void {
    if (this.es || typeof EventSource === 'undefined') return
    try {
      const es = new EventSource(apiUrl('/events'))
      es.addEventListener('state', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as HypervStateSnapshot
          this.state = parsed
          for (const fn of this.stateListeners) fn(parsed)
        } catch {
          // Ignore malformed event
        }
      })
      es.addEventListener('session', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as {
            sessionId: string
            view: SessionHypervView
          }
          for (const fn of this.sessionListeners) fn(parsed)
        } catch {
          // Ignore malformed event
        }
      })
      this.es = es
    } catch {
      // Fallback to polling
    }
  }

  getCached(): HypervStateSnapshot | null {
    return this.state
  }

  async refresh(): Promise<HypervStateSnapshot> {
    const next = await apiGet<HypervStateSnapshot>('/state')
    this.state = next
    for (const fn of this.stateListeners) fn(next)
    return next
  }

  subscribeState(fn: StateListener): () => void {
    this.ensureStream()
    this.stateListeners.add(fn)
    if (this.state) fn(this.state)
    else void this.refresh().catch(() => {})
    return () => {
      this.stateListeners.delete(fn)
    }
  }

  subscribeSession(fn: SessionListener): () => void {
    this.ensureStream()
    this.sessionListeners.add(fn)
    return () => {
      this.sessionListeners.delete(fn)
    }
  }

  fetchTelemetry(vmId: string, window: TelemetryWindow): Promise<TelemetrySeries> {
    return apiGet<TelemetrySeries>(`/telemetry?vmId=${encodeURIComponent(vmId)}&window=${window}`)
  }

  fetchBridgeStatus(vmId: string): Promise<BridgeStatusView> {
    return apiGet<BridgeStatusView>(`/bridge-status?vmId=${encodeURIComponent(vmId)}`)
  }

  async fetchAuditLogs(vmId: string, query = ''): Promise<InterceptionAuditRecord[]> {
    const res = await apiGet<{ items: InterceptionAuditRecord[] }>(
      `/audit?vmId=${encodeURIComponent(vmId)}&q=${encodeURIComponent(query)}`,
    )
    return Array.isArray(res?.items) ? res.items : []
  }

  fetchSession(sessionId: string): Promise<SessionHypervView> {
    return apiGet<SessionHypervView>(`/session?sessionId=${encodeURIComponent(sessionId)}`)
  }

  async searchPluginMarket(vmId: string, query = ''): Promise<MarketPluginSearchEntry[]> {
    const res = await apiGet<{ items: MarketPluginSearchEntry[] }>(
      `/market/search?vmId=${encodeURIComponent(vmId)}&q=${encodeURIComponent(query)}`,
    )
    return Array.isArray(res?.items) ? res.items : []
  }

  browseDirectories(
    targetPath = '',
    mkdirName = '',
  ): Promise<{
    currentPath: string
    parentPath: string | null
    entries: DirectoryBrowseEntry[]
    nativeAvailable?: boolean
  }> {
    const q = new URLSearchParams()
    if (targetPath) q.set('path', targetPath)
    if (mkdirName) q.set('mkdir', mkdirName)
    return apiGet(`/fs/browse?${q.toString()}`)
  }
}

export const clientHub = new ClientHub()
