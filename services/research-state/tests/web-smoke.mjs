import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout } from 'node:timers/promises'
import { createStateServer } from '../server.mjs'
import { cliEnvironment, writeCliFixtures } from './host-fixture.mjs'
import {
  launchUrl, redactLaunchTokens, seedSmokeTask, stateClient, testOverlay, verifyResearchWeb, writeSmokeArtifacts,
} from './web-fixture.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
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
  ...process.env, ...cliEnvironment(join(temp, 'cli-home')), DSH_HOME: join(temp, 'dsh-home'), DSH_RESEARCH_OPERATOR_TOKEN: operatorToken,
  DSH_RESEARCH_URL: `http://127.0.0.1:${statePort}`,
}
let child
let output = ''
try {
  await mkdir(env.DSH_HOME)
  const overlay = join(temp, 'test.patch.yml')
  await writeFile(overlay, testOverlay)
  await writeSmokeArtifacts(temp)
  await writeCliFixtures(join(temp, 'cli-home'))
  await seedSmokeTask(stateClient(env.DSH_RESEARCH_URL, operatorToken))
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', 'web', '--patch', 'packages/experimental/research-dashboard/cordis.source.patch.yml',
    '--patch', overlay, '--no-open', '--port', String(port)],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk })
  const deadline = Date.now() + 45_000
  let login
  while (!login) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('DSH did not print its login URL')
    login = launchUrl(output)
    if (!login) await setTimeout(300)
  }
  await verifyResearchWeb(login, join(root, 'apps/web'))
  console.log('DSH Web smoke passed: task list, completed and failed attempts, evaluation and artifact previews')
} catch (error) {
  console.error(redactLaunchTokens(output.slice(-6000)))
  throw new Error(redactLaunchTokens(String(error)))
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([once(child, 'exit'), setTimeout(2000).then(() => child.kill('SIGKILL'))])
  }
  await new Promise(resolve => service.close(resolve))
  await rm(temp, { recursive: true, force: true })
}
