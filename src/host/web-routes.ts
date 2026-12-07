import type { IncomingMessage, ServerResponse } from 'node:http'
import { API_BASE } from '../shared/constants.ts'
import type {
  CapabilityBucket,
  GlobalEgressMode,
  InfraItemKey,
  McpPlacement,
  MountPermissionMode,
  TelemetryWindow,
  VmNetworkMode,
} from '../shared/types.ts'
import type { HypervManager } from './backend.ts'
import type { HypervLifecycleController } from './lifecycle-hooks.ts'

async function readJsonBody<T = Record<string, any>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.length
    if (total > 2 * 1024 * 1024) throw new Error('Request payload too large')
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

export function registerWebRoutes(
  ctx: Dsh.Context,
  manager: HypervManager,
  lifecycle: HypervLifecycleController,
): () => void {
  if (!ctx.webServer) return () => {}

  const sseClients = new Set<ServerResponse>()

  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const onState = (snapshot: unknown) => broadcast('state', snapshot)
  const onSession = (payload: unknown) => broadcast('session', payload)
  manager.on('state', onState)
  lifecycle.on('session', onSession)

  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: API_BASE,
    handler: async (req, res) => {
      // Fail-closed DSH Host/Origin + browser owner session verification
      if (typeof ctx.connection?.requestRejection !== 'function') {
        res.statusCode = 403
        res.end()
        return
      }
      const rejection = ctx.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.statusCode = rejection
        res.end()
        return
      }

      const url = new URL(req.url || '/', 'http://localhost')
      const subPath = url.pathname.startsWith(API_BASE)
        ? url.pathname.slice(API_BASE.length) || '/'
        : url.pathname
      const method = req.method || 'GET'

      try {
        if (method === 'GET' && subPath === '/events') {
          res.statusCode = 200
          res.setHeader('content-type', 'text/event-stream; charset=utf-8')
          res.setHeader('cache-control', 'no-cache, no-transform')
          res.setHeader('connection', 'keep-alive')
          res.write(`event: state\ndata: ${JSON.stringify(manager.getSnapshot())}\n\n`)
          sseClients.add(res)
          req.on('close', () => sseClients.delete(res))
          return
        }

        if (method === 'GET' && subPath === '/state') {
          await manager.refreshHealth()
          await manager.syncHostCatalogFromDsh(ctx)
          return sendJson(res, 200, manager.getSnapshot())
        }

        if (method === 'GET' && subPath === '/session') {
          const sessionId = url.searchParams.get('sessionId') || ''
          return sendJson(res, 200, lifecycle.getSessionView(sessionId))
        }

        if (method === 'GET' && subPath === '/telemetry') {
          const vmId = url.searchParams.get('vmId') || manager.getDefaultVm()?.id || ''
          const win = (url.searchParams.get('window') || '1h') as TelemetryWindow
          const safeWin: TelemetryWindow = win === '1d' || win === '1w' ? win : '1h'
          return sendJson(res, 200, manager.telemetry.querySeries(vmId, safeWin))
        }

        if (method === 'GET' && subPath === '/bridge-status') {
          const vmId = url.searchParams.get('vmId') || manager.getDefaultVm()?.id || ''
          return sendJson(res, 200, await manager.getBridgeStatus(vmId))
        }

        if (method === 'GET' && subPath === '/audit') {
          await manager.drainAllAudits()
          const vmId = url.searchParams.get('vmId') || manager.getDefaultVm()?.id || ''
          const q = url.searchParams.get('q') || ''
          return sendJson(res, 200, { items: manager.telemetry.queryInterceptions(vmId, q) })
        }

        if (method === 'POST' && subPath === '/master') {
          const body = await readJsonBody<{ enabled: boolean }>(req)
          return sendJson(res, 200, await manager.setMasterEnabledAsync(Boolean(body.enabled)))
        }

        if (method === 'POST' && subPath === '/master/transition') {
          const body = await readJsonBody<{ target: 'on' | 'off' }>(req)
          const target = body.target === 'on' ? 'on' : 'off'
          return sendJson(res, 200, await manager.transitionMasterSwitch(target))
        }

        if (method === 'POST' && subPath === '/master/retry') {
          return sendJson(res, 200, await manager.retryMasterSwitch())
        }

        if (method === 'POST' && subPath === '/storage') {
          const body = await readJsonBody<{ workRoot: string }>(req)
          return sendJson(res, 200, manager.updateStorageDirectory(body.workRoot))
        }

        if (method === 'GET' && subPath === '/fs/browse') {
          const targetPath = url.searchParams.get('path') || ''
          const createSubdir = url.searchParams.get('mkdir') || undefined
          let picker: any
          try {
            picker =
              typeof (ctx as any)?.get === 'function'
                ? (ctx as any).get('directoryPicker')
                : (ctx as any)?.directoryPicker
          } catch {
            picker = undefined
          }
          const cap = typeof picker?.capability === 'function' ? picker.capability() : undefined
          return sendJson(res, 200, {
            ...manager.browseHostDirectories(targetPath, createSubdir),
            nativeAvailable: cap?.kind === 'native',
          })
        }

        if (method === 'POST' && subPath === '/fs/pick-directory') {
          let picker: any
          try {
            picker =
              typeof (ctx as any)?.get === 'function'
                ? (ctx as any).get('directoryPicker')
                : (ctx as any)?.directoryPicker
          } catch {
            picker = undefined
          }
          const cap = typeof picker?.capability === 'function' ? picker.capability() : undefined
          if (cap?.kind === 'native' && typeof cap.pick === 'function') {
            const picked = await cap.pick(AbortSignal.timeout(90_000))
            return sendJson(res, 200, {
              mode: 'native',
              cancelled: picked === null,
              path: picked ?? null,
            })
          }
          return sendJson(res, 200, {
            mode: 'browse',
            cancelled: false,
            path: null,
          })
        }

        if (method === 'POST' && subPath === '/network/config') {
          const body = await readJsonBody<{
            egressMode?: GlobalEgressMode
            subnetCidr?: string
            addRule?: { name: string; cidr: string }
            removeRuleId?: string
            resetDefaults?: boolean
          }>(req)
          return sendJson(res, 200, await manager.updateNetworkConfig(body))
        }

        if (method === 'POST' && subPath === '/infra/init') {
          const body = await readJsonBody<{ item?: InfraItemKey | 'all'; workRoot?: string }>(req)
          return sendJson(res, 200, await manager.initializeInfrastructure(body.item || 'all', body.workRoot))
        }

        if (method === 'POST' && subPath === '/workspace/init') {
          const body = await readJsonBody<{ workRoot: string; subnetCidr?: string }>(req)
          return sendJson(res, 200, await manager.initializeWorkspace(body.workRoot, body.subnetCidr))
        }

        if (method === 'POST' && subPath === '/default-vm') {
          const body = await readJsonBody<{ vmId: string }>(req)
          return sendJson(res, 200, manager.setDefaultVm(body.vmId))
        }

        if (method === 'POST' && subPath === '/templates/build') {
          const body = await readJsonBody<{ name?: string }>(req)
          return sendJson(res, 200, await manager.buildOfficialTemplate(body.name))
        }

        if (method === 'POST' && subPath === '/templates/clone') {
          const body = await readJsonBody<{ vmId: string; name: string }>(req)
          return sendJson(res, 200, await manager.cloneTemplateFromVm(body.vmId, body.name))
        }

        if (method === 'POST' && subPath === '/templates/import') {
          const body = await readJsonBody<{ archiveName: string; osLabel?: string }>(req)
          return sendJson(res, 200, await manager.importTemplateArchive(body.archiveName, body.osLabel))
        }

        if (method === 'POST' && subPath === '/templates/delete') {
          const body = await readJsonBody<{ templateId: string }>(req)
          return sendJson(res, 200, manager.deleteTemplate(body.templateId))
        }

        if (method === 'POST' && subPath === '/vms') {
          const body = await readJsonBody<{
            name: string
            templateId?: string
            cpuCount?: number
            memoryMB?: number
            diskGB?: number
            networkMode?: VmNetworkMode
            autoSeedHostCapabilities?: boolean
          }>(req)
          return sendJson(res, 200, await manager.createVm(body))
        }

        if (method === 'POST' && subPath === '/vms/initialize') {
          const body = await readJsonBody<{ vmId: string }>(req)
          return sendJson(res, 200, await manager.initializeInstance(body.vmId))
        }

        if (method === 'POST' && subPath === '/vms/delete') {
          const body = await readJsonBody<{ vmId: string }>(req)
          return sendJson(res, 200, await manager.deleteVm(body.vmId))
        }

        if (method === 'POST' && subPath === '/vms/power') {
          const body = await readJsonBody<{
            vmId: string
            action: 'start' | 'pause' | 'resume' | 'restart' | 'shutdown' | 'turnoff'
          }>(req)
          return sendJson(res, 200, await manager.powerAction(body.vmId, body.action))
        }

        if (method === 'POST' && subPath === '/vms/power-batch') {
          const body = await readJsonBody<{ action: 'hibernate-all' | 'wake-all' }>(req)
          const act = body.action === 'wake-all' ? 'wake-all' : 'hibernate-all'
          return sendJson(res, 200, await manager.batchPowerInitializedVms(act))
        }

        if (method === 'POST' && subPath === '/mounts/add') {
          const body = await readJsonBody<{
            vmId: string
            hostPath: string
            alias?: string
            mode: MountPermissionMode
          }>(req)
          return sendJson(res, 200, await manager.addMount(body.vmId, body.hostPath, body.alias, body.mode))
        }

        if (method === 'POST' && subPath === '/mounts/update') {
          const body = await readJsonBody<{
            vmId: string
            mountId: string
            hostPath?: string
            alias?: string
            mode: MountPermissionMode
          }>(req)
          return sendJson(res, 200, await manager.updateMount(body.vmId, body.mountId, body))
        }

        if (method === 'POST' && subPath === '/mounts/mode') {
          const body = await readJsonBody<{ vmId: string; mountId: string; mode: MountPermissionMode }>(req)
          return sendJson(res, 200, await manager.updateMountMode(body.vmId, body.mountId, body.mode))
        }

        if (method === 'POST' && subPath === '/mounts/remove') {
          const body = await readJsonBody<{ vmId: string; mountId: string }>(req)
          await manager.removeMount(body.vmId, body.mountId)
          return sendJson(res, 200, { ok: true })
        }

        if (method === 'POST' && subPath === '/mounts/remove-workspace') {
          const body = await readJsonBody<{ vmId: string; wsMountId: string }>(req)
          await manager.removeWorkspaceMountAsync(body.vmId, body.wsMountId)
          return sendJson(res, 200, { ok: true })
        }

        if (method === 'POST' && subPath === '/vms/capabilities/map') {
          const body = await readJsonBody<{
            vmId: string
            bucket: CapabilityBucket
            ids: string[]
            mapped: boolean
          }>(req)
          return sendJson(
            res,
            200,
            await manager.setInstanceCapabilityMapping(
              body.vmId,
              body.bucket,
              body.ids ?? [],
              Boolean(body.mapped),
            ),
          )
        }

        if (method === 'POST' && subPath === '/vms/agent-install-policy') {
          const body = await readJsonBody<{ vmId: string; allow: boolean }>(req)
          return sendJson(
            res,
            200,
            await manager.setInstanceAllowAgentInstall(body.vmId, Boolean(body.allow)),
          )
        }

        if (method === 'POST' && subPath === '/skills/toggle') {
          const body = await readJsonBody<{ name: string; enabled: boolean }>(req)
          return sendJson(res, 200, manager.toggleSkill(body.name, Boolean(body.enabled)))
        }

        if (method === 'POST' && subPath === '/mcps/update') {
          const body = await readJsonBody<{ name: string; enabled?: boolean; placement?: McpPlacement }>(req)
          return sendJson(res, 200, manager.updateMcp(body.name, body))
        }

        if (method === 'POST' && subPath === '/plugins/sync') {
          const body = await readJsonBody<{ packageName: string; install: boolean }>(req)
          return sendJson(res, 200, await manager.syncGuestPlugin(body.packageName, Boolean(body.install)))
        }

        if (method === 'GET' && subPath === '/market/search') {
          const vmId = url.searchParams.get('vmId') || manager.getDefaultVm()?.id || ''
          const q = url.searchParams.get('q') || ''
          return sendJson(res, 200, { items: await manager.searchVmPluginMarket(vmId, q) })
        }

        if (method === 'POST' && subPath === '/gateway/seed-from-host') {
          const body = await readJsonBody<{
            vmId: string
            skills?: string[]
            mcps?: string[]
          }>(req)
          const onlyNames =
            Array.isArray(body.skills) || Array.isArray(body.mcps)
              ? { skills: body.skills, mcps: body.mcps }
              : undefined
          return sendJson(res, 200, await manager.seedGatewayAssetsFromHost(body.vmId, onlyNames))
        }

        if (method === 'POST' && subPath === '/gateway/assets/remove') {
          const body = await readJsonBody<{ vmId: string; kind: 'skill' | 'mcp'; name: string }>(req)
          return sendJson(
            res,
            200,
            await manager.removeGatewayAsset(body.vmId, body.kind === 'mcp' ? 'mcp' : 'skill', body.name),
          )
        }

        if (method === 'POST' && subPath === '/gateway/plugins/install') {
          const body = await readJsonBody<{
            vmId: string
            spec: string
            title?: string
            description?: string
          }>(req)
          return sendJson(
            res,
            200,
            await manager.installVmPlugin(body.vmId, body.spec, {
              title: body.title,
              description: body.description,
              origin: 'market',
            }),
          )
        }

        if (method === 'POST' && subPath === '/gateway/plugins/uninstall') {
          const body = await readJsonBody<{ vmId: string; packageName: string }>(req)
          return sendJson(res, 200, await manager.uninstallVmPlugin(body.vmId, body.packageName))
        }

        if (method === 'POST' && subPath === '/gateway/groups/upsert') {
          const body = await readJsonBody<{
            vmId: string
            id?: string
            name: string
            description?: string
            prefixes?: string[]
            explicitItems?: string[]
          }>(req)
          return sendJson(res, 200, manager.upsertGatewayGroup(body.vmId, body))
        }

        if (method === 'POST' && subPath === '/gateway/groups/delete') {
          const body = await readJsonBody<{ vmId: string; groupId: string }>(req)
          return sendJson(res, 200, manager.deleteGatewayGroup(body.vmId, body.groupId))
        }

        if (method === 'POST' && subPath === '/gateway/templates/upsert') {
          const body = await readJsonBody<{
            vmId: string
            id?: string
            name: string
            description?: string
            mode?: 'all' | 'selected'
            groups?: string[]
            items?: string[]
          }>(req)
          return sendJson(res, 200, manager.upsertGatewayTemplate(body.vmId, body))
        }

        if (method === 'POST' && subPath === '/gateway/templates/delete') {
          const body = await readJsonBody<{ vmId: string; templateId: string }>(req)
          return sendJson(res, 200, manager.deleteGatewayTemplate(body.vmId, body.templateId))
        }

        if (method === 'POST' && subPath === '/gateway/default-template') {
          const body = await readJsonBody<{ vmId: string; templateId: string }>(req)
          return sendJson(res, 200, manager.setGatewayDefaultTemplate(body.vmId, body.templateId))
        }

        if (method === 'POST' && subPath === '/gateway/session/mutate') {
          const body = await readJsonBody<{
            vmId: string
            sessionId: string
            action: 'add' | 'remove' | 'switch_template'
            groups?: string[]
            items?: string[]
            templateId?: string
            resetOverlay?: boolean
            conversationTitle?: string
          }>(req)
          return sendJson(res, 200, manager.mutateGatewaySession(body.vmId, body.sessionId, body))
        }

        if (method === 'POST' && subPath === '/session/bind') {
          const body = await readJsonBody<{ sessionId: string; vmId: string | null; cwd?: string }>(req)
          if (!body.vmId) {
            return sendJson(res, 200, await lifecycle.clearSessionBinding(body.sessionId))
          }
          return sendJson(res, 200, await lifecycle.bindSessionToVm(body.sessionId, body.vmId, body.cwd))
        }

        if (method === 'POST' && subPath === '/session/simulate-boot') {
          const body = await readJsonBody<{ sessionId: string; vmId?: string }>(req)
          const vm =
            (body.vmId ? manager.getVm(body.vmId) : manager.getDefaultVm()) ?? manager.getSnapshot().vms[0]
          if (!vm) return sendJson(res, 404, { error: 'No VM available' })
          await lifecycle.bindSessionToVm(body.sessionId, vm.id)
          if (vm.state === 'running') {
            await manager.powerAction(vm.id, 'pause')
          }
          const fakeAgent = {
            session: {
              id: body.sessionId,
              append: () => {},
            },
          }
          await lifecycle.handlePreStep({ agent: fakeAgent }, async () => ({ ok: true }))
          return sendJson(res, 200, lifecycle.getSessionView(body.sessionId))
        }

        return sendJson(res, 404, { error: `Unknown endpoint: ${method} ${subPath}` })
      } catch (err) {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  return () => {
    manager.off('state', onState)
    lifecycle.off('session', onSession)
    for (const res of sseClients) res.end()
    sseClients.clear()
    disposeRoute()
  }
}
