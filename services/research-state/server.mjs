import { createHash, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { openState } from './database.mjs'
import { identifier, object, RequestError, runEvent, taskDefinition } from './protocol.mjs'

const BODY_LIMIT = 32 * 1024
const PREVIEW_LIMIT = 32 * 1024
const PAGE_SIZE = 20
const hash = value => createHash('sha256').update(value).digest()

function credentials(operator, workers) {
  const entries = [[null, operator], ...Object.entries(workers)]
  return entries.map(([project, token]) => {
    if (project !== null) identifier(project, 'worker project')
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{24,256}$/.test(token) ||
        entries.filter(entry => entry[1] === token).length !== 1) {
      throw new Error('Operator and project tokens must be distinct, with 24–256 bearer-token characters')
    }
    return { project, digest: hash(token) }
  })
}

async function readJson(request) {
  const chunks = []
  let size = 0
  // Keep the HTTP response writable while rejecting a request mid-body.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new RequestError(413, 'Metadata exceeds 32 KiB')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new RequestError(400, 'Invalid JSON', { cause: error })
  }
}

function send(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(data))
}

async function preview(stores, ref, tail) {
  const store = stores.get(ref.store)
  if (!store) throw new RequestError(404, 'Artifact store is unavailable')
  let file
  try {
    const root = await realpath(store)
    const path = await realpath(resolve(root, ref.path))
    const rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new RequestError(404, 'Artifact is outside its configured store')
    }
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = await file.stat()
    if (!stats.isFile()) throw new RequestError(404, 'Artifact preview requires a file')
    const buffer = Buffer.alloc(Math.min(stats.size, PREVIEW_LIMIT))
    const position = tail ? Math.max(0, stats.size - PREVIEW_LIMIT) : 0
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
    return { text: buffer.toString('utf8', 0, bytesRead), truncated: stats.size > PREVIEW_LIMIT }
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError(404, 'Artifact file is unavailable')
  } finally {
    await file?.close()
  }
}

function offsetOf(url) {
  const offset = Number(url.searchParams.get('offset') ?? '0')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError(400, 'Invalid offset')
  return offset
}

/** Creates the independently deployable metadata HTTP server. */
export function createStateServer({ database, operatorToken, workerTokens = {}, artifactStores = {} }) {
  const identities = credentials(operatorToken, object(workerTokens, 'worker token map'))
  const stores = new Map(Object.entries(object(artifactStores, 'artifact store map')).map(([id, path]) => {
    identifier(id, 'store id')
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Artifact stores require absolute roots')
    return [id, path]
  }))
  const state = openState(database)
  const server = createServer({ requestTimeout: 30_000 }, async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost')
      const { pathname } = url
      if (request.method === 'GET' && pathname === '/healthz') return send(response, 200, { ok: true })

      const header = request.headers.authorization ?? ''
      const digest = hash(header.startsWith('Bearer ') ? header.slice(7) : '')
      const identity = identities.find(candidate => timingSafeEqual(digest, candidate.digest))
      if (!identity) throw new RequestError(401, 'Bearer token required')
      const { project } = identity

      if (request.method === 'POST' && pathname === '/v1/tasks') {
        const task = taskDefinition(await readJson(request))
        if (project !== null && project !== task.project) throw new RequestError(403, 'Project token cannot register this task')
        state.register(task)
        return send(response, 200, { id: task.id })
      }
      if (request.method === 'POST' && pathname === '/v1/events') {
        const duplicate = state.report(runEvent(await readJson(request)), project)
        return send(response, 200, { duplicate })
      }
      if (request.method !== 'GET') throw new RequestError(404, 'Unknown route')
      if (project !== null) throw new RequestError(403, 'Operator token required')

      if (pathname === '/v1/tasks') {
        const filter = url.searchParams.get('project')
        if (filter !== null) identifier(filter, 'project')
        const offset = offsetOf(url)
        const tasks = state.list(filter, offset, PAGE_SIZE + 1)
        return send(response, 200, { tasks: tasks.slice(0, PAGE_SIZE), more: tasks.length > PAGE_SIZE })
      }
      const taskMatch = /^\/v1\/tasks\/([^/]+)$/.exec(pathname)
      if (taskMatch) {
        const details = state.details(identifier(taskMatch[1], 'task id'), offsetOf(url), PAGE_SIZE + 1)
        const { attempts } = details
        return send(response, 200, { ...details, attempts: attempts.slice(0, PAGE_SIZE), more: attempts.length > PAGE_SIZE })
      }
      const artifactMatch = /^\/v1\/attempts\/([^/]+)\/artifacts\/(config|log|result|patch)$/.exec(pathname)
      if (artifactMatch) {
        const [, attemptId, name] = artifactMatch
        const ref = state.artifact(identifier(attemptId, 'attempt id'), name)
        return send(response, 200, await preview(stores, ref, name === 'log'))
      }
      throw new RequestError(404, 'Unknown route')
    } catch (error) {
      if (!(error instanceof RequestError)) console.error('Research state request failed', error)
      if (error.status === 413) response.setHeader('Connection', 'close')
      send(response, error instanceof RequestError ? error.status : 500, {
        error: error instanceof RequestError ? error.message : 'State service request failed',
      })
    }
  })
  server.on('close', () => state.close())
  return server
}
