/** Read responses from the independently versioned research state API. */

type Status = 'running' | 'completed' | 'failed'

export interface Head {
  status: Status
  heartbeatAt: string
  agent?: string
  failure?: string
}

interface Task {
  id: string
  project: string
  title: string
  updatedAt: string
  dimensions: Record<string, string>
}

export interface TaskList {
  tasks: (Task & { latest: Head | null })[]
  more: boolean
}

export type ArtifactName = 'config' | 'log' | 'result' | 'patch'

export interface ArtifactRef {
  store: string
  path: string
}

type ExecutionField = 'repo' | 'commit' | 'snapshot' | 'imageDigest' | 'agent' | 'host' | 'parentAttemptId'

export interface Attempt {
  id: string
  status: Status
  startedAt: string
  updatedAt: string
  heartbeatAt: string
  finishedAt?: string
  execution: Partial<Record<ExecutionField, string>>
  artifacts: Partial<Record<ArtifactName, ArtifactRef>>
  progress?: string
  failure?: { summary: string; stage: string | null; exitCode: number | null }
  results?: Record<string, number | boolean | string>
}

export interface TaskDetail extends Task {
  attempts: Attempt[]
  more: boolean
}

export interface Preview {
  text: string
  truncated: boolean
}
