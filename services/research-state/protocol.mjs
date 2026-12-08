/** Validates the metadata accepted by the research state service. */
export class RequestError extends Error {
  constructor(status, message, options) {
    super(message, options)
    this.status = status
  }
}

export const ARTIFACT_NAMES = ['config', 'log', 'result', 'patch']

export function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, `${name} must be an object`)
  }
  return value
}

function string(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new RequestError(400, `${name} must be a nonempty string of at most ${max} characters`)
  }
  return value
}

export function identifier(value, name) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(value)) {
    throw new RequestError(400, `Invalid ${name}`)
  }
  return value
}

function fields(value, name, parse, max = 24) {
  const keys = Object.keys(object(value, name)).sort()
  if (keys.length > max) throw new RequestError(400, `Too many ${name} fields`)
  return Object.fromEntries(keys.map(key => [identifier(key, name), parse(value[key], key)]))
}

export function taskDefinition(value) {
  const task = object(value, 'task')
  return {
    id: identifier(task.id, 'task id'),
    project: identifier(task.project, 'project'),
    title: string(task.title, 'title', 240),
    dimensions: fields(task.dimensions ?? {}, 'dimensions', (item, key) => string(item, key, 160)),
  }
}

function artifact(value) {
  const ref = object(value, 'artifact')
  const path = string(ref.path, 'artifact path', 1024)
  if (path.includes('\\') || path.includes('\0') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new RequestError(400, 'Artifact path must be relative to its store')
  }
  return { store: identifier(ref.store, 'artifact store'), path }
}

function result(value) {
  if (typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean') return value
  return string(value, 'result value', 240)
}

export function runEvent(value) {
  const event = object(value, 'event')
  const { sequence, kind } = event
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new RequestError(400, 'Invalid event sequence')
  const base = {
    taskId: identifier(event.taskId, 'task id'),
    attemptId: identifier(event.attemptId, 'attempt id'),
    sequence,
    kind,
    occurredAt: event.occurredAt === undefined ? undefined : new Date(timestamp(event.occurredAt)).toISOString(),
  }
  const artifacts = fields(event.artifacts ?? {}, 'artifacts', artifact, ARTIFACT_NAMES.length)
  if (Object.keys(artifacts).some(name => !ARTIFACT_NAMES.includes(name))) {
    throw new RequestError(400, 'Unknown artifact name')
  }
  switch (kind) {
    case 'started': {
      const execution = object(event.execution ?? {}, 'execution')
      const metadata = {}
      for (const name of ['repo', 'commit', 'snapshot', 'imageDigest', 'agent', 'host', 'parentAttemptId']) {
        if (Object.hasOwn(execution, name)) metadata[name] = string(execution[name], name, 512)
      }
      return { ...base, execution: metadata, artifacts }
    }
    case 'heartbeat':
      return base
    case 'progress':
      return { ...base, message: string(event.message, 'progress message', 500), artifacts }
    case 'completed':
      return { ...base, results: fields(event.results ?? {}, 'results', result), artifacts }
    case 'failed': {
      const failure = object(event.failure, 'failure')
      const stage = failure.stage === undefined ? null : string(failure.stage, 'failure stage', 160)
      const exitCode = failure.exitCode ?? null
      if (exitCode !== null && !Number.isSafeInteger(exitCode)) throw new RequestError(400, 'Invalid exit code')
      return {
        ...base, failure: { summary: string(failure.summary, 'failure summary', 1000), stage, exitCode }, artifacts,
      }
    }
    default:
      throw new RequestError(400, 'Unknown event kind')
  }
}

function timestamp(value) {
  const text = string(value, 'event timestamp', 32)
  const time = Date.parse(text)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(text) || !Number.isFinite(time)) {
    throw new RequestError(400, 'Expected a UTC ISO 8601 event timestamp')
  }
  return time
}
