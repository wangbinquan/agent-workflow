import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-359 AC-1（plan §5hn 批次二 ⑧）—— 测试侧的**启动参与者**装配，和生产同形。
//
// 为什么需要它：`startAgentTask` / `startWorkgroupTask` 这两个 legacy 启动服务在门面退役后
// **生产零消费者**，但一批套件仍在直接调它们（端口值映射 / `sourceAgentName` / 校验矩阵 /
// ACL 门 / 删除竞态）。那些主题都还在，只是**入口换了**：生产现在走启动参与者的
// agent / workgroup 臂 → 根启动内核。这里给出与旧签名等价的调用面，让那些套件改一行 import
// 就能测到真正在跑的那条路。
//
// 装配逐格复刻 `task-execution/composition/providerRuntime.ts` 的 `taskRouteLaunchDependencies`；两处刻意不同，各自写明理由。
import type { Actor } from './auth/actor'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  StartAgentTask,
  StartWorkgroupTask,
  Task,
  WorkflowDefinition,
} from '@agent-workflow/shared'
import { AuthorityClaimRegistry } from '@/modules/identity-access/application/operationContext'
import { createIdentityAccessRuntime } from '../../src/modules/identity-access/composition'
import { composeAgentLaunchResourceOperations } from '../../src/modules/resource-catalog/composition/agentLaunchResources'
import { createAgentLaunchReservation } from '../../src/modules/resource-catalog/application/agents/agentLaunchReservation'
import { composeWorkgroupLaunchResourceOperations } from '../../src/modules/resource-catalog/composition/workgroupLaunchResources'
import { createTaskExecutionLaunchParticipant } from '../../src/modules/task-execution/application/launch/taskExecutionLaunchParticipant'
import { createTaskExecutionPersistence } from '../../src/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskExecutionLaunchParticipant } from '../../src/modules/task-execution/application/launch/taskExecutionLaunchParticipant'
import type { TaskDriveCompletionMode } from '../../src/modules/task-execution/application/drive/taskDriveTypes'
import type { SchedulerDriverPort } from '../../src/modules/task-execution/public/commands'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
} from '../../src/modules/resource-catalog/composition/agentResourceIntegrity'
import { composeResourceCatalogFor } from '../../src/modules/resource-catalog/composition/providerResourceCatalog'
import { composeTaskExecutionResourceBinding } from '../../src/modules/resource-catalog/composition/taskExecution'
import type { TaskExecutionResourceAuthority } from '../../src/modules/task-execution/application/ports/taskExecutionResourceSnapshots'
import { createTaskExecutionResourceBinding } from '../../src/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { taskExecutionResourceDependencies } from '../../src/bootstrap/taskExecutionResourceDependencies'
import { createTestTaskDriveCoordinator } from './legacyTaskDrive'
import type { TaskContinuationDependencies } from './taskContinuationDependencies'
import { createRootTaskLaunchPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { taskMembershipSubquery } from './taskMembershipFacts'
/**
 * 给一个**普通构造的 actor**（`buildActor({...})`）配一份任务执行鉴权句柄。
 *
 * 不能走 `directAuthority.authorityForLegacyProjection(actor)`——那一条按**对象同一性**
 * 认凭据边缘铸出来的 actor（`authorityByProjection.get(projection)`），测试里 `buildActor`
 * 造的 actor 不在那张表里，会当场抛 `foreign-legacy-actor-projection`。
 * 句柄由 `AuthorityClaimRegistry.mintLocalAuthority` 铸——与 `integrationTriggerResourceAuthority` 同一条路。
 */
export function testTaskExecutionResourceAuthority(
  db: PersistenceDb,
  actor: Actor,
): TaskExecutionResourceAuthority {
  const authority = new AuthorityClaimRegistry().mintLocalAuthority({
    userId: actor.user.id,
    source: actor.source,
  })
  return Object.freeze({
    actor,
    authority,
    resources: createTaskExecutionResourceBinding(
      db,
      composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
    ),
  })
}

/** The call closure a launch by `actor` freezes, through the binding every launch and workflow sync uses. */
export async function freezeCallClosureAs(
  db: PersistenceDb,
  actor: Actor,
  root: { readonly id: string; readonly definition: WorkflowDefinition },
): Promise<string | null> {
  const authority = testTaskExecutionResourceAuthority(db, actor)
  return await authority.resources.freezeCallClosure(authority, root)
}

export interface TestLaunchParticipantInput {
  readonly db: DbClient
  readonly appHome: string
  readonly schedulerDriver: SchedulerDriverPort
  readonly configPath?: string
  readonly secretBox?: SecretBox
  /**
   * 旧调用面上的 `awaitScheduler: true` 在这里的对应物。缺省 `await-settle`：
   * 提交之后等驱动跑完再返回——那正是 `awaitScheduler` 当年的语义。
   */
  readonly completionMode?: TaskDriveCompletionMode
  /** `binaryOverride` 等运行期旋钮，原样进协调器的依赖束。 */
  readonly runConfig?: Omit<
    Partial<TaskContinuationDependencies>,
    'db' | 'schedulerDriver' | 'configPath'
  >
}

export function createTestTaskExecutionLaunchParticipant(
  input: TestLaunchParticipantInput,
): TaskExecutionLaunchParticipant {
  const configPath = input.configPath ?? `${input.appHome}/config.json`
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
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(input.db).historyRestrictions,
    collaborationReads: o2Ports(input.db).collaborationReads,
    activeUsers: o2Ports(input.db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(input.db).recoveryEvents,
  })
  const completionMode = input.completionMode ?? 'await-settle'
  // RFC-710: the participant's lease table (an application's host state): its route workspace and binding share it.
  const materializingSpaces = createMaterializingSpaces()
  const drive = createTestTaskDriveCoordinator({
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    deps: {
      db: input.db,
      schedulerDriver: input.schedulerDriver,
      configPath,
      ...input.runConfig,
    },
    appHome: input.appHome,
    engineFailureMessage: 'test launch participant drive threw',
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
      },
    },
  })
  return createTaskExecutionLaunchParticipant({
    ...createRootTaskLaunchPorts({
      memberTaskIds: taskMembershipSubquery,
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db: input.db,
      configPath,
    }),
    gitCommitIdentity: createIdentityAccessRuntime({
      db: input.db,
      runtimeTests: composeDisabledOwnerRuntimeTests(),
    }).getUserGitCommitIdentity,
    agent: {
      resources: composeAgentLaunchResourceOperations({ db: input.db }),
      integrity,
      // RFC-706: one reservation per composed participant (an application's own).
      agentLaunches: createAgentLaunchReservation(),
    },
    workgroup: composeWorkgroupLaunchResourceOperations({ db: input.db, integrity }),
    workspace: createTaskRouteWorkspaceParticipant({
      db: input.db,
      sourceContexts: createIdentityAccessRuntime({
        db: input.db,
        runtimeTests: composeDisabledOwnerRuntimeTests(),
      }).taskPreparationContext,
      materializingSpaces,
      repositoryPreparation: composeRepositoryPreparation(
        withLocalRepositoryPreparation({
          db: input.db,
          appHome: input.appHome,
          materializingSpaces,
          ...(input.secretBox === undefined ? {} : { secretBox: input.secretBox }),
        }),
      ),
      appHome: input.appHome,
      ...(input.secretBox === undefined ? {} : { secretBox: input.secretBox }),
    }),
    coordinator: {
      submit: (request) => drive.submit({ ...request, completionMode }),
    },
  })
}

/** 旧 `startAgentTask(resources, actor, agentId, payload, deps, uploads)` 的等价调用面。 */
export async function launchAgentTaskViaParticipant(
  participant: TaskExecutionLaunchParticipant,
  db: DbClient,
  actor: Actor,
  agentId: string,
  payload: StartAgentTask,
): Promise<Task> {
  return await participant.launch({
    actor,
    target: { kind: 'agent', refId: agentId, payload },
    invoker: { type: 'user', launchKind: 'direct-json' },
    resources: testTaskExecutionResourceAuthority(db, actor),
  })
}

/** 旧 `startWorkgroupTask(db, actor, workgroupId, payload, deps)` 的等价调用面。 */
export async function launchWorkgroupTaskViaParticipant(
  participant: TaskExecutionLaunchParticipant,
  db: DbClient,
  actor: Actor,
  workgroupId: string,
  payload: StartWorkgroupTask,
): Promise<Task> {
  return await participant.launch({
    actor,
    target: { kind: 'workgroup', refId: workgroupId, payload },
    invoker: { type: 'user', launchKind: 'direct-json' },
    resources: testTaskExecutionResourceAuthority(db, actor),
  })
}
