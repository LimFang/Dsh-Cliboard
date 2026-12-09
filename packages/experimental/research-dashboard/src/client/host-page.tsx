/** Host selection, process discovery, and on-demand recorded context. */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SyntheticEvent, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconChevronLeftOutlineRegular, MarkdownText, StateDot, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CLI_SESSION_TITLE_LIMIT, CLI_TOOLS, type CliDetail, type CliEntry, type CliSession, type CliTool, type HostId, type SshHostInput } from '../host-models.ts'
import { NS } from './locales.ts'
import { hostRequest, type HostState, type HostView, type SessionSelection } from './host-store.ts'
import css from './page.module.css'

interface HostInjected {
  getHostState: () => HostState
  subscribeHostState: (listener: () => void) => () => void
  refresh: (id: HostId) => Promise<void>
  add: (input: SshHostInput) => Promise<HostId>
  remove: (id: HostId) => Promise<void>
  rename: (selection: SessionSelection, title: string) => Promise<string>
}
type Props = InjectFace<HostInjected> & PropsLocale<typeof NS>
type Translate = Props['t']

function clock(value: string): string { return new Date(value).toLocaleString() }

function sessionTitle(session: CliSession, fallback: string): string {
  const firstLine = session.title.trim().split(/\r?\n/, 1)[0]
  if (!firstLine || firstLine === session.id) return `${fallback} · ${clock(session.updatedAt)}`
  const characters = Array.from(firstLine)
  return characters.length > 108 ? characters.slice(0, 108).join('') + '…' : firstLine
}

function activityLabel(activity: CliSession['activity'] | undefined, t: Translate): string | undefined {
  if (activity === 'reviewing') return t('sessionReviewing')
  return activity === 'running' ? t('sessionWorking') : undefined
}


function groupSessions(tool: CliTool, view: HostView | undefined) {
  const load = view?.tools[tool]
  const processes = view?.observation?.host.processes[tool] ?? []
  const sessionIds = new Set(processes.flatMap(process => process.sessionIds))
  const sessions = load?.value?.sessions.filter(session => session.reviewParentId === undefined) ?? []
  const showActivity = !view?.error && !load?.error
  const working: CliSession[] = []
  const linked: CliSession[] = []
  const history: CliSession[] = []
  for (const session of sessions) {
    if (showActivity && session.activity !== 'unknown') working.push(session)
    else if (sessionIds.has(session.id)) linked.push(session)
    else history.push(session)
  }
  return { tool, load, processes, sessions, showActivity, working, linked, history }
}

function groupPriority(group: ReturnType<typeof groupSessions>): number {
  if (group.working.length) return 2
  return group.linked.length ? 1 : 0
}

/**
 * Display continuously collected local and SSH CLI sessions.
 * @param props - Lifecycle-owned store and localized operations.
 * @returns The global CLI sessions panel.
 */
