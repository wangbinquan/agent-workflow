import type { CommittedEventConsumerDefinition } from '@/platform/events/committed/types'
import { TASKS_LIST_CHANNEL, tasksListBroadcaster } from '@/platform/websocket/broadcaster'
import {
  decodeTaskLifecycleCommittedEvent,
  TASK_LIFECYCLE_COMMITTED_EVENT_TYPES,
} from '../domain/taskLifecycleCommittedEvent'
import type { TaskLifecycleWsProjection } from '../application/ports/taskLifecycleWsProjection'
import type { TaskRealtimeTopic } from './realtimeTopics'

/**
 * RFC-669: the task frames go to the application's task topic (`realtime`, the one its channel table subscribes on); the
 * tasks-list frames still go to the module singleton (S18 step 2's rest). Each tasks-list frame is still published
 * before the task frames of the same event.
 */
export function createTaskLifecycleWsProjector(
  projection: TaskLifecycleWsProjection,
  realtime: TaskRealtimeTopic,
): CommittedEventConsumerDefinition {
  return {
    id: 'task-ws-projector',
    eventTypes: TASK_LIFECYCLE_COMMITTED_EVENT_TYPES,
    deliveryClass: 'ephemeral',
    settle: 'projection-attempted',
    async handle(value) {
      const event = decodeTaskLifecycleCommittedEvent(value)
      if (event.type === 'task.created.v1') {
        const task = await projection.findCreatedTask(event.payload.taskId)
        if (task === null) return
        tasksListBroadcaster.broadcast(TASKS_LIST_CHANNEL, {
          type: 'task.created',
          task,
        })
        return
      }
      if (event.type === 'task.lifecycle-transitioned.v1') {
        const payload = event.payload
        tasksListBroadcaster.broadcast(TASKS_LIST_CHANNEL, {
          type: 'task.status',
          taskId: payload.taskId,
          status: payload.status,
        })
        realtime.publish(payload.taskId, {
          id: -1,
          type: 'task.status',
          status: payload.status,
          ...(payload.errorSummary === null ? {} : { errorSummary: payload.errorSummary }),
        })
        // RFC-359 W8: `task.done` says "this task reached an outcome". The
        // continuation handoff of PostgreSQL's two-stage retry / sync is not one —
        // the task goes back to `pending` as soon as `children.resume` admits it,
        // and SQLite's one-stage admission never emits this frame at all. The
        // `task.status` frame above IS still emitted: the row really does hold that
        // status right now, and any refetch would read it — muting that frame would
        // only make the socket disagree with the API.
        if (
          !payload.continuationHandoff &&
          (payload.status === 'done' ||
            payload.status === 'failed' ||
            payload.status === 'canceled' ||
            payload.status === 'interrupted')
        ) {
          realtime.publish(payload.taskId, {
            id: -1,
            type: 'task.done',
            status: payload.status,
          })
        }
        for (const node of payload.nodeChanges) {
          realtime.publish(payload.taskId, {
            id: -1,
            type: 'node.status',
            nodeRunId: node.nodeRunId,
            nodeId: node.nodeId,
            status: node.status,
          })
        }
        return
      }
      for (const node of event.payload.nodeChanges) {
        realtime.publish(event.payload.taskId, {
          id: -1,
          type: 'node.status',
          nodeRunId: node.nodeRunId,
          nodeId: node.nodeId,
          status: node.status,
        })
      }
    },
  }
}
