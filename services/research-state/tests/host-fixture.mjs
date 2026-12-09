/** Small native session stores used by the assembled Web and SSH checks. */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function cliEnvironment(root) {
  return {
    DSH_HOST_CLI_HOME: root,
    CODEX_HOME: join(root, '.codex'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'),
    XDG_DATA_HOME: join(root, '.local/share'),
  }
}

export async function writeCliFixtures(root, { guardian = false } = {}) {
  const stamp = '2026-12-08T00:00:00Z'
  const write = async (path, records) => {
    await mkdir(join(root, path, '..'), { recursive: true, mode: 0o755 })
    await writeFile(join(root, path), records.map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o644 })
  }
  await write('.codex/sessions/2026/12/08/rollout-smoke.jsonl', [
    { type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111', cwd: '/work/repo' } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'user', content: [{ text: 'Codex read-only smoke' }] } },
    ...Array.from({ length: 6 }, (_, index) => ({
      type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'user', content: [{ text: `Recent human input ${index + 1}` }] },
    })),
    { type: 'response_item', timestamp: stamp, payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pytest"}' } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'function_call_output', output: 'Codex fixture tool output' } },
    { type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'assistant', content: [{
      text: 'The **parser** passed.\n\n| Check | Result |\n| --- | --- |\n| Parser | Passed |\n\n```json\n{"passed":2}\n```',
    }] } },
    { type: 'compacted', timestamp: stamp, payload: { message: 'Keep the parser compatible' } },
  ])
  if (guardian) {
    const guardianId = '22222222-2222-4222-8222-222222222222'
    await write('.codex/session_index.jsonl', [{ id: guardianId, thread_name: 'Guardian review' }])
    await write(`.codex/sessions/2026/12/08/rollout-${guardianId}.jsonl`, [
      { type: 'session_meta', payload: { id: guardianId, cwd: '/work/repo', thread_source: 'guardian_review',
        parent_thread_id: '11111111-1111-4111-8111-111111111111' } },
      { type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'assistant', content: [{ text: 'Approval fixture review' }] } },
    ])
  }
  await write('.claude/projects/repo/claude-fixture.jsonl', [
    { type: 'user', sessionId: 'claude-fixture', cwd: '/work/repo', timestamp: stamp, message: { content: 'Claude Code read-only smoke' } },
    { type: 'assistant', timestamp: stamp, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pytest' } }] } },
    { type: 'user', timestamp: stamp, message: { content: [{ type: 'tool_result', content: 'Claude Code fixture tool output' }] } },
  ])
  await mkdir(join(root, '.gemini/antigravity-cli/conversations'), { recursive: true })
  await writeFile(join(root, '.gemini/antigravity-cli/conversations/agy-fixture.db'), '')
  await write('.gemini/antigravity-cli/brain/agy-fixture/.system_generated/logs/transcript.jsonl', [
    { type: 'USER_INPUT', content: 'AGY read-only smoke', created_at: stamp },
    { type: 'TOOL_RESULT', content: 'AGY fixture tool output', created_at: stamp },
  ])
  await mkdir(join(root, '.local/share/opencode'), { recursive: true })
  const database = new DatabaseSync(join(root, '.local/share/opencode/opencode.db'))
  try {
    database.exec('CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_updated INTEGER); CREATE TABLE message (id TEXT, data TEXT); CREATE TABLE part (session_id TEXT, message_id TEXT, data TEXT)')
    database.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('ses_fixture', 'OpenCode read-only smoke', '/work/repo', 1796688000000)
    database.prepare('INSERT INTO message VALUES (?, ?)').run('msg_fixture', '{"role":"user"}')
    database.prepare('INSERT INTO part VALUES (?, ?, ?)').run('ses_fixture', 'msg_fixture', '{"type":"text","text":"OpenCode fixture prompt"}')
    database.prepare('INSERT INTO part VALUES (?, ?, ?)').run('ses_fixture', 'msg_fixture', '{"type":"tool","tool":"bash","state":{"input":{"command":"pytest"},"output":"OpenCode fixture tool output"}}')
  } finally { database.close() }
}
