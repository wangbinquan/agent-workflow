// Explicit fixture selections for pure frontier tests. Provider tests inject the real table reader.
import { deriveFrontier as deriveWithSelection } from '@/modules/task-execution/engine/scope/dagFrontier'
export type { Frontier, FrontierRunRow } from '@/modules/task-execution/engine/scope/dagFrontier'
type Arguments =
  Parameters<typeof deriveWithSelection> extends [unknown, unknown, ...infer Rest] ? Rest : never
/** The newest run of each node in one round of a wrapper's body, as the table reader finds them. */
export const newestInFrame = (
  rows: Parameters<typeof deriveWithSelection>[2],
): Parameters<typeof deriveWithSelection>[0] => ({
  async currentInFrame(_taskId, frame) {
    const newest = new Map<string, (typeof rows)[number]>()
    for (const row of rows) {
      if (
        row.parentNodeRunId === null &&
        row.containerRunId === frame.containerRunId &&
        row.iteration === frame.iteration &&
        row.seq >= (newest.get(row.nodeId)?.seq ?? row.seq)
      )
        newest.set(row.nodeId, row)
    }
    return newest
  },
})
export async function deriveFrontier(...[input, ...rest]: Arguments) {
  // Legacy test builders used monotonic IDs; allocate fixture seq once, before invoking production.
  const ids = [...new Set(input.map((row) => row.id))].sort()
  const rows = input.map((row) => ({ ...row, seq: row.seq ?? ids.indexOf(row.id) + 1 }))
  return deriveWithSelection(newestInFrame(rows), 'frontier-fixture', rows, ...rest)
}
