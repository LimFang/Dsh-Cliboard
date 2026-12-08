import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStateServer } from '../server.mjs'

test('reports retry history, streams bounded previews and survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-research-'))
  const operatorToken = 'test-operator-token-000000'
  const worker = 'test-worker-token-00000000'
  const database = join(dir, 'research.sqlite')
  let server
  let base
  async function start() {
    server = createStateServer({ database, operatorToken, workerTokens: { codema: worker }, artifactStores: { runs: dir } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = `http://127.0.0.1:${server.address().port}`
  }
  async function stop() {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  }
  async function request(path, status, body, token = body ? worker : operatorToken) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }

  try {
    await start()
    const task = { id: 'parser-replay', project: 'codema', title: 'Replay parser checkpoint' }
    await request('/v1/tasks', 401, undefined, 'invalid')
    await request('/v1/tasks', 403, undefined, worker)
    await request('/v1/tasks', 403, { ...task, project: 'another' })
    await request('/v1/tasks', 200, task)
    await request('/v1/tasks', 200, task)
    assert.equal((await request('/v1/tasks', 200)).tasks[0].latest, null)

    const event = (attemptId, sequence, kind, fields = {}, status = 200) => request(
      '/v1/events', status, { taskId: task.id, attemptId, sequence, kind, ...fields },
    )
    await event('first', 2, 'heartbeat', {}, 409)
    await event('first', 1, 'started', { execution: { agent: 'Codex' } })
    await event('first', 3, 'progress', { message: 'running tests' }, 409)
    await event('first', 2, 'failed', { failure: { summary: 'Model API timed out', stage: 'inference' } })
    assert.equal((await event('first', 2, 'failed', { failure: { summary: 'Model API timed out' } })).duplicate, true)
    assert.equal((await event('first', 3, 'heartbeat')).duplicate, true)
    assert.equal((await request('/v1/tasks', 200)).tasks[0].latest.status, 'failed')

    const log = `${'x'.repeat(48_000)}\nfinal line\n`
    await writeFile(join(dir, 'check.log'), log)
    await symlink('/etc/passwd', join(dir, 'outside'))
    await event('retry', 1, 'started', { artifacts: { log: { store: 'runs', path: '../outside' } } }, 400)
    await event('retry', 1, 'started', {
      execution: { commit: '841f76d', imageDigest: 'sha256:test' },
      artifacts: { log: { store: 'runs', path: 'check.log' }, config: { store: 'runs', path: 'outside' } },
    })
    await event('retry', 2, 'progress', { message: 'evaluating P2P' })
    await event('retry', 3, 'completed', { results: { F2P: 4, P2P: 8, P2P_failed: 1 } })
    await stop()
    await start()

    const { attempts } = await request('/v1/tasks/parser-replay', 200)
    assert.deepEqual(attempts.map(item => item.status), ['completed', 'failed'])
    assert.equal(attempts[1].failure.summary, 'Model API timed out')
    assert.equal(attempts[0].results.P2P_failed, 1)
    assert.equal(attempts[0].progress, 'evaluating P2P')
    const preview = await request('/v1/attempts/retry/artifacts/log', 200)
    assert.equal(preview.truncated, true)
    assert.equal(preview.text, log.slice(-32 * 1024))
    await request('/v1/attempts/retry/artifacts/config', 404)
  } finally {
    await stop()
    await rm(dir, { recursive: true, force: true })
  }
})
