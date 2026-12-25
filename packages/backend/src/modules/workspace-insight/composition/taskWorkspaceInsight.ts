// RFC-453 — assembles the workspace-insight surface the tasks route reaches. The structural diff, symbols, code
// intel and narrative read through one set of code-review reads (the task insight snapshot, the selected revision content
// and artifact store, this module's deep indexing); file content and call targets read the same snapshot, call targets
// with the host's index cache (RFC-709). Every dependency is a required parameter (RFC-359 W1-T1), so this file only
// binds. RFC-730: the module consumes participants given for its purpose — task execution's insight snapshot (it replaced
// the code-workspace queries, the worktree locator and the call-graph read model), runtime-management's system runtime
// snapshot and task execution's narrative run (it replaced the bootstrap runtime closure and the system agent run family).
// RFC-731: which narrative generation runs, and how the last one ended, is the task's row in the database.

import type { TaskInsightSnapshotQuery } from '@/modules/task-execution/public/types'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { createLogger } from '@/platform/logging/logger'
import { getCallTargets, type CallGraphIndexCache } from '../application/callGraph/callTargets'
import {
  cancelChangeNarrative,
  readChangeNarrativeStatus,
  triggerChangeNarrative,
  type ChangeNarrativeDeps,
} from '../application/changeNarrative'
import { createRunningNarratives } from '../application/changeNarrativeRuns'
import { getCodeIntel } from '../application/codeIntel/codeIntel'
import { getTaskFileSymbols } from '../application/codeIntel/fileSymbols'
import { getTaskFileContent } from '../application/fileContent'
import type { ChangeNarrativeRecords } from '../application/ports/changeNarrativeRecords'
import type { CodeReviewArtifactStore } from '../application/ports/codeReviewArtifacts'
import type { TaskWorkspaceInsight } from '../application/ports/taskWorkspaceInsight'
import {
  getTaskStructuralDiff,
  type CodeReviewReads,
} from '../application/structuralDiff/taskStructuralDiff'
import { composeStructuralDeepIndexing } from './structuralDeepIndexing'

export function composeTaskWorkspaceInsight(input: {
  /** RFC-730: task execution's insight snapshot — every view's one read of the task. */
  readonly tasks: TaskInsightSnapshotQuery
  readonly content: RepositoryRevisionContentFactory
  readonly artifacts: CodeReviewArtifactStore
  /** RFC-709: the host's call-graph index cache (its deployment profile builds it). */
  readonly callGraphIndex: CallGraphIndexCache
  /** RFC-731: the record of each task's narrative and its last generation. */
  readonly narrativeRecords: ChangeNarrativeRecords
  /**
   * RFC-713: `work` — the application's work admission every narrative generation runs as abortable work of. RFC-730:
   * `runtimes` — runtime-management's system runtime snapshot; `runner` — task execution's narrative run.
   */
  readonly narrative: Pick<ChangeNarrativeDeps, 'runtimes' | 'runner' | 'work'>
}): TaskWorkspaceInsight {
  const reads: CodeReviewReads = {
    tasks: input.tasks,
    content: input.content,
    artifacts: input.artifacts,
    deep: composeStructuralDeepIndexing(),
  }
  // RFC-547 / RFC-731: one table of abort controllers per composed module (the daemon composes it once).
  const running = createRunningNarratives()
  const log = createLogger('change-narrative')
  const insight: TaskWorkspaceInsight = {
    structuralDiff: (taskId, scope, nodeRunId, options) =>
      getTaskStructuralDiff(reads, taskId, scope, nodeRunId, options),
    changeNarrativeStatus: (taskId) =>
      readChangeNarrativeStatus(input.narrativeRecords, input.artifacts, taskId),
    triggerChangeNarrative: (taskId, runtime) =>
      triggerChangeNarrative(
        {
          workspace: reads,
          records: input.narrativeRecords,
          running,
          runtimes: input.narrative.runtimes,
          runner: input.narrative.runner,
          work: input.narrative.work,
          runtimeName: runtime.runtimeName,
          defaultRuntime: runtime.defaultRuntime,
          now: Date.now,
          pause: (ms) => Bun.sleep(ms),
          log,
        },
        taskId,
      ),
    cancelChangeNarrative: (taskId) =>
      cancelChangeNarrative({ records: input.narrativeRecords, running, now: Date.now }, taskId),
    fileContent: (taskId, query) =>
      getTaskFileContent(input.tasks, taskId, query, { content: input.content }),
    fileSymbols: (taskId, query) => getTaskFileSymbols(reads, taskId, query),
    codeIntel: (taskId, query) => getCodeIntel(reads, taskId, query),
    callTargets: (taskId, methodRef) =>
      getCallTargets(input.callGraphIndex, input.tasks, taskId, methodRef, input.content),
  }
  return Object.freeze(insight)
}