export function HostPage({ getHostState, subscribeHostState, refresh, add, remove, rename, t }: Props): ReactNode {
  const state = useSyncExternalStore(subscribeHostState, getHostState)
  const [host, setHost] = useState<HostId>('local' as HostId)
  const [adding, setAdding] = useState(false)
  const [selection, setSelection] = useState<SessionSelection>()
  const [pins, setPins] = useState<SessionSelection[]>([])
  const [error, setError] = useState<string>()
  const [railExpanded, setRailExpanded] = useState(false)
  const panelHeading = useRef<HTMLHeadingElement>(null)
  const view = state.views[host]
  const groups = CLI_TOOLS.map(tool => groupSessions(tool, view))
    .sort((left, right) => groupPriority(right) - groupPriority(left))
  const current = state.hosts.find(item => item.id === host)
  const selectedTool = selection && view?.tools[selection.tool]
  const selectedSessions = selectedTool?.value?.sessions ?? []
  const selectedSession = selectedSessions.find(session => session.key === selection?.key)
  const parent = selectedSession?.reviewParentId
    ? selectedSessions.find(session => session.id === selectedSession.reviewParentId && session.reviewParentId === undefined)
    : undefined
  const reviews = selectedSession && selectedSession.reviewParentId === undefined
    ? selectedSessions.filter(session => session.reviewParentId === selectedSession.id)
    : []
  const hostPins = pins.filter(item => item.host === host)
  const matches = (left: SessionSelection, right: SessionSelection) =>
    left.host === right.host && left.tool === right.tool && left.key === right.key
  const togglePin = (item: SessionSelection) => {
    setPins(current => current.some(pin => matches(pin, item))
      ? current.filter(pin => !matches(pin, item)) : [...current, item])
  }
  const isPinned = (tool: CliTool, key: string) => hostPins.some(pin => pin.tool === tool && pin.key === key)
  const makeSelection = (tool: CliTool, session: CliSession): SessionSelection | undefined => view?.observation
    && { host, scan: view.observation.scan, tool, id: session.id, key: session.key, title: sessionTitle(session, t(tool)) }
  const pinSession = (tool: CliTool, session: CliSession) => {
    const item = makeSelection(tool, session)
    if (item) togglePin(item)
  }
  const selectSession = (tool: CliTool, session: CliSession): void => {
    const item = makeSelection(tool, session)
    if (!item || (selection && matches(selection, item))) return
    setRailExpanded(false)
    setSelection(item)
  }
  const renderPin = (item: SessionSelection) => {
    const load = view?.tools[item.tool]
    const session = load?.value?.sessions.find(record => record.key === item.key)
    return <SessionDetail key={`pin:${item.tool}:${item.key}`} selection={item}
      title={session ? sessionTitle(session, t(item.tool)) : item.title}
      statusLabel={!view?.error && !load?.error ? activityLabel(session?.activity, t) : undefined}
      watchLabel={t(item.tool)} pinned onPin={() => { togglePin(item) }}
      refreshIntervalMs={state.refreshIntervalMs} rename={rename} t={t} />
  }
  const otherPins = hostPins.filter(item => !selection || !matches(item, selection))
  const goBack = (): void => {
    setSelection(undefined)
    panelHeading.current?.focus({ preventScroll: true })
    panelHeading.current?.scrollIntoView({ block: 'start' })
  }

  return <main className={css.page}>
    <header className={css.header}>
      <div><h1 ref={panelHeading} tabIndex={-1}>{t('cliTitle')}</h1>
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
    {selection ? <div className={css.detailWorkspace}>
      <button type="button" className={`${css.button} ${css.backButton}`} onClick={goBack}>
        <IconChevronLeftOutlineRegular size={16} aria-hidden="true" />
        {t('allSessions')}
      </button>
      {parent && <button type="button" className={css.button} onClick={() => { selectSession(selection.tool, parent) }}>
        {t('backToReviewedSession')}
      </button>}
      <div className={css.detailLayout}>
        <nav className={css.sessionRail} aria-label={t('quickSessions')}>
          <h2 className={css.railHeading}>{t('quickSessions')}</h2>
          <button type="button" className={`${css.button} ${css.railToggle}`} aria-expanded={railExpanded}
            onClick={() => { setRailExpanded(value => !value) }}>{t('quickSessions')}</button>
          <div className={css.railBody} data-expanded={railExpanded}>
            {(['working', 'linked', 'history'] as const).flatMap(kind => groups.map(group => {
              const { tool, showActivity } = group
              const sessions = group[kind]
              if (!sessions.length) return null
              return <section key={kind + tool}>
                <h3 className={css.sectionTitle}>{t(tool)}</h3>
                <SessionList sessions={sessions} fallback={t(tool)} t={t}
                  showActivity={showActivity} selectedKey={selection.tool === tool ? selection.key : undefined} compact
                  isPinned={key => isPinned(tool, key)} onPin={session => { pinSession(tool, session) }}
                  onSelect={session => { selectSession(tool, session) }} />
              </section>
            }))}
          </div>
        </nav>
        <div className={otherPins.length ? css.liveGrid : undefined}>
          <SessionDetail key={selection.tool + selection.key} selection={selection}
            bounded={otherPins.length > 0} pinned={isPinned(selection.tool, selection.key)}
            onPin={() => { togglePin(selection) }}
            title={selectedSession ? sessionTitle(selectedSession, t(selection.tool)) : selection.title}
            statusLabel={!view?.error && !selectedTool?.error ? activityLabel(selectedSession?.activity, t) : undefined}
            reviews={reviews} onReview={session => { selectSession(selection.tool, session) }}
            refreshIntervalMs={state.refreshIntervalMs} rename={rename} t={t} />
          {otherPins.map(renderPin)}
        </div>
      </div>
    </div> : <div className={css.cliGrid}>
      {groups.map(group => {
        const cards = hostPins.filter(item => item.tool === group.tool)
        return <ToolCard key={host + group.tool} group={group} observed={!!view?.observation} t={t}
          isPinned={key => isPinned(group.tool, key)} onPin={session => { pinSession(group.tool, session) }}
          onSelect={session => { selectSession(group.tool, session) }}
          liveCards={cards.length > 0 && <div className={css.liveGrid}>{cards.map(renderPin)}</div>} />
      })}
    </div>}
    {current?.kind === 'ssh' && <div className={css.actions}>
      <button className={css.link} type="button" onClick={() => {
        void remove(host).then(() => {
          setPins(current => current.filter(item => item.host !== host))
          setHost('local' as HostId)
          setSelection(undefined)
        }, (reason: unknown) => { setError(String(reason)) })
      }}>{t('forgetHost')}</button>
    </div>}
  </main>
}

