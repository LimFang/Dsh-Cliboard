/** Host routes for research state and read-only local or SSH CLI observations. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { HOST_CLI_ROUTE, RESEARCH_ROUTE } from './route.ts'
import { HostCliService, hostCliDirectory } from './host/service.ts'

/** Authenticated Fetch routes are owned by the Host Connection. */
export const inject = ['connection']

/** Host-only service address and operator credential. */
export interface Config {
  endpoint?: string
  operatorToken?: string
  hostCliDirectory?: string
  hostCliPython?: string
  hostCliTimeoutMs?: number
  hostCliRefreshMs?: number
}

/**
 * Mount the panel's read-only route. The operator credential stays on the Host.
 * @param ctx - Web Host context.
 * @param config - service origin and operator token.
 */
export function apply(ctx: Context, config: Config): void {
  const refreshIntervalMs = config.hostCliRefreshMs ?? 15000
  if (!Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs < 5000 || refreshIntervalMs > 300_000) {
    throw new Error('Host inspection refresh interval must be between 5 and 300 seconds')
  }
  const inspector = new HostCliService({
    directory: hostCliDirectory(config.hostCliDirectory), python: config.hostCliPython ?? 'python3',
    timeoutMs: config.hostCliTimeoutMs ?? 20000, refreshIntervalMs,
  })
  ctx.effect(() => () => inspector.dispose(), 'host CLI: collector lifetime')
  ctx.effect(() => ctx.connection.fetch.register({
    path: HOST_CLI_ROUTE,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      // Host Connection checks the browser Origin against the listener authority.
      if (request.method !== 'GET' && !request.headers.has('origin')) {
        return Response.json({ error: 'A same-origin request is required' }, { status: 403 })
      }
      try { return await inspector.fetch(request) }
      catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Host inspection failed' }, { status: 502, headers: { 'Cache-Control': 'no-store' } })
      }
    },
  }), 'host CLI: owner-only inspection route')
  const endpoint = config.endpoint === undefined ? undefined : new URL(config.endpoint)
  if (endpoint && (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)) {
    throw new Error('Research state endpoint must be an HTTP(S) origin without credentials')
  }
  if (endpoint && !/^[A-Za-z0-9._~+/=-]{24,256}$/.test(config.operatorToken ?? '')) {
    throw new Error('Configure a research state operator token on the Host')
  }
  if (config.operatorToken && !endpoint) throw new Error('Configure a research state endpoint with its operator token')
  ctx.effect(() => ctx.connection.fetch.register({
    path: RESEARCH_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (!endpoint) return Response.json({ error: 'Research state service is not configured' }, { status: 503 })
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
