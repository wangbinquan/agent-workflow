import { memoryIds } from '../generic/references'
import { valuesByColumnName } from '../generic/preserved'
import { alignmentRule, danglingReference, resolveAlignment } from './common'

export const memoriesRule = alignmentRule('memories', [memoryIds.key], (row, ctx) => {
  // Epoch 1 did not record which memory a candidate was compared with. A row without the column is set aside, not loaded.
  const values = { ...valuesByColumnName(row, ctx), reference_memory_id: null }
  const dangling = ['supersedes_id', 'superseded_by_id'].filter((column) =>
    danglingReference(row, column, memoryIds.key, ctx),
  )
  if (!dangling.length) {
    ctx.out.row(row.table, values, row)
    return
  }
  resolveAlignment(
    row,
    { ...values, ...Object.fromEntries(dangling.map((column) => [column, null])) },
    'v2-memory-supersession-detached',
    {
      pointers: Object.fromEntries(
        dangling.map((column) => [column, row.values[column] as string]),
      ),
    },
    ctx,
  )
})
