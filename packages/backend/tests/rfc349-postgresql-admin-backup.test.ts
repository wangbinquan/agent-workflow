// RFC-349 — the existing System Operations backup command must project to the
// live PostgreSQL provider adapter without exposing provider details publicly.
// RFC-716: the coordinator runs the backup use case (sweep → preparation → snapshot → publication with a receipt);
// the snapshot is the injected seam (`createBackup` before), so these cases assert the order and the inputs.

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createPostgresqlAdminBackupCoordinator,
  type CreatePostgresqlBackupSnapshotOptions,
} from '@/modules/system-operations/infrastructure/postgresqlAdminBackupCoordinator'
import type { BackupSnapshotPort } from '@/modules/system-operations/application/ports/backupOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { SCHEDULED_BACKUP_REQUEST } from '@/modules/system-operations/domain/backup'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'

/** 协调器只把它转交给资产工厂；本文件的判据都在协调器这一层，不碰任何一条查询。 */
const NEUTRAL_DATABASE = {} as PersistenceDb
/** 同理：运行时只是转交给（被 stub 掉的）快照的身份，不经它发任何 SQL。 */
const ADMIN_BACKUP_RUNTIME = {
  provider: 'postgresql',
  generationId: 'dbg_pg_admin_backup_01',
} as PostgresqlDatabaseRuntime

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'rfc349-pg-admin-backup-'))
  homes.push(path)
  return path
}

function recordingSnapshot(
  calls: string[],
  received: { kind: string; includeWorktrees: boolean }[],
): BackupSnapshotPort {
  return {
    provider: 'postgresql',
    source: () => ({ generationId: 'dbg_pg_admin_backup_01', pointerDigest: null }),
    async assemble(root, request) {
      calls.push('backup')
      received.push({ kind: request.kind, includeWorktrees: request.includeWorktrees })
      writeFileSync(join(root, 'manifest.json'), '{}')
      return {
        manifest: null,
        members: { db: true, config: true, skillsFiles: 2, workflows: 3, worktrees: null },
        snapshotAt: request.createdAt,
        sourceIntegrity: null,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  }
}

describe('RFC-349 PostgreSQL admin backup coordinator', () => {
  test('prepares application assets then requests one provider backup', async () => {
    const calls: string[] = []
    const received: { kind: string; includeWorktrees: boolean }[] = []
    const appHome = home()
    let options: CreatePostgresqlBackupSnapshotOptions | undefined
    const coordinator = createPostgresqlAdminBackupCoordinator({
      members: composeBackupArchiveMembers(),
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      contract: getLogicalSchemaContract(),
      runtime: ADMIN_BACKUP_RUNTIME,
      db: NEUTRAL_DATABASE,
      appHome,
      prepare() {
        calls.push('prepare')
      },
      snapshot(snapshotOptions) {
        options = snapshotOptions
        return recordingSnapshot(calls, received)
      },
    })

    const receipt = await coordinator.request({ includeWorktrees: true })
    expect(receipt).toMatchObject({
      contents: { workflows: 3, skills: 2, config: true, db: true },
      backupId: expect.stringMatching(/^bkp_/),
      archiveDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(receipt.path.startsWith(join(appHome, 'backups', 'agent-workflow-'))).toBe(true)
    expect(existsSync(`${receipt.path}.receipt.json`)).toBe(true)
    expect(calls).toEqual(['prepare', 'backup'])
    expect(received).toEqual([{ kind: 'manual', includeWorktrees: true }])
    expect(options).toMatchObject({ runtime: ADMIN_BACKUP_RUNTIME, appHome })
    // RFC-359 W9：应用侧资产由协调器用中立客户端装配一次，再交给 provider 快照。RFC-717: the members bootstrap bound
    // and the client they read reach the provider snapshot unchanged.
    expect(options?.db).toBe(NEUTRAL_DATABASE)
    expect(typeof options?.members.workflows.exportWorkflows).toBe('function')
    expect(typeof options?.members.worktrees.capture).toBe('function')
    expect(typeof options?.members.skills.contribute).toBe('function')
  })

  test('does not start a provider backup when preparation fails', async () => {
    const calls: string[] = []
    const coordinator = createPostgresqlAdminBackupCoordinator({
      members: composeBackupArchiveMembers(),
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      contract: getLogicalSchemaContract(),
      runtime: {
        provider: 'postgresql',
        generationId: 'dbg_pg_admin_backup_02',
      } as PostgresqlDatabaseRuntime,
      db: NEUTRAL_DATABASE,
      appHome: home(),
      prepare() {
        throw new Error('application backup preparation failed')
      },
      snapshot: () => recordingSnapshot(calls, []),
    })

    await expect(coordinator.request({ includeWorktrees: false })).rejects.toThrow(
      'application backup preparation failed',
    )
    expect(calls).toEqual([])
  })

  // RFC-426: the scheduled request reaches the provider backup with its kind. Before RFC-426 this coordinator dropped
  // the kind, so standalone PostgreSQL scheduled backups were written as manual `agent-workflow-*` archives.
  test('hands the scheduled kind and the worktree choice to the provider backup', async () => {
    const received: { kind: string; includeWorktrees: boolean }[] = []
    const appHome = home()
    const coordinator = createPostgresqlAdminBackupCoordinator({
      members: composeBackupArchiveMembers(),
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      contract: getLogicalSchemaContract(),
      runtime: ADMIN_BACKUP_RUNTIME,
      db: NEUTRAL_DATABASE,
      appHome,
      snapshot: () => recordingSnapshot([], received),
    })
    const scheduled = await coordinator.request(SCHEDULED_BACKUP_REQUEST)
    await coordinator.request({ includeWorktrees: true })
    expect(received).toEqual([
      { kind: 'scheduled', includeWorktrees: false },
      { kind: 'manual', includeWorktrees: true },
    ])
    expect(scheduled.path.startsWith(join(appHome, 'backups', 'scheduled-'))).toBe(true)
  })
})
