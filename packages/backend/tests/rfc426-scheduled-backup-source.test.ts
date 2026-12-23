// RFC-426: a scheduled backup is the deployment's backup asked for `SCHEDULED_BACKUP_REQUEST` (the rotatable `scheduled`
// family without worktrees, `docs/disaster-recovery.md` §1.2 / §6), and the daemon's backup ticker only keeps the beat.
// SQLite keeps its in-process snapshot (moved from the ticker into the SQLite recovery adapter, still without the backup
// preparation step). The PostgreSQL side — hosted platform backup, local coordinator, the scheduled kind reaching the
// provider backup — is locked next to its fixtures in `rfc349-postgresql-system-operations-composition`,
// `rfc349-postgresql-admin-backup` and `rfc349-postgresql-provider-backup`.
// RFC-715: the SQLite adapter is backup-only (`createLegacyPlatformBackupAdapter`); its restore half became the restore
// operation coordinator, so the adapter no longer takes restore inputs (artifacts, lock / database paths, migrations).
// RFC-716: the adapter is gone — the SQLite coordinator is `createLocalBackupCoordinator` over the backup use case,
// built with `scheduledPreparation: false` (the scheduled backup still skips the preparation participant).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { openDb } from './helpers/sqliteDatabase'
import { composeSystemOperations } from '@/modules/system-operations/composition'
import { createLocalBackupCoordinator } from '@/modules/system-operations/application/backupOperations'
import type { BackupSnapshotPort } from '@/modules/system-operations/application/ports/backupOperations'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import { readManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
import { extractTarGz } from '@/platform/persistence/archive'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

describe('RFC-426 SQLite: the scheduled backup stays an in-process snapshot', () => {
  test('the coordinator passes the request kind and snapshots scheduled backups without preparation', async () => {
    const appHome = tempRoot('rfc426-coordinator-')
    const calls: { kind: string; includeWorktrees: boolean }[] = []
    let prepared = 0
    const snapshot: BackupSnapshotPort = {
      provider: 'sqlite',
      source: () => ({ generationId: null, pointerDigest: null }),
      async assemble(root, request) {
        calls.push({ kind: request.kind, includeWorktrees: request.includeWorktrees })
        writeFileSync(join(root, 'db.sqlite'), 'fixture')
        return {
          manifest: null,
          members: { db: true, config: false, skillsFiles: 0, workflows: 0, worktrees: null },
          snapshotAt: null,
          sourceIntegrity: null,
          source: null,
          migration: null,
          pairedWith: null,
        }
      },
    }
    const coordinator = createLocalBackupCoordinator(
      createLocalBackupOperations({
        appHome,
        snapshot: () => snapshot,
        prepare: async () => {
          prepared += 1
        },
        checkpoint: async () => undefined,
      }),
      { scheduledPreparation: false },
    )

    const manual = await coordinator.backup.request({ includeWorktrees: true, kind: 'manual' })
    const scheduled = (await coordinator.scheduledBackup()) as { readonly path: string }
    expect(calls).toEqual([
      { kind: 'manual', includeWorktrees: true },
      { kind: 'scheduled', includeWorktrees: false },
    ])
    expect(basename(manual.path).startsWith('agent-workflow-')).toBe(true)
    expect(basename(scheduled.path).startsWith('scheduled-')).toBe(true)
    // Unchanged by RFC-426: only the requested (manual) path runs the preparation step.
    expect(prepared).toBe(1)
  })

  test('a real SQLite module writes a scheduled-* archive without worktrees', async () => {
    const appHome = tempRoot('rfc426-sqlite-')
    const db = openDb({ path: join(appHome, 'db.sqlite') })
    let prepared = 0
    try {
      const module = composeSystemOperations({
        members: composeBackupArchiveMembers(),
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        db,
        secretBox: undefined,
        repositoryBackupPreparation: {
          async prepare() {
            prepared += 1
            return { sealed: 0, linked: 0, scrubbed: 0 }
          },
        },
        appHome,
      })
      const result = (await module.scheduledBackup()) as { readonly path: string }
      expect(basename(result.path).startsWith('scheduled-')).toBe(true)
      const extracted = tempRoot('rfc426-sqlite-out-')
      await extractTarGz(result.path, extracted)
      expect(existsSync(join(extracted, 'worktrees'))).toBe(false)
      expect(readManifest(extracted)).toMatchObject({ kind: 'scheduled', includesWorktrees: false })
      expect(prepared).toBe(0)
    } finally {
      ;(db as unknown as { $client: { close(): void } }).$client.close()
    }
  })
})
