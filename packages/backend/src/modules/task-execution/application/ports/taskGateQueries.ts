import type { TaskStatus, TaskWorkgroupConfig } from '@agent-workflow/shared'
import type { TaskDefinitionSubject } from '../../domain/taskSubject'

/** 人工门所需的生命周期字段；不含 Task 的存储/启动/仓库镜像列，也不含冻结定义。 */
export interface TaskGateContext extends TaskDefinitionSubject {
  readonly id: string
  readonly name: string
  readonly status: TaskStatus
  readonly ownerUserId: string | null
  readonly lifecycleEventRevision: number
  readonly sourceTerminationFence: 'closed' | 'merged' | null
  readonly workflowId: string
  readonly worktreePath: string
}

/**
 * 另带冻结定义原文。只给真正要解析定义的调用方：收件箱等列表读取用不带定义的
 * {@link TaskGateContext}，保持 RFC-311 L1-3 的窄投影（不随轮询拉整份定义）。
 */
export interface TaskGateDefinitionContext extends TaskGateContext {
  readonly workflowSnapshot: string
}

export interface TaskDispatchContext extends TaskGateDefinitionContext {
  readonly workgroupId: string | null
  readonly codeRoundId: string | null
  readonly sourceAgentName: string | null
  readonly workgroupConfig: TaskWorkgroupConfig | null
}

export interface TaskGateQueries {
  visibleTaskIds(
    subject: { readonly userId: string; readonly canReadAllTasks: boolean },
    taskIds: readonly string[],
  ): Promise<ReadonlySet<string>>
  listContexts(taskIds: readonly string[]): Promise<TaskGateContext[]>
  listDefinitionContexts(taskIds: readonly string[]): Promise<TaskGateDefinitionContext[]>
  listDispatchContexts(taskIds: readonly string[]): Promise<TaskDispatchContext[]>
  /**
   * 此刻有没有服务在推进这个任务。任务等人的时候，没有问人的那些节点照样在做，由推进它的服务收尾；服务重启之后没有谁在推进，
   * 做到一半的就停在那里，直到任务接着做。
   */
  isDriven(taskId: string): Promise<boolean>
}
