// RFC-725 T1 — how the source-control operations parity (`rfc725-source-control-operations-parity.test.ts`) reaches the
// code under test. This is the one part of the parity that changed with RFC-725: on HEAD 8c08586e1 both deployments bound
// source-control's local git functions; now each deployment's `WorkspaceGitOperations` is handed in (standalone: the local
// git; hosted: the explicit refusal) and the stale-preparation reclaim is the preparation binding's own. The scenarios,
// the transcript and the comparison did not change.
import { storedWorkspaceRef, workspaceRefFromStored } from '@/modules/source-control/public/types'
import { composeTaskExecutionParticipantBindings } from '@/bootstrap/crossContextClosure'
import { buildNodeExecutionWorkgroupHooks } from '@/modules/task-execution/composition/nodeExecution'
import type { TaskMechanicsState } from '@/modules/task-execution/composition/taskMechanicsState'
import {
  rollbackNodeRunWorktrees,
  type NodeRunRollbackLog,
  type RollbackRunRow,
  type RollbackTarget,
} from '@/modules/task-execution/infrastructure/nodeRollback'
import type { RollbackOutcome } from '@/modules/task-execution/domain/nodeRunRollbackOutcome'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createExecutionPermitRegistry } from '@/modules/task-execution/engine/kernel/permits'
import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'
import {
  createFileRepositoryWorkspaceReadQueries,
  createFileWorkspacePresenceQueries,
  createLocalIsolationWorkspaceFactory,
  createUnavailableWorkspaceGitOperations,
} from '@/modules/source-control/composition'
import { standaloneSelections } from '@/bootstrap/standalone'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { hostedVolumeLocation } from '@/modules/task-execution/infrastructure/crewstation/hostedVolumeLocation'
import type { IsolationWorkspaceFactory, WorkspaceRef } from '@/modules/source-control/public/types'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createDeferredRepositoryPreparationMechanics,
  type DeferredRepositoryPreparationDependencies,
} from '@/modules/task-execution/infrastructure/deferredRepositoryPreparation'
import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'

export type Rfc725Deployment = 'standalone' | 'hosted'

/**
 * The workspace git operations each deployment's root selects: standalone through its profile's selections
 * (`bootstrap/standalone.ts`), hosted as Source Control's CrewStation owner selects them (its owner needs the platform
 * clients, so the refusal is built as `crewstationWorkspace.ts` builds it; the G5 guard pins that selection).
 */
function gitOperations(deployment: Rfc725Deployment): WorkspaceGitOperations {
  return deployment === 'standalone'
    ? standaloneSelections({ appHome: STANDALONE_SELECTION_HOME }).workspaceGitOperations
    : createUnavailableWorkspaceGitOperations('hosted')
}
/** The profile's selections are built without touching their app home (only the git operations are used here). */
const STANDALONE_SELECTION_HOME = '/rfc725-parity/unused-app-home'

/** The node rollback (task-execution's resume / retry / review planning share it). */
export function rfc725NodeRollback(
  deployment: Rfc725Deployment,
  target: RollbackTarget,
  run: RollbackRunRow,
  opts: { checkOnly?: boolean },
  log: NodeRunRollbackLog,
): Promise<RollbackOutcome> {
  return rollbackNodeRunWorktrees(target, run, opts, log, gitOperations(deployment))
}

/** The canonical delta behind the zero-delta warning, through the workgroup engine hooks the drive builds. */
export function rfc725WorkgroupHooks(
  deployment: Rfc725Deployment,
  repos: ReadonlyArray<{ worktreePath: string; baseCommit: string | null; mountPath: string }>,
) {
  const state = {
    taskId: 'rfc725-task',
    repos,
    opts: { workspaceGitOperations: gitOperations(deployment) },
  } as unknown as TaskMechanicsState
  return buildNodeExecutionWorkgroupHooks(state, () => {
    throw new Error('the gateway is only built when a host turn runs')
  })
}

/** The review gate's per-target rollback, as the deployment's assembly binds it for collaboration. */
export function rfc725ReviewRollback(
  deployment: Rfc725Deployment,
): (worktreePath: string, snapshot: string) => Promise<void> {
  return composeTaskExecutionParticipantBindings(
    createExecutionPermitRegistry(),
    createFileWorkspacePresenceQueries(),
    neverPruneTerminalWorkspaces,
    createTaskReviewMutationQueue(),
    gitOperations(deployment),
  ).rollbackWorkspaceToSnapshot
}

/**
 * The deferred preparation's mechanics over Source Control's real preparation binding (its materialization arms replaced
 * by a refusal, so the attempt after the reclaim fails at once). The reclaim, the mirror lookup and the
 * `{appHome}/worktrees` layout are the binding's own; the mechanics no longer take the app home.
 */
export function rfc725ReclaimMechanics(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly deps: Pick<
    DeferredRepositoryPreparationDependencies,
    'db' | 'createWorkflowExecutionQueries' | 'terminalWorkspacePrune' | 'loadFrozenSpaceLayout'
  >
}) {
  const bridge = composeRepositoryPreparation(
    withLocalRepositoryPreparation({ db: input.db, appHome: input.appHome }),
  )
  const refused = async (): Promise<never> => {
    throw new Error('rfc725-preparation-refused')
  }
  return createDeferredRepositoryPreparationMechanics({
    deps: {
      ...input.deps,
      repositoryPreparation: {
        ...bridge,
        legacy: { ...bridge.legacy, prepare: refused },
        effect: refused,
      },
    },
  })
}

/** The standalone isolation factory over `appHome` (RFC-725: the storage root is the factory's). */
export function rfc725LocalIsolationFactory(appHome: string): IsolationWorkspaceFactory {
  return createLocalIsolationWorkspaceFactory({ appHome })
}

/** The standalone isolation read over `appHome` (RFC-725: the storage root is the selection's). */
export function rfc725IsolationRoot(
  appHome: string,
  request: { taskId: string; nodeRunId: string; persistedWorkspaceRef: WorkspaceRef | null },
) {
  return createFileRepositoryWorkspaceReadQueries({ appHome }).isolationRoot(request)
}

/**
 * The hosted adapters' last hop: Source Control's hosted `WorkspaceLocations` (RFC-725). RFC-728: the last hop takes a
 * branded reference; the parity's recorded strings stand in their stored spelling (a hosted receiver's decode).
 */
export function rfc725HostedLocate(reference: string, relative?: string) {
  const location = hostedVolumeLocation(
    createHostedWorkspaceLocations(),
    storedWorkspaceRef(reference),
    relative,
  )
  return { taskId: location.taskId, path: location.path, relative: location.relative }
}

/** The hosted volume activity's owner of a task reference (a native reference: the task itself). */
export function rfc725VolumeOwner(reference: string): string {
  const location = createHostedWorkspaceLocations().resolve(workspaceRefFromStored(reference))
  return location.kind === 'volume' ? location.owner : '<self>'
}
