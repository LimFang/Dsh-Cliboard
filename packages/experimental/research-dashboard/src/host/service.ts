/** Owns saved SSH connections and bounded, read-only inspection subprocesses. */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { isIP } from 'node:net'
import type { CliDetail, CliSessionKey, CliSnapshot, CliTool, HostConnection, HostId, HostInfo, ScanId, SshHostInput } from '../host-models.ts'
import { CLI_SESSION_TITLE_LIMIT, CLI_TOOLS } from '../host-models.ts'
import { INSPECTOR_SCRIPT } from './inspector.ts'
import { collectorMessage, type CollectorMessage } from './messages.ts'

interface SavedHost extends SshHostInput { id: HostId; version: 1 }
interface Pending<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: Error) => void }
interface Scan {
  hostId: HostId
  host: Pending<HostInfo>
  tools: Record<CliTool, Pending<CliSnapshot>>
}

/** Deployment settings for local discovery and SSH connection state. */
export interface HostCliConfig {
  directory: string
  python: string
  timeoutMs: number
  refreshIntervalMs: number
}

function pending<T>(): Pending<T> {
  const result = Promise.withResolvers<T>()
  // Each CLI may settle before the browser asks for its result.
  void result.promise.catch(() => {})
  return result
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function parseInput(value: unknown): SshHostInput {
  if (!value || typeof value !== 'object') throw new Error('Invalid SSH connection')
  const input = value as Record<string, unknown>
  const auth = input.auth as Record<string, unknown> | undefined
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 100 ||
      typeof input.address !== 'string' || (!isIP(input.address) && !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(input.address)) ||
      typeof input.username !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(input.username) ||
      !Number.isSafeInteger(input.port) || Number(input.port) < 1 || Number(input.port) > 65535 || !auth) {
    throw new Error('Invalid SSH address, account, or port')
  }
  const connection = { label: input.label.trim(), address: input.address, username: input.username, port: Number(input.port) }
  if (auth.kind === 'password' && typeof auth.password === 'string' && auth.password.length > 0 && auth.password.length <= 4096) {
    return { ...connection, auth: { kind: 'password', password: auth.password } }
  }
  if (auth.kind === 'key' && typeof auth.privateKey === 'string' && auth.privateKey.length <= 32768 &&
      /-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----/.test(auth.privateKey) && typeof auth.passphrase === 'string' && auth.passphrase.length <= 4096) {
    return { ...connection, auth: { kind: 'key', privateKey: auth.privateKey.trim() + '\n', passphrase: auth.passphrase } }
  }
  throw new Error('Provide an SSH password or private key')
}

