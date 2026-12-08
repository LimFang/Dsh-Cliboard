import { DatabaseSync } from 'node:sqlite'
import { RequestError } from './protocol.mjs'

const SCHEMA_VERSION = 1

/** Stores task definitions and one durable projection per execution attempt. */
export function openState(path) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version === 0) db.exec(`
      BEGIN;
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        project TEXT NOT NULL,
        definition TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_by_update ON tasks(updated_at DESC, id);
      CREATE TABLE attempts (
        ordinal INTEGER PRIMARY KEY,
        id TEXT UNIQUE NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        sequence INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      CREATE INDEX attempts_by_task ON attempts(task_id, ordinal DESC);
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;
    `)
    else if (version !== SCHEMA_VERSION) throw new Error(`Unsupported research state schema version ${version}`)
  } catch (error) {
    db.close()
    throw error
  }

  const findTask = db.prepare('SELECT project, definition, updated_at FROM tasks WHERE id = ?')
  const insertTask = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
  const findAttempt = db.prepare('SELECT task_id, sequence, state FROM attempts WHERE id = ?')
  const insertAttempt = db.prepare('INSERT INTO attempts (id, task_id, sequence, state) VALUES (?, ?, ?, ?)')
  const updateAttempt = db.prepare('UPDATE attempts SET sequence = ?, state = ? WHERE id = ?')
  const touchTask = db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
  const listTasks = db.prepare(`
    SELECT t.definition, t.updated_at, (
      SELECT a.state FROM attempts a WHERE a.task_id = t.id ORDER BY ordinal DESC LIMIT 1
    ) AS latest
    FROM tasks t WHERE (? IS NULL OR t.project = ?)
    ORDER BY t.updated_at DESC, t.id LIMIT ? OFFSET ?
  `)
  const listAttempts = db.prepare('SELECT state FROM attempts WHERE task_id = ? ORDER BY ordinal DESC LIMIT ? OFFSET ?')

  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function taskRow(id, project = null) {
    const row = findTask.get(id)
    if (!row || project !== null && row.project !== project) throw new RequestError(404, 'Task not found')
    return row
  }

  return {
    register(task) {
      const definition = JSON.stringify(task)
      const inserted = insertTask.run(task.id, task.project, definition, new Date().toISOString())
      if (!inserted.changes && findTask.get(task.id).definition !== definition) {
        throw new RequestError(409, 'Task id already has another definition')
      }
    },
    report(event, project) {
      return transaction(() => {
        taskRow(event.taskId, project)
        const row = findAttempt.get(event.attemptId)
        const now = new Date().toISOString()
        const occurredAt = event.occurredAt ?? now
        if (!row) {
          if (event.kind !== 'started' || event.sequence !== 1) {
            throw new RequestError(409, 'An attempt begins with started at sequence 1')
          }
          const attempt = {
            id: event.attemptId, status: 'running', startedAt: occurredAt,
            updatedAt: occurredAt, heartbeatAt: now, execution: event.execution, artifacts: event.artifacts,
          }
          insertAttempt.run(event.attemptId, event.taskId, event.sequence, JSON.stringify(attempt))
          touchTask.run(now, event.taskId)
          return false
        }
        if (row.task_id !== event.taskId) throw new RequestError(409, 'Attempt belongs to another task')
        if (event.sequence <= row.sequence) return true
        const attempt = JSON.parse(row.state)
        if (attempt.status !== 'running') return true
        if (event.sequence !== row.sequence + 1 || event.kind === 'started') {
          throw new RequestError(409, 'Expected the next event in the running attempt')
        }
        attempt.heartbeatAt = now
        if (event.kind !== 'heartbeat') {
          attempt.updatedAt = occurredAt
          Object.assign(attempt.artifacts, event.artifacts)
          touchTask.run(now, event.taskId)
        }
        if (event.kind === 'progress') attempt.progress = event.message
        if (event.kind === 'completed' || event.kind === 'failed') {
          attempt.status = event.kind
          attempt.finishedAt = occurredAt
          if (event.kind === 'completed') attempt.results = event.results
          else attempt.failure = event.failure
        }
        updateAttempt.run(event.sequence, JSON.stringify(attempt), event.attemptId)
        return false
      })
    },
    list(project, offset, count) {
      return listTasks.all(project, project, count, offset).map(row => {
        const latest = row.latest ? JSON.parse(row.latest) : null
        return {
          ...JSON.parse(row.definition), updatedAt: row.updated_at,
          latest: latest && {
            status: latest.status, heartbeatAt: latest.heartbeatAt,
            agent: latest.execution.agent, failure: latest.failure?.summary,
          },
        }
      })
    },
    details(id, offset, count) {
      const row = taskRow(id)
      return {
        ...JSON.parse(row.definition), updatedAt: row.updated_at,
        attempts: listAttempts.all(id, count, offset).map(row => JSON.parse(row.state)),
      }
    },
    artifact(attemptId, name) {
      const row = findAttempt.get(attemptId)
      const ref = row && JSON.parse(row.state).artifacts[name]
      if (!ref) throw new RequestError(404, 'Artifact reference not found')
      return ref
    },
    close() {
      db.close()
    },
  }
}
