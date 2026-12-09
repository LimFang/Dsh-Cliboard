import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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
    await page.getByRole('button', { name: /^(Continue|继续)$/ }).click()
    const automatic = await automaticCollection
    assert.equal((await automatic.json()).sessions[0].title, 'Claude Code read-only smoke')
    await page.getByRole('button', { name: /^(CLI sessions|CLI 会话)$/ }).click({ timeout: 25000 })
    const toolColors = new Set()
    for (const title of ['Codex', 'OpenCode', 'AGY', 'Claude Code']) {
      const card = page.getByRole('region', { name: title, exact: true })
      const history = card.locator('details')
      await history.locator('summary').waitFor()
      assert.equal(await history.getAttribute('open'), null)
      toolColors.add(await card.evaluate(node => getComputedStyle(node).borderInlineStartColor))
      await history.locator('summary').click()
      await card.getByRole('button', { name: new RegExp(`${title} read-only smoke`) }).waitFor()
    }
    assert.equal(toolColors.size, 4)
    const capture = async (name) => {
      if (!process.env.DSH_RESEARCH_TEST_CAPTURE_DIR) return
      await mkdir(process.env.DSH_RESEARCH_TEST_CAPTURE_DIR, { recursive: true })
      await page.screenshot({ path: join(process.env.DSH_RESEARCH_TEST_CAPTURE_DIR, `${name}.png`), animations: 'disabled' })
    }
    await capture('host-cli-wide')
    let finishFailedRead
    const delayedFailure = new Promise(resolve => { finishFailedRead = resolve })
    await page.route(url => url.pathname.endsWith('/api/host-cli') && url.searchParams.has('session'), async route => {
      await delayedFailure
      await route.fulfill({ status: 502, json: { error: 'Recorded test failure' } })
    }, { times: 1 })
    assert.equal(await page.getByRole('dialog', { name: /^(Get started|开始使用)$/ }).count(), 0)
    await page.getByRole('button', { name: /Codex read-only smoke/ }).click()
    try {
      await page.getByText('Reading session records…', { exact: true }).waitFor()
      const heading = page.getByRole('heading', { name: 'Codex read-only smoke' })
      assert.ok(await heading.evaluate(node => node === document.activeElement))
      assert.ok(await page.getByRole('button', { name: /^Technical trace/ }).isDisabled())
    } finally {
      finishFailedRead()
    }
    await page.getByRole('button', { name: 'Retry reading' }).click()
    await page.getByRole('table').getByRole('cell', { name: 'Passed' }).waitFor()
    assert.equal(await page.getByText(/^Recent human input [2-6]$/).count(), 5)
    assert.equal(await page.getByText('Recent human input 1', { exact: true }).count(), 0)
    const emphasis = page.locator('strong').filter({ hasText: /^parser$/ })
    await emphasis.waitFor()
    assert.ok(await emphasis.evaluate(node => Number(getComputedStyle(node).fontWeight) >
      Number(getComputedStyle(node.parentElement).fontWeight)))
    const trace = page.getByRole('button', { name: /^Technical trace/ })
    assert.equal(await trace.getAttribute('aria-pressed'), 'false')
    assert.equal(await page.getByText('Codex fixture tool output', { exact: true }).count(), 0)
    assert.equal(await page.getByText('Keep the parser compatible', { exact: false }).count(), 0)
    await capture('cli-dialogue-wide')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.locator('[data-sidebar-opener]').waitFor()
    const mobileRailToggle = page.getByRole('button', { name: 'Switch sessions', exact: true })
    await mobileRailToggle.click()
    await page.getByRole('navigation', { name: 'Switch sessions', exact: true })
      .getByRole('button', { name: 'AGY read-only smoke', exact: true }).waitFor()
    await mobileRailToggle.click()
    await page.getByRole('table').getByRole('cell', { name: 'Passed' }).waitFor()
    await page.getByRole('table').getByRole('cell', { name: 'Passed' }).click({ trial: true })
    await capture('cli-dialogue-dark-narrow')
    await page.setViewportSize({ width: 1240, height: 840 })
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).waitFor()
    await page.emulateMedia({ colorScheme: 'light' })
    await trace.click()
    await page.getByText('Codex fixture tool output', { exact: true }).waitFor()
    await page.getByText('Keep the parser compatible', { exact: false }).waitFor()
    await page.getByRole('button', { name: 'Rename session', exact: true }).click()
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Renamed Codex review')
    await page.getByRole('button', { name: 'Save title', exact: true }).click()
    await page.getByRole('heading', { name: 'Renamed Codex review', exact: true }).waitFor()
    const quick = page.getByRole('navigation', { name: 'Switch sessions', exact: true })
    assert.equal(await quick.getByRole('button', { name: 'Guardian review', exact: true }).count(), 0)
    const reviewDisclosure = page.getByText('Automatic approval reviews (1)', { exact: true })
    assert.equal(await page.getByRole('button', { name: /Guardian review/ }).count(), 0)
    await reviewDisclosure.click()
    await page.getByRole('button', { name: /Guardian review/ }).click()
    await page.getByRole('heading', { name: 'Guardian review', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Back to original session', exact: true }).click()
    await page.getByRole('heading', { name: 'Renamed Codex review', exact: true }).waitFor()
    await quick.getByRole('button', { name: 'AGY read-only smoke', exact: true }).click()
    await page.getByRole('heading', { name: 'AGY read-only smoke', exact: true }).waitFor()
    await quick.getByRole('button', { name: 'Renamed Codex review', exact: true }).click()
    await page.getByRole('heading', { name: 'Renamed Codex review', exact: true }).waitFor()
    await page.getByRole('button', { name: /^(Back to sessions|返回会话列表)$/ }).click()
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
    await page.getByRole('region', { name: 'Codex', exact: true }).locator('summary').click()
    await page.getByRole('button', { name: /Renamed Codex review/ }).waitFor()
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
    let running = true
    await page.route(url => url.pathname.endsWith('/api/host-cli') &&
      url.searchParams.get('tool') === 'codex' && !url.searchParams.has('session'), async route => {
      const response = await route.fetch()
      const snapshot = await response.json()
      const sessions = snapshot.sessions.map(session => ({
        ...session, activity: !running ? 'unknown' : session.reviewParentId ? 'running' : 'reviewing',
      }))
      await route.fulfill({ response, json: { ...snapshot, sessions } })
    })
    await page.getByRole('button', { name: /^(CLI sessions|CLI 会话)$/ }).click()
    const codexCard = page.getByRole('region', { name: 'Codex', exact: true })
    const indicator = codexCard.getByRole('img', { name: 'Automatic approval in progress', exact: true })
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
    await refresh.click()
    await indicator.waitFor()
    const parentRow = codexCard.getByRole('button', { name: /Renamed Codex review/ })
    assert.equal(await parentRow.getByRole('img', { name: 'Automatic approval in progress' }).count(), 1)
    assert.equal(await codexCard.getByRole('button', { name: /Guardian review/ }).count(), 0)
    const spinner = indicator.locator('[data-state="ongoing"]')
    assert.equal(await spinner.count(), 1)
    assert.ok(await spinner.evaluate(node => node.getAnimations({ subtree: true }).length > 0))
    const showsThemeRed = () => spinner.evaluate(node => {
      const redReference = document.createElement('span')
      redReference.style.color = 'var(--dsw-alias-state-error-primary)'
      node.parentElement.append(redReference)
      const red = getComputedStyle(redReference).color
      redReference.remove()
      return getComputedStyle(node).color === red
    })
    assert.ok(await showsThemeRed())
    const lightColor = await spinner.evaluate(node => getComputedStyle(node).color)
    await capture('host-cli-session-working-light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.waitForFunction(previous => {
      const spinner = document.querySelector('[aria-label="Automatic approval in progress"] [data-state="ongoing"]')
      return spinner && getComputedStyle(spinner).color !== previous
    }, lightColor)
    assert.ok(await showsThemeRed())
    await capture('host-cli-session-working')
    await page.route(url => url.pathname.endsWith('/api/host-cli') &&
      url.searchParams.get('tool') === 'agy' && !url.searchParams.has('session'), async route => {
      const response = await route.fetch()
      const snapshot = await response.json()
      const sessions = snapshot.sessions.map(session => ({ ...session, activity: 'running' }))
      await route.fulfill({ response, json: { ...snapshot, sessions } })
    })
    running = false
    await refresh.click()
    await indicator.waitFor({ state: 'detached' })
    const agyCard = page.getByRole('region', { name: 'AGY', exact: true })
    const activeAgy = agyCard.getByRole('button', { name: /AGY read-only smoke/ })
    await activeAgy.waitFor()
    assert.equal(await page.locator('section[data-tool]').first().getAttribute('data-tool'), 'agy')
    await activeAgy.click()
    assert.match(await quick.getByRole('button', { name: /AGY read-only smoke|Renamed Codex review/ }).first().textContent(), /AGY read-only smoke/)
    await quick.getByRole('button', { name: 'Renamed Codex review', exact: true }).waitFor()
    await capture('host-cli-active-first')
    await page.setViewportSize({ width: 1500, height: 900 })
    await page.getByRole('button', { name: 'Back to sessions', exact: true }).click()
    const pinCases = [
      ['Codex', 'Renamed Codex review'], ['AGY', 'AGY read-only smoke'],
      ['OpenCode', 'OpenCode read-only smoke'], ['Claude Code', 'Claude Code read-only smoke'],
    ]
    for (const [tool, title] of pinCases) {
      const card = page.getByRole('region', { name: tool, exact: true })
      const row = card.getByRole('listitem').filter({ has: page.getByRole('button', { name: new RegExp(title) }) })
      if (tool !== 'AGY') await card.getByText(/^Other sessions/).click()
      await row.getByRole('button', { name: 'Pin session', exact: true }).click()
      const record = card.getByRole('region', { name: `${tool} · ${title}`, exact: true })
      await record.getByText('Latest 5 turns of user input and model replies', { exact: true }).waitFor()
    }
    const codexWatch = page.getByRole('region', { name: 'Codex · Renamed Codex review', exact: true })
    const nextRead = page.waitForRequest(request => {
      const url = new URL(request.url())
      return url.pathname.endsWith('/api/host-cli') && url.searchParams.get('tool') === 'codex'
        && url.searchParams.has('session')
    })
    await nextRead
    await activeAgy.click()
    const selectedHeading = page.getByRole('heading', { name: /AGY read-only smoke/ })
    const selectedBox = await selectedHeading.boundingBox()
    const wideWatch = await codexWatch.boundingBox()
    assert.ok(selectedBox && wideWatch && wideWatch.x > selectedBox.x)
    await codexWatch.getByText('Latest 5 turns of user input and model replies', { exact: true }).waitFor()
    await capture('host-cli-pins-wide')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-sidebar-opener]').waitFor()
    const narrowWatch = await codexWatch.boundingBox()
    const narrowSelection = await selectedHeading.boundingBox()
    assert.ok(narrowWatch && narrowSelection && Math.abs(narrowWatch.x - narrowSelection.x) < 40
      && narrowWatch.y > narrowSelection.y)
    await capture('host-cli-pins-narrow')
    await codexWatch.getByRole('button', { name: 'Unpin session', exact: true }).click()
    await codexWatch.waitFor({ state: 'detached' })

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
