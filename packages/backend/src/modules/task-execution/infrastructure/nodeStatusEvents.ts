// RFC-669 (RFC-294 S18 step 2, part one) — `node.status` frames on the application's task topic. The runtime
// participants build the node status port once per application (`createNodeStatusEvents`) and hand it to every drive:
// the drive options carry it to the node execution ports, the drive's owners to the selected Agent run families. The
// wrapper status publisher and the workgroup engine hooks publish through `publishNodeStatus` on the topic the drive
// options carry — a concrete call, so the RFC-653 transaction-effect gate follows it to the broadcaster.
import type { NodeStatusEvents } from '../application/ports/nodeExecutionSupport'
import type { TaskRealtimeTopic } from './realtimeTopics'

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'interrupted'
  | 'skipped'
  | 'exhausted'
  | 'awaiting_review'
  | 'awaiting_human'

export function publishNodeStatus(
  realtime: TaskRealtimeTopic,
  taskId: string,
  nodeRunId: string,
  nodeId: string,
  status: NodeStatus,
): void {
  realtime.publish(taskId, {
    id: -1,
    type: 'node.status',
    nodeRunId,
    nodeId,
    status,
  })
}

/** The node status port over the application's task topic (one per application, built by the runtime participants). */
export function createNodeStatusEvents(realtime: TaskRealtimeTopic): NodeStatusEvents {
  return Object.freeze({
    broadcastNodeStatus(taskId, nodeRunId, nodeId, status) {
      publishNodeStatus(realtime, taskId, nodeRunId, nodeId, status)
    },
  } satisfies NodeStatusEvents)
}
