import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-359 AC-1（plan §5hi）—— 测试侧的「宿主任务启动内核」装配，和生产同形。
//
// RFC-382 后生产从会话模块组取得 routeLaunch.workflow；这份既有 fixture 保留
// 调用方指定的完成模式，仍驱动相同的根启动内核与工作区参与者。
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createMaterializingSpaces,
  type MaterializingSpaces,
} from '@/platform/workspace/materializingSpaces'
import type {
  TaskDriveCompletionMode,
  TaskDriveCoordinator,
} from '@/modules/task-execution/application/drive/taskDriveTypes'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import {
  createRootTaskLaunchKernel,
  type RootTaskLaunchDependencies,
} from '@/modules/task-execution/application/launch/rootTaskLaunch'
import type { RootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import type { TaskExecutionPersistence } from '@/modules/task-execution/application/ports/taskExecutionPersistence'
import {
  createTestTaskDriveCoordinator,
  type TaskDriveCoordinatorDependencies,
} from './legacyTaskDrive'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
export function createTestHostTaskLaunchKernel(input: {
  readonly humanGateOpen: Parameters<typeof createTestTaskDriveCoordinator>[0]['humanGateOpen']
  readonly workspace?: RootTaskLaunchDependencies['workspace']
  readonly coordinator?: TaskDriveCoordinator
  readonly db: PersistenceDb
  readonly appHome: string
  /** RFC-710: the lease table the default route workspace and its binding share (default: a fresh one). */
  readonly materializingSpaces?: MaterializingSpaces
  readonly gitCommitIdentity: RootTaskLaunchDependencies['gitCommitIdentity']
  readonly coordinatorDeps: TaskDriveCoordinatorDependencies
  readonly persistence: Pick<TaskExecutionPersistence, 'runtimeLifecycle'>
  readonly completionMode: TaskDriveCompletionMode
}): RootTaskLaunchKernel {
  const materializingSpaces = input.materializingSpaces ?? createMaterializingSpaces()
  const drive = createTestTaskDriveCoordinator({
    humanGateOpen: input.humanGateOpen,
    deps: input.coordinatorDeps,
    appHome: input.appHome,
    materializingSpaces,
    engineFailureMessage: 'host task drive threw',
    failureReporter: {
      async report({ taskId, error, execution }) {
        const now = Date.now()
        await input.persistence.runtimeLifecycle.trySet({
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
  const coordinator: TaskDriveCoordinator = {
    submit: (request) => drive.submit({ ...request, completionMode: input.completionMode }),
  }
  // RFC-382: the session bundle supplies this primitive in production; this legacy
  // fixture retains its explicit completion mode without a test-only production wrapper.
  return createRootTaskLaunchKernel({
    ...createRootTaskLaunchKernelPorts({
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db: input.db,
    }),
    gitCommitIdentity: input.gitCommitIdentity,
    coordinator: input.coordinator ?? coordinator,
    workspace:
      input.workspace ??
      createTaskRouteWorkspaceParticipant({
        db: input.db,
        appHome: input.appHome,
        materializingSpaces,
        sourceContexts: createIdentityAccessRuntime({
          runtimeTests: composeDisabledOwnerRuntimeTests(),
          db: input.db,
        }).taskPreparationContext,
        repositoryPreparation: composeRepositoryPreparation(
          withLocalRepositoryPreparation({
            db: input.db,
            appHome: input.appHome,
            materializingSpaces,
          }),
        ),
      }),
  })
}
