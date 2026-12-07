import * as React from 'react'
import { PANEL_ID } from '../shared/constants.ts'
import { HypervControlCenter } from './ControlCenter.tsx'
import {
  ComposerRouterCapsule,
  HeroVmSelector,
  HypervPermissionSlot,
  SessionBootInlineRow,
  SessionHeaderPill,
} from './ConversationWidgets.tsx'
import { en, NS, zh } from './i18n.ts'
import { CSS } from './styles.ts'

function SandboxCubeIcon({ size = 18 }: { size?: number }): React.ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3L20 7.6V16.4L12 21L4 16.4V7.6L12 3Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="M12 12L20 7.6M12 12L4 7.6M12 12V21"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2" fill="var(--dsw-static-deepseek-500, rgb(65, 118, 230))" />
    </svg>
  )
}

export default {
  inject: ['slots', 'locale'],

  apply(ctx: any): void {
    ctx.effect(() => ctx.locale?.register?.(NS, { zh, en }), `${NS}: locale`)

    ctx.effect(() => {
      if (typeof document === 'undefined') return () => {}
      const marker = `${NS}/client.css`
      if (document.querySelector(`style[data-plugin-css="${marker}"]`)) return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = marker
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }, `${NS}: styles`)

    const t = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : (k: string) => zh[k] || k

    // 1. Sidebar entry + main workspace panel
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        },
        HypervControlCenter,
      ),
    )

    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 15,
          locale: NS,
          label: () => t('panel.title'),
        },
        SandboxCubeIcon,
      ),
    )

    // 2. Conversation hero VM selector
    ctx.slots.inject('conversation.hero.options', () =>
      ctx.slots.register(
        {
          name: 'conversation.hero.options',
          id: 'hyperv-vm-option',
          order: 10,
          locale: NS,
        },
        HeroVmSelector,
      ),
    )

    // 3. Conversation session header pill tag
    ctx.slots.inject('conversation.session.header.actions', () =>
      ctx.slots.register(
        {
          name: 'conversation.session.header.actions',
          id: 'hyperv-header-tag',
          order: -10,
          locale: NS,
        },
        SessionHeaderPill,
      ),
    )

    // 4. Hide bottom permission selector when session is bound to Hyper-V
    const injectedPermissionProps = {
      remoteExecute: (sessionId: string, command: string) =>
        ctx.remote?.commands?.execute?.(sessionId, command, []),
    }
    ctx.slots.inject('conversation.input.permission', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.permission',
          id: 'hyperv-permission-guard',
          priority: -100,
          locale: NS,
          inject: () => injectedPermissionProps,
        },
        HypervPermissionSlot,
      ),
    )

    // 5. Lightweight Per-Session Capability Router Template Capsule in Composer Left
    ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.left',
          id: 'hyperv-router-capsule',
          order: 35,
          locale: NS,
        },
        ComposerRouterCapsule,
      ),
    )

    // 6. Single full-width on-demand VM wake / master-switch-blocked bar above composer
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'hyperv-boot-status',
          order: -50,
          locale: NS,
        },
        SessionBootInlineRow,
      ),
    )
  },
}
