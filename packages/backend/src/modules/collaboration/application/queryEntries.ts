// RFC-480 —— collaboration 的读取入口（原直接声明在 `public/queries.ts`：节点 run / 反问的任务访问判定、可见任务集合、问题所属任务、
// 反问指令列表）。模块外零消费，撤出 public；只取命令上下文的 `require*`，按内容归 application。函数体原样迁来。
// RFC-737：任务访问判定 `resolveCollaborationTaskAccess` 也声明在这里，`public/queries.ts` 转出给模块外。
import type { CollaborationCommandContext, ReviewActor } from '../public/types'
import type {
  CollaborationTaskAccessDecision,
  CollaborationNodeRunTaskAccessDecision,
  CollaborationClarifyTaskAccessDecision,
} from './ports/collaborationTaskAccess'
import {
  requireCollaborationTaskAccess,
  requireCommittedReviewArtifactReader,
} from './commandContext'
import { requireTaskActorRole } from './taskActorRole'
import type { ClarifyDirectiveStore } from './ports/clarifyDirectiveStore'
import type { ClarifyDirective } from '@agent-workflow/shared'
import { NotFoundError } from '@/platform/errors/domainErrors'

/** RFC-739: declared here like the others, and no longer in `public/queries.ts`, which hands it on. */
export function readCommittedReviewArtifactBody(
  context: CollaborationCommandContext,
  finalPath: string,
): Promise<string> {
  return requireCommittedReviewArtifactReader(context).read(finalPath)
}

export function resolveCollaborationTaskAccess(
  context: CollaborationCommandContext,
  input: { readonly actor: ReviewActor; readonly taskId: string },
): Promise<CollaborationTaskAccessDecision> {
  return requireCollaborationTaskAccess(context).resolveTask(input.actor, input.taskId)
}

/** RFC-739: the member check for a use of the task outside this module's own routes; a task nobody has answers as missing. */
export async function requireCollaborationTaskMember(
  context: CollaborationCommandContext,
  input: { readonly actor: ReviewActor; readonly taskId: string },
): Promise<void> {
  const access = await resolveCollaborationTaskAccess(context, input)
  if (access.task === null) {
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  }
  requireTaskActorRole(access.actorRole)
}

export function resolveCollaborationNodeRunTaskAccess(
  context: CollaborationCommandContext,
  input: { readonly actor: ReviewActor; readonly nodeRunId: string },
): Promise<CollaborationNodeRunTaskAccessDecision> {
  return requireCollaborationTaskAccess(context).resolveNodeRunTask(input.actor, input.nodeRunId)
}

export function resolveCollaborationClarifyTaskAccess(
  context: CollaborationCommandContext,
  input: { readonly actor: ReviewActor; readonly intermediaryNodeRunId: string },
): Promise<CollaborationClarifyTaskAccessDecision> {
  return requireCollaborationTaskAccess(context).resolveClarifyRoundTask(
    input.actor,
    input.intermediaryNodeRunId,
  )
}

export function visibleCollaborationTaskIds(
  context: CollaborationCommandContext,
  input: { readonly actor: ReviewActor; readonly taskIds: readonly string[] },
): Promise<ReadonlySet<string>> {
  return requireCollaborationTaskAccess(context).visibleTaskIds(input.actor, input.taskIds)
}

export function collaborationQuestionTaskId(
  context: CollaborationCommandContext,
  entryId: string,
): Promise<string | null> {
  return requireCollaborationTaskAccess(context).questionTaskId(entryId)
}

/** RFC-482: reads through the directive store the route operations were handed (see setCollaborationClarifyDirective). */
export function listCollaborationClarifyDirectives(
  directives: ClarifyDirectiveStore,
  taskId: string,
): Promise<readonly Readonly<{ nodeId: string; directive: ClarifyDirective }>[]> {
  return directives.listNodeDirectives(taskId)
}
