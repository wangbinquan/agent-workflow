import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'
import { createRootTaskLaunchPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
// RFC-359 AC-1（plan §5hn 批次二 ⑦）—— webhook 触发的 TaskExecution 参与者，**照生产装配**。
//
// 为什么重写：这个 helper 原本自己调 `services/execution/executor.ts#startExecution`
// 拼了一份参与者——而那正是**启动参与者的第二份写法**（同一个 workflow / agent / workgroup
// 三分支 switch，只是终端转 `startTask` / `startAgentTask` / `startWorkgroupTask`）。
// 生产早已换成 `createTaskExecutionTriggerParticipant({ launches, cancellation })`
//（plan §5hn 批次二 ①②），于是这三条 webhook e2e 测的是一个**生产已经不用的形状**：
// 它能在生产坏掉的时候照样绿。
//
// 现在这里逐格复刻 `task-execution/composition/providerRuntime.ts` 的 `taskRouteLaunchDependencies`，终端是同一台根启动内核。
// 形参一个字没动，三个调用点因此不必改。
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import type { SchedulerDriverPort } from '../../src/modules/task-execution/public/commands'
import { composeAgentLaunchResourceOperations } from '../../src/modules/resource-catalog/composition/agentLaunchResources'
import { createAgentLaunchReservation } from '../../src/modules/resource-catalog/application/agents/agentLaunchReservation'
import { composeWorkgroupLaunchResourceOperations } from '../../src/modules/resource-catalog/composition/workgroupLaunchResources'
import { composeDeferredRepositoryPreparation } from '../../src/modules/task-execution/composition/deferredRepositoryPreparation'
import { createTaskExecutionLaunchParticipant } from '../../src/modules/task-execution/application/launch/taskExecutionLaunchParticipant'
import { createTaskExecutionTriggerParticipant } from '../../src/modules/task-execution/infrastructure/taskExecutionTrigger'
import { createTaskExecutionPersistence } from '../../src/modules/task-execution/composition/taskExecutionPersistence'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
} from '../../src/modules/resource-catalog/composition/agentResourceIntegrity'
import { composeResourceCatalogFor } from '../../src/modules/resource-catalog/composition/providerResourceCatalog'
// RFC-556: the webhook participant port is exposed once, through Integration's required ports.
import type { WebhookTaskExecutionParticipant } from '../../src/modules/integration/composition/required-ports'
import type { DigitalEmployeeWorkStartPort } from '../../src/modules/integration/public/participants'
import type { TaskExecutionResourceAuthority } from '../../src/modules/task-execution/application/ports/taskExecutionResourceSnapshots'
import type { ExecutionInvoker } from '../../src/modules/task-execution/public/commands'
import { resolveLaunchRuntimeConfig } from './launchRuntimeConfig'
import { createTestTaskDriveCoordinator } from './legacyTaskDrive'

import { cancelViaEngine } from './cancelEngine'
import type { IntegrationTriggerIdentityAccess } from '../../src/bootstrap/httpRoutes'
import { Paths } from '../../src/platform/configuration/installationPaths'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import type { TerminalWorkspacePrunePolicy } from '@/modules/task-execution/public/types'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { taskMembershipSubquery } from './taskMembershipFacts'

/** The work-start port of a test whose webhooks only start tasks: a digital employee target there is a mistake. */
export const noDigitalEmployeeWorkStart: DigitalEmployeeWorkStartPort = Object.freeze({
  async launch(): Promise<never> {
    throw new Error('this test starts no digital employee')
  },
})

