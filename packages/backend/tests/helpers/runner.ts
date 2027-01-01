import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { runNativeTaskAgent as runNodeWithProvider } from './nativeTaskAgentRun'
import { selectLocalAgentMaterialDefinition } from '@/modules/runtime-management/composition/localAgentMaterial'
import { type RunNodeOptions as ProviderRunNodeOptions } from './nativeTaskAgentRunOptions'
import { sqliteMemoryInjectionQueries } from './memoryInjection'
import { patchNodeRunFixture } from './model'
import { createRuntimeSessionLeaseOperations } from '../../src/modules/task-execution/infrastructure/runtimeSessionLeaseOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createTaskExecutionPersistence } from '../../src/modules/task-execution/composition/taskExecutionPersistence'
import { composeRuntimeRegistryOperations } from './runtimeRegistryComposition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import type { TaskRealtimeTopic } from '@/modules/task-execution/infrastructure/realtimeTopics'
import { createNodeStatusEvents } from '@/modules/task-execution/infrastructure/nodeStatusEvents'

/**
 * Provider-selected test composition for the production-required memory read participant.
 * Production callers must inject their selected provider explicitly.
 */
export type RunNodeOptions = Omit<
  ProviderRunNodeOptions,
  | 'memoryInjectionQueries'
  | 'runtimeSessionLeases'
  | 'persistence'
  | 'runtimeRegistry'
  | 'observationInvocations'
> &
  Readonly<{
    db: PersistenceDb
    /** RFC-669: the task topic the run's `node.status` pings go to (a case that reads them passes its own). */
    realtime?: TaskRealtimeTopic
  }> &
  Partial<
    Pick<
      ProviderRunNodeOptions,
      | 'memoryInjectionQueries'
      | 'runtimeSessionLeases'
      | 'persistence'
      | 'runtimeRegistry'
      | 'observationInvocations'
    >
  >

/** Stands in for the one who stores the question of an agent: the round that holds it ends the run that has asked. */
export const storesQuestions = (
  db: PersistenceDb,
  nodeRunId: string,
): Pick<Required<RunNodeOptions>, 'storeQuestion'> => ({
  storeQuestion: async () => {
    await patchNodeRunFixture(db, { id: nodeRunId }, { status: 'done', finishedAt: Date.now() })
    return undefined
  },
})

export async function runNode(options: RunNodeOptions) {
  const { db, realtime, ...providerOptions } = options
  return await runNodeWithProvider(
    {
      ...providerOptions,
      observationInvocations:
        options.observationInvocations ??
        composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES),
      memoryInjectionQueries: options.memoryInjectionQueries ?? sqliteMemoryInjectionQueries(db),
      runtimeSessionLeases: options.runtimeSessionLeases ?? createRuntimeSessionLeaseOperations(db),
      persistence:
        options.persistence ??
        createTaskExecutionPersistence(db, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          collaborationReads: o2Ports(db).collaborationReads,
          activeUsers: o2Ports(db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(db).recoveryEvents,
        }),
      runtimeRegistry: options.runtimeRegistry ?? composeRuntimeRegistryOperations(db),
    },
    {
      materialDefinitions: selectLocalAgentMaterialDefinition,
      ...(realtime === undefined ? {} : { status: createNodeStatusEvents(realtime) }),
    },
  )
}
