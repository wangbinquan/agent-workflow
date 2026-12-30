import { DEFAULT_MEMORY_INJECTION_BUDGET } from '@agent-workflow/shared'
import { createRepositoryIdentityQueries } from '@/modules/source-control/infrastructure/repositoryIdentityQueries'
import { createNodeRunQueries } from '@/modules/task-execution/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { DrizzleMemoryInjectionReadStore } from '../../src/modules/memory/infrastructure/memoryInjectionReadStore'
import type { MemoryInjectionQueries } from '@/modules/memory/application/memoryOperationContracts'
import {
  composeMemoryInjectionQueriesFor,
  type MemoryInjectionBudgetSource,
} from '@/modules/memory/composition'
import { memoryBlockLimit } from '@/modules/memory/domain/injectionRendering'
import { taskKnowledgeQueriesFor } from './taskKnowledge'

/** The budget of an installation that has not set one. */
export const defaultMemoryInjectionBudget: MemoryInjectionBudgetSource = () =>
  DEFAULT_MEMORY_INJECTION_BUDGET

/** What such an installation allows one run on Linux or macOS; a case about the budget or the limit states its own. */
export const DEFAULT_INJECTION_LIMITS = Object.freeze({
  budget: defaultMemoryInjectionBudget,
  blockLimit: memoryBlockLimit('linux'),
})

/**
 * The injection read store as bootstrap builds it (RFC-485 / RFC-565): Task Execution's node-run and knowledge reads and
 * Source Control's repository identity read, each on the same handle. Works for either provider.
 */
export function memoryInjectionReadStoreFor(db: PersistenceDb): DrizzleMemoryInjectionReadStore {
  return new DrizzleMemoryInjectionReadStore(
    db,
    createNodeRunQueries(db),
    taskKnowledgeQueriesFor(db),
    createRepositoryIdentityQueries(db),
  )
}

export function sqliteMemoryInjectionStore(db: PersistenceDb): DrizzleMemoryInjectionReadStore {
  return memoryInjectionReadStoreFor(db)
}

/** The injection queries as bootstrap builds them; `budget` stands for the daemon's configuration read. */
export function sqliteMemoryInjectionQueries(
  db: PersistenceDb,
  budget: MemoryInjectionBudgetSource = defaultMemoryInjectionBudget,
): MemoryInjectionQueries {
  return composeMemoryInjectionQueriesFor(
    db,
    createNodeRunQueries(db),
    taskKnowledgeQueriesFor(db),
    createRepositoryIdentityQueries(db),
    budget,
  )
}
