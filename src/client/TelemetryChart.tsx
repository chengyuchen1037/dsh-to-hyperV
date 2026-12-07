import * as React from 'react'
import type { PowerSpan, TelemetryPoint, TelemetrySeries } from '../shared/types.ts'

interface MetricCardProps {
  title: string
  series: TelemetrySeries
  extract: (pt: TelemetryPoint) => number | null
  extractSecondary?: (pt: TelemetryPoint) => number | null
  maxHint?: number
  color: string
  secondaryColor?: string
  summaryText: string
  offLabel: string
  pausedLabel: string
}

function buildLinePaths(
  points: TelemetryPoint[],
  extract: (pt: TelemetryPoint) => number | null,
  startTs: number,
  endTs: number,
  maxVal: number,
  w: number,
  h: number,
): string[] {
  const span = Math.max(1, endTs - startTs)
  const segments: string[] = []
  let current: string[] = []
  const padTop = 10
  const padBottom = 18
  const usableH = h - padTop - padBottom

  for (const pt of points) {
    const val = extract(pt)
    if (val === null || Number.isNaN(val)) {
      if (current.length > 0) {
        segments.push(current.join(' '))
        current = []
      }
      continue
    }
    const x = (((pt.ts - startTs) / span) * w).toFixed(1)
    const ratio = Math.max(0, Math.min(1, val / Math.max(1e-6, maxVal)))
    const y = (padTop + usableH * (1 - ratio)).toFixed(1)
    current.push(`${current.length === 0 ? 'M' : 'L'}${x},${y}`)
  }
  if (current.length > 0) segments.push(current.join(' '))
  return segments
}

function formatDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000))
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const rem = mins % 60
  return rem > 0 ? `${hrs}h${rem}m` : `${hrs}h`
}

export function TelemetryChartCard(props: MetricCardProps): React.ReactElement {
  const {
    series,
    extract,
    extractSecondary,
    color,
    secondaryColor,
    title,
    summaryText,
    offLabel,
    pausedLabel,
  } = props
  const W = 520
  const H = 116
  const span = Math.max(1, series.endTs - series.startTs)

  const values: number[] = []
  for (const p of series.points) {
    const v1 = extract(p)
    if (v1 !== null) values.push(v1)
    if (extractSecondary) {
      const v2 = extractSecondary(p)
      if (v2 !== null) values.push(v2)
    }
  }
  const maxVal = props.maxHint ?? Math.max(10, ...values) * 1.15

  const primaryPaths = buildLinePaths(series.points, extract, series.startTs, series.endTs, maxVal, W, H)
  const secondaryPaths = extractSecondary
    ? buildLinePaths(series.points, extractSecondary, series.startTs, series.endTs, maxVal, W, H)
    : []

  const inactiveSpans: PowerSpan[] = series.spans.filter((s) => s.state === 'off' || s.state === 'paused')
  const safeId = title.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '')
  const hatchOffId = `hv-hatch-off-${safeId}`
  const hatchPausedId = `hv-hatch-paused-${safeId}`

  return (
    <div className="hv_card">
      <div className="hv_row" style={{ marginBottom: 6 }}>
        <strong style={{ fontSize: 12.5 }}>{title}</strong>
        <span className="hv_code">{summaryText}</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 116, display: 'block', overflow: 'visible' }}
        role="img"
        aria-label={title}
      >
        <defs>
          <pattern
            id={hatchOffId}
            width="7"
            height="7"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="7" stroke="rgba(122,117,110,0.42)" strokeWidth="2.2" />
          </pattern>
          <pattern
            id={hatchPausedId}
            width="7"
            height="7"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="7" stroke="rgba(183,121,31,0.45)" strokeWidth="2.2" />
          </pattern>
        </defs>

        {[0.25, 0.5, 0.75, 1].map((r) => {
          const y = 10 + (H - 28) * (1 - r)
          return (
            <line
              key={r}
              x1="0"
              y1={y}
              x2={W}
              y2={y}
              stroke="var(--hv-border)"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )
        })}

        {inactiveSpans.map((sp, idx) => {
          const x1 = ((sp.startTs - series.startTs) / span) * W
          const x2 = ((sp.endTs - series.startTs) / span) * W
          const width = Math.max(6, x2 - x1)
          const isOff = sp.state === 'off'
          const label = `${isOff ? offLabel : pausedLabel} ${formatDuration(sp.endTs - sp.startTs)}`
          return (
            <g key={`${sp.state}-${idx}`}>
              <rect
                x={x1}
                y={8}
                width={width}
                height={H - 26}
                fill={isOff ? `url(#${hatchOffId})` : `url(#${hatchPausedId})`}
                stroke={isOff ? 'rgba(122,117,110,0.52)' : 'rgba(183,121,31,0.52)'}
                strokeWidth="1"
                rx="3"
              />
              {width >= 48 ? (
                <text
                  x={x1 + width / 2}
                  y={24}
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight="600"
                  fill={isOff ? 'var(--hv-off)' : 'var(--hv-warn)'}
                >
                  {label}
                </text>
              ) : null}
            </g>
          )
        })}

        {secondaryPaths.map((d, idx) => (
          <path
            key={`s-${idx}`}
            d={d}
            fill="none"
            stroke={secondaryColor || 'var(--hv-muted)'}
            strokeWidth="1.7"
            strokeDasharray="4 2"
          />
        ))}
        {primaryPaths.map((d, idx) => (
          <path
            key={`p-${idx}`}
            d={d}
            fill="none"
            stroke={color}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

        <line x1="0" y1={H - 18} x2={W} y2={H - 18} stroke="var(--hv-border-strong)" strokeWidth="1" />
        <text x="2" y={H - 4} fontSize="10" fill="var(--hv-muted)">
          -{series.window}
        </text>
        <text x={W - 2} y={H - 4} textAnchor="end" fontSize="10" fill="var(--hv-muted)">
          当前
        </text>
      </svg>
    </div>
  )
}
