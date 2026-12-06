// RFC-663 — a task command context for tests that call the task route operations directly.
//
// Production contexts come from identity-access through the route (`TaskCommandContextFactory`); the commands only
// read the three ids, so a direct caller supplies a context shaped like one. Every call gets a fresh operation id: a
// node retry names its generation and its event group after it, and two retries of one task must not share them.
import { ulid } from 'ulid'
import type { RequestAuthority } from '@/modules/identity-access/public/participants'
import type {
  TaskCommandContext,
  TaskCommandTransport,
} from '@/modules/task-execution/application/ports/taskCommandContext'

export function testTaskCommandContext(
  transport: TaskCommandTransport = 'http',
): TaskCommandContext {
  const operationId = ulid()
  return Object.freeze({
    operation: Object.freeze({
      authority: Object.freeze({}) as RequestAuthority,
      operationId,
      correlationId: operationId,
      now: Date.now(),
    }),
    transport,
  })
}
