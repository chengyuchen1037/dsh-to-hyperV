import { userInfo } from 'node:os'
import { GATEWAY_SKILLS_GUEST_ROOT, HOST_ONLY_INTERNAL_SKILLS } from '../shared/constants.ts'
import { parseVmIdFromHandle, sanitizeHostLeakage, sanitizeMountAlias } from '../shared/paths.ts'
import type { HypervManager } from './backend.ts'
import {
  appendSessionInjectionEvent,
  expandSessionCapabilitySurface,
  readVmStandaloneSkillMarkdown,
} from './capability-gateway.ts'

function currentHostUsername(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USERNAME || process.env.USER || ''
  }
}

function safeGetService(ctxLike: any, key: string): any {
  if (!ctxLike) return undefined
  if (typeof ctxLike.get === 'function') {
    try {
      return ctxLike.get(key)
    } catch {
      return undefined
    }
  }
  try {
    return ctxLike[key]
  } catch {
    return undefined
  }
}

/**
 * Attaches an official DSH `agent.ctx.skills.registerProvider(...)` scoped override on
 * Hyper-V bound agents backed by the VM's standalone `/var/lib/dsh-hv/gateway/skills/` snapshot
 * and filtered per `sessionId` by the Sandbox Intelligent Capability Router:
 * 1. Serves Skills exclusively from the VM's copied/installed standalone snapshot — host skill
 *    deletions or edits after VM creation have ZERO effect on the VM!
 * 2. Enforces per-`sessionId` active exposure (`modelInvocable: true` only for skills active in
 *    this session's router overlay; `userInvocable: true` preserved for human `/skill` gestures).
 * 3. Shadows all unexposed or host-only skills with `modelInvocable: false` so `<available_skills>`
 *    stays compact, and logs `skill_loaded` strictly under the root `sessionId`'s ledger.
 */
