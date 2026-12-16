// RFC-707. Resolved by the E2E binary build only. The production factories,
// including the catch around the first wake and the real worker loop, still run.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRoomContinuation as room } from '../../packages/backend/src/modules/task-execution/application/drive/roomContinuation'
import { createHumanGateContinuationWorkerDefinition as worker } from '../../packages/backend/src/modules/collaboration/application/humanGateContinuationWorker'

export function createRoomContinuation(input: Parameters<typeof room>[0]) {
  const dir = process.env.AW_E2E_ROOM_BARRIER_DIR
  if (!dir) return room(input)
  let original: string | undefined
  let count = 0
  return room({
    ...input,
    async gateContinuation(continuation) {
      const arm = join(dir, 'arm')
      if (!original && existsSync(arm) && readFileSync(arm, 'utf8') === continuation.taskId) {
        original = continuation.continuationRef
        const marker = join(dir, 'room.committed.json')
        writeFileSync(
          marker + '.tmp',
          JSON.stringify({
            kind: 'room',
            taskId: continuation.taskId,
            operationId: continuation.continuationRef,
            committedAt: Date.now(),
          }),
        )
        renameSync(marker + '.tmp', marker)
      }
      if (original !== continuation.continuationRef) return input.gateContinuation(continuation)
      const attempt = ++count
      appendFileSync(join(dir, 'wakes.jsonl'), JSON.stringify(continuation) + '\n')
      const fault = process.env.AW_E2E_ROOM_FIRST_WAKE
      if (fault === 'freeze') {
        const frozen = new Int32Array(new SharedArrayBuffer(4))
        for (;;) Atomics.wait(frozen, 0, 0)
      }
      if (fault === 'exhaust' || (fault === 'throw' && attempt === 1))
        throw new Error('injected room wake failure')
      if (fault === 'late' && attempt === 1) {
        // Keep the original caller alive while the independent loop claims the intent.
        const deadline = Date.now() + 30_000
        while (!existsSync(join(dir, 'release'))) {
          if (Date.now() > deadline) throw new Error('release of late room wake timed out')
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        try {
          await input.gateContinuation(continuation)
        } finally {
          writeFileSync(join(dir, 'late-returned'), continuation.continuationRef)
        }
        return
      }
      return input.gateContinuation(continuation)
    },
  })
}

export function createHumanGateContinuationWorkerDefinition(input: Parameters<typeof worker>[0]) {
  const dir = process.env.AW_E2E_ROOM_BARRIER_DIR
  if (!dir || process.env.AW_E2E_ROOM_FIRST_WAKE !== 'throw') return worker(input)
  // The next list invocation witnesses completion of the previous serial cycle.
  type Ref = Parameters<typeof input.drive>[0]
  let cycle: { pending: readonly Ref[]; driven: Ref[] } | undefined
  return worker({
    ...input,
    async listPending() {
      if (cycle) appendFileSync(join(dir, 'cycles.jsonl'), JSON.stringify(cycle) + '\n')
      const pending = await input.listPending()
      if (existsSync(join(dir, 'room.committed.json'))) cycle = { pending, driven: [] }
      return pending
    },
    async drive(ref) {
      cycle?.driven.push(ref)
      await input.drive(ref)
    },
  })
}
