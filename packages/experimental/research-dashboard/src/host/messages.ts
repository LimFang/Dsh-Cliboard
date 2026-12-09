/** Validate every JSON frame received from a local or SSH collector. */

import { z } from 'zod'
import { CLI_TOOLS, type CliSessionId, type CliSessionKey } from '../host-models.ts'

const text = z.string().max(196608)
const session = z.object({
  key: z.string().regex(/^[0-9a-f]{64}$/).transform(value => value as CliSessionKey),
  id: z.string().max(256).transform(value => value as CliSessionId),
  title: z.string().max(240), cwd: text.nullable(), updatedAt: z.string(), source: text,
  format: z.enum(['codex-jsonl', 'claude-jsonl', 'agy-jsonl', 'agy-private-db', 'opencode-sqlite', 'opencode-sqlite-v2', 'opencode-json']),
  activity: z.enum(['unknown', 'running', 'reviewing']),
  reviewParentId: z.string().max(256).transform(value => value as CliSessionId).nullable().optional(),
})
const process = z.object({
  pid: z.number().int().positive(), parentPid: z.number().int().nonnegative(), started: text,
  command: text, cwd: text.nullable(), sessionIds: z.array(text).max(256),
  children: z.array(z.object({ pid: z.number().int().positive(), command: text })).max(20),
})
const host = z.object({
  kind: z.literal('host'), host: z.object({
    version: z.literal(1), hostname: text, username: text, platform: text, scope: z.enum(['account', 'container']), observedAt: z.string(),
    processes: z.object({
      codex: z.array(process).max(100), opencode: z.array(process).max(100),
      agy: z.array(process).max(100), claude: z.array(process).max(100),
    }),
    warnings: z.array(text).max(100),
  }),
})
const tool = z.object({
  kind: z.literal('tool'), tool: z.enum(CLI_TOOLS), snapshot: z.object({
    tool: z.enum(CLI_TOOLS), observedAt: z.string(), sessions: z.array(session).max(30),
    warnings: z.array(text).max(100), truncated: z.boolean(),
    error: text.nullable(),
  }),
})
const detail = z.object({
  kind: z.literal('detail'), detail: z.object({
    entries: z.array(z.object({ kind: z.enum(['user', 'assistant', 'tool-call', 'tool-result', 'context', 'event']), text, time: z.string().nullable() })).max(10000),
    source: text, truncated: z.boolean(), before: z.string().nullable(), unavailable: z.string().nullable(),
  }),
})

/** Validation for every collector frame admitted by the Host. */
export const collectorMessage = z.discriminatedUnion('kind', [host, tool, detail, z.object({ kind: z.literal('error'), error: text })])
/** Validated process, CLI, context, or failure frame. */
export type CollectorMessage = z.infer<typeof collectorMessage>
