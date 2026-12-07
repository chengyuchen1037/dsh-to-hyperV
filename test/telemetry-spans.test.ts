import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TelemetryService } from '../src/host/telemetry-service.ts'

describe('telemetry 1h / 1d / 1w windows and power span null breaks', () => {
  it('returns null metric points during off and paused spans instead of fake zero drops', () => {
    const svc = new TelemetryService(':memory:')
    try {
      const now = 1_800_000_000_000
      svc.seedSandboxHistory('vm-1', 8192, now)

      for (const win of ['1h', '1d', '1w'] as const) {
        const res = svc.querySeries('vm-1', win, now)
        assert.equal(res.vmId, 'vm-1')
        assert.equal(res.window, win)
        assert.ok(res.points.length > 20)

        const offSpans = res.spans.filter((s) => s.state === 'off')
        const pausedSpans = res.spans.filter((s) => s.state === 'paused')
        assert.ok(offSpans.length >= 1, `expected off span in ${win}`)
        assert.ok(pausedSpans.length >= 1, `expected paused span in ${win}`)

        // Every sample timestamp inside an off/paused span MUST be null (never 0).
        for (const pt of res.points) {
          const inactive = res.spans.some(
            (sp) => (sp.state === 'off' || sp.state === 'paused') && pt.ts >= sp.startTs && pt.ts <= sp.endTs,
          )
          if (inactive) {
            assert.equal(pt.cpuPct, null, `cpuPct must be null during off/paused span in ${win}`)
            assert.equal(pt.memUsedMB, null, `memUsedMB must be null during off/paused span in ${win}`)
          }
        }

        // Active running periods must carry real positive values.
        const activePoints = res.points.filter((p) => p.cpuPct !== null)
        assert.ok(activePoints.length > 10, `expected active telemetry points in ${win}`)
      }
    } finally {
      svc.close()
    }
  })
})
