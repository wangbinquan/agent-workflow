// RFC-453 — assembles the workspace-insight surface the tasks route reaches. The structural diff, symbols, code
// intel and narrative read through one set of code-review reads (the task workspace, the selected revision content
// and artifact store, this module's deep indexing); file content reads the task worktrees and call targets the
// call-graph read model and the host's index cache (RFC-709). Every dependency is a required parameter (RFC-359 W1-T1),
// so this file only binds.

import type {
  TaskCallGraphWorkspaceReadModel,
  TaskCodeWorkspaceQueries,
} from '@/modules/task-execution/public/types'
import type { TaskWorktreeLocator } from '@/modules/task-execution/public/queries'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { getCallTargets, type CallGraphIndexCache } from '../application/callGraph/callTargets'
import {
  createChangeNarrativeState,
  getChangeNarrativeStatus,
  triggerChangeNarrative,
  type ChangeNarrativeDeps,
} from '../application/changeNarrative'
import { getCodeIntel } from '../application/codeIntel/codeIntel'
import { getTaskFileSymbols } from '../application/codeIntel/fileSymbols'
import { getTaskFileContent } from '../application/fileContent'
import type { CodeReviewArtifactStore } from '../application/ports/codeReviewArtifacts'
import type { TaskWorkspaceInsight } from '../application/ports/taskWorkspaceInsight'
import {
  getTaskStructuralDiff,
  type CodeReviewReads,
} from '../application/structuralDiff/taskStructuralDiff'
import { composeStructuralDeepIndexing } from './structuralDeepIndexing'

export function composeTaskWorkspaceInsight(input: {
  readonly workspace: TaskCodeWorkspaceQueries
  readonly content: RepositoryRevisionContentFactory
  readonly artifacts: CodeReviewArtifactStore
  readonly worktrees: TaskWorktreeLocator
  readonly callGraphWorkspace: TaskCallGraphWorkspaceReadModel
  /** RFC-709: the host's call-graph index cache (its deployment profile builds it). */
  readonly callGraphIndex: CallGraphIndexCache
  /** RFC-713: `work` — the application's work admission every narrative generation runs as abortable work of. */
  readonly narrative: Pick<ChangeNarrativeDeps, 'resolveRuntime' | 'systemAgents' | 'work'>
}): TaskWorkspaceInsight {
  const reads: CodeReviewReads = {
    workspace: input.workspace,
    content: input.content,
    artifacts: input.artifacts,
    deep: composeStructuralDeepIndexing(),
  }
  // RFC-547: one generation state per composed module (the daemon composes it once).
  const narrativeState = createChangeNarrativeState()
  const insight: TaskWorkspaceInsight = {
    structuralDiff: (taskId, scope, nodeRunId, options) =>
      getTaskStructuralDiff(reads, taskId, scope, nodeRunId, options),
    changeNarrativeStatus: (taskId) =>
      getChangeNarrativeStatus(narrativeState, taskId, input.artifacts),
    triggerChangeNarrative: (task, runtime) =>
      triggerChangeNarrative(
        {
          state: narrativeState,
          workspace: reads,
          resolveRuntime: input.narrative.resolveRuntime,
          systemAgents: input.narrative.systemAgents,
          work: input.narrative.work,
          runtimeName: runtime.runtimeName,
          defaultRuntime: runtime.defaultRuntime,
        },
        task,
      ),
    fileContent: (taskId, query) =>
      getTaskFileContent(input.worktrees, taskId, query, { content: input.content }),
    fileSymbols: (taskId, query) => getTaskFileSymbols(reads, taskId, query),
    codeIntel: (taskId, query) => getCodeIntel(reads, taskId, query),
    callTargets: (taskId, methodRef) =>
      getCallTargets(
        input.callGraphIndex,
        input.callGraphWorkspace,
        taskId,
        methodRef,
        input.content,
      ),
  }
  return Object.freeze(insight)
}
