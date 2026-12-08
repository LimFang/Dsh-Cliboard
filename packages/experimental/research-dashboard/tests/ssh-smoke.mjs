/** Real SSH password and encrypted-key collection against an isolated account. Run as root in the image build. */

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { HostCliService } from '../src/host/service.ts'
import { writeCliFixtures } from '../../../../services/research-state/tests/host-fixture.mjs'

const execute = promisify(execFile)
assert.equal(process.getuid(), 0, 'The SSH composition check needs an isolated root-owned build container')
const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-smoke-'))
const account = `dshread${process.pid}`
const password = randomUUID()
const passphrase = randomUUID()
const key = join(root, 'identity')
const home = join(root, 'account')
const config = join(root, 'sshd_config')
const connections = join(root, 'private connections')
const active = new Set()
const sockets = new Set()
let service
let accountCreated = false
const server = createServer({ pauseOnConnect: true }, (socket) => {
  sockets.add(socket)
  const child = spawn('/usr/sbin/sshd', ['-i', '-e', '-f', config], { stdio: [socket, socket, 'pipe'] })
  const ended = once(child, 'close')
  active.add(ended)
  child.stderr.resume()
  void ended.finally(() => { active.delete(ended); sockets.delete(socket); socket.destroy() })
})
try {
  await chmod(root, 0o755)
  await mkdir(home)
  await writeCliFixtures(home)
  await execute('useradd', ['--no-create-home', '--home-dir', home, '--shell', '/bin/sh', account])
  accountCreated = true
  const passwd = spawn('chpasswd', [], { stdio: ['pipe', 'ignore', 'pipe'] })
  const passwordSet = once(passwd, 'close')
  passwd.stdin.end(`${account}:${password}\n`)
  assert.equal((await passwordSet)[0], 0)
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', passphrase, '-f', key])
  const hostKey = join(root, 'host-key')
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
  await mkdir(join(home, '.ssh'), { mode: 0o700 })
  await writeFile(join(home, '.ssh/authorized_keys'), await readFile(`${key}.pub`), { mode: 0o600 })
  await execute('chown', ['-R', `${account}:${account}`, home])
  await mkdir('/run/sshd', { recursive: true })
  await writeFile(config, [
    `HostKey ${hostKey}`, 'UsePAM no', 'PasswordAuthentication yes', 'PubkeyAuthentication yes',
    'KbdInteractiveAuthentication no', 'StrictModes yes', 'LogLevel ERROR', 'PermitRootLogin no',
  ].join('\n') + '\n')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  service = new HostCliService({ directory: connections, python: 'python3', timeoutMs: 20000, refreshIntervalMs: 15000 })
  for (const auth of [{ kind: 'password', password }, { kind: 'key', privateKey: await readFile(key, 'utf8'), passphrase }]) {
    const saved = await service.fetch(new Request('http://dsh/api/host-cli', { method: 'POST', body: JSON.stringify({
      label: auth.kind, address: '127.0.0.1', port, username: account, auth,
    }) }))
    assert.equal(saved.status, 200)
    const { id } = await saved.json()
    const observation = await service.fetch(new Request(`http://dsh/api/host-cli?host=${id}&op=scan`))
    const { scan, host } = await observation.json()
    assert.equal(host.username, account)
    for (const tool of ['codex', 'opencode', 'agy', 'claude']) {
      const query = `host=${id}&scan=${scan}&tool=${tool}`
      const snapshot = await (await service.fetch(new Request(`http://dsh/api/host-cli?${query}`))).json()
      assert.equal(snapshot.sessions.length, 1, JSON.stringify(snapshot))
      const session = snapshot.sessions[0]
      const detail = await (await service.fetch(new Request(`http://dsh/api/host-cli?${query}&session=${session.key}`))).json()
      assert.ok(detail.entries.some(item => item.kind === 'tool-result'), tool)
    }
  }
  const restored = new HostCliService({ directory: connections, python: 'python3', timeoutMs: 20000, refreshIntervalMs: 15000 })
  try {
    const body = await (await restored.fetch(new Request('http://dsh/api/host-cli?op=hosts'))).text()
    assert.equal(JSON.parse(body).hosts.length, 3)
    assert.ok(!body.includes(password) && !body.includes(passphrase))
  } finally { await restored.dispose() }
  console.log('SSH smoke passed: password and encrypted private key, account scope, four CLI stores, recorded tools, and saved connections')
} finally {
  await service?.dispose()
  const closed = new Promise(resolve => server.close(resolve))
  for (const socket of sockets) socket.destroy()
  await Promise.allSettled([...active])
  await closed
  if (accountCreated) await execute('userdel', [account])
  await rm(root, { recursive: true, force: true })
}
