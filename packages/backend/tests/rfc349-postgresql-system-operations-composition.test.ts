import type { DatabaseConfig } from '@agent-workflow/shared'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composePostgresqlSystemOperations,
  createPostgresqlAdminBackupCoordinator,
  STAGED_RESTORES_ONLY,
} from '@/modules/system-operations/composition'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { PostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { AdminBackupCoordinatorPort } from '@/modules/system-operations/application/ports/adminBackupCoordinator'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'

const roots: string[] = []
// Shared by the composition cases below; the runtime is an opaque identity — no case issues SQL through it.
const RUNTIME = {
  provider: 'postgresql',
  generationId: 'dbg_postgresql_composition_01',
} as PostgresqlDatabaseRuntime
const DATABASE_CONFIG = {
  provider: 'postgresql',
  urlEnv: 'COMPOSITION_DATABASE_URL',
  poolMax: 16,
  connectTimeoutMs: 10_000,
  statementTimeoutMs: 60_000,
  idleTimeoutMs: 30_000,
} satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>
const DIGEST = `sha256:${'a'.repeat(64)}`

function composeFixture(input: {
  readonly backup?: AdminBackupCoordinatorPort
  readonly prepare: () => Promise<{ sealed: number; linked: number; scrubbed: number }>
}) {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc426-pg-system-operations-'))
  roots.push(appHome)
  const selected = input.backup
  return composePostgresqlSystemOperations({
    members: composeBackupArchiveMembers(),
    schemaHistory: persistenceSchemaBinding.history,
    headContract: getLogicalSchemaContract(),
    runtime: RUNTIME,
    db: {} as PersistenceDb,
    // RFC-432: the deployment selects a coordinator factory; the hosted one returns its platform backup.
    backup: selected === undefined ? createPostgresqlAdminBackupCoordinator : () => selected,
    restore: STAGED_RESTORES_ONLY,
    databaseConfig: DATABASE_CONFIG,
    appHome,
    contract: { digest: DIGEST } as LogicalSchemaContract,
    plan: { contractDigest: DIGEST } as PostgresqlSchemaPlan,
    repositoryBackupPreparation: { prepare: input.prepare },
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('RFC-349 PostgreSQL System Operations composition', () => {
  // RFC-715: the PostgreSQL module no longer exposes a post-open pending-restore hook (it applied a staged restore
  // after the boot had installed a fresh schema into the empty target — research M8); the restore step runs before the
  // database is prepared, and the recovery surface reads the restore operation journal.
  test('mounts one recovery surface and no post-open restore hook', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-pg-system-operations-'))
    roots.push(appHome)
    const contract = { digest: DIGEST } as LogicalSchemaContract
    const plan = { contractDigest: DIGEST } as PostgresqlSchemaPlan

    const systemOperations = composePostgresqlSystemOperations({
      members: composeBackupArchiveMembers(),
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      runtime: RUNTIME,
      db: {} as PersistenceDb,
      databaseConfig: DATABASE_CONFIG,
      appHome,
      contract,
      plan,
      backup: createPostgresqlAdminBackupCoordinator,
      restore: STAGED_RESTORES_ONLY,
      repositoryBackupPreparation: {
        async prepare() {
          return { sealed: 0, linked: 0, scrubbed: 0 }
        },
      },
    })

    expect(String(systemOperations.operations.requestBackup.id)).toBe(
      'system-operations.request-backup.v1',
    )
    expect(String(systemOperations.operations.stageRestore.id)).toBe(
      'system-operations.stage-restore.v1',
    )
    expect('applyPendingRestore' in systemOperations).toBe(false)
    await expect(
      systemOperations.application.queries.getRecoveryStatus.execute(
        {} as Parameters<typeof systemOperations.application.queries.getRecoveryStatus.execute>[0],
      ),
    ).resolves.toEqual({ pending: null, failed: [], operation: null })
  })

  test('rejects a schema plan from another logical contract', () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-pg-system-operations-mismatch-'))
    roots.push(appHome)
    expect(() =>
      composePostgresqlSystemOperations({
        members: composeBackupArchiveMembers(),
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        runtime: {
          provider: 'postgresql',
          generationId: 'dbg_postgresql_composition_01',
        } as PostgresqlDatabaseRuntime,
        db: {} as PersistenceDb,
        databaseConfig: {
          provider: 'postgresql',
          urlEnv: 'COMPOSITION_DATABASE_URL',
          poolMax: 16,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 60_000,
          idleTimeoutMs: 30_000,
        },
        appHome,
        contract: { digest: `sha256:${'a'.repeat(64)}` } as LogicalSchemaContract,
        plan: { contractDigest: `sha256:${'b'.repeat(64)}` } as PostgresqlSchemaPlan,
        backup: createPostgresqlAdminBackupCoordinator,
        restore: STAGED_RESTORES_ONLY,
        repositoryBackupPreparation: {
          async prepare() {
            return { sealed: 0, linked: 0, scrubbed: 0 }
          },
        },
      }),
    ).toThrow('postgresql-system-operations-schema-plan-mismatch')
  })

  // RFC-426: a scheduled backup is the deployment's backup coordinator asked for `{ includeWorktrees: false, kind:
  // 'scheduled' }`. Before RFC-426 the provider adapter table sent standalone PostgreSQL through the manual backup
  // command, which drops the kind, so those scheduled backups were written as manual `agent-workflow-*` archives.
  test('RFC-426 hosted: the scheduled backup reaches the selected platform backup once; manual input unchanged', async () => {
    const requests: unknown[] = []
    const contexts: unknown[] = []
    const systemOperations = composeFixture({
      backup: {
        scheduledFailures: async () => null,
        async request(input, context) {
          requests.push(input)
          contexts.push(context)
          return {
            path: 'object-reference',
            sizeBytes: 1,
            contents: { workflows: 0, skills: 0, db: true, config: true },
            backupId: '00000000-0000-4000-8000-000000000000',
            archiveDigest: `sha256:${'e'.repeat(64)}`,
          }
        },
      },
      prepare: async () => ({ sealed: 0, linked: 0, scrubbed: 0 }),
    })

    await systemOperations.scheduledBackup()
    expect(requests).toEqual([{ includeWorktrees: false, kind: 'scheduled' }])
    // RFC-723 implementation gate S1: the scheduled backup records the scheduler without a request id (RFC-716 value).
    expect(contexts).toEqual([{ origin: 'scheduled', requestId: null }])
    await systemOperations.application.commands.requestBackup.execute(
      systemOperations.localContext,
      { includeWorktrees: true },
    )
    expect(requests).toEqual([
      { includeWorktrees: false, kind: 'scheduled' },
      { includeWorktrees: true },
    ])
  })

  test('RFC-426 standalone: without a selected platform backup the local PostgreSQL coordinator runs it', async () => {
    const marker = new Error('rfc426-local-coordinator-entered')
    const systemOperations = composeFixture({
      prepare: async () => {
        throw marker
      },
    })
    // The local coordinator's first step is its preparation; reaching it proves the path.
    await expect(systemOperations.scheduledBackup()).rejects.toBe(marker)
  })
})