function ToolCard({ group, observed, t, onSelect, isPinned, onPin, liveCards }: {
  group: ReturnType<typeof groupSessions>
  observed: boolean
  liveCards: ReactNode
  isPinned: (key: string) => boolean
  onPin: (session: CliSession) => void
  t: Translate
  onSelect: (session: CliSession) => void
}) {
  const { tool, load, processes, sessions, showActivity } = group
  const active = [...group.working, ...group.linked]
  const { history } = group
  return <section className={liveCards ? `${css.attempt} ${css.toolWithLiveCards}` : css.attempt} data-tool={tool} aria-label={t(tool)}>
    <header className={css.attemptHeader}>
      <h2>{t(tool)}</h2>
      {observed && <span className={css.processCount}>{t('processCount')} {processes.length}</span>}
    </header>
    {liveCards}
    {active.length > 0 && <>
      <h3 className={css.sectionTitle}>{t('activeSessions')}</h3>
      <SessionList sessions={active} fallback={t(tool)} t={t} showActivity={showActivity} onSelect={onSelect} isPinned={isPinned} onPin={onPin} />
    </>}
    {processes.map(process => {
      const linked = sessions.filter(session => process.sessionIds.includes(session.id))
      const sameDirectory = process.cwd ? sessions.filter(session => session.cwd === process.cwd) : []
      const candidates = linked.length ? linked : (sameDirectory.length ? sameDirectory : sessions).slice(0, 5)
      return <div className={css.process} key={`${process.pid}:${process.started}`}>
        <span className={css.status}>{t('processOpen')} · {t('processId')} {process.pid}</span>
        {linked.length === 1 && <button className={css.button} type="button" onClick={() => { onSelect(linked[0]!) }}>
          {t('openProcessSession')}
        </button>}
        {linked.length !== 1 && candidates.length > 0 && <details>
          <summary>{t(linked.length ? 'chooseLinkedSession' : 'chooseRecentSession')}</summary>
          <SessionList sessions={candidates} fallback={t(tool)} t={t} showActivity={showActivity} onSelect={onSelect} isPinned={isPinned} onPin={onPin} />
        </details>}
        <code>{process.command}</code>
        {process.cwd && <span className={css.meta}>{process.cwd}</span>}
        {process.children.map(child => <code key={child.pid} className={css.meta}>{t('processId')} {child.pid} · {child.command}</code>)}
      </div>
    })}
    {load?.loading && <p role="status" className={css.note}>{t('readingSessions')}</p>}
    {load?.error && <p role="alert" className={css.failure}>{t('hostFailed')} {load.error}</p>}
    {load?.value && <>
      {load.value.warnings.length > 0 && <p className={css.note}>{load.value.warnings.map(warning =>
        warning === 'unsupported_opencode_schema' ? t('unsupportedOpenCodeSchema') : warning).join(', ')}</p>}
      {sessions.length === 0 && <p className={css.note}>{t('noSessions')}</p>}
      {history.length > 0 && <details className={css.sessionHistory}>
        <summary>{t('otherSessions')} ({history.length})</summary>
        <SessionList sessions={history} fallback={t(tool)} t={t} showActivity={showActivity} onSelect={onSelect} isPinned={isPinned} onPin={onPin} />
      </details>}
      {load.value.truncated && <p className={css.meta}>{t('limitedSessions')}</p>}
    </>}
  </section>
}

