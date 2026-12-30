// RFC-716 — the backup use cases of a standalone installation, put together: the local backups directory (publication,
// catalog, attempt records, sweep), the SQLite raw copies, the provider's snapshot (when the assembly has a live
// database) and RFC-398's env-gated test checkpoint (the kill matrix's barriers and injected failures; no I/O without
// `AGENT_WORKFLOW_TEST_EPOCH_UPGRADE`). Composition only re-exports these.
import { ulid } from 'ulid'
import { createLogger } from '@/platform/logging/logger'
import { createBackupOperations, type BackupOperations } from '../../application/backupOperations'
import type { BackupSnapshotPort } from '../../application/ports/backupOperations'
import { autoUpgradeTestFailure } from './autoUpgradeTestFailure'
import { autoUpgradeTestCheckpoint } from './autoUpgradeTestHooks'
import { createLocalBackupStore } from './backupCatalog'
import { createSqliteRawCopyPort } from './sqliteBackupSnapshot'

/** RFC-398's env-gated hooks at every publication phase boundary: a barrier, and an injected failure. */
export async function backupTestCheckpoint(point: string): Promise<void> {
  await autoUpgradeTestCheckpoint(point)
  if (autoUpgradeTestFailure(point)) throw new Error(`test failure injected at ${point}`)
}

export function createLocalBackupOperations(input: {
  readonly appHome: string
  readonly snapshot?: () => BackupSnapshotPort | Promise<BackupSnapshotPort>
  readonly prepare?: () => Promise<void>
  /** `backupOnMigration` (default true). */
  readonly preMigrationEnabled?: boolean
  readonly checkpoint?: (point: string) => Promise<void>
  readonly now?: () => number
  readonly legacyCheckBudget?: { readonly bytes: number; readonly ms: number }
}): BackupOperations {
  const now = input.now ?? Date.now
  return createBackupOperations({
    store: createLocalBackupStore({
      appHome: input.appHome,
      checkpoint: input.checkpoint ?? backupTestCheckpoint,
      now,
    }),
    ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
    ...(input.prepare === undefined ? {} : { prepare: input.prepare }),
    raw: createSqliteRawCopyPort(input.appHome),
    preMigrationEnabled: input.preMigrationEnabled !== false,
    ...(input.legacyCheckBudget === undefined
      ? {}
      : { legacyCheckBudget: input.legacyCheckBudget }),
    newBackupId: () => `bkp_${ulid()}`,
    now,
    log: createLogger('backup'),
  })
}

/**
 * RFC-716 — the daemon start's sweep (lock held, nothing served yet, before RFC-715's restore step so a resumed restore's
 * new safety copies find the disk freed): every stale backup temporary, the HTTP upload area and RFC-715's restore
 * temporaries. A sweep problem never stops the boot.
 */
export function sweepBackupTemporariesAtStart(appHome: string): void {
  const log = createLogger('backup')
  try {
    const swept = createLocalBackupOperations({ appHome }).sweep({ underDaemonLock: true })
    if (swept.removed + swept.interrupted + swept.rolledForward + swept.uploads > 0)
      log.warn('swept stale backup temporaries at start', { ...swept })
  } catch (error) {
    log.warn('backup temporaries could not be swept at start', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
