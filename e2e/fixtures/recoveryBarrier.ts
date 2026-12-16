// RFC-707. Resolved by the E2E binary build only. The production factories,
// including the catch around the first wake and the real worker loop, still run.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRoomContinuation as room } from '../../packages/backend/src/modules/task-execution/application/drive/roomContinuation'
import { createHumanGateContinuationWorkerDefinition as worker } from '../../packages/backend/src/modules/collaboration/application/humanGateContinuationWorker'

export function createRoomContinuation(input: Parameters<typeof room>[0]) {
  const dir = process.env.AW_E2E_ROOM_BARRIER_DIR
  if (!dir) return room(input)
  let used = false
  return room({
    ...input,
    async gateContinuation(continuation) {
      const arm = join(dir, 'arm')
      if (!used && existsSync(arm) && readFileSync(arm, 'utf8') === continuation.taskId) {
        used = true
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
        if (process.env.AW_E2E_ROOM_FIRST_WAKE === 'throw')
          throw new Error('RFC-707 first room wake')
        const frozen = new Int32Array(new SharedArrayBuffer(4))
        for (;;) Atomics.wait(frozen, 0, 0)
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
