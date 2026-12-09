/** Browser-owned observations refresh independently of the selected main panel. */

import { CLI_TOOLS, type CliSnapshot, type CliTool, type HostConnection, type HostId, type HostScan, type ScanId, type SshHostInput } from '../host-models.ts'
import { HOST_CLI_ROUTE } from '../route.ts'

/** Last CLI result retained while its next refresh is pending or failed. */
export interface ToolView {
  value?: CliSnapshot | undefined
  loading: boolean
  error?: string | undefined
}

/** One host observation and independently updating CLI results. */
export interface HostView {
  observation?: HostScan
  tools: Partial<Record<CliTool, ToolView>>
  loading: boolean
  error?: string | undefined
}

/** Public host list, refresh cadence and browser-lifetime observations. */
export interface HostState {
  hosts: HostConnection[]
  views: Partial<Record<HostId, HostView>>
  refreshIntervalMs?: number
  error?: string
}

/**
 * Fetch one authenticated host operation.
 * @param query - Version-one host operation parameters.
 * @param signal - Caller cancellation.
 * @param init - HTTP method and optional connection input.
 * @returns Decoded JSON response.
 */
export async function hostRequest<T>(query: URLSearchParams, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const url = new URL(HOST_CLI_ROUTE.slice(1), document.baseURI)
  url.search = query.toString()
  const response = await fetch(url, { ...init, signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' } })
  if (!response.ok) {
    const error = await response.json() as { error?: string }
    throw new Error(error.error ?? `Host HTTP ${response.status}`)
  }
  return response.json() as Promise<T>
}

/** One lifecycle-owned store for automatic local and SSH observations. */
export class HostStore {
  private state: HostState = { hosts: [], views: {} }
  private readonly listeners = new Set<() => void>()
  private readonly lifetime = new AbortController()
  private readonly refreshing = new Set<HostId>()
  private titleRevision = 0
  private timer: ReturnType<typeof setInterval> | undefined

  /** Read the current immutable browser snapshot. */
  readonly getSnapshot = (): HostState => this.state
  /** Subscribe to immutable observation updates. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private update(state: HostState): void {
    if (this.lifetime.signal.aborted) return
    this.state = state
    for (const listener of this.listeners) listener()
  }

  private updateHost(id: HostId, update: (view: HostView) => HostView): void {
    if (!this.state.hosts.some(host => host.id === id)) return
    this.update({ ...this.state, views: { ...this.state.views, [id]: update(this.state.views[id] ?? { tools: {}, loading: false }) } })
  }

  /** Start automatic collection when the browser plugin mounts. */
  start(): void {
    void this.loadHosts()
  }

  private async loadHosts(): Promise<void> {
    try {
      const { hosts, refreshIntervalMs } = await hostRequest<{ hosts: HostConnection[]; refreshIntervalMs: number }>(new URLSearchParams({ op: 'hosts' }), this.lifetime.signal)
      this.update({ ...this.state, hosts, refreshIntervalMs })
      await Promise.all(hosts.map(host => this.refresh(host.id)))
      if (!this.lifetime.signal.aborted) this.timer = setInterval(() => {
        for (const host of this.state.hosts) {
          if (!this.state.views[host.id]?.error) void this.refresh(host.id)
        }
      }, refreshIntervalMs)
    } catch (error) {
      this.update({ ...this.state, error: String(error) })
    }
  }

  /**
   * Refresh one host, publishing each CLI as soon as it returns.
   * @param id - Saved host identifier.
   */
  readonly refresh = async (id: HostId): Promise<void> => {
    if (this.refreshing.has(id) || this.lifetime.signal.aborted) return
    this.refreshing.add(id)
    this.updateHost(id, view => ({ ...view, loading: true, error: undefined }))
    try {
      const observation = await hostRequest<HostScan>(new URLSearchParams({ host: id, op: 'scan' }), this.lifetime.signal)
      this.updateHost(id, view => ({
        ...view, observation, loading: true, error: undefined,
        tools: Object.fromEntries(CLI_TOOLS.map(tool => [tool, { value: view.tools[tool]?.value, loading: true }])),
      }))
      await Promise.all(CLI_TOOLS.map(async (tool) => {
        try {
          const query = new URLSearchParams({ host: id, scan: observation.scan, tool })
          let revision: number
          let value: CliSnapshot
          do {
            revision = this.titleRevision
            value = await hostRequest<CliSnapshot>(query, this.lifetime.signal)
          } while (revision !== this.titleRevision)
          if (value.error) throw new Error(value.error)
          this.updateHost(id, view => ({ ...view, tools: { ...view.tools, [tool]: { value, loading: false } } }))
        } catch (error) {
          this.updateHost(id, view => ({ ...view, tools: {
            ...view.tools, [tool]: { value: view.tools[tool]?.value, loading: false, error: String(error) },
          } }))
        }
      }))
    } catch (error) {
      this.updateHost(id, view => ({ ...view, error: String(error) }))
    } finally {
      this.refreshing.delete(id)
      this.updateHost(id, view => ({ ...view, loading: false }))
    }
  }

  /**
   * Save a remote connection on the Host and collect it immediately.
   * @param input - SSH address and credential entered in the owner UI.
   * @returns Saved host identifier.
   */
  readonly add = async (input: SshHostInput): Promise<HostId> => {
    const { hosts, id } = await hostRequest<{ hosts: HostConnection[]; id: HostId }>(new URLSearchParams(), this.lifetime.signal, { method: 'POST', body: JSON.stringify(input) })
    this.update({ ...this.state, hosts })
    void this.refresh(id)
    return id
  }

  /**
   * Forget one saved connection on the Host.
   * @param id - Remote host identifier.
   */
  readonly remove = async (id: HostId): Promise<void> => {
    const { hosts } = await hostRequest<{ hosts: HostConnection[] }>(new URLSearchParams({ host: id, op: 'forget' }), this.lifetime.signal, { method: 'POST' })
    this.update({ ...this.state, hosts, views: Object.fromEntries(Object.entries(this.state.views).filter(([key]) => key !== id)) })
  }

  /**
   * Save a panel title and update the matching visible session.
   * @param selection - Session to rename.
   * @param title - New panel title.
   * @returns The normalized title saved on the Host.
   */
  readonly rename = async (selection: SessionSelection, title: string): Promise<string> => {
    const { host, tool, key } = selection
    const saved = await hostRequest<{ title: string }>(
      new URLSearchParams({ op: 'rename-session', host, tool, session: key }), this.lifetime.signal,
      { method: 'POST', body: JSON.stringify(title) },
    )
    this.titleRevision += 1
    this.updateHost(host, view => {
      const current = view.tools[tool]
      if (!current?.value) return view
      const sessions = current.value.sessions.map(session =>
        session.key === key ? { ...session, title: saved.title } : session)
      return { ...view, tools: { ...view.tools, [tool]: { ...current, value: { ...current.value, sessions } } } }
    })
    return saved.title
  }

  /** Cancel fetches and prevent callbacks after plugin disposal. */
  dispose(): void {
    this.lifetime.abort()
    if (this.timer) clearInterval(this.timer)
    this.listeners.clear()
  }
}

/** Detail selection retains the observation that supplied its source reference. */
export interface SessionSelection {
  host: HostId
  scan: ScanId
  tool: CliTool
  id: string
  key: string
  title: string
}
