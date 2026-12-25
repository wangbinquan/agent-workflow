// RFC-213 — what the operator reads when the database is damaged and the daemon refuses to start. RFC-739: beside the guidance for
// a schema that drifted; the start program prints whichever applies.
import { Paths } from '@/platform/configuration/installationPaths'
import { recoveryCandidateLines } from './backupGuidance'

interface DbCorruptionFailure extends Error {
  readonly dbPath: string
  readonly checkErrors: readonly string[]
  /** RFC-716: why the forensic copy of the corrupt database was not written (the guidance still prints). */
  readonly forensicCopyFailure?: unknown
}

function isDbCorruptionFailure(error: unknown): error is DbCorruptionFailure {
  return (
    error instanceof Error &&
    error.name === 'DbCorruptionError' &&
    'dbPath' in error &&
    typeof error.dbPath === 'string' &&
    'checkErrors' in error &&
    Array.isArray(error.checkErrors) &&
    error.checkErrors.every((entry) => typeof entry === 'string')
  )
}

/** Null when the failure is another one. Otherwise the available backups and the exact restore command. RFC-716: the candidates
 * come from the receipt catalog — verified restorable archives first, receipt-less ones after them, and forensic copies (the raw
 * copy of a corrupt database), configuration-only copies and damaged archives listed apart, never in "Recover with:". */
export function databaseCorruptionGuidance(error: unknown): string | null {
  if (!isDbCorruptionFailure(error)) return null
  const lines = [
    '',
    '✖ agent-workflow: database corruption detected — refusing to start.',
    `  db:          ${error.dbPath}`,
    `  quick_check: ${error.checkErrors.slice(0, 3).join('; ')}`,
    '',
  ]
  if (typeof error.forensicCopyFailure === 'string' && error.forensicCopyFailure !== '')
    lines.push(
      `  (the forensic copy of this database was not written: ${error.forensicCopyFailure})`,
      '',
    )
  const candidates = recoveryCandidates()
  lines.push(...candidates.lines)
  if (candidates.recommended === null) {
    lines.push(`  No restorable backup found under ${Paths.backupsDir}.`)
    lines.push('  If you have a backup tarball elsewhere: agent-workflow restore <tarball>')
  } else {
    lines.push('')
    lines.push(`  Recover with: agent-workflow restore ${candidates.recommended}`)
  }
  lines.push('  (Last resort, unsafe: AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK=1 agent-workflow start)')
  lines.push('')
  return lines.join('\n')
}

function recoveryCandidates(): ReturnType<typeof recoveryCandidateLines> {
  try {
    return recoveryCandidateLines(Paths.root)
  } catch {
    // No backups folder, or a catalog that cannot be read: the rest of the guidance still helps.
    return { lines: [], recommended: null }
  }
}
