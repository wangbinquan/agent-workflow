// RFC-714 — the statements one piece of work issues, apart from everything else that runs on the same database.
//
// Why this helper exists: "a quiet sweep writes nothing" was asserted over the whole connection, and a task engine
// launched by the sweep before it renews its owner lease on its own clock. SQLite never hit the window; the slower
// PostgreSQL half did, on every nightly run. Leaving the engine's tables out of the oracle would hide a sweep that wrote
// them; the frame below attributes each statement to the work that issued it instead, so the oracle stays "nothing".
import { AsyncLocalStorage } from 'node:async_hooks'
import type { StatementFilter, StatementRecording } from './statementRecorder'

const frames = new AsyncLocalStorage<object>()

export interface OwnStatements<T> extends Pick<StatementRecording, 'dispatched' | 'statements'> {
  readonly result: T
}

/**
 * Run `work` and return its result with the statements it issued itself, including what it started before it settled.
 * Each call has its own frame: background work an earlier call started still belongs to that call, not to this one.
 */
export async function recordOwnStatements<T>(
  harness: { recordStatements(keeps?: StatementFilter): StatementRecording },
  work: () => Promise<T>,
): Promise<OwnStatements<T>> {
  const frame = {}
  const recording = harness.recordStatements(() => frames.getStore() === frame)
  try {
    const result = await frames.run(frame, work)
    return { result, statements: recording.statements, dispatched: recording.dispatched }
  } finally {
    recording.stop()
  }
}
