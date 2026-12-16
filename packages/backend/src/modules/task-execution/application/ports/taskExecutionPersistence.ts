import type { RunSelectionReader } from './runSelection'
import type { TaskExecutionReadModels } from '../../public/types'
import type { TaskExecutionIntentPersistence } from './taskExecutionIntentPersistence'
import type { RoomWakePersistence } from './roomWake'
import type { TaskOwnershipPersistence } from './taskOwnershipPersistence'
import type { TaskExecutionEffectPersistence } from './taskExecutionEffectStore'
import type { TerminalMaintenanceStore } from './terminalMaintenanceStore'
import type { GateContinuationEffectPersistence } from '../drive/gateContinuationEffectStep'
import type { TaskExecutionIntentTerminalPersistence } from '../terminalizeExecutionIntent'
import type { TaskExecutionRecoveryPersistence } from '../recoverTaskExecutions'
import type { HumanGateDecisionPersistence } from '../acceptHumanGateDecision'
import type { HumanGateTaskLifecycle } from './humanGateTaskLifecycle'
import type { TaskEngineApplicationPersistence } from './taskEngineApplicationPersistence'
import type { GateContinuationPreDrivePersistence } from './gateContinuationPreDrivePersistence'
import type { SchedulerCompletionPersistence } from './schedulerCompletionPersistence'
import type { ChildTaskBudgetQueries } from './childTaskBudgetQueries'
import type { NodeRunLifecyclePersistence } from './nodeRunLifecyclePersistence'
import type { WrapperRunPersistence } from './wrapperRunPersistence'
import type { TaskRuntimeLifecyclePersistence } from './taskRuntimeLifecyclePersistence'
import type { NodeExecutionPersistence } from './nodeExecutionPersistence'
import type { NodeActivationSnapshotReader } from './nodeActivationSnapshotReader'
import type { MergeStateLifecyclePersistence } from './mergeStateLifecyclePersistence'
import type { TaskArtifactPathQueries } from './taskArtifactPathQueries'
import type { TaskRecoveryOperations } from './taskRecoveryOperations'
// RFC-465: the runtime drivers' capture write port is runtime-management's; task-execution implements it.
import type { RuntimeSessionCapturePersistence } from '@/modules/runtime-management/public/participants'
import type { TaskExecutionShutdownOperations } from './taskExecutionShutdownOperations'
import type { TaskClarifyDirectiveReads } from './taskClarifyDirectivePersistence'
import type { TerminalWorkspacePrunePolicy } from '../../domain/terminalWorkspacePrune'

/** Bootstrap-selected task-execution persistence. Every member is a named
 * Promise port; provider clients remain in infrastructure factories. */
export interface TaskExecutionPersistence {
  readonly selection: RunSelectionReader
  readonly drive: TaskEngineApplicationPersistence
  readonly ownership: TaskOwnershipPersistence
  readonly intents: TaskExecutionIntentPersistence
  readonly roomWake: RoomWakePersistence
  readonly effects: TaskExecutionEffectPersistence
  readonly terminalMaintenance: TerminalMaintenanceStore
  readonly gateContinuationEffects: GateContinuationEffectPersistence
  readonly gateContinuationPreDrive: GateContinuationPreDrivePersistence
  readonly scheduler: SchedulerCompletionPersistence
  readonly childBudget: ChildTaskBudgetQueries
  readonly nodeRuns: NodeRunLifecyclePersistence
  readonly nodeExecution: NodeExecutionPersistence
  readonly nodeActivation: NodeActivationSnapshotReader
  readonly mergeStates: MergeStateLifecyclePersistence
  readonly artifactPaths: TaskArtifactPathQueries
  readonly wrapperRuns: WrapperRunPersistence
  readonly runtimeLifecycle: TaskRuntimeLifecyclePersistence
  readonly intentTerminalization: TaskExecutionIntentTerminalPersistence
  readonly recovery: TaskExecutionRecoveryPersistence
  readonly humanGateDecisions: HumanGateDecisionPersistence
  readonly humanGateLifecycle: HumanGateTaskLifecycle
  readonly reads: TaskExecutionReadModels
  readonly recoveryAdministration: TaskRecoveryOperations
  readonly shutdown: TaskExecutionShutdownOperations
  readonly runtimeSessionCapture: RuntimeSessionCapturePersistence
  /** RFC-482: the clarify directive the engine reads at dispatch (Task Execution's own table). */
  readonly clarifyDirectives: TaskClarifyDirectiveReads
  /** RFC-534: the session's terminal workspace prune policy (the cancel path reads the same one as the lifecycle writer). */
  readonly terminalWorkspacePrune: TerminalWorkspacePrunePolicy
}