function SessionList({ sessions, fallback, t, showActivity, selectedKey, compact, onSelect, isPinned, onPin }: {
  sessions: CliSession[]; fallback: string; t: Translate; showActivity: boolean; selectedKey?: string | undefined; compact?: boolean
  onSelect: (session: CliSession) => void
  isPinned?: (key: string) => boolean
  onPin?: (session: CliSession) => void
}) {
  return <ul className={css.tasks}>{sessions.map(session => {
    const status = showActivity ? activityLabel(session.activity, t) : undefined
    const pinned = isPinned?.(session.key) ?? false
    const pinLabel = t(pinned ? 'unpinSession' : 'pinSession')
    return <li key={session.key} className={onPin ? css.pinRow : undefined}>
      <button type="button" className={css.task} aria-current={session.key === selectedKey ? 'true' : undefined}
        onClick={() => { onSelect(session) }}>
        <span className={css.summary}>
          <span className={css.sessionTitle}>
            <strong>{sessionTitle(session, fallback)}</strong>
            {status && <WorkingIndicator label={status} />}
          </span>
          {!compact && <>
            {session.cwd && <span className={css.meta}>{session.cwd}</span>}
            <time className={css.meta} dateTime={session.updatedAt}>{clock(session.updatedAt)}</time>
          </>}
        </span>
      </button>
      {onPin && <button type="button" className={css.button}
        aria-label={pinLabel} aria-description={sessionTitle(session, fallback)}
        onClick={() => { onPin(session) }}>{compact ? t(pinned ? 'unpinShort' : 'pinShort') : pinLabel}</button>}
    </li>
  })}</ul>
}

