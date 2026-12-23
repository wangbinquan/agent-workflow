// RFC-359 W12 — one composition for all code-history read surfaces. Both
// database clients supply the same readers and application projections.

import type { CodeHistoryQueryReader } from '../application/ports/code-history/historyQueryIndex'
import type { CapabilityAgentExistence } from '../application/ports/code-history/existingResources'
import type { CodeCapabilityCodeHostPorts } from '../application/ports/code-history/repoEndpointRead'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createCodeMatrixQuery,
  createCodeDeliveryChainQuery,
  createCodeRoundAttemptsQuery,
  createCodeWorkItemProjectionQuery,
  type CodeDeliveryChainQuery,
} from '@/modules/development-automation/application/code-history/codeMatrixQuery'
import { createCodeMetricsQuery } from '@/modules/development-automation/application/code-history/codeMetricsQuery'
import {
  createTemplateUpstreamOperations,
  type TemplateUpstreamOperations,
} from '@/modules/development-automation/application/capability-templates/templateUpstreamStatus'
import { createCapabilityMatrixRead } from '@/modules/development-automation/infrastructure/code-history/capabilityMatrixRead'
import { createCodeMetricsRead } from '@/modules/development-automation/infrastructure/code-history/codeMetricsRead'
import { createDeliveryChainRead } from '@/modules/development-automation/infrastructure/code-history/deliveryChainRead'
import { createRoundAttemptsRead } from '@/modules/development-automation/infrastructure/code-history/roundAttemptsRead'
import { createTemplateUpstreamPersistence } from '@/modules/development-automation/infrastructure/capability-templates/templateUpstreamPersistence'
import { createWorkItemProjectionRead } from '@/modules/development-automation/infrastructure/code-history/workItemProjectionRead'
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
  readonly templateUpstream: TemplateUpstreamOperations
}

export function composeCodeHistoryQueries(
  db: PersistenceDb,
  agents: CapabilityAgentExistence,
  /** RFC-523: the caller states the reader (the daemon binds the installation's package reader). */
  history: CodeHistoryQueryReader,
  /** RFC-655: the code-host facts other contexts own, composed by bootstrap (`composeCodeCapabilityCodeHostPorts`). */
  codeHost: CodeCapabilityCodeHostPorts,
): CodeHistoryQueries {
  return Object.freeze({
    matrix: createCodeMatrixQuery(createCapabilityMatrixRead(db, agents, codeHost)),
    workItems: createCodeWorkItemProjectionQuery(createWorkItemProjectionRead(history)),
    attempts: createCodeRoundAttemptsQuery(createRoundAttemptsRead(history)),
    deliveries: createCodeDeliveryChainQuery(createDeliveryChainRead(history)),
    metrics: createCodeMetricsQuery(createCodeMetricsRead(history)),
    templateUpstream: createTemplateUpstreamOperations(createTemplateUpstreamPersistence(db)),
  })
}

export {
  createCodeHistoryPackageReader,
  type CodeHistoryInstallation,
} from '../infrastructure/code-history/packageReader'
export type { CodeHistoryReader } from '../application/ports/code-history/historyReader'
export type { CodeCapabilityCodeHostPorts } from '../application/ports/code-history/repoEndpointRead'
export type {
  CodeHistoryQueryReader,
  CodeHistoryIndexBuildReceipt,
} from '../application/ports/code-history/historyQueryIndex'
export { createCodeHistoryIndexCommands } from '../infrastructure/code-history/queryIndexBuilder'
export { createCodeHistoryQueryReader } from '../infrastructure/code-history/queryIndexRead'

export type { CodeHistorySource } from '../domain/code-history/codeHistoryPackage'
