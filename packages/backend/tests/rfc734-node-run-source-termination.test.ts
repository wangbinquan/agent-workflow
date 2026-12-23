// RFC-734 — locks the whole table behind `assertNodeRunSourceTerminationAdmission` when the rule moves from
// `platform/persistence/nodeRunLifecycleCore.ts` into task-execution's domain.
//
// While the MR/PR of a task is closed or merged, a node run may still settle, but it may not become live again. The tests
// around it (RFC-303, RFC-326) only move rows to `pending` and `running`: they still passed when `awaiting_review` or
// `awaiting_human` was taken out of the refused statuses.
import { NODE_RUN_STATUS, type NodeRunStatus } from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'

import { assertNodeRunSourceTerminationAdmission } from '@/modules/task-execution/public/queries'
import { ConflictError } from '@/platform/errors/domainErrors'

/** Every status a node run can have, and whether a fenced task refuses the move to it. */
const REFUSED: Readonly<Record<NodeRunStatus, boolean>> = {
  pending: true,
  running: true,
  awaiting_review: true,
  awaiting_human: true,
  done: false,
  failed: false,
  canceled: false,
  interrupted: false,
  skipped: false,
  exhausted: false,
}

function refusal(fence: 'closed' | 'merged' | null, to: NodeRunStatus): ConflictError | null {
  try {
    assertNodeRunSourceTerminationAdmission('task-1', fence, to)
    return null
  } catch (error) {
    if (error instanceof ConflictError) return error
    throw error
  }
}

describe('RFC-734 a node run of a task whose MR/PR is closed or merged', () => {
  test('the table names every status', () => {
    expect(Object.keys(REFUSED).sort()).toEqual([...NODE_RUN_STATUS].sort())
  })

  for (const to of NODE_RUN_STATUS) {
    test(`${to}: ${REFUSED[to] ? 'refused' : 'allowed'}`, () => {
      expect(refusal(null, to)).toBeNull()
      for (const fence of ['closed', 'merged'] as const) {
        const error = refusal(fence, to)
        expect(error?.code ?? null).toBe(REFUSED[to] ? `task-source-terminal-${fence}` : null)
        if (error !== null) {
          expect(error.message).toBe(
            `task task-1 is fenced by an MR/PR ${fence} event; cannot move a node run to ${to}`,
          )
        }
      }
    })
  }
})
