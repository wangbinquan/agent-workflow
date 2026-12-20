import type { WorkflowDefinition } from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { CollaborationRuntimeMechanics } from './collaborationRuntimeMechanics'
import type { NodeRunLedger, NodeRunIdentityFactory, Logger } from './executionKernel'
import type { NodeExecutionPersistence } from './nodeExecutionPersistence'
import type { RunSelectionReader } from './runSelection'
import type { NodeStatusEvents } from './nodeExecutionSupport'
import type { TaskClarifyDirectiveReads } from './taskClarifyDirectivePersistence'
import type { recordSkippedRun } from '../nodeBranchActivation'
import type { NodeStepRequest, NodeStepOutcome } from '../../domain/nodeExecution'

/** The three gates derive collaboration's exact offered contracts here, once. */
type HumanGateCollaboration = Pick<
  CollaborationRuntimeMechanics,
  'dispatchReviewNode' | 'inspectCrossClarify'
>
type BoundGate<T extends (...args: never[]) => unknown> = (
  input: Omit<Parameters<T>[0], 'executionContext'>,
) => ReturnType<T>
export interface ReviewNodeExecutionPorts {
  readonly taskId: string
  readonly appHome: string
  readonly definition: WorkflowDefinition
  /** RFC-728: the scope's root (the task root, or a wrapper body's iso container). */
  readonly scopeRoot: WorkspaceRef
  readonly repoMounts: readonly string[]
  portFallbackMount(mounts: readonly string[]): string
  dispatchReviewNode: BoundGate<HumanGateCollaboration['dispatchReviewNode']>
}
export interface ClarifyNodeExecutionPorts {
  readonly taskId: string
  readonly log: Logger
  readonly rows: Pick<NodeExecutionPersistence, 'list'>
  readonly selection: Pick<RunSelectionReader, 'current'>
  recordSkippedRun(input: Parameters<typeof recordSkippedRun>[1]): Promise<string>
}
export interface CrossClarifyNodeExecutionPorts {
  readonly taskId: string
  readonly definition: WorkflowDefinition
  readonly rows: Pick<NodeExecutionPersistence, 'list'>
  readonly ledger: Pick<NodeRunLedger, 'mintNodeRun' | 'setNodeRunStatus'> & NodeRunIdentityFactory
  readonly status: NodeStatusEvents
  /** RFC-482: the questioner's clarify directive, read from Task Execution's own table. */
  readonly clarifyDirectives: TaskClarifyDirectiveReads
  inspectCrossClarify: BoundGate<HumanGateCollaboration['inspectCrossClarify']>
  settleIdleClarify(request: NodeStepRequest<'clarify-cross-agent'>): Promise<NodeStepOutcome>
}
