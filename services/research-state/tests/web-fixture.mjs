import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const testOverlay = '- id: ui-settings-models\n  config:\n    credentialOnboarding: false\n'
const logText = 'Model API timed out in evaluation\n'
const configText = '{"model":"deepseek-test"}'

export async function writeSmokeArtifacts(dir) {
  await writeFile(join(dir, 'check.log'), logText, { mode: 0o644 })
  await writeFile(join(dir, 'config.json'), configText, { mode: 0o644 })
}

export function stateClient(base, token) {
  return async (path, body) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    return JSON.parse(text)
  }
}

export async function seedSmokeTask(request) {
  await request('/v1/tasks', { id: 'codema-smoke', project: 'codema', title: 'Investigate parser checkpoint' })
  const event = (attemptId, sequence, kind, details = {}) => request('/v1/events', {
    taskId: 'codema-smoke', attemptId, sequence, kind, ...details,
  })
  await event('first', 1, 'started', {
    execution: { agent: 'Codex', commit: '841f76d', imageDigest: 'sha256:test' },
    artifacts: { log: { store: 'runs', path: 'check.log' }, config: { store: 'runs', path: 'config.json' } },
  })
  await event('first', 2, 'failed', { failure: { summary: 'Model API timed out', exitCode: 7 } })
  await event('second', 1, 'started')
  await event('second', 2, 'completed', { results: { P2P_failed: 1 } })
}

export async function verifyPersistedSmokeTask(request) {
  const { attempts } = await request('/v1/tasks/codema-smoke')
  assert.deepEqual(attempts.map(attempt => attempt.status), ['completed', 'failed'])
  assert.equal(attempts[1].failure.summary, 'Model API timed out')
  assert.deepEqual(await request('/v1/attempts/first/artifacts/log'), { text: logText, truncated: false })
}

export async function verifyResearchWeb(login, playwrightRoot) {
  const base = new URL(login).origin
  const { chromium } = createRequire(join(playwrightRoot, 'package.json'))('playwright')
  assert.equal((await fetch(base + '/api/research-state')).status, 401)
  const browser = await chromium.launch({ executablePath: process.env.DSH_TEST_CHROMIUM })
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1240, height: 840 } })
    page.on('pageerror', error => console.error(redactLaunchTokens(error.message)))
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
    await page.getByText(logText.trim(), { exact: true }).waitFor()
    await page.getByRole('button', { name: /^(Config|配置)$/ }).click()
    await page.getByText(configText, { exact: true }).waitFor()
  } finally {
    await browser.close()
  }
}

export function launchUrl(log) {
  return log.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s"'\x1b]+/)?.[0]
}

export function redactLaunchTokens(log) {
  return log.replace(/token=[^\s]+/g, 'token=REDACTED')
}
