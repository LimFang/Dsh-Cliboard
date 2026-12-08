/** Mac Host plugin that connects the browser panel to one research state service. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { RESEARCH_ROUTE } from './route.ts'

/** Authenticated Fetch routes are owned by the Host Connection. */
export const inject = ['connection']

/** Host-only service address and operator credential. */
export interface Config {
  endpoint: string
  operatorToken: string
}

/**
 * Mount the panel's read-only route. The operator credential stays on the Host.
 * @param ctx - Web Host context.
 * @param config - service origin and operator token.
 */
export function apply(ctx: Context, config: Config): void {
  const endpoint = new URL(config.endpoint)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('Research state endpoint must be an HTTP(S) origin without credentials')
  }
  if (!/^[A-Za-z0-9._~+/=-]{24,256}$/.test(config.operatorToken ?? '')) {
    throw new Error('Configure a research state operator token on the Host')
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: RESEARCH_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const { searchParams } = new URL(request.url)
      const id = searchParams.get('id')
      const artifact = searchParams.get('artifact')
      const offset = searchParams.get('offset')
      if (id !== null && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id) ||
          artifact !== null && (!id || !/^(config|log|result|patch)$/.test(artifact))) {
        return Response.json({ error: 'Invalid research query' }, { status: 400 })
      }
      const path = artifact ? `/v1/attempts/${id}/artifacts/${artifact}` : id ? `/v1/tasks/${id}` : '/v1/tasks'
      const url = new URL(path, endpoint)
      if (offset !== null) url.searchParams.set('offset', offset)
      try {
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${config.operatorToken}` },
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
          redirect: 'error',
        })
        return new Response(response.body, {
          status: response.status,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        })
      } catch (error) {
        ctx.logger.warn('Research state service request failed', error)
        return Response.json({ error: 'Research state service is unavailable' }, { status: 502 })
      }
    },
  }), 'research dashboard: owner-only state route')
}
