/** Host selection, process discovery, and on-demand recorded context. */

import { useEffect, useState, useSyncExternalStore, type SyntheticEvent, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { CLI_TOOLS, type CliDetail, type CliEntry, type CliSession, type CliTool, type HostId, type SshHostInput } from '../host-models.ts'
import { NS } from './locales.ts'
import { hostRequest, type HostState, type HostView, type SessionSelection } from './host-store.ts'
import css from './page.module.css'

interface HostInjected {
  getHostState: () => HostState
  subscribeHostState: (listener: () => void) => () => void
  refresh: (id: HostId) => Promise<void>
  add: (input: SshHostInput) => Promise<HostId>
  remove: (id: HostId) => Promise<void>
}
type Props = InjectFace<HostInjected> & PropsLocale<typeof NS>
type Translate = Props['t']

function clock(value: string): string { return new Date(value).toLocaleString() }

/**
 * Display continuously collected local and SSH CLI sessions.
 * @param props - Lifecycle-owned store and localized operations.
 * @returns The global CLI sessions panel.
 */
export function HostPage({ getHostState, subscribeHostState, refresh, add, remove, t }: Props): ReactNode {
  const state = useSyncExternalStore(subscribeHostState, getHostState)
  const [host, setHost] = useState<HostId>('local' as HostId)
  const [adding, setAdding] = useState(false)
  const [selection, setSelection] = useState<SessionSelection>()
  const [error, setError] = useState<string>()
  const view = state.views[host]
  const current = state.hosts.find(item => item.id === host)

  return <main className={css.page}>
    <header className={css.header}>
      <div><h1>{t('cliTitle')}</h1>
        <label className={css.hostPicker}>{t('hostLabel')}
          <select aria-label={t('hostLabel')} value={host} onChange={(event) => {
            setHost(event.target.value as HostId)
            setSelection(undefined)
            setError(undefined)
          }}>
            {state.hosts.map(item => <option value={item.id} key={item.id}>{item.kind === 'local' ? t('localHost') : item.label}</option>)}
          </select>
        </label>
      </div>
      <div className={css.actions}>
        <button className={css.button} type="button" disabled={view?.loading} onClick={() => { void refresh(host) }}>{t('refresh')}</button>
        <button className={css.button} type="button" onClick={() => { setAdding(value => !value) }} aria-expanded={adding}>{t('addHost')}</button>
      </div>
    </header>
    {adding && <HostForm t={t} add={add} onAdded={(id) => {
      setHost(id)
      setSelection(undefined)
      setAdding(false)
    }} onCancel={() => { setAdding(false) }} />}
    {(error || state.error || view?.error) && <p role="alert" className={css.failure}>{t('hostFailed')} {error ?? state.error ?? view?.error}</p>}
    {view?.observation && <div className={css.hostMeta}>
      <p className={css.meta}>
        {view.observation.host.username}@{view.observation.host.hostname} · {view.observation.host.platform} ·
        {' '}{t(view.observation.host.scope === 'container' ? 'containerScope' : 'accountScope')}
      </p>
      <p className={css.meta}>{t('observed')} <time dateTime={view.observation.host.observedAt}>{clock(view.observation.host.observedAt)}</time></p>
      {view.observation.host.warnings.length > 0 && <p className={css.failure}>{t('partialObservation')} {view.observation.host.warnings.join(', ')}</p>}
    </div>}
    {!view?.observation && !view?.error && !state.error && <p role="status" className={css.note}>{t('hostLoading')}</p>}
    {selection ? <SessionDetail selection={selection} t={t} onBack={() => { setSelection(undefined) }} /> : <div className={css.cliGrid}>
      {CLI_TOOLS.map(tool => <ToolCard key={tool} tool={tool} view={view} t={t} onSelect={(session) => {
        if (view?.observation) {
          setSelection({ host, scan: view.observation.scan, tool, id: session.id, key: session.key, title: session.title })
        }
      }} />)}
    </div>}
    {current?.kind === 'ssh' && <div className={css.actions}>
      <button className={css.link} type="button" onClick={() => {
        void remove(host).then(() => {
          setHost('local' as HostId)
          setSelection(undefined)
        }, (reason: unknown) => { setError(String(reason)) })
      }}>{t('forgetHost')}</button>
    </div>}
  </main>
}

function ToolCard({ tool, view, t, onSelect }: {
  tool: CliTool
  view: HostView | undefined
  t: Translate
  onSelect: (session: CliSession) => void
}) {
  const load = view?.tools[tool]
  const processes = view?.observation?.host.processes[tool] ?? []
  return <section className={css.attempt} aria-label={t(tool)}>
    <header className={css.attemptHeader}>
      <h2>{t(tool)}</h2>
      {view?.observation && <span className={css.meta}>{t('processCount')} {processes.length}</span>}
    </header>
    {processes.map(process => <div className={css.process} key={`${process.pid}:${process.started}`}>
      <span className={css.status}>{t('processOpen')} · {t('processId')} {process.pid}</span>
      <code>{process.command}</code>
      {process.cwd && <span className={css.meta}>{process.cwd}</span>}
      {process.children.map(child => <code key={child.pid} className={css.meta}>{t('processId')} {child.pid} · {child.command}</code>)}
    </div>)}
    {load?.loading && <p role="status" className={css.note}>{t('readingSessions')}</p>}
    {load?.error && <p role="alert" className={css.failure}>{t('hostFailed')} {load.error}</p>}
    {load?.value && <>
      {load.value.warnings.length > 0 && <p className={css.failure}>{t('partialObservation')} {load.value.warnings.map(warning => warning === 'private_transcript_format' ? t('privateFormat') : warning).join(', ')}</p>}
      <h3 className={css.sectionTitle}>{t('recentSessions')}</h3>
      {load.value.sessions.length === 0 && <p className={css.note}>{t('noSessions')}</p>}
      <ul className={css.tasks}>{load.value.sessions.map(session => <li key={`${session.id}:${session.source}`}>
        <button type="button" className={css.task} onClick={() => { onSelect(session) }}>
          <span className={css.summary}>
            <strong>{session.title}</strong>
            <span className={css.meta}>{session.cwd ?? session.id}</span>
            <time className={css.meta} dateTime={session.updatedAt}>{clock(session.updatedAt)}</time>
            {processes.some(process => process.sessionIds.includes(session.id)) && <span className={css.status}>{t('linkedProcess')}</span>}
          </span>
        </button>
      </li>)}</ul>
      {load.value.truncated && <p className={css.meta}>{t('limitedSessions')}</p>}
    </>}
  </section>
}

function HostForm({ t, add, onAdded, onCancel }: { t: Translate; add: Props['add']; onAdded: (id: HostId) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<'password' | 'key'>('key')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const get = (name: string): string => {
      const value = values.get(name)
      return typeof value === 'string' ? value : ''
    }
    const input: SshHostInput = {
      label: get('label'), address: get('address').trim(), username: get('username').trim(), port: Number(get('port')),
      auth: kind === 'password' ? { kind, password: get('password') } : { kind, privateKey: get('privateKey'), passphrase: get('passphrase') },
    }
    setBusy(true)
    setError(undefined)
    void add(input).then(onAdded, (reason: unknown) => { setError(String(reason)) }).finally(() => { setBusy(false) })
  }
  return <form className={css.connectionForm} onSubmit={submit}>
    <div className={css.formFields}>
      <label>{t('connectionName')}<input name="label" required maxLength={100} autoComplete="off" /></label>
      <label>{t('sshAddress')}<input name="address" required autoComplete="off" /></label>
      <label>{t('sshUser')}<input name="username" required autoComplete="username" /></label>
      <label>{t('sshPort')}<input name="port" type="number" min={1} max={65535} defaultValue={22} required /></label>
      <label>{t('sshAuth')}<select aria-label={t('sshAuth')} value={kind}
        onChange={(event) => { setKind(event.target.value as 'password' | 'key') }}>
        <option value="key">{t('sshKey')}</option><option value="password">{t('sshPassword')}</option>
      </select></label>
      {kind === 'password' ? <label>{t('sshPassword')}<input name="password" type="password" required autoComplete="off" /></label> : <>
        <label className={css.fullWidth}>{t('sshKey')}<textarea name="privateKey" required rows={5} autoComplete="off" spellCheck={false} /></label>
        <label>{t('sshPassphrase')}<input name="passphrase" type="password" autoComplete="off" /></label>
      </>}
    </div>
    <p className={css.meta}>{t('credentialStorage')}</p>
    {error && <p role="alert" className={css.failure}>{error}</p>}
    <div className={css.actions}>
      <button className={css.button} type="submit" disabled={busy}>{t(busy ? 'connecting' : 'saveHost')}</button>
      <button className={css.button} type="button" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
    </div>
  </form>
}

function SessionDetail({ selection, t, onBack }: { selection: SessionSelection; t: Translate; onBack: () => void }) {
  const [detail, setDetail] = useState<CliDetail>()
  const [entries, setEntries] = useState<CliEntry[]>([])
  const [before, setBefore] = useState<string>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string>()
  useEffect(() => {
    const request = new AbortController()
    const query = new URLSearchParams({ host: selection.host, scan: selection.scan, tool: selection.tool, session: selection.key })
    if (before) query.set('before', before)
    setBusy(true)
    setError(undefined)
    void hostRequest<CliDetail>(query, request.signal).then((value) => {
      if (request.signal.aborted) return
      setDetail(value)
      setEntries(current => before ? [...value.entries, ...current] : value.entries)
    }, (reason: unknown) => { if (!request.signal.aborted) setError(String(reason)) }).finally(() => {
      if (!request.signal.aborted) setBusy(false)
    })
    return () => { request.abort() }
  }, [selection, before])
  return <section className={css.attempt}>
    <button type="button" className={css.link} onClick={onBack}>{t('allSessions')}</button>
    <h2>{selection.title}</h2>
    <code className={css.meta}>{selection.id}</code>
    {detail && <p className={css.meta}>{detail.source}</p>}
    {error && <p role="alert" className={css.failure}>{error}</p>}
    {detail?.unavailable && <p role="status" className={css.note}>{t('privateFormat')}</p>}
    {detail?.truncated && <p className={css.note}>{t('contextExcerpt')}</p>}
    {detail?.before && <button className={css.button} type="button" disabled={busy} onClick={() => {
      if (detail.before) setBefore(detail.before)
    }}>{t('earlierContext')}</button>}
    {busy && <p role="status" className={css.note}>{t('readingContext')}</p>}
    <div className={css.contextEntries}>{entries.map((item, index) => <article key={index} className={css.contextEntry}>
      <header className={css.attemptHeader}>
        <span className={css.status}>{t(item.kind)}</span>
        {item.time && <time className={css.meta} dateTime={item.time}>{clock(item.time)}</time>}
      </header>
      <pre>{item.text}</pre>
    </article>)}</div>
    {!busy && !error && detail && !detail.unavailable && entries.length === 0 && <p className={css.note}>{t('noRecordedContext')}</p>}
  </section>
}
