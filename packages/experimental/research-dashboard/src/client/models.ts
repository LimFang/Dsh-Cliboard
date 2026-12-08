/** Read responses from the independently versioned research state API. */

type Status = 'running' | 'completed' | 'failed'

/** Latest attempt status used in the task list. */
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

/** One page of task summaries. */
export interface TaskList {
  tasks: (Task & { latest: Head | null })[]
  more: boolean
}

/** Previewable artifact names in the research API. */
export type ArtifactName = 'config' | 'log' | 'result' | 'patch'

/** External store and path reference for an artifact. */
export interface ArtifactRef {
  store: string
  path: string
}

type ExecutionField = 'repo' | 'commit' | 'snapshot' | 'imageDigest' | 'agent' | 'host' | 'parentAttemptId'

/** Recorded execution attempt and external artifact references. */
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

/** Task metadata and one page of attempt history. */
export interface TaskDetail extends Task {
  attempts: Attempt[]
  more: boolean
}

/** Bounded text preview returned by the artifact store. */
export interface Preview {
  text: string
  truncated: boolean
}
