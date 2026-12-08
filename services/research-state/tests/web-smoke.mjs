import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout } from 'node:timers/promises'
import { createStateServer } from '../server.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const { chromium } = createRequire(join(root, 'apps/web/package.json'))('playwright')
const temp = await mkdtemp(join(tmpdir(), 'dsh-web-research-'))
const operatorToken = 'smoke-test-operator-token-00'
const service = createStateServer({ database: ':memory:', operatorToken, artifactStores: { runs: temp } })
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const statePort = await listen(service)
const probe = createServer()
const port = await listen(probe)
await new Promise(resolve => probe.close(resolve))
const env = {
  ...process.env, DSH_HOME: join(temp, 'dsh-home'), DSH_RESEARCH_OPERATOR_TOKEN: operatorToken,
  DSH_RESEARCH_URL: `http://127.0.0.1:${statePort}`,
}
let child, browser
let output = ''
try {
  await mkdir(env.DSH_HOME)
  const testOverlay = join(temp, 'test.patch.yml')
  await writeFile(testOverlay, '- id: ui-settings-models\n  config:\n    credentialOnboarding: false\n')
  await writeFile(join(temp, 'check.log'), 'Model API timed out in evaluation\n')
  await writeFile(join(temp, 'config.json'), '{"model":"deepseek-test"}')
  const report = async (path, body) => {
    const response = await fetch(env.DSH_RESEARCH_URL + path, {
      method: 'POST', headers: { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200, JSON.stringify(await response.json()))
  }
  await report('/v1/tasks', { id: 'codema-smoke', project: 'codema', title: 'Investigate parser checkpoint' })
  const event = (attemptId, sequence, kind, details = {}) => report('/v1/events', {
    taskId: 'codema-smoke', attemptId, sequence, kind, ...details,
  })
  await event('first', 1, 'started', {
    execution: { agent: 'Codex', commit: '841f76d', imageDigest: 'sha256:test' },
    artifacts: { log: { store: 'runs', path: 'check.log' }, config: { store: 'runs', path: 'config.json' } },
  })
  await event('first', 2, 'failed', { failure: { summary: 'Model API timed out', exitCode: 7 } })
  await event('second', 1, 'started')
  await event('second', 2, 'completed', { results: { P2P_failed: 1 } })
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', 'web', '--patch', 'packages/experimental/research-dashboard/cordis.source.patch.yml',
    '--patch', testOverlay, '--no-open', '--port', String(port)],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk })
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 45_000
  let login
  while (!login) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('DSH did not print its login URL')
    login = output.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s"'\x1b]+/)?.[0]
    if (!login) await setTimeout(300)
  }
  assert.equal((await fetch(base + '/api/research-state')).status, 401)
  browser = await chromium.launch({ executablePath: process.env.DSH_TEST_CHROMIUM })
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1240, height: 840 } })
  page.on('pageerror', error => console.error(error.message))
  await page.goto(login, { waitUntil: 'domcontentloaded' })
  const state = await page.request.get(base + '/api/research-state')
  assert.equal(state.status(), 200, await state.text())
  assert.equal((await state.json()).tasks[0].id, 'codema-smoke')
  await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 10_000 })
  await page.getByRole('button', { name: /^(Research tasks|研究任务)$/ }).click({ timeout: 25_000 })
  await page.getByRole('button', { name: /Investigate parser checkpoint/ }).click()
  await page.getByText('Model API timed out', { exact: true }).waitFor()
  await page.getByText('P2P_failed', { exact: true }).waitFor()
  await page.getByRole('button', { name: /^(Log tail|日志尾部)$/ }).click()
  await page.getByText('Model API timed out in evaluation', { exact: true }).waitFor()
  await page.getByRole('button', { name: /^(Config|配置)$/ }).click()
  await page.getByText('{"model":"deepseek-test"}', { exact: true }).waitFor()
  console.log('DSH Web smoke passed: task list, completed and failed attempts, evaluation and artifact previews')
} catch (error) {
  console.error(output.slice(-6000).replace(/token=[^\s]+/g, 'token=REDACTED'))
  throw error
} finally {
  await browser?.close()
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([once(child, 'exit'), setTimeout(2000).then(() => child.kill('SIGKILL'))])
  }
  await new Promise(resolve => service.close(resolve))
  await rm(temp, { recursive: true, force: true })
}
