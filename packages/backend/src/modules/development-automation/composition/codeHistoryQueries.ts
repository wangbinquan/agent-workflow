// RFC-359 W12 — one composition for all code-history read surfaces. Both
// database clients supply the same readers and application projections.

import type { CodeHistoryQueryReader } from '../application/ports/code-history/historyQueryIndex'
import type { CapabilityAgentExistence } from '../application/ports/code-history/existingResources'
import type { CodeHistoryCodeHostPorts } from '../application/ports/code-history/repoEndpointRead'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createCodeMatrixQuery,
  createCodeDeliveryChainQuery,
  createCodeRoundAttemptsQuery,
  createCodeWorkItemProjectionQuery,
  type CodeDeliveryChainQuery,
} from '@/modules/development-automation/application/code-history/codeMatrixQuery'
import { createCodeMetricsQuery } from '@/modules/development-automation/application/code-history/codeMetricsQuery'
import { createCapabilityMatrixRead } from '@/modules/development-automation/infrastructure/code-history/capabilityMatrixRead'
import type {
  CodeMetricsQuery,
  CodeMatrixQuery,
  CodeRoundAttemptsQuery,
  CodeWorkItemProjectionQuery,
} from '../application/ports/code-history/codeQueries'

export interface CodeHistoryQueries {
  readonly matrix: CodeMatrixQuery
  readonly workItems: CodeWorkItemProjectionQuery
  readonly attempts: CodeRoundAttemptsQuery
  readonly deliveries: CodeDeliveryChainQuery
  readonly metrics: CodeMetricsQuery
}

export function composeCodeHistoryQueries(
  db: PersistenceDb,
  agents: CapabilityAgentExistence,
  /** RFC-523: the caller states the reader (the daemon binds the installation's package reader). */
  history: CodeHistoryQueryReader,
  /** RFC-655: the code-host facts other contexts own, composed by bootstrap (`composeCodeHistoryCodeHostPorts`). */
  codeHost: CodeHistoryCodeHostPorts,
): CodeHistoryQueries {
  return Object.freeze({
    matrix: createCodeMatrixQuery(createCapabilityMatrixRead(db, agents, codeHost)),
    workItems: createCodeWorkItemProjectionQuery(history.workItems),
    attempts: createCodeRoundAttemptsQuery(history.attempts),
    deliveries: createCodeDeliveryChainQuery(history.deliveries),
    metrics: createCodeMetricsQuery(history.metrics),
  })
}

export type { CodeHistoryCodeHostPorts } from '../application/ports/code-history/repoEndpointRead'
export type { CodeHistoryQueryReader } from '../application/ports/code-history/historyQueryIndex'
export {
  createCodeHistoryIndexCommands,
  rebuildCodeHistoryIndex,
} from '../infrastructure/code-history/queryIndexBuilder'
export { createCodeHistoryQueryReader } from '../infrastructure/code-history/queryIndexRead'