async function writePrivateFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}`
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }) }
}


/** A Host-owned collector. All source data stays on the inspected account. */
export class HostCliService {
  private readonly connections = new Map<HostId, SavedHost>()
  private readonly scans = new Map<ScanId, Scan>()
  private readonly collections = new Map<HostId, Partial<Record<CliTool, CliSnapshot>>>()
  private readonly hostLifetimes = new Map<HostId, AbortController>()
  private readonly lifetime = new AbortController()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly ready: Promise<void>

  constructor(private readonly config: HostCliConfig) {
    if (!config.directory || !config.python || !Number.isSafeInteger(config.timeoutMs) ||
        config.timeoutMs < 1000 || config.timeoutMs > 120_000) {
      throw new Error('Invalid host inspection configuration')
    }
    this.ready = this.load()
    void this.ready.catch(() => {})
  }

  private async load(): Promise<void> {
    await mkdir(this.config.directory, { recursive: true, mode: 0o700 })
    for (const name of await readdir(this.config.directory)) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
      const saved = JSON.parse(await readFile(join(this.config.directory, name), 'utf8')) as Record<string, unknown>
      if (saved.version !== 1) throw new Error('Unsupported SSH connection state version')
      const id = name.slice(0, -5) as HostId
      this.connections.set(id, { ...parseInput(saved), id, version: 1 })
    }
  }

  private publicHosts(): HostConnection[] {
    return [{ id: 'local' as HostId, label: 'local', kind: 'local' }, ...[...this.connections.values()].map(host => ({
      id: host.id, label: host.label, kind: 'ssh' as const, address: host.address, username: host.username, port: host.port,
    }))]
  }

  /**
   * Serve owner-authenticated host, scan, and detail operations.
   * @param request - Request admitted by the DSH Host Connection.
   * @returns JSON response containing metadata or bounded recorded context.
   */
  fetch(request: Request): Promise<Response> {
    return this.track(this.serve(request))
  }

  private async serve(request: Request): Promise<Response> {
    await this.ready
    this.lifetime.signal.throwIfAborted()
    const query = new URL(request.url).searchParams
    const hostId = (query.get('host') ?? 'local') as HostId
    if (hostId !== 'local' && !this.connections.has(hostId)) return jsonResponse({ error: 'Unknown host' }, 404)
    if (request.method === 'POST' && query.get('op') === 'forget') {
      if (hostId === 'local') return jsonResponse({ error: 'Local host is built in' }, 400)
      await rm(join(this.config.directory, `${hostId}.json`))
      this.connections.delete(hostId)
      this.hostLifetimes.get(hostId)?.abort()
      this.hostLifetimes.delete(hostId)
      this.collections.delete(hostId)
      for (const [id, scan] of this.scans) if (scan.hostId === hostId) this.scans.delete(id)
      return jsonResponse({ hosts: this.publicHosts() })
    }
    if (request.method === 'POST' && query.get('op') === 'rename-session') return this.renameSession(request, hostId, query)
    if (request.method === 'POST') {
      const body = await request.text()
      if (Buffer.byteLength(body) > 48 * 1024) return jsonResponse({ error: 'SSH connection is too large' }, 413)
      let input: SshHostInput
      try { input = parseInput(JSON.parse(body)) }
      catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : 'Invalid SSH connection' }, 400) }
      const id = randomUUID() as HostId
      const host: SavedHost = { ...input, id, version: 1 }
      await writePrivateFile(join(this.config.directory, `${id}.json`), JSON.stringify(host))
      this.connections.set(id, host)
      return jsonResponse({ hosts: this.publicHosts(), id })
    }
    if (query.get('op') === 'hosts') return jsonResponse({ hosts: this.publicHosts(), refreshIntervalMs: this.config.refreshIntervalMs })
    if (query.get('op') === 'scan') {
      const scanId = randomUUID() as ScanId
      const scan: Scan = { hostId, host: pending(), tools: {
        codex: pending(), opencode: pending(), agy: pending(), claude: pending(),
      } }
      this.scans.set(scanId, scan)
      while (this.scans.size > 16) {
        const oldest = this.scans.keys().next().value
        if (oldest !== undefined) this.scans.delete(oldest)
      }
      void this.track(this.run(hostId, { operation: 'snapshot', activityWindowMs: this.config.refreshIntervalMs * 4 }, (message) => {
        if (message.kind === 'host') scan.host.resolve(message.host)
        if (message.kind === 'tool') {
          if (message.tool !== message.snapshot.tool) throw new Error('Collector returned an inconsistent CLI identifier')
          if (!message.snapshot.error && (hostId === 'local' || this.connections.has(hostId))) {
            const previous = this.collections.get(hostId) ?? {}
            this.collections.set(hostId, { ...previous, [message.tool]: message.snapshot })
          }
          scan.tools[message.tool].resolve(message.snapshot)
        }
      }).then(() => {
        const missing = new Error('Collector did not return a complete observation')
        scan.host.reject(missing)
        for (const task of Object.values(scan.tools)) task.reject(missing)
      }, (error: unknown) => {
        const failure = error instanceof Error ? error : new Error('Host inspection failed')
        scan.host.reject(failure)
        for (const task of Object.values(scan.tools)) task.reject(failure)
      }))
      return jsonResponse({ scan: scanId, host: await scan.host.promise })
    }
    const tool = query.get('tool') as CliTool
    if (!CLI_TOOLS.includes(tool)) return jsonResponse({ error: 'Unknown CLI' }, 400)
    const sessionId = query.get('session') as CliSessionKey | null
    if (!sessionId) {
      const scan = this.scans.get(query.get('scan') as ScanId)
      if (!scan || scan.hostId !== hostId) return jsonResponse({ error: 'Observation expired. Refresh the host.' }, 410)
      const snapshot = await scan.tools[tool].promise
      const sessions = await Promise.all(snapshot.sessions.map(async session => {
        const title = await this.readSessionTitle(hostId, tool, session.key)
        return title === undefined ? session : { ...session, title }
      }))
      return jsonResponse({ ...snapshot, sessions })
    }
    const session = this.collections.get(hostId)?.[tool]?.sessions.find(item => item.key === sessionId)
    if (!session) return jsonResponse({ error: 'Unknown session' }, 404)
    const before = query.get('before')
    const cursor = session.format === 'opencode-sqlite-v2' ? /^\d{1,19}:(?:-1|\d{1,19})$/ : /^\d{1,19}$/
    if (before !== null && !cursor.test(before)) return jsonResponse({ error: 'Invalid detail cursor' }, 400)
    let detail: CliDetail | undefined
    const input = { operation: 'detail', id: session.id, source: session.source, format: session.format, before, dialogue: query.get('view') === 'dialogue' }
    await this.track(this.run(hostId, input, (message) => {
      if (message.kind === 'detail') detail = message.detail
    }, request.signal))
    return detail ? jsonResponse(detail) : jsonResponse({ error: 'Context unavailable' }, 502)
  }

  private sessionTitlePath(hostId: HostId, tool: CliTool, key: CliSessionKey): string {
    return join(this.config.directory, 'session-titles', `${hostId}-${tool}-${key}.txt`)
  }

  private async readSessionTitle(hostId: HostId, tool: CliTool, key: CliSessionKey): Promise<string | undefined> {
    try {
      return await readFile(this.sessionTitlePath(hostId, tool, key), 'utf8')
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }

  private async renameSession(request: Request, hostId: HostId, query: URLSearchParams): Promise<Response> {
    const tool = query.get('tool') as CliTool
    if (!CLI_TOOLS.includes(tool)) return jsonResponse({ error: 'Unknown CLI' }, 400)
    const session = this.collections.get(hostId)?.[tool]?.sessions.find(item => item.key === query.get('session'))
    if (!session) return jsonResponse({ error: 'Unknown session' }, 404)
    const body = await request.text()
    if (Buffer.byteLength(body) > 1024) return jsonResponse({ error: 'Session title is too large' }, 413)
    let value: unknown
    try { value = JSON.parse(body) }
    catch (error) {
      if (error instanceof SyntaxError) return jsonResponse({ error: 'Invalid session title JSON' }, 400)
      throw error
    }
    const title = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
    if (!title || title.length > CLI_SESSION_TITLE_LIMIT) return jsonResponse({ error: 'Invalid session title' }, 400)
    await mkdir(join(this.config.directory, 'session-titles'), { recursive: true, mode: 0o700 })
    await writePrivateFile(this.sessionTitlePath(hostId, tool, session.key), title)
    return jsonResponse({ title })
  }


  private track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation)
    void operation.finally(() => this.operations.delete(operation)).catch(() => {})
    return operation
  }

  private async run(
    hostId: HostId, input: Record<string, unknown>, receive: (message: CollectorMessage) => void, requestSignal?: AbortSignal,
  ): Promise<void> {
    this.lifetime.signal.throwIfAborted()
    const host = this.connections.get(hostId)
    let directory: string | undefined
    let executable = this.config.python
    let args = ['-B', '-c', INSPECTOR_SCRIPT]
    const env = { ...process.env }
    const signals = [this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)]
    let hostLifetime = this.hostLifetimes.get(hostId)
    if (!hostLifetime) {
      hostLifetime = new AbortController()
      this.hostLifetimes.set(hostId, hostLifetime)
    }
    signals.push(hostLifetime.signal)
    if (requestSignal) signals.push(requestSignal)
    const signal = AbortSignal.any(signals)
    try {
      if (host) {
        directory = await mkdtemp(join(tmpdir(), 'dsh-host-read-'))
        const askpass = join(directory, 'askpass')
        const secret = join(directory, 'secret')
        await writeFile(askpass, '#!/bin/sh\nexec /bin/cat "$DSH_HOST_CLI_SECRET_PATH"\n', { mode: 0o700 })
        const password = host.auth.kind === 'password' ? host.auth.password : host.auth.passphrase
        await writeFile(secret, password + '\n', { mode: 0o600, flag: 'wx' })
        env.SSH_ASKPASS = askpass
        env.SSH_ASKPASS_REQUIRE = 'force'
        env.DISPLAY = 'dsh-host-inspection'
        env.DSH_HOST_CLI_SECRET_PATH = secret
        const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
        const knownHosts = join(this.config.directory, 'known_hosts')
          .replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')
        executable = 'ssh'
        args = ['-T', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile="${knownHosts}"`,
          '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-o', 'NumberOfPasswordPrompts=1',
          '-o', 'ConnectTimeout=10', '-p', String(host.port), '-l', host.username]
        if (host.auth.kind === 'key') {
          const key = join(directory, 'identity')
          await writeFile(key, host.auth.privateKey, { mode: 0o600, flag: 'wx' })
          args.push('-o', 'IdentitiesOnly=yes', '-i', key)
        } else args.push('-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no')
        args.push('--', host.address, `python3 -B -c ${quote(INSPECTOR_SCRIPT)}`)
      }
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
        let failure: Error | undefined
        let received = 0
        let diagnostic = ''
        const abort = (): void => { child.kill('SIGKILL') }
        const lines = createInterface({ input: child.stdout })
        child.on('error', (error) => { failure = error })
        child.stdin.on('error', (error) => { failure ??= error })
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostic = (diagnostic + chunk).slice(-2048) })
        child.stdout.on('data', (chunk: Buffer) => {
          received += chunk.byteLength
          if (received > 4 * 1024 * 1024) { failure = new Error('Collector response exceeds its byte limit'); abort() }
        })
        lines.on('line', (line) => {
          if (failure) return
          try {
            const message = collectorMessage.parse(JSON.parse(line))
            if (message.kind === 'error') throw new Error(message.error)
            receive(message)
          } catch (error) { failure = error instanceof Error ? error : new Error('Invalid collector response'); abort() }
        })
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        child.once('close', (code) => {
          signal.removeEventListener('abort', abort)
          lines.close()
          if (failure) reject(failure)
          else if (signal.aborted) reject(new Error('Host inspection timed out or was cancelled'))
          else if (code !== 0) reject(new Error(host ? `SSH inspection failed. ${diagnostic.trim()}` : 'Local inspection failed. Check Python 3 availability.'))
          else resolve()
        })
        child.stdin.end(JSON.stringify(input))
      })
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }

  /** Stop owned subprocesses and wait for their temporary credentials to be removed. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.ready.catch(() => {})
    await Promise.allSettled([...this.operations])
  }
}

/**
 * Resolve the inspector's private state directory on the DSH Host.
 * @param directory - Deployment override, or undefined for the current DSH home.
 * @returns Absolute connection-state directory.
 */
export function hostCliDirectory(directory: string | undefined): string {
  return resolve(directory ?? join(process.env.DSH_HOME ?? join(homedir(), '.deepseek-harness'), 'host-cli'))
}
