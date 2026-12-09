/** Versioned, read-only host inspection responses shared with the browser. */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Supported version-one CLI adapters. */
export const CLI_TOOLS = ['codex', 'opencode', 'agy', 'claude'] as const
/** Maximum UTF-16 length of a locally edited session title. */
export const CLI_SESSION_TITLE_LIMIT = 108
/** Native CLI identifier. */
export type CliTool = typeof CLI_TOOLS[number]
/** Saved host connection identity. */
export type HostId = Branded<'host-cli-host'>
/** One retained process and session observation. */
export type ScanId = Branded<'host-cli-scan'>
/** Session identifier assigned by the observed CLI. */
export type CliSessionId = Branded<'host-cli-session'>
/** Source-specific identity for a session or subagent log. */
export type CliSessionKey = Branded<'host-cli-session-key'>

/** Public connection metadata returned to the owner browser. */
export interface HostConnection {
  id: HostId
  label: string
  kind: 'local' | 'ssh'
  address?: string
  username?: string
  port?: number
}

/** Credentials travel to the authenticated Host and never appear in read responses. */
export interface SshHostInput {
  label: string
  address: string
  port: number
  username: string
  auth: { kind: 'password'; password: string } | { kind: 'key'; privateKey: string; passphrase: string }
}

/** Observed account process with identity and currently visible children. */
export interface CliProcess {
  pid: number
  parentPid: number
  started: string
  command: string
  cwd: string | null
  sessionIds: string[]
  children: { pid: number; command: string }[]
}

/** Session metadata read without loading the complete transcript. */
export interface CliSession {
  key: CliSessionKey
  id: CliSessionId
  title: string
  cwd: string | null
  updatedAt: string
  source: string
  format: string
  /** Running requires a native activity marker and observed CLI liveness. */
  activity: 'unknown' | 'running' | 'reviewing'
  /** Present for an internal Guardian review, including records with no saved parent ID. */
  reviewParentId?: CliSessionId | null | undefined
}

/** Process visibility and account identity for one observation. */
export interface HostInfo {
  version: 1
  hostname: string
  username: string
  platform: string
  scope: 'account' | 'container'
  observedAt: string
  processes: Record<CliTool, CliProcess[]>
  warnings: string[]
}

/** Independent CLI outcome with bounded session metadata. */
export interface CliSnapshot {
  tool: CliTool
  observedAt: string
  sessions: CliSession[]
  warnings: string[]
  truncated: boolean
  error: string | null
}

/** One recorded dialogue, tool, or context excerpt. */
export interface CliEntry {
  kind: 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'context' | 'event'
  text: string
  time: string | null
}

/** A bounded page of recorded context. `before` is an opaque continuation cursor. */
export interface CliDetail {
  entries: CliEntry[]
  source: string
  truncated: boolean
  before: string | null
  unavailable: string | null
}

/** Observation identity and process table returned before CLI readers settle. */
export interface HostScan {
  scan: ScanId
  host: HostInfo
}
