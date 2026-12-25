import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-244 — daemon assembly lock for lifecycle-alert resolution dirty truth.
//
// Service-level tests prove that reconciliation emits one onResolved callback
// per affected task. Route tests prove the additive WS frame shape. This file
// guards the remaining production seam: every background reconciler started by
// cli/start.ts must receive the same broadcaster callback. RFC-671: the one writer pair is Task Execution's
// `publishLifecycleAlert` / `publishLifecycleAlertResolved` over the application's tasks-list topic; the automatic repair
// reaches it through the notices the provider runtime builds once, the Worker deltas through the session's relay.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const START_SOURCE = readDaemonGraphSource()
// RFC-399 B1: the lifecycle-invariant / stuck-task job bodies moved from the platform runner into
// their owner, task-execution `application/maintenanceJobs.ts`; the worker dispatches to them.
const WORKER_SOURCE = readFileSync(
  resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'application',
    'maintenanceJobs.ts',
  ),
  'utf8',
)
const MAINTENANCE_SOURCE = readFileSync(
  resolve(import.meta.dir, '..', 'src', 'platform', 'background', 'maintenanceService.ts'),
  'utf8',
)
const TASK_PROVIDER_RUNTIME_SOURCE = readFileSync(
  resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'composition',
    'providerRuntime.ts',
  ),
  'utf8',
)
const ALERT_NOTICES_SOURCE = readFileSync(
  resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'infrastructure',
    'taskLifecycleAlertNotices.ts',
  ),
  'utf8',
)
const TASK_PERIODIC_ROUNDS_SOURCE = readFileSync(
  resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'application',
    'periodicRounds.ts',
  ),
  'utf8',
)

function assemblySlice(startMarker: string, endMarker: string): string {
  const start = START_SOURCE.indexOf(startMarker)
  const end = START_SOURCE.indexOf(endMarker, start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return START_SOURCE.slice(start, end)
}

describe('RFC-244 lifecycle alert resolution boot wiring', () => {
  test('defines one tasks-list resolved broadcaster with the strict additive frame', () => {
    // RFC-671: the one builder is the notices' `resolved`, publishing on the application's tasks-list topic.
    expect(ALERT_NOTICES_SOURCE).toContain(
      "tasksList.publish({ type: 'lifecycle.alert.resolved', taskId })",
    )
    expect(ALERT_NOTICES_SOURCE).toContain('publishLifecycleAlertResolved(tasksList, taskId)')
    expect(START_SOURCE).not.toContain("type: 'lifecycle.alert.resolved'")
  })

  test('threads the same callback through Worker deltas and the direct auto-repair loop', () => {
    expect(
      WORKER_SOURCE.match(/onResolved: \(?taskId\)? => resolvedTaskIds\.push\(taskId\)/g),
    ).toHaveLength(2)
    expect(
      WORKER_SOURCE.match(/delta: \{ kind: 'lifecycle-alerts', alerts, resolvedTaskIds \}/g),
    ).toHaveLength(2)
    expect(MAINTENANCE_SOURCE).toContain(
      "if (delta.kind === 'lifecycle-alerts') options.onLifecycleDelta?.(delta)",
    )
    const workerConsumer = assemblySlice('onLifecycleDelta(delta) {', 'onIntentQueued(')
    // RFC-671: the session relays each Worker delta onto the application's tasks-list topic through the same writers
    // the notices use.
    expect(workerConsumer).toContain(
      'relayLifecycleAlertDelta(delta, application.realtimeTopics.tasksList)',
    )
    // The statistics learn of the same delta there; which tasks it marks: rfc739-statistics-change-signals.test.ts.
    expect(workerConsumer).toContain('runtime.observationProjection.alertsChanged(delta)')
    // RFC-739: the relay itself stands beside the notices; what it publishes is checked by
    // rfc671-tasks-list-topic-websocket-exit-boundary.test.ts.
    expect(ALERT_NOTICES_SOURCE).toContain(
      'for (const taskId of delta.resolvedTaskIds) publishLifecycleAlertResolved(tasksList, taskId)',
    )
    // RFC-349 moved the timer into the selected-provider TaskExecution
    // background participant. RFC-671: the runtime builds the one notices object and
    // passes it through the selected repair engine to the shared automatic command,
    // and the periodic round invokes that command.
    expect(
      TASK_PROVIDER_RUNTIME_SOURCE.match(
        /const lifecycleRepair = createTaskLifecycleAutoRepairCommand/g,
      ),
    ).toHaveLength(1)
    // RFC-388：唯一 runtime 工厂接同一个修复绑定
    // （合并前 SQLite 那半走 `bindTaskLifecycleRepair`，那是修复的第二份实现）。
    // 必须把同一份通知透传进去，否则告警解决不会推给前端。
    expect(
      TASK_PROVIDER_RUNTIME_SOURCE.match(
        /const lifecycleAlerts = createTaskLifecycleAlertNotices\(dependencies\.tasksList\)/g,
      ),
    ).toHaveLength(1)
    expect(
      TASK_PROVIDER_RUNTIME_SOURCE.match(
        /taskRoutes\.automaticRepair\(\{\s*resume,\s*notices: lifecycleAlerts,\s*\.\.\.dependencies\.lifecycleRepair,?\s*\}\)/g,
      ),
    ).toHaveLength(1)
    // RFC-737: the round is the daemon's `task-auto-repair` job; it runs that same command.
    expect(TASK_PROVIDER_RUNTIME_SOURCE).toMatch(
      /composeTaskPeriodicRounds\(\s*\{\s*lifecycleRepair,/,
    )
    expect(TASK_PERIODIC_ROUNDS_SOURCE).toContain('await dependencies.lifecycleRepair.run({')
  })
})
