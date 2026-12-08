import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createStateServer } from '../server.mjs'

const runner = fileURLToPath(new URL('../report-run.mjs', import.meta.url))

test('the adapter preserves an offline failure and replays it beside a successful retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-report-'))
  const token = 'runner-test-worker-token-00'
  const operator = 'runner-test-operator-token-00'
  const mockOffline = createServer(socket => socket.destroy())
  const service = createStateServer({
    database: ':memory:', operatorToken: operator, workerTokens: { codema: token }, artifactStores: { runs: root },
  })
  function port(listener) {
    listener.listen(0, '127.0.0.1')
    return once(listener, 'listening').then(() => `http://127.0.0.1:${listener.address().port}`)
  }
  async function command(url, args, expectedCode) {
    const child = spawn(process.execPath, [runner, ...args], {
      env: { ...process.env, DSH_RESEARCH_URL: url, DSH_RESEARCH_WORKER_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let diagnostic = ''
    child.stderr.setEncoding('utf8').on('data', text => { diagnostic += text })
    child.stdout.resume()
    const [code] = await once(child, 'exit')
    assert.equal(code, expectedCode, diagnostic)
  }
  try {
    const manifest = join(root, 'manifest.json')
    await writeFile(manifest, JSON.stringify({
      task: { project: 'codema', id: 'parser', title: 'Parser reproduction' },
      store: 'runs', artifactRoot: root, outputs: { result: 'result.json' },
    }))
    await command(await port(mockOffline), [manifest, '--', process.execPath, '-e',
      "console.error('model API timeout'); process.exitCode = 7"], 7)
    const attemptRoot = join(root, 'codema', 'parser')
    const [first] = await readdir(attemptRoot)
    const spool = join(attemptRoot, first, 'reports.jsonl')
    assert.match(await readFile(spool, 'utf8'), /Command exited with code 7/)

    const api = await port(service)
    await command(api, ['--replay', spool], 0)
    await command(api, ['--replay', spool], 0)
    await command(api, [manifest, '--', process.execPath, '-e', `
      const fs = require('node:fs');
      if (process.env.DSH_RESEARCH_WORKER_TOKEN) process.exit(9);
      fs.writeFileSync(process.env.DSH_RUN_OUTPUT + '/result.json', '{"P2P":3}');
    `], 0)
    const get = async path => (await fetch(api + path, { headers: { authorization: `Bearer ${operator}` } })).json()
    const { attempts } = await get('/v1/tasks/parser')
    assert.deepEqual(attempts.map(attempt => attempt.status), ['completed', 'failed'])
    assert.equal(attempts[1].failure.exitCode, 7)
    assert.equal((await get(`/v1/attempts/${first}/artifacts/log`)).text.trim(), 'model API timeout')
    assert.equal((await get(`/v1/attempts/${attempts[0].id}/artifacts/result`)).text, '{"P2P":3}')
  } finally {
    await Promise.all([mockOffline, service].map(listener => new Promise(resolve => listener.close(resolve))))
    await rm(root, { recursive: true, force: true })
  }
})