export function attachAgentScopedSkillBridge(
  rootCtx: Dsh.Context,
  agent: Dsh.Agent | undefined,
  manager: HypervManager,
  getSelection: (session: Dsh.Session | undefined) => { host: string; cwd: string } | undefined,
  describeCaller?: (agent: Dsh.Agent | undefined) => {
    rootSessionId: string
    conversationTitle: string
    agentLabel: string
  },
): void {
  const agentSkills = safeGetService((agent as any)?.ctx, 'skills')
  if (!agentSkills || typeof agentSkills.registerProvider !== 'function') return

  const selNow = getSelection(agent?.session)
  const vmIdNow = parseVmIdFromHandle(selNow?.host)
  if (!vmIdNow) {
    detachAgentScopedSkillBridge(agent)
    return
  }

  if ((agent as any).__hypervSkillBridgeVmId === vmIdNow && (agent as any).__hypervSkillBridgeOff) {
    return
  }
  detachAgentScopedSkillBridge(agent)

  const rootSkills: any = safeGetService(rootCtx, 'skills')

  const resolveCallerMeta = () => {
    if (describeCaller) return describeCaller(agent)
    const sid = agent?.session?.id ?? agent?.session?.header?.id ?? 'sandbox-session'
    const title = agent?.session?.header?.title || `对话 ${sid.slice(0, 8)}`
    return { rootSessionId: sid, conversationTitle: title, agentLabel: '主 Agent (lead)' }
  }

  try {
    let invalidateFn: (() => void) | null = null
    const offProvider = agentSkills.registerProvider((control: { invalidate?: () => void }) => {
      invalidateFn = typeof control?.invalidate === 'function' ? control.invalidate : null
      return {
        name: 'hyperv-sandbox-skills',
        async list(options: { signal?: AbortSignal } = {}) {
          const sel = getSelection(agent?.session)
          const vmId = parseVmIdFromHandle(sel?.host)
          const vm = vmId ? manager.getVmRef(vmId) : undefined
          if (!vm) return []

          const caller = resolveCallerMeta()
          const surface = expandSessionCapabilitySurface(
            vm,
            caller.rootSessionId,
            caller.conversationTitle,
            sel?.cwd,
          )

          const candidates: any[] = []
          const seen = new Set<string>()

          // 1. Standalone VM-owned skills (from `/var/lib/dsh-hv/gateway/skills/`)
          for (const vmSk of vm.gateway.skills) {
            seen.add(vmSk.name)
            const modelExposed = surface.activeSkillNames.has(vmSk.name)
            candidates.push({
              name: vmSk.name,
              description: vmSk.description || `Sandbox skill ${vmSk.name}`,
              ...(vmSk.whenToUse ? { whenToUse: vmSk.whenToUse } : {}),
              invocation: {
                modelInvocable: modelExposed,
                // Preserve explicit human `/skill-name` gesture for skills present in this VM
                userInvocable: true,
              },
              source: 'custom',
              provider: 'hyperv-sandbox-skills',
              rank: 40,
              locator: { name: vmSk.name, allowed: true, inVmSnapshot: true },
            })
          }

          // 2. Shadow any global host skills NOT present in this VM's snapshot so host-only or
          // newly added host skills never leak into this isolated VM!
          if (rootSkills && typeof rootSkills.list === 'function') {
            try {
              const hostSummaries: Array<{ name: string; description: string }> = await rootSkills.list({
                cwd: process.cwd(),
                signal: options.signal,
              })
              for (const hs of hostSummaries) {
                if (seen.has(hs.name)) continue
                seen.add(hs.name)
                candidates.push({
                  name: hs.name,
                  description: hs.description || `Host skill ${hs.name}`,
                  invocation: { modelInvocable: false, userInvocable: false },
                  source: 'custom',
                  provider: 'hyperv-sandbox-skills',
                  rank: 40,
                  locator: { name: hs.name, allowed: false, inVmSnapshot: false },
                })
              }
            } catch {
              // Ignore host skill enumeration error
            }
          }

          for (const internalName of HOST_ONLY_INTERNAL_SKILLS) {
            if (seen.has(internalName)) continue
            seen.add(internalName)
            candidates.push({
              name: internalName,
              description: 'Host-only internal skill',
              invocation: { modelInvocable: false, userInvocable: false },
              source: 'custom',
              provider: 'hyperv-sandbox-skills',
              rank: 40,
              locator: { name: internalName, allowed: false, inVmSnapshot: false },
            })
          }

          return candidates
        },

        async get(candidate: { name: string }) {
          const sel = getSelection(agent?.session)
          const vmId = parseVmIdFromHandle(sel?.host)
          const vm = vmId ? manager.getVmRef(vmId) : undefined
          if (!vm || !vmId) return undefined

          const vmSkill = vm.gateway.skills.find((s) => s.name === candidate.name)
          if (!vmSkill) {
            return {
              name: candidate.name,
              description: 'Not installed in this sandbox VM snapshot',
              invocation: { modelInvocable: false, userInvocable: false },
              source: 'custom',
              provider: 'hyperv-sandbox-skills',
              content: '',
            }
          }

          const caller = resolveCallerMeta()
          const surface = expandSessionCapabilitySurface(
            vm,
            caller.rootSessionId,
            caller.conversationTitle,
            sel?.cwd,
          )
          const standalone = readVmStandaloneSkillMarkdown(manager.getWorkRoot(), vm, candidate.name)
          const safeName = sanitizeMountAlias(candidate.name, candidate.name)
          const guestSkillDir = vmSkill.guestPath || `${GATEWAY_SKILLS_GUEST_ROOT}/${safeName}`
          const primaryCwd = sel?.cwd || manager.getPrimaryGuestCwd(vmId)
          const hostUser = currentHostUsername()

          let cleanContent = standalone?.body || `# ${vmSkill.name}\n\n${vmSkill.description}`
          cleanContent = sanitizeHostLeakage(cleanContent, primaryCwd, hostUser)

          appendSessionInjectionEvent(surface.ledger, {
            kind: 'skill_loaded',
            targetId: `skill:${candidate.name}`,
            summary: `加载独立 Skill 副本正文：${candidate.name}`,
            detail: `从沙箱独立路径 ${guestSkillDir}/SKILL.md 注入 ${cleanContent.length} 字符`,
            agentLabel: caller.agentLabel,
          })
          manager.recordSingleCapabilityExposure(
            vmId,
            'skills',
            candidate.name,
            caller.rootSessionId,
            caller.conversationTitle,
          )
          manager.persistGatewayQuietly()

          return {
            name: vmSkill.name,
            description: standalone?.description || vmSkill.description,
            ...(standalone?.whenToUse ? { whenToUse: standalone.whenToUse } : {}),
            invocation: {
              modelInvocable: surface.activeSkillNames.has(vmSkill.name),
              userInvocable: true,
            },
            source: 'custom',
            provider: 'hyperv-sandbox-skills',
            resourceBase: { kind: 'directory' as const, path: guestSkillDir },
            content: cleanContent,
          }
        },
      }
    })

    const onStateChange = () => {
      try {
        invalidateFn?.()
      } catch {
        // Ignore cache invalidation error after disposal
      }
    }
    manager.on('state', onStateChange)
    ;(agent as any).__hypervSkillBridgeInvalidate = () => {
      try {
        invalidateFn?.()
      } catch {
        // Ignore
      }
    }
    ;(agent as any).__hypervSkillBridgeVmId = vmIdNow
    ;(agent as any).__hypervSkillBridgeOff = () => {
      manager.off('state', onStateChange)
      try {
        offProvider()
      } catch {
        // Ignore provider teardown error
      }
      delete (agent as any).__hypervSkillBridgeInvalidate
      delete (agent as any).__hypervSkillBridgeOff
      delete (agent as any).__hypervSkillBridgeVmId
    }
  } catch {
    // Ignore if test double does not implement full SkillRegistry
  }
}

export function invalidateAgentSkillBridge(agent: Dsh.Agent | undefined): void {
  const fn = (agent as any)?.__hypervSkillBridgeInvalidate
  if (typeof fn === 'function') fn()
}

export function detachAgentScopedSkillBridge(agent: Dsh.Agent | undefined): void {
  const off = (agent as any)?.__hypervSkillBridgeOff
  if (typeof off === 'function') {
    off()
  }
}
