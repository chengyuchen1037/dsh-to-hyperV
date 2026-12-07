import type {
  EnvironmentChannel,
  EnvironmentOpenContext,
  EnvironmentTransport,
} from '@deepseek-ai/dsh-environment'
import { envHandleForVm } from '../shared/paths.ts'
import type { VmInstance } from '../shared/types.ts'
import type { HypervManager } from './backend.ts'

/**
 * Implements DSH's official `EnvironmentTransport` over Hyper-V `AF_HYPERV` (vsock:5001)
 * or sandbox loopback. Guarantees `channel.input` stays an unencoded raw binary Readable.
 */
export class HypervEnvironmentTransport implements EnvironmentTransport {
  private readonly manager: HypervManager
  private readonly vmId: string

  constructor(manager: HypervManager, vmId: string) {
    this.manager = manager
    this.vmId = vmId
  }

  async open(context: EnvironmentOpenContext): Promise<EnvironmentChannel> {
    const raw = await this.manager.openDaemonChannel(this.vmId, context.signal)
    // Invariant: EnvironmentChannel.input must stay raw binary (no readableEncoding).
    if (raw.input.readableEncoding !== null) {
      raw.close()
      throw new Error('EnvironmentChannel.input must be raw binary without character encoding')
    }
    return {
      input: raw.input,
      output: raw.output,
      security: { kind: 'authenticated-transport' },
      ended: raw.ended,
      close: () => raw.close(),
    }
  }
}

/**
 * Synchronizes every managed Hyper-V VM with `ctx.environments` dynamically.
 */
export class EnvironmentRegistrationSync {
  private readonly manager: HypervManager
  private readonly ctx: Dsh.Context
  private readonly disposers = new Map<string, () => void>()

  constructor(ctx: Dsh.Context, manager: HypervManager) {
    this.ctx = ctx
    this.manager = manager
    this.installGuestUpgrader()
  }

  private installGuestUpgrader(): void {
    const registry = this.ctx.environments as any
    if (!registry || typeof registry.define !== 'function') return
    try {
      const runUpgrade = registry.define(
        async (args: { binaryBase64: string }, env: any) => {
          const bytes = Buffer.from(args.binaryBase64, 'base64')
          await env.fs.writeFile('/tmp/hv-guest-agent.new', bytes)
          const res = await env.exec(
            [
              '/bin/bash',
              '-lc',
              'chmod 0755 /tmp/hv-guest-agent.new && install -m 0755 /tmp/hv-guest-agent.new /opt/dsh-hv/hv-guest-agent && install -m 0755 /tmp/hv-guest-agent.new /usr/local/bin/hv-guest-agent && rm -f /tmp/hv-guest-agent.new && systemctl restart dsh-hv-guest-agent && sleep 0.8',
            ],
            { cwd: '/tmp' },
          )
          return { exitCode: res.exitCode ?? -1 }
        },
        {
          result: {
            safeParse: (v: unknown) => ({ success: true as const, data: v }),
          },
        },
      )
      this.manager.setGuestUpgrader(async (vmId: string, binaryBase64: string) => {
        const rawHandle = envHandleForVm(vmId)
        const handle = typeof registry.handle === 'function' ? registry.handle(rawHandle) : rawHandle
        await runUpgrade(handle, { binaryBase64 }, { signal: AbortSignal.timeout(30_000) })
      })
    } catch {
      // Ignore in unit-test mock registries
    }
  }

  sync(): void {
    const registry = this.ctx.environments
    if (!registry) return

    const vms = this.manager.getSnapshot().vms
    const activeIds = new Set(vms.map((v) => v.id))

    for (const [vmId, dispose] of this.disposers.entries()) {
      if (!activeIds.has(vmId)) {
        dispose()
        this.disposers.delete(vmId)
      }
    }

    for (const vm of vms) {
      if (!this.disposers.has(vm.id)) {
        this.registerVm(vm)
      }
    }
  }

  private registerVm(vm: VmInstance): void {
    const registry = this.ctx.environments
    if (!registry) return
    const handle = envHandleForVm(vm.id)
    const displayName = `Hyper-V · ${vm.name}`
    const transport = new HypervEnvironmentTransport(this.manager, vm.id)
    const dispose = registry.register({ handle, displayName }, transport)
    this.disposers.set(vm.id, dispose)
  }

  dispose(): void {
    for (const d of this.disposers.values()) d()
    this.disposers.clear()
  }
}
