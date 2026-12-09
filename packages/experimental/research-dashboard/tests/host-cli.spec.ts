/** Real read-only collection against isolated CLI stores and an owned process. */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INSPECTOR_SCRIPT } from '../src/host/inspector.ts'
import { collectorMessage, type CollectorMessage } from '../src/host/messages.ts'
import { HostCliService } from '../src/host/service.ts'
import type { CliSnapshot, HostScan } from '../src/host-models.ts'

let root: string
let database: DatabaseSync | undefined
const stamp = '2026-12-08T00:00:00Z'
const codexId = '11111111-1111-4111-8111-111111111111'

async function write(relative: string, value: unknown[]): Promise<void> {
  const path = join(root, relative)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, value.map(item => JSON.stringify(item)).join('\n') + '\n')
}

async function inspect(input: Record<string, unknown>): Promise<CollectorMessage[]> {
  const child = spawn('python3', ['-B', '-c', INSPECTOR_SCRIPT], { env: {
    ...process.env, HOME: root, DSH_HOST_CLI_HOME: root, CODEX_HOME: join(root, '.codex'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'), XDG_DATA_HOME: join(root, '.local/share'),
  }, stdio: ['pipe', 'pipe', 'pipe'] })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  const ended = once(child, 'close')
  child.stdin.end(JSON.stringify(input))
  const result: unknown[] = await ended
  const code = result[0]
  expect(code, Buffer.concat(stderr).toString()).toBe(0)
  return Buffer.concat(stdout).toString().trim().split('\n').map(line => collectorMessage.parse(JSON.parse(line)))
}

async function fixturePython(): Promise<string> {
  const python = join(root, 'python-with-fixtures')
  const environment = {
    HOME: root, DSH_HOST_CLI_HOME: root, CODEX_HOME: join(root, '.codex'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'), XDG_DATA_HOME: join(root, '.local/share'),
  }
  await writeFile(python, '#!/usr/bin/env python3\nimport os, sys\nos.environ.update(' + JSON.stringify(environment) +
    ')\nos.execvp("python3", ["python3"] + sys.argv[1:])\n', { mode: 0o700 })
  return python
}

async function fingerprint(directory: string): Promise<Record<string, string>> {
  const values: Record<string, string> = {}
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name)
    if (item.isDirectory()) Object.assign(values, await fingerprint(path))
    // SQLite owns transient reader-lock bookkeeping in the shared-memory sibling.
    else if (!path.endsWith('-shm')) values[path] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return values
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-cli-read-'))
  await write('.codex/sessions/2026/12/08/rollout-test.jsonl', [
    { type: 'session_meta', payload: { id: codexId, cwd: '/work/repo' } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'user', content: [{ text: 'Fix parser handling' }] } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pytest"}' } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'function_call_output', output: '2 passed' } },
    { type: 'compacted', timestamp: stamp, payload: { message: 'Preserve parser compatibility' } },
  ])
  await write('.claude/projects/work/claude-one.jsonl', [
    { type: 'user', sessionId: 'claude-one', cwd: '/work/repo', timestamp: stamp, message: { content: 'Inspect parser tests' } },
    { type: 'assistant', timestamp: stamp, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pytest' } }] } },
    { type: 'user', timestamp: stamp, message: { content: [{ type: 'tool_result', content: 'Claude tool output' }] } },
  ])
  await mkdir(join(root, '.gemini/antigravity-cli/conversations'), { recursive: true })
  await writeFile(join(root, '.gemini/antigravity-cli/conversations/agy-one.db'), '')
  await write('.gemini/antigravity-cli/brain/agy-one/.system_generated/logs/transcript.jsonl', [
    { type: 'USER_INPUT', content: 'Review compatibility', created_at: stamp },
    { type: 'TOOL_RESULT', content: 'AGY tool output', created_at: stamp },
  ])
  await mkdir(join(root, '.local/share/opencode'), { recursive: true })
  database = new DatabaseSync(join(root, '.local/share/opencode/opencode.db'))
  database.exec('PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_updated INTEGER); CREATE TABLE message (id TEXT, data TEXT); CREATE TABLE part (session_id TEXT, message_id TEXT, data TEXT)')
  database.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('ses_one', 'Check parser', '/work/repo', 1796688000000)
  database.prepare('INSERT INTO message VALUES (?, ?)').run('msg_one', '{"role":"user"}')
  database.prepare('INSERT INTO part VALUES (?, ?, ?)').run('ses_one', 'msg_one', '{"type":"text","text":"OpenCode prompt"}')
  database.prepare('INSERT INTO part VALUES (?, ?, ?)').run('ses_one', 'msg_one', '{"type":"tool","tool":"bash","state":{"input":{"command":"pytest"},"output":"OpenCode tool output"}}')
})

afterEach(async () => {
  database?.close()
  database = undefined
  await rm(root, { recursive: true, force: true })
})

describe('read-only host inspection', () => {
  it('discovers four CLI stores and reads context without changing transcripts, database, or WAL data', async () => {
    const before = await fingerprint(root)
    const messages = await inspect({ operation: 'snapshot' })
    const tools = messages.filter(item => item.kind === 'tool')
    expect(tools.map(item => item.tool).sort()).toEqual(['agy', 'claude', 'codex', 'opencode'])
    for (const item of tools) {
      expect(item.snapshot.warnings).toEqual([])
      expect(item.snapshot.sessions).toHaveLength(1)
      const session = item.snapshot.sessions[0]!
      const [message] = await inspect({ operation: 'detail', ...session })
      expect(message?.kind).toBe('detail')
      if (message?.kind !== 'detail') throw new Error('Expected context')
      expect(message.detail.entries.some(item => item.kind === 'tool-result')).toBe(true)
      expect(message.detail.unavailable).toBeNull()
    }
    expect(await fingerprint(root)).toEqual(before)
  })

  it('keeps independent CLI observations when one store has an unsupported schema', async () => {
    database!.exec('DROP TABLE session')
    const messages = await inspect({ operation: 'snapshot' })
    const opencode = messages.find(item => item.kind === 'tool' && item.tool === 'opencode')
    const codex = messages.find(item => item.kind === 'tool' && item.tool === 'codex')
    expect(opencode?.kind === 'tool' && opencode.snapshot.warnings).toEqual(['unsupported_opencode_schema'])
    expect(opencode?.kind === 'tool' && opencode.snapshot.error).toBeNull()
    expect(codex?.kind === 'tool' && codex.snapshot.sessions.length).toBe(1)
  })

  it('reads five recent user-led turns across large technical records and pages older dialogue', async () => {
    const path = '.codex/sessions/2026/12/08/rollout-test.jsonl'
    const message = (role: string, text: string) => ({ type: 'response_item', payload: {
      type: 'message', role, content: [{ text }],
    } })
    const turns = Array.from({ length: 7 }, (_, index) => [
      message('user', `Human input ${index + 1}`),
      { type: 'response_item', payload: { type: 'function_call_output', output: 'tool evidence '.repeat(3300) } },
      message('assistant', `Model reply ${index + 1}`),
      message('user', '<environment_context>collector metadata</environment_context>'),
    ]).flat()
    await write(path, [{ type: 'session_meta', payload: { id: codexId, cwd: '/work/repo' } }, ...turns])
    const input = { operation: 'detail', source: join(root, path), id: codexId, format: 'codex-jsonl', dialogue: true }
    const [latest] = await inspect(input)
    if (latest?.kind !== 'detail') throw new Error('Expected dialogue')
    expect(latest.detail.entries.filter(item => item.kind === 'user').map(item => item.text))
      .toEqual(['Human input 3', 'Human input 4', 'Human input 5', 'Human input 6', 'Human input 7'])
    expect(latest.detail.entries.at(-1)).toMatchObject({ kind: 'assistant', text: 'Model reply 7' })
    expect(latest.detail.entries.every(item => item.kind === 'user' || item.kind === 'assistant')).toBe(true)
    expect(latest.detail.before).toBeTruthy()
    const [older] = await inspect({ ...input, before: latest.detail.before })
    if (older?.kind !== 'detail') throw new Error('Expected older dialogue')
    expect(older.detail.entries.filter(item => item.kind === 'user').map(item => item.text))
      .toEqual(['Human input 1', 'Human input 2'])
  })

  it('uses saved session names in preference to prompt text or IDs', async () => {
    await write('.codex/session_index.jsonl', [{ id: codexId, thread_name: 'Named Codex work' }])
    await write('.gemini/antigravity-cli/history.jsonl', [{ conversationId: 'agy-one', display: 'Named AGY work', workspace: '/work/repo' }])
    await write('.claude/projects/work/claude-one.jsonl', [
      { type: 'user', sessionId: 'claude-one', cwd: '/work/repo', message: { content: 'First prompt' } },
      { type: 'custom-title', customTitle: 'Named Claude work' },
      { type: 'ai-title', aiTitle: 'Generated alternative' },
    ])
    const snapshot = await inspect({ operation: 'snapshot' })
    for (const [tool, title] of [['codex', 'Named Codex work'], ['agy', 'Named AGY work'], ['claude', 'Named Claude work']]) {
      const found = snapshot.find(item => item.kind === 'tool' && item.tool === tool)
      expect(found?.kind === 'tool' && found.snapshot.sessions[0]).toMatchObject({ title, cwd: '/work/repo' })
    }
  })

  it('reads and pages OpenCode v2 records when the legacy session table is absent', async () => {
    database!.exec(`
      DROP TABLE session;
      CREATE TABLE session_v2 (id TEXT, title TEXT, directory TEXT, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
      INSERT INTO session_v2 VALUES ('ses_v2', 'OpenCode v2', '/work/repo', 1796688000000);
      INSERT INTO session_message VALUES ('prompt', 'ses_v2', 'user', 1, '{"text":"Earlier prompt"}');
      INSERT INTO session_message VALUES ('answer', 'ses_v2', 'assistant', 2, '{}');
    `)
    const part = database!.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)')
    for (let ordinal = 0; ordinal < 99; ordinal++) {
      part.run('answer', 'ses_v2', ordinal, 'text', JSON.stringify({ text: 'Recorded response' }))
    }
    part.run('answer', 'ses_v2', 99, 'tool', '{"name":"bash","state":{"input":{"command":"pytest"},"content":[{"type":"text","text":"v2 tool output"}]}}')
    const before = await fingerprint(root)
    const observation = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'tool' && item.tool === 'opencode')
    if (observation?.kind !== 'tool') throw new Error('Expected OpenCode sessions')
    expect(observation.snapshot.error).toBeNull()
    const session = observation.snapshot.sessions[0]!
    expect(session.format).toBe('opencode-sqlite-v2')
    const [latest] = await inspect({ operation: 'detail', ...session })
    if (latest?.kind !== 'detail') throw new Error('Expected OpenCode detail')
    expect(latest.detail.entries.at(-1)).toMatchObject({ kind: 'tool-result', text: 'v2 tool output' })
    expect(latest.detail.before).toBe('2:0')
    const [earlier] = await inspect({ operation: 'detail', ...session, before: latest.detail.before })
    expect(earlier?.kind === 'detail' && earlier.detail.entries).toMatchObject([{ kind: 'user', text: 'Earlier prompt' }])
    expect(await fingerprint(root)).toEqual(before)
  })

  it('reads inline assistant content from early OpenCode v2 databases', async () => {
    database!.exec(`
      DROP TABLE session;
      CREATE TABLE session_v2 (id TEXT, title TEXT, directory TEXT, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('ses_v2', 'Early OpenCode v2', '/work/repo', 1796688000000);
      INSERT INTO session_message VALUES ('answer', 'ses_v2', 'assistant', 1, '{"content":[{"type":"text","text":"Inline response"}]}');
    `)
    const observation = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'tool' && item.tool === 'opencode')
    if (observation?.kind !== 'tool') throw new Error('Expected OpenCode sessions')
    const [detail] = await inspect({ operation: 'detail', ...observation.snapshot.sessions[0] })
    expect(detail?.kind === 'detail' && detail.detail.entries).toMatchObject([{ kind: 'assistant', text: 'Inline response' }])
  })

  it('discovers an AGY full plaintext transcript without its private database', async () => {
    await rm(join(root, '.gemini/antigravity-cli/conversations/agy-one.db'))
    await rm(join(root, '.gemini/antigravity-cli/brain/agy-one/.system_generated/logs/transcript.jsonl'))
    await write('.gemini/antigravity-cli/brain/agy-one/.system_generated/logs/transcript_full.jsonl', [
      { type: 'USER_INPUT', content: 'Read the full transcript', created_at: stamp },
    ])
    const agy = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'tool' && item.tool === 'agy')
    if (agy?.kind !== 'tool') throw new Error('Expected AGY')
    expect(agy.snapshot.warnings).toEqual([])
    expect(agy.snapshot.sessions[0]).toMatchObject({ id: 'agy-one', title: 'Read the full transcript' })
    const [detail] = await inspect({ operation: 'detail', ...agy.snapshot.sessions[0] })
    expect(detail?.kind === 'detail' && detail.detail.entries).toMatchObject([{ kind: 'user', text: 'Read the full transcript' }])
  })

  it('classifies AGY thinking and tool calls outside the recorded dialogue', async () => {
    await write('.gemini/antigravity-cli/brain/agy-one/.system_generated/logs/transcript.jsonl', [
      { type: 'PLANNER_RESPONSE', thinking: 'Recorded thought', tool_calls: [{ name: 'check' }] },
      { type: 'PLANNER_RESPONSE', content: '**Recorded answer**' },
    ])
    const agy = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'tool' && item.tool === 'agy')
    if (agy?.kind !== 'tool') throw new Error('Expected AGY')
    const [message] = await inspect({ operation: 'detail', ...agy.snapshot.sessions[0] })
    if (message?.kind !== 'detail') throw new Error('Expected AGY context')
    expect(message.detail.entries).toMatchObject([
      { kind: 'context', text: 'Recorded thought' },
      { kind: 'tool-call' },
      { kind: 'assistant', text: '**Recorded answer**' },
    ])
  })

  it('reports AGY private formats explicitly', async () => {
    await rm(join(root, '.gemini/antigravity-cli/brain'), { recursive: true })
    const messages = await inspect({ operation: 'snapshot' })
    const agy = messages.find(item => item.kind === 'tool' && item.tool === 'agy')
    if (agy?.kind !== 'tool') throw new Error('Expected AGY')
    const [detail] = await inspect({ operation: 'detail', ...agy.snapshot.sessions[0] })
    expect(detail?.kind === 'detail' && detail.detail.unavailable).toBe('private_transcript_format')
  })

  it('pages multibyte context within the response bound without losing records', async () => {
    const path = '.codex/sessions/2026/12/08/paged.jsonl'
    await write(path, Array.from({ length: 1000 }, (_, index) => ({
      type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: `${index} ${'记录'.repeat(50)}` }] },
    })))
    const collected: string[] = []
    let before: string | null = null
    do {
      const [message] = await inspect({ operation: 'detail', source: join(root, path), format: 'codex-jsonl', before })
      if (message?.kind !== 'detail') throw new Error('Expected context page')
      expect(Buffer.byteLength(JSON.stringify(message.detail))).toBeLessThanOrEqual(192 * 1024)
      collected.unshift(...message.detail.entries.map(item => item.text.split(' ')[0]!))
      before = message.detail.before
    } while (before)
    expect(collected).toEqual(Array.from({ length: 1000 }, (_, index) => String(index)))
  })

  it('previews oversized JSONL records and retains the native session ID', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const path = `.codex/sessions/2026/12/08/rollout-2026-12-08-${id}.jsonl`
    await write(path, [{
      type: 'session_meta', payload: { id, base_instructions: { text: 'large context '.repeat(24000) + 'context-end' } },
    }])
    const messages = await inspect({ operation: 'snapshot' })
    const codex = messages.find(item => item.kind === 'tool' && item.tool === 'codex')
    if (codex?.kind !== 'tool') throw new Error('Expected Codex sessions')
    const session = codex.snapshot.sessions.find(item => item.id === id)
    expect(session).toBeDefined()
    const [first] = await inspect({ operation: 'detail', ...session })
    if (first?.kind !== 'detail') throw new Error('Expected raw context excerpt')
    expect(first.detail.truncated).toBe(true)
    expect(first.detail.entries[0]?.text).toContain('context-end')
    expect(first.detail.before).not.toBeNull()
    const [earlier] = await inspect({ operation: 'detail', ...session, before: first.detail.before })
    if (earlier?.kind !== 'detail') throw new Error('Expected earlier raw context excerpt')
    expect(earlier.detail.entries.length).toBeGreaterThan(0)
    expect(Number(earlier.detail.before)).toBeLessThan(Number(first.detail.before))
  })

  it.skipIf(process.platform !== 'linux')('finds an already running CLI without a launcher or registration', async () => {
    const process = spawn('/bin/sleep', ['60'], { argv0: 'codex', stdio: 'ignore' })
    const exited = once(process, 'exit')
    try {
      await once(process, 'spawn')
      const observation = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'host')
      expect(observation?.kind === 'host' && observation.host.processes.codex.some(item => item.pid === process.pid)).toBe(true)
      expect(process.exitCode).toBeNull()
    } finally {
      process.kill('SIGTERM')
      await exited
    }
  })

  it.skipIf(process.platform !== 'linux')('links an AGY process holding a plaintext transcript by its conversation directory', async () => {
    const path = `.gemini/antigravity-cli/brain/${codexId}/.system_generated/logs/transcript.jsonl`
    await write(path, [{ type: 'USER_INPUT', content: 'Session held open' }])
    const child = spawn('python3', ['-c', 'import sys,time; f=open(sys.argv[1]); print("ready",flush=True); time.sleep(60)', join(root, path)], {
      argv0: 'agy', stdio: ['ignore', 'pipe', 'ignore'],
    })
    const exited = once(child, 'close')
    try {
      await once(child.stdout, 'data')
      const observed = (await inspect({ operation: 'snapshot' })).find(item => item.kind === 'host')
      const running = observed?.kind === 'host' && observed.host.processes.agy.find(entry => entry.pid === child.pid)
      expect(running).toMatchObject({ sessionIds: [codexId] })
    } finally {
      child.kill('SIGTERM')
      await exited
    }
  })

  it.skipIf(process.platform !== 'linux')('marks native activity only during observed CLI work', async () => {
    const rollout = '.codex/sessions/2026/12/08/rollout-test.jsonl'
    const agyLog = '.gemini/antigravity-cli/brain/agy-one/.system_generated/logs/transcript.jsonl'
    const codex = [{ type: 'session_meta', payload: { id: codexId, cwd: root } }]
    const event = (type: string) => ({ type: 'event_msg', payload: { type } })
    const toolOutput = { type: 'response_item', payload: { type: 'function_call_output', output: 'a'.repeat(410_000) } }
    const afterTool = [toolOutput, event('exec_command_end')]
    await write(rollout, [...codex, event('task_started'), ...afterTool])
    await write(agyLog, [{ type: 'PLANNER_RESPONSE', status: 'RUNNING' }])
    database!.exec(`
      CREATE TABLE session_v2 (id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)
    `)
    const updated = Date.now()
    database!.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)').run('ses_running', 'Running work', root, updated, updated, null)
    const snapshot = async () => {
      const observed = await inspect({ operation: 'snapshot', activityWindowMs: 60_000 })
      return Object.fromEntries(observed.flatMap(message =>
        message.kind === 'tool' ? [[message.tool, message.snapshot.sessions[0]?.activity]] : []))
    }
    expect(await snapshot()).toMatchObject({ codex: 'unknown', agy: 'unknown', opencode: 'unknown' })
    const children = ['codex', 'agy', 'opencode'].map(argv0 => spawn('/bin/sleep', ['60'], {
      argv0, cwd: root, stdio: 'ignore',
    }))
    const exited = children.map(child => once(child, 'close'))
    try {
      await Promise.all(children.map(child => once(child, 'spawn')))
      expect(await snapshot()).toMatchObject({ codex: 'running', agy: 'running', opencode: 'running' })
      await write(rollout, [...codex, event('task_started'), ...afterTool, event('task_complete')])
      await write(agyLog, [{ type: 'PLANNER_RESPONSE', status: 'RUNNING' }, { type: 'PLANNER_RESPONSE', status: 'DONE' }])
      database!.prepare('UPDATE session_v2 SET time_idle = ?').run(updated + 1)
      expect(await snapshot()).toMatchObject({ codex: 'unknown', agy: 'unknown', opencode: 'unknown' })
    } finally {
      for (const child of children) child.kill('SIGTERM')
      await Promise.allSettled(exited)
    }
  })

  it.skipIf(process.platform !== 'linux')('attributes an active Guardian review to its explicitly recorded parent', async () => {
    const reviewId = '22222222-2222-4222-8222-222222222222'
    const unchangedId = '33333333-3333-4333-8333-333333333333'
    const directory = '.codex/sessions/2026/12/08'
    const review = `${directory}/rollout-${reviewId}.jsonl`
    const meta = { type: 'session_meta', payload: {
      id: reviewId, cwd: root, source: { subagent: { other: 'guardian' } },
      thread_source: 'guardian_review', parent_thread_id: codexId,
    } }
    const event = (type: string) => ({ type: 'event_msg', payload: { type } })
    await write(`${directory}/rollout-test.jsonl`, [{ type: 'session_meta', payload: { id: codexId, cwd: root } }, event('task_complete')])
    await write(`${directory}/rollout-${unchangedId}.jsonl`, [{ type: 'session_meta', payload: { id: unchangedId, cwd: root, source: 'cli' } }])
    await write('.codex/session_index.jsonl', [{ id: unchangedId, thread_name: 'Guardian review' }])
    await write(review, [meta, event('task_started')])
    const proc = spawn('/bin/sleep', ['60'], { argv0: 'codex', cwd: root, stdio: 'ignore' })
    const exited = once(proc, 'close')
    try {
      await once(proc, 'spawn')
      const sessions = async () => {
        const observation = (await inspect({ operation: 'snapshot', activityWindowMs: 60_000 }))
          .find(item => item.kind === 'tool' && item.tool === 'codex')
        if (observation?.kind !== 'tool') throw new Error('Expected Codex sessions')
        return Object.fromEntries(observation.snapshot.sessions.map(session => [session.id, session]))
      }
      const active = await sessions()
      expect(active[codexId]?.activity).toBe('reviewing')
      expect(active[reviewId]).toMatchObject({ reviewParentId: codexId, activity: 'running' })
      expect(active[unchangedId]).not.toHaveProperty('reviewParentId')
      await write(review, [meta, event('task_started'), event('task_complete')])
      expect((await sessions())[codexId]?.activity).toBe('unknown')
    } finally {
      proc.kill('SIGTERM')
      await exited
    }
  })

  it('persists a renamed panel title across Host instances without changing the transcript', async () => {
    const config = { directory: join(root, 'connections'), python: await fixturePython(), timeoutMs: 20000, refreshIntervalMs: 15000 }
    const service = new HostCliService(config)
    const base = 'http://local/api/host-cli'
    async function readCodex(host: HostCliService): Promise<CliSnapshot> {
      const scan = await (await host.fetch(new Request(base + '?op=scan'))).json() as HostScan
      return (await host.fetch(new Request(base + `?scan=${scan.scan}&tool=codex`))).json() as Promise<CliSnapshot>
    }
    const transcript = join(root, '.codex/sessions/2026/12/08/rollout-test.jsonl')
    const original = await readFile(transcript)
    try {
      const originalSession = (await readCodex(service)).sessions[0]!
      const endpoint = base + `?op=rename-session&tool=codex&session=${originalSession.key}`
      const rename = (title: string) => service.fetch(new Request(endpoint, { method: 'POST', body: JSON.stringify(title) }))
      expect((await rename('   ')).status).toBe(400)
      expect(await (await rename('  Readable review title  ')).json()).toEqual({ title: 'Readable review title' })
      expect((await readCodex(service)).sessions[0]?.title).toBe('Readable review title')
    } finally { await service.dispose() }
    const restarted = new HostCliService(config)
    try {
      expect((await readCodex(restarted)).sessions[0]?.title).toBe('Readable review title')
      expect(await readFile(transcript)).toEqual(original)
    } finally { await restarted.dispose() }
  })

  it('persists SSH credentials privately and returns only public connection fields', async () => {
    const service = new HostCliService({ directory: join(root, 'connections'), python: 'python3', timeoutMs: 20000, refreshIntervalMs: 15000 })
    try {
      const response = await service.fetch(new Request('http://dsh/api/host-cli', { method: 'POST', body: JSON.stringify({
        label: 'Research host', address: 'example.invalid', username: 'research', port: 2222, auth: { kind: 'password', password: 'test-private-password' },
      }) }))
      const saved = await response.json() as { id: string }
      expect(response.status).toBe(200)
      const publicText = await (await service.fetch(new Request('http://dsh/api/host-cli?op=hosts'))).text()
      expect(publicText).toContain('Research host')
      expect(publicText).not.toContain('test-private-password')
      const { stat } = await import('node:fs/promises')
      expect((await stat(join(root, 'connections', `${saved.id}.json`))).mode & 0o777).toBe(0o600)
    } finally { await service.dispose() }
  })

  it('rejects invalid SSH input before saving a connection', async () => {
    const service = new HostCliService({ directory: join(root, 'connections'), python: 'python3', timeoutMs: 20000, refreshIntervalMs: 15000 })
    try {
      const response = await service.fetch(new Request('http://dsh/api/host-cli', { method: 'POST', body: '{"address":"-oProxyCommand=bad"}' }))
      expect(response.status).toBe(400)
      expect(await readdir(join(root, 'connections'))).toEqual([])
    } finally { await service.dispose() }
  })

  it('rejects new operations after the collector lifetime ends', async () => {
    const directory = join(root, 'connections')
    const service = new HostCliService({ directory, python: 'python3', timeoutMs: 20000, refreshIntervalMs: 15000 })
    await service.dispose()
    await expect(service.fetch(new Request('http://dsh/api/host-cli?op=hosts'))).rejects.toThrow()
    expect(await readdir(directory)).toEqual([])
  })

  it('keeps known context available after a failed refresh and an expired observation', async () => {
    const python = await fixturePython()
    const service = new HostCliService({ directory: join(root, 'connections'), python, timeoutMs: 20000, refreshIntervalMs: 15000 })
    try {
      const read = (query: string): Promise<Response> => service.fetch(new Request(`http://dsh/api/host-cli?${query}`))
      const first = await (await read('op=scan')).json() as HostScan
      const snapshot = await (await read(`scan=${first.scan}&tool=codex`)).json() as CliSnapshot
      const session = snapshot.sessions[0]!
      await write('.codex/sessions/bad.jsonl', [{ type: 'session_meta', payload: 'unsupported header' }])
      const second = await (await read('op=scan')).json() as HostScan
      const failed = await (await read(`scan=${second.scan}&tool=codex`)).json() as CliSnapshot
      expect(failed.error).toContain('AttributeError')
      const details = await read(`scan=expired&tool=codex&session=${session.key}&source=/etc/passwd`)
      expect(details.status).toBe(200)
      expect(await details.text()).toContain('2 passed')
    } finally { await service.dispose() }
  })
})
