import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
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
  assert.equal((await fetch(base + '/api/host-cli?op=hosts')).status, 401)
  const browser = await chromium.launch({ executablePath: process.env.DSH_TEST_CHROMIUM })
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1240, height: 840 } })
    page.on('pageerror', error => console.error(redactLaunchTokens(error.message)))
    const automaticCollection = page.waitForResponse(response => response.url().includes('/api/host-cli?') &&
      response.url().includes('tool=claude') && response.status() === 200, { timeout: 60000 })
    void automaticCollection.catch(() => {})
    await page.goto(login, { waitUntil: 'domcontentloaded' })
    const state = await page.request.get(base + '/api/research-state')
    assert.equal(state.status(), 200, await state.text())
    assert.equal((await state.json()).tasks[0].id, 'codema-smoke')
    await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 10_000 })
    const automatic = await automaticCollection
    assert.equal((await automatic.json()).sessions[0].title, 'Claude Code read-only smoke')
    await page.getByRole('button', { name: /^(CLI sessions|CLI 会话)$/ }).click({ timeout: 25000 })
    for (const title of ['Codex', 'OpenCode', 'AGY', 'Claude Code']) {
      await page.getByRole('button', { name: new RegExp(`${title} read-only smoke`) }).waitFor()
    }
    const capture = async (name) => {
      if (!process.env.DSH_RESEARCH_TEST_CAPTURE_DIR) return
      await mkdir(process.env.DSH_RESEARCH_TEST_CAPTURE_DIR, { recursive: true })
      await page.screenshot({ path: join(process.env.DSH_RESEARCH_TEST_CAPTURE_DIR, `${name}.png`) })
    }
    await capture('host-cli-wide')
    await page.getByRole('button', { name: /Codex read-only smoke/ }).click()
    await page.getByText('Codex fixture tool output', { exact: true }).waitFor()
    await page.getByText('Keep the parser compatible', { exact: false }).waitFor()
    await page.getByRole('button', { name: /^(All sessions|返回会话)$/ }).click()
    await page.getByRole('button', { name: /^(Add SSH host|添加 SSH 主机)$/ }).click()
    await page.getByLabel(/^(Server address|服务器地址)$/).waitFor()
    await page.getByLabel(/^(Authentication|认证方式)$/).selectOption('password')
    await page.getByLabel(/^(Password|密码)$/).waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await capture('host-cli-form-narrow')
    await page.getByLabel(/^(Connection name|连接名称)$/).fill('Unavailable test host')
    await page.getByLabel(/^(Server address|服务器地址)$/).fill('127.0.0.1')
    await page.getByLabel(/^(SSH account|SSH 账户)$/).fill('research')
    await page.getByLabel(/^(SSH port|SSH 端口)$/).fill('1')
    await page.getByLabel(/^(Password|密码)$/).fill('fixture-password-private')
    await page.getByRole('button', { name: /^(Save and inspect|保存并采集)$/ }).click()
    await page.getByRole('alert').filter({ hasText: /^(Collection failed|采集失败)/ }).waitFor({ timeout: 30000 })
    const connections = await (await page.request.get(base + '/api/host-cli?op=hosts')).text()
    assert.ok(!connections.includes('fixture-password-private'))
    await page.getByRole('button', { name: /^(Forget saved connection|移除已保存的连接)$/ }).click()
    await page.getByRole('button', { name: /Codex read-only smoke/ }).waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await capture('host-cli-dark-narrow')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.setViewportSize({ width: 1240, height: 840 })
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