/** SQLite test composition for Integration's closed TaskExecution participant. */
export async function createSqliteWebhookTaskExecutionParticipant(input: {
  readonly db: DbClient
  readonly configPath: string
  readonly secretBox: SecretBox
  readonly schedulerDriver: SchedulerDriverPort
  /** 与生产同源的身份面：`withIntegrationTriggerResources(db, identityAccess)` 的产物。 */
  readonly identityAccess: IntegrationTriggerIdentityAccess
  /** RFC-534: the session's terminal workspace prune policy (never, unless a case exercises reclamation). */
  readonly terminalWorkspacePrune?: TerminalWorkspacePrunePolicy
}): Promise<WebhookTaskExecutionParticipant<TaskExecutionResourceAuthority, ExecutionInvoker>> {
  const appHome = Paths.root
  // RFC-710: the participant's lease table (an application's host state): the route workspace and both bindings share it.
  const materializingSpaces = createMaterializingSpaces()
  const terminalWorkspacePrune = input.terminalWorkspacePrune ?? neverPruneTerminalWorkspaces
  const resourceCatalog = composeResourceCatalogFor({
    aclContributions: composeResourceAclContributions(),
    accounts: createAccountDirectoryReads,
    db: input.db,
  })
  const integrity = composeAgentResourceIntegrity(
    composeDatabaseAgentResourceInventorySource({
      db: input.db,
      authorization: resourceCatalog.authorization,
    }),
  ).launch
  const persistence = createTaskExecutionPersistence(input.db, {
    terminalWorkspacePrune,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(input.db).historyRestrictions,
    collaborationReads: o2Ports(input.db).collaborationReads,
    activeUsers: o2Ports(input.db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(input.db).recoveryEvents,
  })
  const launchRuntime = await resolveLaunchRuntimeConfig(input.configPath)
  const launchRuntimeKnobs = Object.freeze({
    ...(launchRuntime.cloneTimeoutMs === undefined
      ? {}
      : { cloneTimeoutMs: launchRuntime.cloneTimeoutMs }),
    ...(launchRuntime.gitBaselineSyncWindowMs === undefined
      ? {}
      : { gitBaselineSyncWindowMs: launchRuntime.gitBaselineSyncWindowMs }),
  })
  const launches = createTaskExecutionLaunchParticipant({
    ...createRootTaskLaunchPorts({
      memberTaskIds: taskMembershipSubquery,
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db: input.db,
      configPath: input.configPath,
    }),
    gitCommitIdentity: input.identityAccess.getUserGitCommitIdentity,
    agent: {
      resources: composeAgentLaunchResourceOperations({ db: input.db }),
      integrity,
      // RFC-706: one reservation per composed participant (an application's own).
      agentLaunches: createAgentLaunchReservation(),
    },
    workgroup: composeWorkgroupLaunchResourceOperations({ db: input.db, integrity }),
    workspace: createTaskRouteWorkspaceParticipant({
      db: input.db,
      sourceContexts: input.identityAccess.taskPreparationContext,
      materializingSpaces,
      repositoryPreparation: composeRepositoryPreparation(
        withLocalRepositoryPreparation({
          db: input.db,
          appHome: appHome,
          materializingSpaces,
          secretBox: input.secretBox,
        }),
      ),
      appHome,
      secretBox: input.secretBox,
    }),
    coordinator: createTestTaskDriveCoordinator({
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      // 运行期配置必须与生产取自同一处：`runtimeConfigOpts(deps)` 从 `deps` 上读十七个旋钮，
      // 只给 `{db, schedulerDriver, configPath}` 时它们全是 undefined（`20d4a6ce5` 的 e2e 红就是这么来的）。
      deps: {
        db: input.db,
        schedulerDriver: input.schedulerDriver,
        configPath: input.configPath,
        ...launchRuntime,
      },
      appHome,
      engineFailureMessage: 'webhook task drive threw',
      failureReporter: {
        async report({ taskId, error, execution }) {
          const now = Date.now()
          await persistence.runtimeLifecycle.trySet({
            taskId,
            to: 'failed',
            allowedFrom: ['pending', 'running'],
            extra: {
              finishedAt: now,
              errorSummary: 'task drive failed',
              errorMessage: error instanceof Error ? error.message : String(error),
            },
            executionContext: execution,
            now,
            reason: 'task-drive',
          })
          await persistence.intentTerminalization.terminalize({
            taskId,
            state: 'failed',
            failureCode: 'task-drive-failed',
            now,
            claimedOwnerEpoch: execution.token.epoch,
          })
        },
      },
      // RFC-287 G7：webhook 触发延后仓库准备，第 0 步由这台协调器推进。
      repositoryPreparation: composeDeferredRepositoryPreparation({
        repositoryPreparation: composeRepositoryPreparation(
          withLocalRepositoryPreparation({
            db: input.db,
            appHome: appHome,
            materializingSpaces,
            secretBox: input.secretBox,
          }),
        ),
        db: input.db,
        createWorkflowExecutionQueries,
        runtimeLifecycle: persistence.runtimeLifecycle,
        nodeRuns: persistence.nodeRuns,
        secretBox: input.secretBox,
        ...launchRuntimeKnobs,
      }),
    }),
  })
  return createTaskExecutionTriggerParticipant({
    launches,
    cancellation: {
      async cancel(request) {
        await cancelViaEngine(input.db, request.taskId)
      },
    },
  })
}
