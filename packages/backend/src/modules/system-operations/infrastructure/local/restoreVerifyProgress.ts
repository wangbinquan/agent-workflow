// RFC-715 follow-up (found by the RFC-717 research, its D1) — verification's progress, kept in the operation's work
// directory (`restore-operations/<op>/work/verify-progress.json`).
//
// Verify counts the restored rows against the staged receipt, then each owner normalizes the restored state in its own
// transaction (interrupting a running task writes its events). A restore interrupted after a normalization committed
// used to resume into the count again — which that normalization had changed (`row count of committed_event_aggregate_heads
// is 1, staged 0`) — so it could never verify; on PostgreSQL, where a replaced operation can neither be canceled nor
// rolled back, the installation was wedged. The count is recorded once it passed and each owner's counters once its
// transaction committed: a resume skips both, and reports the counters of every attempt.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { RestoreNormalizationParticipant } from '../../application/ports/restoreNormalization'
import { flushEpochFile, syncEpochDirectory } from '../epochSwitch/fileJournal'
import { RestoreVerificationError } from './restoreBinding'

const PROGRESS_FILE = 'verify-progress.json'

const VerifyProgressSchema = z
  .object({
    progressVersion: z.literal(1),
    /** The generation the progress belongs to (a different one starts over). */
    generationId: z.string().min(1),
    counted: z.boolean(),
    /** Each owner's counters, once its normalization transaction committed. */
    normalized: z.record(z.string(), z.record(z.string(), z.number().int())),
  })
  .strict()
type VerifyProgress = z.infer<typeof VerifyProgressSchema>

function readProgress(workDirectory: string, generationId: string): VerifyProgress {
  const fresh: VerifyProgress = { progressVersion: 1, generationId, counted: false, normalized: {} }
  const path = join(workDirectory, PROGRESS_FILE)
  if (!existsSync(path)) return fresh
  const parsed = VerifyProgressSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  return parsed.success && parsed.data.generationId === generationId ? parsed.data : fresh
}

function writeProgress(workDirectory: string, progress: VerifyProgress): void {
  const path = join(workDirectory, PROGRESS_FILE)
  const temporary = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(progress), 'utf8')
  try {
    flushEpochFile(temporary)
    renameSync(temporary, path)
    syncEpochDirectory(workDirectory)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** The operation is verified: its cleanup drops the progress with the rest of the staging. */
export function clearRestoreVerifyProgress(workDirectory: string): void {
  rmSync(join(workDirectory, PROGRESS_FILE), { force: true })
}

/**
 * Verify's count and the owners' normalization, resumable: the count against the staged receipt runs until it has
 * passed once for this generation; each owner normalizes in its own transaction until it has committed once. Returns
 * the owners' counters (`<owner>.<counter>`) over every attempt.
 */
export async function verifyRestoredCountsAndNormalize(input: {
  readonly workDirectory: string
  readonly generationId: string
  readonly stagedRows: Readonly<Record<string, number>>
  count(): Promise<Record<string, number>> | Record<string, number>
  readonly participants: readonly RestoreNormalizationParticipant[]
  normalize(participant: RestoreNormalizationParticipant): Promise<Record<string, number>>
  checkpoint(point: string): Promise<void>
}): Promise<Record<string, number>> {
  let progress = readProgress(input.workDirectory, input.generationId)
  if (!progress.counted) {
    const counted = await input.count()
    for (const [table, rows] of Object.entries(input.stagedRows))
      if (counted[table] !== rows)
        throw new RestoreVerificationError(
          `row count of ${table} is ${counted[table] ?? 'missing'}, staged ${rows}`,
        )
    progress = { ...progress, counted: true }
    writeProgress(input.workDirectory, progress)
  }
  await input.checkpoint('restore-verify-counted')
  for (const participant of input.participants) {
    if (progress.normalized[participant.name] === undefined) {
      const counters = await input.normalize(participant)
      // The owner's transaction committed and its counters are not recorded: a resume from here normalizes it again,
      // and must not count again (review 2026-12-22, F63).
      await input.checkpoint(`restore-verify-committed-${participant.name}`)
      progress = {
        ...progress,
        normalized: { ...progress.normalized, [participant.name]: counters },
      }
      writeProgress(input.workDirectory, progress)
    }
    await input.checkpoint(`restore-verify-normalized-${participant.name}`)
  }
  const normalized: Record<string, number> = {}
  for (const participant of input.participants)
    for (const [key, value] of Object.entries(progress.normalized[participant.name] ?? {}))
      normalized[`${participant.name}.${key}`] = value
  return normalized
}
