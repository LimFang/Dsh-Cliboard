import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  launchUrl, redactLaunchTokens, seedSmokeTask, stateClient, testOverlay,
  verifyPersistedSmokeTask, verifyResearchWeb, writeSmokeArtifacts,
} from '../../services/research-state/tests/web-fixture.mjs'
import { writeCliFixtures } from '../../services/research-state/tests/host-fixture.mjs'

const run = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'dsh-image-smoke-'))
const overlay = join(temp, 'compose.smoke.yaml')
const patch = join(temp, 'test.patch.yml')
const project = `dsh-image-smoke-${randomUUID()}`
const operatorToken = `smoke-${randomUUID()}`
const statePort = process.env.DSH_RESEARCH_TEST_STATE_PORT ?? '28098'
const webPort = process.env.DSH_RESEARCH_TEST_WEB_PORT ?? '23080'
const env = {
  ...process.env,
  DSH_RESEARCH_OPERATOR_TOKEN: operatorToken,
  DSH_RESEARCH_WORKER_TOKENS: '{}',
  DSH_RESEARCH_ARTIFACT_ROOT: temp,
  DSH_RESEARCH_HOST_PORT: statePort,
  DSH_RESEARCH_WEB_PORT: webPort,
  DSH_RESEARCH_TEST_PATCH: patch,
}
const compose = (...args) => run('docker', [
  'compose', '-p', project, '-f', join(here, 'compose.yaml'), '-f', overlay, ...args,
], { env, timeout: 110_000 })

const ready = ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '90']
let composeAttempted = false
try {
  await chmod(temp, 0o755)
  await writeSmokeArtifacts(temp)
  await writeCliFixtures(join(temp, 'cli-home'))
  for (const name of ['check.log', 'config.json']) await chmod(join(temp, name), 0o644)
  await writeFile(patch, testOverlay)
  await chmod(patch, 0o644)
  await writeFile(overlay, [
    'services:',
    '  web:',
    '    environment:',
    '      DSH_HOST_CLI_HOME: /cli-home',
    '      CODEX_HOME: /cli-home/.codex',
    '      CLAUDE_CONFIG_DIR: /cli-home/.claude',
    '      XDG_DATA_HOME: /cli-home/.local/share',
    '    volumes:',
    '      - type: bind',
    `        source: ${join(temp, 'cli-home')}`,
    '        target: /cli-home',
    '        read_only: true',
    '      - type: bind',
    '        source: ${DSH_RESEARCH_TEST_PATCH}',
    '        target: /dsh-home/cordis.patch.yml',
    '        read_only: true',
    '',
  ].join('\n'))
  composeAttempted = true
  await compose(...ready)
  const request = stateClient(`http://127.0.0.1:${statePort}`, operatorToken)
  await seedSmokeTask(request)

  await compose(...ready, '--no-deps', '--force-recreate', 'state')
  await verifyPersistedSmokeTask(request)

  let login
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline && !login) {
    const logs = await compose('logs', '--no-color', '--no-log-prefix', 'web')
    login = launchUrl(logs.stdout)
    if (!login) await setTimeout(300)
  }
  if (!login) throw new Error('The packaged Web profile did not print its login URL')
  if (new URL(login).port !== webPort) throw new Error('Unexpected Web port in login URL')
  const playwrightRoot = process.env.DSH_RESEARCH_TEST_BROWSER_ROOT ?? fileURLToPath(new URL('../../apps/web', import.meta.url))
  await verifyResearchWeb(login, playwrightRoot)
  console.log('Image smoke passed: persisted attempts, worker artifacts, and the authenticated research dashboard')
} catch (error) {
  if (composeAttempted) {
    try {
      const { stdout, stderr } = await compose('logs', '--no-color', '--tail', '80')
      console.error(redactLaunchTokens(stdout + stderr))
    } catch (logError) {
      console.error(redactLaunchTokens(String(logError)))
    }
  }
  throw new Error(redactLaunchTokens(String(error)))
} finally {
  try {
    if (composeAttempted) await compose('down', '--volumes', '--timeout', '10')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
