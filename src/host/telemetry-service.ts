import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  InterceptionAuditRecord,
  PowerSpan,
  TelemetryPoint,
  TelemetrySeries,
  TelemetryWindow,
} from '../shared/types.ts'

export interface MetricSample {
  vmId: string
  ts: number
  cpuPct: number
  memUsedMB: number
  memQuotaMB: number
  diskReadBps: number
  diskWriteBps: number
  diskUsedGB: number
  netRxBps: number
  netTxBps: number
}

const WINDOW_CONFIG: Record<TelemetryWindow, { durationMs: number; stepMs: number; table: string }> = {
  '1h': { durationMs: 60 * 60 * 1000, stepMs: 5 * 1000, table: 'vm_metrics_5s' },
  '1d': { durationMs: 24 * 60 * 60 * 1000, stepMs: 60 * 1000, table: 'vm_metrics_1m' },
  '1w': { durationMs: 7 * 24 * 60 * 60 * 1000, stepMs: 15 * 60 * 1000, table: 'vm_metrics_15m' },
}

export class TelemetryService {
  private readonly db: DatabaseSync

  constructor(dbPath: string = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vm_metrics_5s (
        vm_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        cpu_pct REAL NOT NULL,
        mem_used_mb INTEGER NOT NULL,
        mem_quota_mb INTEGER NOT NULL,
        disk_read_bps INTEGER NOT NULL,
        disk_write_bps INTEGER NOT NULL,
        disk_used_gb REAL NOT NULL,
        net_rx_bps INTEGER NOT NULL,
        net_tx_bps INTEGER NOT NULL,
        PRIMARY KEY (vm_id, ts)
      );
      CREATE TABLE IF NOT EXISTS vm_metrics_1m (
        vm_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        cpu_pct REAL NOT NULL,
        mem_used_mb INTEGER NOT NULL,
        mem_quota_mb INTEGER NOT NULL,
        disk_read_bps INTEGER NOT NULL,
        disk_write_bps INTEGER NOT NULL,
        disk_used_gb REAL NOT NULL,
        net_rx_bps INTEGER NOT NULL,
        net_tx_bps INTEGER NOT NULL,
        PRIMARY KEY (vm_id, ts)
      );
      CREATE TABLE IF NOT EXISTS vm_metrics_15m (
        vm_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        cpu_pct REAL NOT NULL,
        mem_used_mb INTEGER NOT NULL,
        mem_quota_mb INTEGER NOT NULL,
        disk_read_bps INTEGER NOT NULL,
        disk_write_bps INTEGER NOT NULL,
        disk_used_gb REAL NOT NULL,
        net_rx_bps INTEGER NOT NULL,
        net_tx_bps INTEGER NOT NULL,
        PRIMARY KEY (vm_id, ts)
      );
      CREATE TABLE IF NOT EXISTS vm_power_spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vm_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'paused', 'off')),
        start_ts INTEGER NOT NULL,
        end_ts INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_power_spans_vm_time ON vm_power_spans(vm_id, start_ts, end_ts);

      CREATE TABLE IF NOT EXISTS vm_interception_audit (
        id TEXT PRIMARY KEY,
        vm_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        event TEXT NOT NULL,
        target TEXT NOT NULL,
        session_id TEXT NOT NULL,
        conversation_title TEXT NOT NULL,
        workspace_guest_path TEXT NOT NULL,
        agent_label TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        rule_name TEXT NOT NULL,
        rule_cidr TEXT NOT NULL,
        layer TEXT NOT NULL,
        raw_command TEXT NOT NULL,
        process_chain TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_interception_audit_vm_ts ON vm_interception_audit(vm_id, ts DESC);
    `)
  }

  recordSample(sample: MetricSample): void {
    const insert5s = this.db.prepare(`
      INSERT OR REPLACE INTO vm_metrics_5s
      (vm_id, ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insert5s.run(
      sample.vmId,
      sample.ts,
      sample.cpuPct,
      sample.memUsedMB,
      sample.memQuotaMB,
      sample.diskReadBps,
      sample.diskWriteBps,
      sample.diskUsedGB,
      sample.netRxBps,
      sample.netTxBps,
    )

    const bucket1m = Math.floor(sample.ts / 60_000) * 60_000
    const bucket15m = Math.floor(sample.ts / 900_000) * 900_000
    this.upsertBucket('vm_metrics_1m', { ...sample, ts: bucket1m })
    this.upsertBucket('vm_metrics_15m', { ...sample, ts: bucket15m })

    this.db.prepare('DELETE FROM vm_metrics_5s WHERE ts < ?').run(sample.ts - 2 * 60 * 60 * 1000)
    this.db.prepare('DELETE FROM vm_metrics_1m WHERE ts < ?').run(sample.ts - 48 * 60 * 60 * 1000)
    this.db.prepare('DELETE FROM vm_metrics_15m WHERE ts < ?').run(sample.ts - 14 * 24 * 60 * 60 * 1000)
  }

  private upsertBucket(table: 'vm_metrics_1m' | 'vm_metrics_15m', sample: MetricSample): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ${table}
        (vm_id, ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sample.vmId,
        sample.ts,
        sample.cpuPct,
        sample.memUsedMB,
        sample.memQuotaMB,
        sample.diskReadBps,
        sample.diskWriteBps,
        sample.diskUsedGB,
        sample.netRxBps,
        sample.netTxBps,
      )
  }

  recordPowerTransition(vmId: string, nextState: 'running' | 'paused' | 'off', ts = Date.now()): void {
    const open = this.db
      .prepare(
        'SELECT id, state FROM vm_power_spans WHERE vm_id = ? AND end_ts IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get(vmId) as { id: number; state: string } | undefined

    if (open && open.state === nextState) return
    if (open) {
      this.db.prepare('UPDATE vm_power_spans SET end_ts = ? WHERE id = ?').run(ts, open.id)
    }
    this.db
      .prepare('INSERT INTO vm_power_spans (vm_id, state, start_ts, end_ts) VALUES (?, ?, ?, NULL)')
      .run(vmId, nextState, ts)
  }

  insertPowerSpan(
    vmId: string,
    state: 'running' | 'paused' | 'off',
    startTs: number,
    endTs: number | null,
  ): void {
    this.db
      .prepare('INSERT INTO vm_power_spans (vm_id, state, start_ts, end_ts) VALUES (?, ?, ?, ?)')
      .run(vmId, state, startTs, endTs)
  }

  recordInterception(entry: Omit<InterceptionAuditRecord, 'id'> & { id?: string }): InterceptionAuditRecord {
    const full: InterceptionAuditRecord = {
      id: entry.id || `aud-${randomUUID().slice(0, 12)}`,
      ...entry,
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO vm_interception_audit
        (id, vm_id, ts, event, target, session_id, conversation_title, workspace_guest_path,
         agent_label, agent_role, tool_name, rule_name, rule_cidr, layer, raw_command, process_chain)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.id,
        full.vmId,
        full.ts,
        full.event,
        full.target,
        full.sessionId,
        full.conversationTitle,
        full.workspaceGuestPath,
        full.agentLabel,
        full.agentRole,
        full.toolName,
        full.ruleName,
        full.ruleCidr,
        full.layer,
        full.rawCommand,
        full.processChain,
      )
    return full
  }

  updateInterceptionSessionTitle(sessionId: string, title: string): void {
    if (!sessionId || !title) return
    this.db
      .prepare('UPDATE vm_interception_audit SET conversation_title = ? WHERE session_id = ?')
      .run(title, sessionId)
  }

  queryInterceptions(vmId: string, search = '', limit = 200): InterceptionAuditRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, vm_id, ts, event, target, session_id, conversation_title, workspace_guest_path,
                agent_label, agent_role, tool_name, rule_name, rule_cidr, layer, raw_command, process_chain
         FROM vm_interception_audit
         WHERE vm_id = ?
         ORDER BY ts DESC
         LIMIT ?`,
      )
      .all(vmId, limit) as Array<{
      id: string
      vm_id: string
      ts: number
      event: string
      target: string
      session_id: string
      conversation_title: string
      workspace_guest_path: string
      agent_label: string
      agent_role: string
      tool_name: string
      rule_name: string
      rule_cidr: string
      layer: string
      raw_command: string
      process_chain: string
    }>

    const mapped: InterceptionAuditRecord[] = rows.map((r) => ({
      id: r.id,
      vmId: r.vm_id,
      ts: r.ts,
      event: r.event,
      target: r.target,
      sessionId: r.session_id,
      conversationTitle: r.conversation_title,
      workspaceGuestPath: r.workspace_guest_path,
      agentLabel: r.agent_label,
      agentRole: r.agent_role,
      toolName: r.tool_name,
      ruleName: r.rule_name,
      ruleCidr: r.rule_cidr,
      layer: r.layer,
      rawCommand: r.raw_command,
      processChain: r.process_chain,
    }))

    const q = search.trim().toLowerCase()
    if (!q) return mapped
    return mapped.filter((item) =>
      `${item.event} ${item.target} ${item.conversationTitle} ${item.agentLabel} ${item.ruleName} ${item.ruleCidr} ${item.rawCommand}`
        .toLowerCase()
        .includes(q),
    )
  }

  deleteVmHistory(vmId: string): void {
    for (const tbl of [
      'vm_metrics_5s',
      'vm_metrics_1m',
      'vm_metrics_15m',
      'vm_power_spans',
      'vm_interception_audit',
    ]) {
      this.db.prepare(`DELETE FROM ${tbl} WHERE vm_id = ?`).run(vmId)
    }
  }

  querySeries(vmId: string, window: TelemetryWindow, nowTs = Date.now()): TelemetrySeries {
    const cfg = WINDOW_CONFIG[window]
    const startTs = nowTs - cfg.durationMs
    const endTs = nowTs

    const spanRows = this.db
      .prepare(
        `SELECT state, start_ts, end_ts FROM vm_power_spans
         WHERE vm_id = ? AND start_ts <= ? AND (end_ts IS NULL OR end_ts >= ?)
         ORDER BY start_ts ASC`,
      )
      .all(vmId, endTs, startTs) as Array<{
      state: 'running' | 'paused' | 'off'
      start_ts: number
      end_ts: number | null
    }>

    const spans: PowerSpan[] = spanRows.map((row) => ({
      state: row.state,
      startTs: Math.max(startTs, row.start_ts),
      endTs: Math.min(endTs, row.end_ts ?? endTs),
    }))

    const rows = this.db
      .prepare(
        `SELECT ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps
         FROM ${cfg.table}
         WHERE vm_id = ? AND ts >= ? AND ts <= ?
         ORDER BY ts ASC`,
      )
      .all(vmId, startTs, endTs) as Array<{
      ts: number
      cpu_pct: number
      mem_used_mb: number
      mem_quota_mb: number
      disk_read_bps: number
      disk_write_bps: number
      disk_used_gb: number
      net_rx_bps: number
      net_tx_bps: number
    }>

    const sampleByBucket = new Map<number, (typeof rows)[number]>()
    const gridCount = window === '1h' ? 96 : window === '1d' ? 96 : 84
    const bucketMs = Math.max(cfg.stepMs, Math.floor(cfg.durationMs / gridCount))

    for (const row of rows) {
      const idx = Math.floor((row.ts - startTs) / bucketMs)
      sampleByBucket.set(idx, row)
    }

    const inactiveAt = (ts: number): boolean =>
      spans.some((sp) => (sp.state === 'off' || sp.state === 'paused') && ts >= sp.startTs && ts <= sp.endTs)

    const points: TelemetryPoint[] = []
    for (let i = 0; i <= gridCount; i++) {
      const ts = startTs + i * bucketMs
      if (inactiveAt(ts)) {
        points.push({
          ts,
          cpuPct: null,
          memUsedMB: null,
          memQuotaMB: null,
          diskReadBps: null,
          diskWriteBps: null,
          diskUsedGB: null,
          netRxBps: null,
          netTxBps: null,
        })
        continue
      }
      const row = sampleByBucket.get(i)
      if (!row) {
        points.push({
          ts,
          cpuPct: null,
          memUsedMB: null,
          memQuotaMB: null,
          diskReadBps: null,
          diskWriteBps: null,
          diskUsedGB: null,
          netRxBps: null,
          netTxBps: null,
        })
      } else {
        points.push({
          ts,
          cpuPct: row.cpu_pct,
          memUsedMB: row.mem_used_mb,
          memQuotaMB: row.mem_quota_mb,
          diskReadBps: row.disk_read_bps,
          diskWriteBps: row.disk_write_bps,
          diskUsedGB: row.disk_used_gb,
          netRxBps: row.net_rx_bps,
          netTxBps: row.net_tx_bps,
        })
      }
    }

    return { vmId, window, stepMs: bucketMs, startTs, endTs, points, spans }
  }

  seedSandboxHistory(vmId: string, memQuotaMB: number, nowTs = Date.now()): void {
    const hour = 60 * 60 * 1000
    const day = 24 * hour
    const week = 7 * day

    this.insertPowerSpan(vmId, 'running', nowTs - week, nowTs - 4 * day)
    this.insertPowerSpan(vmId, 'off', nowTs - 4 * day, nowTs - 3 * day - 6 * hour)
    this.insertPowerSpan(vmId, 'running', nowTs - 3 * day - 6 * hour, nowTs - 14 * hour)
    this.insertPowerSpan(vmId, 'paused', nowTs - 14 * hour, nowTs - 9 * hour)
    this.insertPowerSpan(vmId, 'running', nowTs - 9 * hour, nowTs - 42 * 60 * 1000)
    this.insertPowerSpan(vmId, 'off', nowTs - 42 * 60 * 1000, nowTs - 30 * 60 * 1000)
    this.insertPowerSpan(vmId, 'running', nowTs - 30 * 60 * 1000, nowTs - 18 * 60 * 1000)
    this.insertPowerSpan(vmId, 'paused', nowTs - 18 * 60 * 1000, nowTs - 12 * 60 * 1000)
    this.insertPowerSpan(vmId, 'running', nowTs - 12 * 60 * 1000, null)

    const synth = (ts: number, phase: number): MetricSample => ({
      vmId,
      ts,
      cpuPct: Number((22 + 18 * Math.sin(phase) + 9 * Math.cos(phase * 2.3)).toFixed(1)),
      memUsedMB: Math.round(memQuotaMB * (0.34 + 0.12 * Math.sin(phase * 0.7))),
      memQuotaMB,
      diskReadBps: Math.round((4.5 + 3.2 * Math.abs(Math.sin(phase * 1.4))) * 1024 * 1024),
      diskWriteBps: Math.round((2.1 + 1.8 * Math.abs(Math.cos(phase * 1.1))) * 1024 * 1024),
      diskUsedGB: Number((6.4 + 0.3 * Math.sin(phase * 0.2)).toFixed(2)),
      netRxBps: Math.round((180 + 120 * Math.abs(Math.sin(phase * 1.9))) * 1024),
      netTxBps: Math.round((64 + 42 * Math.abs(Math.cos(phase * 1.5))) * 1024),
    })

    const stmt5s = this.db.prepare(`
      INSERT OR REPLACE INTO vm_metrics_5s
      (vm_id, ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (let i = 0; i <= 120; i++) {
      const ts = nowTs - hour + i * 30_000
      const s = synth(ts, i * 0.22)
      stmt5s.run(
        s.vmId,
        s.ts,
        s.cpuPct,
        s.memUsedMB,
        s.memQuotaMB,
        s.diskReadBps,
        s.diskWriteBps,
        s.diskUsedGB,
        s.netRxBps,
        s.netTxBps,
      )
    }

    const stmt1m = this.db.prepare(`
      INSERT OR REPLACE INTO vm_metrics_1m
      (vm_id, ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (let i = 0; i <= 96; i++) {
      const ts = nowTs - day + i * 15 * 60_000
      const s = synth(ts, i * 0.28)
      stmt1m.run(
        s.vmId,
        s.ts,
        s.cpuPct,
        s.memUsedMB,
        s.memQuotaMB,
        s.diskReadBps,
        s.diskWriteBps,
        s.diskUsedGB,
        s.netRxBps,
        s.netTxBps,
      )
    }

    const stmt15m = this.db.prepare(`
      INSERT OR REPLACE INTO vm_metrics_15m
      (vm_id, ts, cpu_pct, mem_used_mb, mem_quota_mb, disk_read_bps, disk_write_bps, disk_used_gb, net_rx_bps, net_tx_bps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (let i = 0; i <= 84; i++) {
      const ts = nowTs - week + i * 2 * hour
      const s = synth(ts, i * 0.31)
      stmt15m.run(
        s.vmId,
        s.ts,
        s.cpuPct,
        s.memUsedMB,
        s.memQuotaMB,
        s.diskReadBps,
        s.diskWriteBps,
        s.diskUsedGB,
        s.netRxBps,
        s.netTxBps,
      )
    }

    this.recordInterception({
      id: `seed-aud-1-${vmId}`,
      vmId,
      ts: nowTs - 4 * 60 * 1000,
      event: '访问屏蔽网段地址被阻断 (运营商级 / 宿主隔离网段)',
      target: 'TCP 100.64.240.1:80',
      sessionId: 'sess-demo-verify',
      conversationTitle: '工作区目录与网络连通性验证',
      workspaceGuestPath: '/workspace/ws-webapp-4b2e81',
      agentLabel: '子 Agent · net-probe',
      agentRole: 'subagent (由主 Agent 派发)',
      toolName: 'bash',
      ruleName: '运营商级 / 宿主隔离网段',
      ruleCidr: '100.64.0.0/10',
      layer: 'vsock:5005 宿主受控出网网关',
      rawCommand: 'curl -sS -I --connect-timeout 2 http://100.64.240.1:80/admin',
      processChain: 'daemon.js → bash (pid 1842) → curl (pid 1849)',
    })
    this.recordInterception({
      id: `seed-aud-2-${vmId}`,
      vmId,
      ts: nowTs - 19 * 60 * 1000,
      event: '访问屏蔽网段地址被阻断 (链路本地与云元数据)',
      target: 'TCP 169.254.169.254:80',
      sessionId: 'sess-demo-audit',
      conversationTitle: '依赖包安全与环境探测检查',
      workspaceGuestPath: '/workspace/ws-corpus-8c19a2',
      agentLabel: '主 Agent (lead)',
      agentRole: '主对话 Agent',
      toolName: 'bash',
      ruleName: '链路本地与云元数据',
      ruleCidr: '169.254.0.0/16',
      layer: 'vsock:5005 宿主受控出网网关',
      rawCommand: 'curl -fsSL -H "Metadata: true" "http://169.254.169.254/metadata/instance"',
      processChain: 'daemon.js → bash (pid 1410) → curl (pid 1415)',
    })
  }

  close(): void {
    this.db.close()
  }
}
