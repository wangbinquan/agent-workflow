import { copyPortArchive } from '@/platform/content/locations/portArchive'
import type { NodeExecutionPersistence } from './ports/nodeExecutionPersistence'
import type { WrapperDataPort, WrapperOutputValue } from './ports/wrapperData'

/** One output a run has recorded; null when it recorded none under that name. */
export async function readRunOutput(
  persistence: Pick<NodeExecutionPersistence, 'listOutputs'>,
  runId: string,
  portName: string,
): Promise<WrapperOutputValue | null> {
  const row = (await persistence.listOutputs(runId)).find((output) => output.portName === portName)
  return row === undefined
    ? null
    : {
        content: row.content,
        kind: row.kind,
        archiveJson: copyPortArchive(row.archiveJson),
        active: row.active,
      }
}

/** The row a wrapper records for one of its outputs: open unless it says otherwise. */
export function wrapperOutputRow(input: Parameters<WrapperDataPort['upsertOutput']>[0]) {
  return {
    portName: input.portName,
    content: input.content,
    kind: input.kind ?? null,
    archiveJson: copyPortArchive(input.archiveJson ?? null),
    active: input.active ?? true,
  }
}
