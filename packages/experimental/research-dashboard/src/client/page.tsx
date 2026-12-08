/** Task list, attempt history, and on-demand text previews. */

import { useEffect, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS } from './locales.ts'
import type { ArtifactName, Attempt, Head, Preview, TaskDetail, TaskList } from './models.ts'
import css from './page.module.css'

interface ResearchRead {
  read: <T>(query: URLSearchParams, signal: AbortSignal) => Promise<T>
}

type PageProps = InjectFace<ResearchRead> & PropsLocale<typeof NS>
type Load<T> = { key: string; value: T } | { key: string; failed: true }
const HEARTBEAT_GRACE_MS = 90_000
const PAGE_SIZE = 20
const ARTIFACTS = ['config', 'log', 'result', 'patch'] as const

function useResearch<T>(read: ResearchRead['read'], query: string, refresh: number, enabled = true) {
  const [load, setLoad] = useState<Load<T>>()
  useEffect(() => {
    if (!enabled) return
    const request = new AbortController()
    void read<T>(new URLSearchParams(query), request.signal).then(
      (value) => { if (!request.signal.aborted) setLoad({ key: query, value }) },
      () => { if (!request.signal.aborted) setLoad({ key: query, failed: true }) },
    )
    return () => request.abort()
  }, [read, query, refresh, enabled])
  return enabled && load?.key === query ? load : undefined
}

function statusOf(head: Pick<Head, 'status' | 'heartbeatAt'> | null) {
  if (!head) return 'queued'
  return head.status === 'running' && Date.now() - Date.parse(head.heartbeatAt) > HEARTBEAT_GRACE_MS
    ? 'stale' : head.status
}

function clock(time: string) {
  return new Date(time).toLocaleString()
}

/**
 * Show paginated tasks and attempts. File contents are fetched when a preview opens.
 * @param props - Host read function and localized labels.
 * @returns the global research panel.
 */
export function ResearchPage({ read, t }: PageProps): ReactNode {
  const [task, setTask] = useState<string>()
  const [taskOffset, setTaskOffset] = useState(0)
  const [attemptOffset, setAttemptOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setRefresh(value => value + 1), 15_000)
    return () => clearInterval(timer)
  }, [])
  const list = useResearch<TaskList>(read, `offset=${taskOffset}`, refresh, !task)
  const details = useResearch<TaskDetail>(read, `id=${task}&offset=${attemptOffset}`, refresh, !!task)
  const current = task ? details : list

  return <main className={css.page}>
    <header className={css.header}>
      <div>
        {task && <button type="button" className={css.link} onClick={() => setTask(undefined)}>{t('back')}</button>}
        <h1>{task && details && 'value' in details ? details.value.title : t('title')}</h1>
      </div>
      <button type="button" className={css.button} onClick={() => setRefresh(value => value + 1)}>{t('refresh')}</button>
    </header>
    {!current && <p role="status" className={css.note}>{t('loading')}</p>}
    {current && 'failed' in current && <p role="alert" className={css.note}>{t('failedLoad')}</p>}
    {!task && list && 'value' in list && <>
      {list.value.tasks.length === 0 ? <p className={css.note}>{t('empty')}</p> :
        <ul className={css.tasks}>
          {list.value.tasks.map((item) => {
            const status = statusOf(item.latest)
            return <li key={item.id}>
              <button className={css.task} type="button" onClick={() => {
                setAttemptOffset(0)
                setTask(item.id)
              }}>
                <span className={css.summary}>
                  <strong>{item.title}</strong>
                  <span className={css.meta}>{item.project}{item.latest?.agent ? ` · ${item.latest.agent}` : ''}</span>
                  {item.latest?.failure && <span className={css.failure}>{item.latest.failure}</span>}
                </span>
                <span className={css.taskAside}>
                  <span className={css.status} data-status={status}>{t(status)}</span>
                  <time className={css.meta} dateTime={item.updatedAt}>{clock(item.updatedAt)}</time>
                </span>
              </button>
            </li>
          })}
        </ul>}
      <Pagination t={t} offset={taskOffset} more={list.value.more} onPage={setTaskOffset} />
    </>}
    {task && details && 'value' in details && <>
      <p className={css.meta}>{details.value.project} · {t('updated')} <time dateTime={details.value.updatedAt}>{clock(details.value.updatedAt)}</time></p>
      <Tags values={details.value.dimensions} />
      {details.value.attempts.length === 0 && <p className={css.note}>{t('noAttempts')}</p>}
      <div className={css.attempts}>
        {details.value.attempts.map(attempt => <AttemptCard key={attempt.id} attempt={attempt} read={read} t={t} />)}
      </div>
      <Pagination t={t} offset={attemptOffset} more={details.value.more} onPage={setAttemptOffset} />
    </>}
  </main>
}

