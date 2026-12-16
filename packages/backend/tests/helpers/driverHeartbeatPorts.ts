// RFC-711 (RFC-294 S20, task-execution) — the owner heartbeats are each driver lifecycle port's own (one port per
// application in production, stopped by the task-execution background's terminal stop and close). Test helpers build
// ports no background stops (`createDatabaseTaskDriverLifecyclePort`, and the helpers composing a provider runtime or a
// task-execution bundle by hand), so they record each one here; the helpers' isolation hook and the shared app pool's
// per-test reset stop what those ports still hold, as the removed process-wide hook did. Type-only
// imports: the pool reset loads this file at preload time.
import type { TaskDriverLifecycle } from '@/modules/task-execution/infrastructure/taskDriverLifecycle'

const ports = new Set<Pick<TaskDriverLifecycle, 'stop'>>()

/** Record a port a test helper built (returned unchanged). */
export function trackTestDriverLifecycle<T extends Pick<TaskDriverLifecycle, 'stop'>>(port: T): T {
  ports.add(port)
  return port
}

/** Stop every heartbeat the recorded ports still hold, and forget the ports. */
export function stopTestDriverHeartbeats(): void {
  for (const port of ports) port.stop()
  ports.clear()
}
