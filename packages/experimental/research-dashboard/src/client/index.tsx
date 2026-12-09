/** Registers the research dashboard in the existing sidebar and global panel. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconFlatListOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { RESEARCH_ROUTE } from '../route.ts'
import { ResearchPage } from './page.tsx'
import { en, NS, zh } from './locales.ts'
import { HostPage } from './host-page.tsx'
import { HostStore } from './host-store.ts'

const PANEL = 'research-tasks' as MainPanelId
const HOST_PANEL = 'host-cli-sessions' as MainPanelId

/** Sidebar and panel registrations require the locale and Slot registries. */
export const inject = ['locale', 'slots'] as const

function ResearchIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconFlatListOutlineRegular size={size} />
}

/**
 * Register panel contributions for the lifetime of this plugin.
 * @param ctx - browser composition.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'research dashboard: dictionaries')
  const t = ctx.locale.bind(NS)
  const hosts = new HostStore()
  ctx.effect(() => {
    hosts.start()
    return () => { hosts.dispose() }
  }, 'host CLI: automatic parallel discovery')
  ctx.effect(function* () {
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: HOST_PANEL, locale: NS,
      inject: () => ({
        getHostState: hosts.getSnapshot, subscribeHostState: hosts.subscribe,
        refresh: hosts.refresh, add: hosts.add, remove: hosts.remove, rename: hosts.rename,
      }),
    }, HostPage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: HOST_PANEL, order: 24, locale: NS, label: () => t('cliTitle'),
    }, ResearchIcon))
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL,
      locale: NS,
      inject: () => ({
        read: async <T,>(query: URLSearchParams, signal: AbortSignal): Promise<T> => {
          const url = new URL(RESEARCH_ROUTE.slice(1), document.baseURI)
          url.search = query.toString()
          const response = await fetch(url, { signal, cache: 'no-store' })
          if (!response.ok) throw new Error(`Research state HTTP ${response.status}`)
          return response.json() as Promise<T>
        },
      }),
    }, ResearchPage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: PANEL, order: 25, locale: NS, label: () => t('title'),
    }, ResearchIcon))
  }, 'research dashboard: panel')
}
