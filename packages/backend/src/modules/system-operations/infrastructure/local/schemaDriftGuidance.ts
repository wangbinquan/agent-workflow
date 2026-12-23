// RFC-275 operator guidance shared by start and manual migrate.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { SchemaHistoryError } from '@/platform/persistence/schema/history/types'
import { Paths } from '@/platform/configuration/installationPaths'
import { recoveryCandidateLines } from './backupGuidance'

function databaseLocation(): string {
  if (!existsSync(Paths.databaseGenerationPointer)) return Paths.db
  const pointer = readGenerationPointerV2(Paths.databaseGenerationPointer).payload
  return pointer.database.kind === 'sqlite-file'
    ? resolve(Paths.root, pointer.database.relativePath)
    : `${pointer.database.profileRef} (generation: ${pointer.generationId})`
}

export function schemaDriftGuidance(error: unknown): string | null {
  if (
    !(error instanceof SchemaHistoryError) ||
    !['receipt-mismatch', 'physical-drift'].includes(error.code)
  )
    return null
  const receipt = error.code === 'receipt-mismatch'
  return [
    '',
    '✖ agent-workflow: database schema drift detected — refusing to start.',
    `  db:    ${databaseLocation()}`,
    `  stage: ${receipt ? 'schema-history-receipt-preflight' : 'schema-history-catalog-admission'}`,
    '  differences:',
    `    - ${receipt ? `aw_meta_schema_history receipt differs: ${error.message}` : error.message}`,
    '',
    '  Safe recovery options:',
    '    1. Restore a verified backup.',
    '    2. If this is a disposable development database, recreate it.',
    '    3. If the schema change is intentional, add a new forward migration.',
    '',
    '  Do not edit aw_meta_schema_history or rewrite an already-applied schema history version.',
    `  Backups: ${join(Paths.root, 'backups')}`,
    ...recoveryLines(),
    '',
  ].join('\n')
}

/** RFC-716: the newest verified restorable backups first (never a forensic, configuration-only or damaged archive). */
function recoveryLines(): string[] {
  try {
    const candidates = recoveryCandidateLines(Paths.root)
    return [
      ...candidates.lines,
      ...(candidates.recommended === null
        ? ['  No restorable backup found.']
        : [`  Restore with: agent-workflow restore ${candidates.recommended}`]),
    ]
  } catch {
    return []
  }
}
