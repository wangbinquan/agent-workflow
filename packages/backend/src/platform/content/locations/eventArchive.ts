import { join } from 'node:path'

export function eventArchivePath(logsDir: string, taskId: string, nodeRunId: string): string {
  return join(logsDir, taskId, `${nodeRunId}.jsonl`)
}
export function eventArchiveChunkPath(nodeRunId: string, firstId: number, lastId: number): string {
  return `${nodeRunId}.events/${firstId}-${lastId}.jsonl`
}
export function hostedEventArchiveReference(id: string): string {
  return `aw-event-archive:${id}`
}
export function eventAppendJournal(path: string): string {
  return `${path}.append-journal.json`
}
