import { mkdirSync } from 'node:fs'
import { PACKAGE_NAME } from '../shared/constants.ts'
import { HypervManager, type HypervPluginConfig } from './backend.ts'
import { HypervLifecycleController } from './lifecycle-hooks.ts'
import { registerPromptSanitizer } from './prompt-sanitizer.ts'
import { installToolGuard } from './tool-router.ts'
import { EnvironmentRegistrationSync } from './vsock-transport.ts'
import { registerWebRoutes } from './web-routes.ts'

export const name = 'dsh-to-hyperv'
export const inject: string[] = []

export function apply(ctx: Dsh.Context, rawConfig?: HypervPluginConfig): void {
  const manager = new HypervManager(rawConfig)
  manager.attachDshContext(ctx)
  const lifecycle = new HypervLifecycleController(ctx, manager)

  ctx.effect(() => {
    manager.startTelemetryPolling(5000)
    void manager.refreshHealth().catch(() => {})
    void manager.syncHostCatalogFromDsh(ctx).catch(() => {})
    const offHooks = lifecycle.registerHooks()
    ctx.logger?.info?.(`${PACKAGE_NAME}: initialized (${manager.getSnapshot().health.driverMode})`)
    return () => {
      offHooks()
      manager.dispose()
    }
  }, `${PACKAGE_NAME}: runtime`)

  ctx.inject(['skills'], (skillCtx: Dsh.Context) => {
    void manager.syncHostCatalogFromDsh(skillCtx).catch(() => {})
  })

  ctx.inject(['mcpManager'], (mcpCtx: Dsh.Context) => {
    void manager.syncHostCatalogFromDsh(mcpCtx).catch(() => {})
  })

  ctx.inject(['environments'], (envCtx: Dsh.Context) => {
    const envSync = new EnvironmentRegistrationSync(envCtx, manager)
    envSync.sync()
    const onState = () => envSync.sync()
    manager.on('state', onState)
    envCtx.effect(
      () => () => {
        manager.off('state', onState)
        manager.setGuestUpgrader(null)
        envSync.dispose()
      },
      `${PACKAGE_NAME}: environments`,
    )
  })

  const resolvePromptCaller = (agent: Dsh.Agent | undefined, session?: Dsh.Session) =>
    lifecycle.describeCallerContext(agent ?? (session ? ({ session } as any) : undefined))

  // Inject after `workingDirectory` when present so our `{ prepend: true }` assemble sanitizer
  // wraps outside `dsh-working-directory` and eliminates `<system-reminder>` host path leakage.
  let promptRegistered = false
  ctx.inject(['systemPrompt', 'workingDirectory'], (spWdCtx: Dsh.Context) => {
    if (promptRegistered) return
    promptRegistered = true
    const offPrompt = registerPromptSanitizer(
      spWdCtx,
      manager,
      (s) => lifecycle.getSelection(s),
      resolvePromptCaller,
    )
    spWdCtx.effect(() => {
      return () => {
        promptRegistered = false
        offPrompt()
      }
    }, `${PACKAGE_NAME}: prompt-sanitizer-wd`)
  })

  ctx.inject(['systemPrompt'], (spCtx: Dsh.Context) => {
    // Fallback for minimal test contexts without `workingDirectory` service
    if (promptRegistered || spCtx.get?.('workingDirectory')) return
    promptRegistered = true
    const offPrompt = registerPromptSanitizer(
      spCtx,
      manager,
      (s) => lifecycle.getSelection(s),
      resolvePromptCaller,
    )
    spCtx.effect(() => {
      return () => {
        promptRegistered = false
        offPrompt()
      }
    }, `${PACKAGE_NAME}: prompt-sanitizer`)
  })

  ctx.inject(['tools'], (toolCtx: Dsh.Context) => {
    const offGuard = installToolGuard(toolCtx, manager, lifecycle)
    toolCtx.effect(() => offGuard, `${PACKAGE_NAME}: tool-guard`)
  })

  ctx.inject(['webServer', 'connection'], (webCtx: Dsh.Context) => {
    const offRoutes = registerWebRoutes(webCtx, manager, lifecycle)
    webCtx.effect(() => offRoutes, `${PACKAGE_NAME}: web-routes`)
  })

  ctx.inject(['workspaceRegistry'], (wsCtx: any) => {
    if (process.env.DSH_HYPERV_DEMO_SEED === '1') {
      try {
        mkdirSync('/workspace/webapp', { recursive: true })
        void wsCtx.workspaceRegistry?.create?.('/workspace/webapp', 'webapp')?.catch?.(() => {})
      } catch {
        // Ignore if directory cannot be created in non-sandbox environments
      }
    }
  })
}

export { HypervManager, type HypervPluginConfig } from './backend.ts'
export { HypervLifecycleController } from './lifecycle-hooks.ts'
export {
  attachAgentScopedPromptMask,
  buildSandboxPromptSection,
  sanitizePromptPresentation,
} from './prompt-sanitizer.ts'
export { RcLedger, resolveConfinedPath } from './rc-enforcer.ts'
export { attachAgentScopedSkillBridge, detachAgentScopedSkillBridge } from './skill-bridge.ts'
export { TelemetryService } from './telemetry-service.ts'
export {
  filterAndAdaptTools,
  inspectWebFetchTargetAgainstBlocklist,
  SANDBOX_DENIED_HOST_TOOLS,
} from './tool-router.ts'
export { EnvironmentRegistrationSync, HypervEnvironmentTransport } from './vsock-transport.ts'