function WorkingIndicator({ label }: { label: string }) {
  return <span className={css.workingIndicator} role="img" aria-label={label} title={label}>
    <StateDot state="ongoing" />
  </span>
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

function SessionDetail({ selection, title, statusLabel, reviews = [], onReview, refreshIntervalMs, rename, t, watchLabel, bounded, pinned, onPin }: {
  selection: SessionSelection; title: string; statusLabel: string | undefined; reviews?: CliSession[]
  onReview?: (session: CliSession) => void; refreshIntervalMs: number | undefined; rename: Props['rename']; t: Translate
  watchLabel?: string; bounded?: boolean; pinned: boolean; onPin: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const liveEntries = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const [showTrace, setShowTrace] = useState(false)
  const [retry, setRetry] = useState(0)
  const [titleDraft, setTitleDraft] = useState<string>()
  const [savingTitle, setSavingTitle] = useState(false)
  const [titleFailed, setTitleFailed] = useState(false)
  const saveTitle = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!titleDraft?.trim() || savingTitle) return
    setSavingTitle(true)
    setTitleFailed(false)
    void rename(selection, titleDraft).then(() => {
      setTitleDraft(undefined)
      heading.current?.focus({ preventScroll: true })
    }, () => { setTitleFailed(true) }).finally(() => { setSavingTitle(false) })
  }
  useLayoutEffect(() => {
    if (watchLabel) return
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'start' })
  }, [selection, watchLabel])
  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: t('copyCode'), copiedLabel: t('copiedCode'),
      toolbarLabels: { codeLabel: t('codeBlock'), wrapLabel: t('wrapCode'), unwrapLabel: t('unwrapCode') },
    },
    footnotes: t('footnotes'),
  }), [t])
  const [detail, setDetail] = useState<CliDetail>()
  const [entries, setEntries] = useState<CliEntry[]>([])
  useLayoutEffect(() => {
    const pane = liveEntries.current
    if (pane && followLatest.current) pane.scrollTop = pane.scrollHeight
  }, [entries])
  const [before, setBefore] = useState<string>()
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const request = new AbortController()
    const query = new URLSearchParams({
      host: selection.host, scan: selection.scan, tool: selection.tool, session: selection.key,
      view: showTrace ? 'trace' : 'dialogue',
    })
    if (before) query.set('before', before)
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (initial: boolean) => {
      if (initial) setBusy(true)
      if (initial || !document.hidden) {
        try {
          const value = await hostRequest<CliDetail>(query, request.signal)
          if (request.signal.aborted) return
          setDetail(value)
          setEntries(current => before ? [...value.entries, ...current] : value.entries)
          setFailed(false)
        } catch {
          if (!request.signal.aborted) setFailed(true)
        } finally {
          if (!request.signal.aborted && initial) setBusy(false)
        }
      }
      if (!request.signal.aborted && !before && refreshIntervalMs) {
        timer = setTimeout(() => { void read(false) }, refreshIntervalMs)
      }
    }
    void read(true)
    return () => { request.abort(); clearTimeout(timer) }
  }, [selection, before, retry, showTrace, refreshIntervalMs])
  const switchTrace = () => {
    setShowTrace(value => !value)
    setBefore(undefined)
    setDetail(undefined)
    setEntries([])
    setFailed(false)
    setBusy(true)
  }
  const readLatest = () => {
    setBefore(undefined)
    setRetry(value => value + 1)
  }
  const dialogueCount = entries.filter(item => item.kind === 'user' || item.kind === 'assistant').length
  const traceCount = entries.length - dialogueCount
  return <section className={`${css.attempt} ${css.transcript}`} aria-label={watchLabel ? `${watchLabel} · ${title}` : undefined}>
    {watchLabel && <p className={css.meta}>{watchLabel}</p>}
    <header className={css.transcriptHeader}>
      <h2 ref={heading} tabIndex={-1} className={css.sessionTitle}>
        <span>{title}</span>
        {statusLabel && <WorkingIndicator label={statusLabel} />}
      </h2>
      <div className={css.actions}>
        <button type="button" className={css.button} onClick={onPin}>{t(pinned ? 'unpinSession' : 'pinSession')}</button>
        {!watchLabel && titleDraft === undefined && <button type="button" className={css.button} onClick={() => {
          setTitleFailed(false)
          setTitleDraft(title)
        }}>{t('renameSession')}</button>}
      </div>
    </header>
    {titleDraft !== undefined && <form className={css.renameForm} onSubmit={saveTitle}>
      <label>{t('sessionTitle')}
        <input autoFocus value={titleDraft} maxLength={CLI_SESSION_TITLE_LIMIT} disabled={savingTitle}
          onChange={event => { setTitleDraft(event.target.value) }} required />
      </label>
      <div className={css.actions}>
        <button type="submit" className={css.button} disabled={savingTitle || !titleDraft.trim()}>{t('saveSessionTitle')}</button>
        <button type="button" className={css.button} disabled={savingTitle} onClick={() => {
          setTitleDraft(undefined)
          heading.current?.focus({ preventScroll: true })
        }}>{t('cancel')}</button>
      </div>
      {titleFailed && <p role="alert" className={css.failure}>{t('renameSessionFailed')}</p>}
    </form>}
    {onReview && reviews.length > 0 && <details className={css.sessionHistory}>
      <summary>{t('guardianReviews')} ({reviews.length})</summary>
      <SessionList sessions={reviews} fallback={t('guardianReviews')} t={t} showActivity={statusLabel !== undefined} onSelect={onReview} />
    </details>}
    {busy && <p role="status" className={css.note}>{t('readingContext')}</p>}
    {failed && <div className={css.actions}>
      <p role="alert" className={css.failure}>{t('detailFailed')}</p>
      <button type="button" className={css.button} onClick={() => { setRetry(value => value + 1) }}>{t('retryDetail')}</button>
    </div>}
    {detail?.unavailable && <p role="status" className={css.note}>{t(detail.unavailable === 'private_transcript_format' ? 'privateFormat' : 'unsupportedTranscript')}</p>}
    {detail?.truncated && showTrace && <p className={css.note}>{t('contextExcerpt')}</p>}
    {!showTrace && detail && !detail.unavailable && <p className={css.note}>{t('recentTurns')}</p>}
    {!watchLabel && detail?.before && <button className={css.button} type="button" disabled={busy} onClick={() => {
      if (detail.before) setBefore(detail.before)
    }}>{t('earlierContext')}</button>}
    <div className={css.actions}>
      <button type="button" className={css.button} disabled={busy} aria-pressed={showTrace} onClick={switchTrace}>
        {t('technicalTrace')}{showTrace && detail ? ` (${traceCount})` : ''}
      </button>
      <button type="button" className={css.button} disabled={busy} onClick={readLatest}>{t('refreshSession')}</button>
    </div>
    {showTrace && detail && <p className={css.meta}>{detail.source}</p>}
    <div className={watchLabel || bounded ? `${css.contextEntries} ${css.liveEntries}` : css.contextEntries}
      ref={watchLabel ? liveEntries : undefined}
      onScroll={watchLabel ? event => {
        const pane = event.currentTarget
        followLatest.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 8
      } : undefined}
      tabIndex={(watchLabel || bounded) && entries.length ? 0 : undefined}>{entries.map((item, index) => {
      const dialogue = item.kind === 'user' || item.kind === 'assistant'
      if (!dialogue && !showTrace) return null
      return <article key={index - entries.length} className={css.contextEntry} data-role={item.kind}>
        <header className={css.attemptHeader}>
          <span className={css.status}>{t(item.kind)}</span>
          {item.time && <time className={css.meta} dateTime={item.time}>{clock(item.time)}</time>}
        </header>
        {dialogue ? <MarkdownText text={item.text} labels={markdownLabels} omitHtml /> : <pre className={css.traceText}>{item.text}</pre>}
      </article>
    })}</div>
    {!busy && !failed && detail && !detail.unavailable && dialogueCount === 0 && (!showTrace || traceCount === 0) &&
      <p className={css.note}>{t('noRecordedDialogue')}</p>}
  </section>
}
