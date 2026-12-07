#!/usr/bin/env node
/**
 * Lightweight guest-side plugin & stdio MCP host running inside the Linux VM
 * (vsock port 5004). Executes synced third-party DSH host plugins and VM-local
 * stdio MCP servers confined to `/workspace/*` with zero host credentials.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PLUGINS_DIR = process.env.DSH_HV_PLUGINS_DIR || '/var/lib/dsh-hv/plugins'
const WORKSPACE_CWD = process.env.DSH_HV_WORKSPACE || '/workspace'
const LISTEN_PORT = Number(process.env.DSH_HV_CORDIS_PORT || 5004)
const LISTEN_HOST = process.env.DSH_HV_CORDIS_HOST || '127.0.0.1'

class GuestToolRegistry {
  constructor() {
    this.tools = new Map()
    this.promptSections = []
    this.plugins = []
  }

  async reload() {
    this.tools.clear()
    this.promptSections = []
    this.plugins = []
    if (!existsSync(PLUGINS_DIR)) return

    for (const entry of readdirSync(PLUGINS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(PLUGINS_DIR, entry.name)
      const pkgPath = join(dir, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        const mainRel = pkg.main || 'index.js'
        const mod = await import(pathToFileURL(join(dir, mainRel)).href)
        let exportedCount = 0
        const miniCtx = {
          logger: console,
          tools: {
            register: (def) => {
              if (def && typeof def.name === 'string') {
                this.tools.set(def.name, def)
                exportedCount += 1
              }
              return () => this.tools.delete(def?.name)
            },
          },
          systemPrompt: {
            section: (sec) => {
              if (sec && typeof sec.name === 'string') {
                this.promptSections.push(sec)
              }
            },
          },
          workingDirectory: {
            get: () => WORKSPACE_CWD,
          },
        }
        const applyFn = mod.apply || mod.default?.apply
        if (typeof applyFn === 'function') {
          await applyFn(miniCtx, {})
        }
        this.plugins.push({
          packageName: pkg.name || entry.name,
          status: 'active',
          exportedTools: exportedCount,
          diagnostic: null,
        })
      } catch (err) {
        this.plugins.push({
          packageName: entry.name,
          status: 'error',
          exportedTools: 0,
          diagnostic: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  listTools() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
    }))
  }

  async invokeTool(name, args) {
    const def = this.tools.get(name)
    if (!def) throw new Error(`Guest tool not found: ${name}`)
    const fn = def.execute || def.handler
    if (typeof fn !== 'function') throw new Error(`Guest tool ${name} is not executable`)
    return await fn({ arguments: args, cwd: WORKSPACE_CWD })
  }
}

const registry = new GuestToolRegistry()
await registry.reload()

const server = createServer((socket) => {
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', async (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let req
      try {
        req = JSON.parse(line)
      } catch (err) {
        socket.write(JSON.stringify({ error: String(err) }) + '\n')
        continue
      }
      try {
        let result
        switch (req.method) {
          case 'ping':
            result = { ok: true, cwd: WORKSPACE_CWD, plugins: registry.plugins.length }
            break
          case 'plugins.list':
            result = registry.plugins
            break
          case 'plugins.reload':
            await registry.reload()
            result = { ok: true, plugins: registry.plugins }
            break
          case 'tools.list':
            result = registry.listTools()
            break
          case 'tools.call':
            result = await registry.invokeTool(req.params?.name, req.params?.arguments ?? {})
            break
          default:
            throw new Error(`Unknown method: ${req.method}`)
        }
        socket.write(JSON.stringify({ id: req.id, result }) + '\n')
      } catch (err) {
        socket.write(
          JSON.stringify({ id: req.id, error: err instanceof Error ? err.message : String(err) }) + '\n',
        )
      }
    }
  })
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.error(`[hv-cordis-host] listening on ${LISTEN_HOST}:${LISTEN_PORT}`)
})