function Pagination({ t, offset, more, onPage }: {
  t: PageProps['t']
  offset: number
  more: boolean
  onPage: (offset: number) => void
}) {
  if (!offset && !more) return null
  return <div className={css.actions}>
    <button type="button" className={css.button} disabled={!offset} onClick={() => onPage(offset - PAGE_SIZE)}>{t('previous')}</button>
    <button type="button" className={css.button} disabled={!more} onClick={() => onPage(offset + PAGE_SIZE)}>{t('next')}</button>
  </div>
}

function Tags({ values }: { values: Record<string, number | boolean | string> }) {
  if (!Object.keys(values).length) return null
  return <dl className={css.fields}>
    {Object.entries(values).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}
  </dl>
}

function AttemptCard({ attempt, read, t }: PageProps & { attempt: Attempt }) {
  const [artifact, setArtifact] = useState<ArtifactName>()
  const query = `id=${attempt.id}&artifact=${artifact}`
  const preview = useResearch<Preview>(read, query, 0, !!artifact)
  const ref = artifact && attempt.artifacts[artifact]
  const status = statusOf(attempt)
  const execution = Object.fromEntries(Object.entries(attempt.execution).map(([key, value]) => [
    t(key as keyof Attempt['execution']), value,
  ]))
  return <section className={css.attempt} aria-label={attempt.id}>
    <div className={css.attemptHeader}>
      <span className={css.status} data-status={status}>{t(status)}</span>
      <time className={css.meta} dateTime={attempt.startedAt}>{clock(attempt.startedAt)}</time>
    </div>
    <code className={css.meta}>{attempt.id}</code>
    {attempt.progress && <p>{attempt.progress}</p>}
    {attempt.status === 'running' && <p className={css.meta}>{t('heartbeat')} <time dateTime={attempt.heartbeatAt}>{clock(attempt.heartbeatAt)}</time></p>}
    {attempt.failure && <div className={css.failure}>
      <p>{attempt.failure.summary}</p>
      <Tags values={{
        ...(attempt.failure.stage ? { [t('failureStage')]: attempt.failure.stage } : {}),
        ...(attempt.failure.exitCode === null ? {} : { [t('exitCode')]: attempt.failure.exitCode }),
      }} />
    </div>}
    <Tags values={execution} />
    {attempt.results && Object.keys(attempt.results).length > 0 && <>
      <h2>{t('results')}</h2>
      <Tags values={attempt.results} />
    </>}
    <div className={css.actions}>
      {ARTIFACTS.filter(name => attempt.artifacts[name]).map(name => (
        <button className={css.button} type="button" key={name} aria-expanded={name === artifact}
          onClick={() => setArtifact(current => current === name ? undefined : name)}>{t(name)}</button>
      ))}
    </div>
    {ref && <div className={css.preview}>
      <code>{ref.store}/{ref.path}</code>
      {!preview && <p role="status">{t('loading')}</p>}
      {preview && 'failed' in preview && <p role="alert">{t('failedPreview')}</p>}
      {preview && 'value' in preview && <>
        {preview.value.truncated && <p className={css.meta}>{t('truncated')}</p>}
        <pre>{preview.value.text}</pre>
      </>}
    </div>}
  </section>
}
