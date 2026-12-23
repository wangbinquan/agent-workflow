// Every id the source draws, whether it calls `ulid()` or a factory it made with `monotonicFactory()` when it was loaded.
//
// Import this file before any source: a factory that exists before the `ulid` module is replaced is out of reach (the
// question entries have one, `infrastructure/questions/taskQuestionEntries.ts`). Ids stay real ones; a recorder hears of a
// draw through `observeIds`.
import { mock } from 'bun:test'
import * as ulidModule from 'ulid'

// Monotonic, so two ids drawn in one millisecond sort in draw order: the code sorts entries and reruns by id, and a random
// order inside the millisecond would reorder its `IN (...)` lists from run to run.
const nextId = ulidModule.monotonicFactory()

let onDraw: ((seeded: boolean) => string | undefined) | null = null
/** `listener` hears of every draw the source makes itself; the id it answers, if any, is the one the source gets. */
export function observeIds(listener: (seeded: boolean) => string | undefined): void {
  onDraw = listener
}

/** The caller of the draw stands under `packages/backend/src/`. */
function drawnBySource(): boolean {
  const frames = (new Error().stack ?? '').replaceAll('\\', '/').split('\n')
  const caller = frames.find(
    (f) => f.includes('/packages/backend/') && !f.includes('/observedIds.'),
  )
  return caller !== undefined && caller.includes('/packages/backend/src/')
}

const draw = (seedTime?: number): string => {
  const given = onDraw !== null && drawnBySource() ? onDraw(seedTime !== undefined) : undefined
  return given ?? nextId(seedTime)
}
mock.module('ulid', () => ({ ...ulidModule, ulid: draw, monotonicFactory: () => draw }))
