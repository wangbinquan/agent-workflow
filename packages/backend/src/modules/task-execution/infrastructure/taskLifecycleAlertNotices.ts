// RFC-671 (RFC-294 S18 step 2, part two) — the one place that turns a lifecycle alert change into its task list frame.
// HEAD wrote the same two frames three times (the task routes' module-level notices, bootstrap's automatic repair
// callbacks and the session's maintenance delta handler). Now the two publish functions below are the only writers:
// the notices the provider runtime builds once per application (the diagnose / repair routes and the automatic repair
// report through them) delegate to them, and so does the relay of a maintenance Worker's delta, all over the
// application's tasks-list topic.
//
// The relay calls the functions, not the notices port: the RFC-653 transaction effect gate follows one port to its
// implementations but never a second one, and the session calls the relay from a port member itself (the maintenance
// service's `onLifecycleDelta`), so a relay through the notices would hide its frames from the gate.
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'
import type { TaskLifecycleAlertNotices } from '../application/ports/taskDiagnostics'
import type { TaskRouteLifecycleAlertNotice } from '../public/types'
import type { TasksListRealtimeTopic } from './realtimeTopics'

/** A new alert, or one promoted from warning to error: the frame's fields are exactly these, in this order. */
function publishLifecycleAlert(
  tasksList: TasksListRealtimeTopic,
  notice: TaskRouteLifecycleAlertNotice,
  transition: 'new' | 'promoted',
): void {
  tasksList.publish({
    type: 'lifecycle.alert',
    taskId: notice.taskId,
    rule: notice.rule,
    severity: notice.severity,
    transition,
  })
}

/** The task's open alert set shrank (or a repair resolved its alert). */
function publishLifecycleAlertResolved(tasksList: TasksListRealtimeTopic, taskId: string): void {
  tasksList.publish({ type: 'lifecycle.alert.resolved', taskId })
}

/** What a maintenance Worker's pass changed: its new and promoted alerts first, then what it resolved. */
export function relayLifecycleAlertDelta(
  delta: Extract<MaintenanceWorkerDelta, { kind: 'lifecycle-alerts' }>,
  tasksList: TasksListRealtimeTopic,
): void {
  for (const alert of delta.alerts) publishLifecycleAlert(tasksList, alert, alert.transition)
  for (const taskId of delta.resolvedTaskIds) publishLifecycleAlertResolved(tasksList, taskId)
}

export function createTaskLifecycleAlertNotices(
  tasksList: TasksListRealtimeTopic,
): TaskLifecycleAlertNotices {
  // `satisfies`: the RFC-653 gate binds a port literal's members only through its contextual type.
  return Object.freeze({
    alert(notice, transition) {
      publishLifecycleAlert(tasksList, notice, transition)
    },
    resolved(taskId) {
      publishLifecycleAlertResolved(tasksList, taskId)
    },
  } satisfies TaskLifecycleAlertNotices)
}
