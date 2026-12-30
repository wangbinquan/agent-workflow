import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
  taskMembershipSubquery,
} from '@/modules/collaboration/composition'
import {
  bindTaskGateQueries,
  createNodeOutputQueries,
  createNodeRunQueries,
  createTaskKnowledgeQueries,
} from '@/modules/task-execution/composition'
import {
  composeRepositoryScopeAuthorization,
  createRepositoryIdentityQueries,
  repositoryExistsExpression,
} from '@/modules/source-control/composition'
import type {
  ComposeMemoryOperationsOptions,
  MemoryCatalogBinding,
  MemoryInjectionBudgetSource,
} from '@/modules/memory/composition'
import {
  composeTaskMemorySnapshotPort,
  composeMemoryInjectionQueriesFor,
  composeMemoryOperationsFor,
} from '@/modules/memory/composition'
import { composeResourceScopeAccessParticipant } from '@/modules/resource-catalog/composition/resourceScopeAuthorization'

export function composeDaemonMemoryModules(
  input: Omit<
    ComposeMemoryOperationsOptions,
    | 'injectionQueries'
    | 'catalogBinding'
    | 'clarifyAnswers'
    | 'reviewFeedbackSources'
    | 'taskNodeRuns'
    | 'taskNodeOutputs'
    | 'taskKnowledge'
  > & {
    readonly contexts: MemoryCatalogBinding['contexts']
    /** RFC-659: identity-access's account reads (the provider core's factory reference). */
    readonly accounts: MemoryCatalogBinding['accounts']
    /** How much memory an agent run gets; the daemon's re-reads the configuration at the start of every run. */
    readonly injectionBudget: MemoryInjectionBudgetSource
  },
) {
  // RFC-485: task-execution's node-run and node-output reads memory uses, built on the root db (memory reads them outside
  // transactions only); collaboration's clarify answer queries take just the node-run and task-gate query factories.
  const taskNodeRuns = createNodeRunQueries(input.db)
  const taskNodeOutputs = createNodeOutputQueries(input.db)
  // RFC-565: Task Execution's knowledge read (its distillation scope composes Source Control's repository existence
  // fragment into the one task row read) and Source Control's repository identity read, built on the same root db.
  const taskKnowledge = createTaskKnowledgeQueries(input.db, repositoryExistsExpression)
  const memoryInjectionQueries = composeMemoryInjectionQueriesFor(
    input.db,
    taskNodeRuns,
    taskKnowledge,
    createRepositoryIdentityQueries(input.db),
    input.injectionBudget,
  )
  const memoryOperations = composeMemoryOperationsFor({
    ...input,
    injectionQueries: memoryInjectionQueries,
    clarifyAnswers: createClarifyAnswerQueries(input.db, {
      createNodeRunQueries,
      // RFC-676: bound with Collaboration's member task ids subquery, as bootstrap's cross-context closure does.
      createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),
    }),
    // RFC-657: collaboration's review and feedback source reads, on the same root db.
    reviewFeedbackSources: createReviewFeedbackSourceQueries(input.db),
    taskNodeRuns,
    taskNodeOutputs,
    taskKnowledge,
    catalogBinding: {
      contexts: input.contexts,
      accounts: input.accounts,
      authorization: composeResourceScopeAccessParticipant(),
      repositoryScopes: composeRepositoryScopeAuthorization(),
    },
  })
  const memoryCatalog = memoryOperations.catalog
  return Object.freeze({
    memoryOperations,
    memoryInjectionQueries,
    memoryCatalog,
    memorySnapshots: composeTaskMemorySnapshotPort(),
  })
}
export type DaemonMemoryModules = ReturnType<typeof composeDaemonMemoryModules>
