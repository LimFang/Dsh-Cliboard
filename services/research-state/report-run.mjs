import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { identifier, object, runEvent, taskDefinition } from './protocol.mjs'

const [manifestPath, separator, ...command] = process.argv.slice(2)
const replay = manifestPath === '--replay'

if ((!replay && (!manifestPath || separator !== '--' || !command.length)) || (replay && (!separator || command.length))) {
  console.error('Usage: node report-run.mjs manifest.json -- command [args...]\n       node report-run.mjs --replay spool.jsonl')
  process.exit(2)
}

const token = process.env.DSH_RESEARCH_WORKER_TOKEN
const url = new URL(process.env.DSH_RESEARCH_URL ?? 'http://127.0.0.1:8098')
if (!token) throw new Error('Set DSH_RESEARCH_WORKER_TOKEN')
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
  throw new Error('DSH_RESEARCH_URL must be an HTTP(S) service URL without credentials')
}

async function post(route, payload) {
  const response = await fetch(new URL(route, url), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  })
  if (!response.ok) throw new Error(`${route} HTTP ${response.status}: ${await response.text()}`)
  await response.body?.cancel()
}

if (replay) {
  const entries = (await readFile(separator, 'utf8')).trimEnd().split('\n')
  for (const line of entries) {
    const { route, payload } = JSON.parse(line)
    if (!['/v1/tasks', '/v1/events'].includes(route)) throw new Error('Invalid spool route')
    await post(route, payload)
  }
  console.log(`Replayed ${entries.length} reports`)
} else {
  process.exitCode = await run()
}

async function run() {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const task = taskDefinition(manifest.task)
  const store = identifier(manifest.store, 'store')
  const attemptId = randomUUID()
  const root = resolve(manifest.artifactRoot)
  const outputs = Object.fromEntries(Object.entries(object(manifest.outputs ?? {}, 'outputs')).map(
    ([name, path]) => [name, { store, path: `${task.project}/${task.id}/${attemptId}/${path}` }],
  ))
  const prefix = `${task.project}/${task.id}/${attemptId}`
  const output = join(root, ...prefix.split('/'))
  await mkdir(output, { recursive: true, mode: 0o700 })

  const logPath = join(output, 'run.log')
  const spoolPath = join(output, 'reports.jsonl')
  const log = openSync(logPath, 'wx', 0o600)
  const spool = openSync(spoolPath, 'wx', 0o600)
  // Report metadata can be replayed by another process after the command exits.
  const pending = []
  let flushing
  let didFail = false
  let sequence = 0

  function flush() {
    if (flushing) return flushing
    flushing = (async () => {
      while (pending.length) {
        const { route, payload } = pending[0]
        try {
          await post(route, payload)
        } catch (error) {
          if (!didFail) console.error(`Research report pending in ${spoolPath}: ${error.message}`)
          didFail = true
          return
        }
        didFail = false
        pending.shift()
      }
    })().finally(() => { flushing = undefined })
    return flushing
  }

  function enqueue(route, payload) {
    const entry = { route, payload }
    writeFileSync(spool, `${JSON.stringify(entry)}\n`)
    fsyncSync(spool)
    pending.push(entry)
    void flush()
  }

  function event(value) {
    const payload = { taskId: task.id, attemptId, sequence: ++sequence, occurredAt: new Date().toISOString(), ...value }
    runEvent(payload)
    enqueue('/v1/events', payload)
  }

  const artifacts = {
    ...manifest.artifacts,
    ...outputs,
    log: { store, path: `${prefix}/run.log` },
  }
  enqueue('/v1/tasks', task)
  event({ kind: 'started', execution: manifest.execution, artifacts })
  console.error(`Research attempt ${attemptId} · ${logPath}`)

  let stop
  let timer
  try {
    const child = spawn(command[0], command.slice(1), {
      stdio: ['inherit', log, log],
      env: Object.fromEntries([
        ...Object.entries(process.env).filter(([key]) => !key.startsWith('DSH_RESEARCH_')),
        ['DSH_RUN_OUTPUT', output],
      ]),
    })
    stop = signal => { child.kill(signal) }
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop)
    const outcome = new Promise(resolveExit => {
      child.once('error', error => resolveExit({ error }))
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
    })
    timer = setInterval(() => {
      // Preserve the original run if reporting becomes unavailable.
      try {
        if (!pending.length) event({ kind: 'heartbeat' })
        else void flush()
      } catch (error) {
        clearInterval(timer)
        console.error(`Research heartbeat could not be recorded: ${error.message}`)
      }
    }, 30_000)
    const { code, signal, error } = await outcome
    clearInterval(timer)
    try {
      if (code === 0) {
        event({ kind: 'completed' })
      } else {
        const summary = error ? `Could not start: ${error.message}` :
          signal ? `Command ended with signal ${signal}` : `Command exited with code ${code}`
        event({ kind: 'failed', failure: { stage: error ? 'spawn' : 'command', summary: summary.slice(0, 1000), exitCode: code } })
      }
      await flush()
      if (pending.length && !didFail) await flush()
      if (!pending.length) await unlink(spoolPath)
    } catch (reportError) {
      console.error(`Research outcome could not be reported: ${reportError.message}`)
    }
    return code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
  } finally {
    clearInterval(timer)
    if (stop) for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop)
    closeSync(log)
    closeSync(spool)
  }
}
