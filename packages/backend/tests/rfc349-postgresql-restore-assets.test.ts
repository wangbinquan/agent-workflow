// RFC-349 — a PostgreSQL portable restore keeps the admitted target profile when it restores the backup's config, and
// replaces the skills tree with the backup's.
// RFC-715: these assets moved from `postgresqlProviderRestoreApplicationAssets.ts` into the PostgreSQL restore
// generation adapter (`infrastructure/postgresqlRestoreGeneration.ts`):
//   - the config is pinned to the admitted profile — and its missing fields backfilled the way the daemon reads a
//     config (a sparse config used to fail the restore after the copy) — while the operation stages, BEFORE the copy
//     writes anything to the target;
//   - config and skills are swapped in only after activation, each step journaled and idempotent, the replaced files
//     parked under the operation's `previous/`.
// RFC-746: the config of the first case also holds the four settings that have been removed since. A backup taken before that
// restores as if they were not in it.
// Worktree reconstruction is called by the adapter's verification with its own client (no injection seam any more);
// the provider-neutral row selection stays locked on both engines in
// `rfc359-w9-system-operations-application-assets-conformance`.
import { DEFAULT_CONFIG, type DatabaseConfig } from '@agent-workflow/shared'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { openDb } from './helpers/sqliteDatabase'
import { createPostgresqlRestoreGeneration } from '@/modules/system-operations/infrastructure/postgresqlRestoreGeneration'
import { newRestoreOperation } from '@/modules/system-operations/domain/restoreOperation'
import { resolveConfigurationValue } from '@/platform/configuration/configurationValues'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import { createBackup } from './helpers/backups'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'

const TARGET_DATABASE = Object.freeze({
  provider: 'postgresql',
  urlEnv: 'RESTORE_TARGET_DATABASE_URL',
  poolMax: 23,
  connectTimeoutMs: 12_000,
  statementTimeoutMs: 34_000,
  idleTimeoutMs: 56_000,
} satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>)

const temporaryRoots: string[] = []

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function adapterFor(appHome: string) {
  const contract = getLogicalSchemaContract()
  return createPostgresqlRestoreGeneration({
    members: composeBackupArchiveMembers(),
    appHome,
    databaseConfig: TARGET_DATABASE,
    headContract: contract,
    contract,
    plan: buildPostgresqlSchemaPlan(contract, { schemaHistory: persistenceSchemaBinding.history }),
    schemaHistory: persistenceSchemaBinding.history,
    liveSchema: persistenceSchemaBinding,
    normalization: [],
    checkpoint: async () => {},
    // No URL for the target: the stage must have pinned the config before it reaches the database.
    env: {},
  })
}

function operation() {
  return newRestoreOperation({
    mode: 'cold',
    provider: 'postgresql',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    artifactBytes: 1,
    boundGenerationId: 'dbg_postgresql_live_01',
    boundPointerDigest: `sha256:${'b'.repeat(64)}`,
    options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
    owner: { pid: 1, host: 'test', nonce: 'n', at: 1 },
    now: 1,
  })
}

describe('RFC-349 / RFC-715 PostgreSQL restore application assets', () => {
  test('the stage pins the admitted profile and backfills a sparse config before the copy touches the target', async () => {
    // A SQLite installation's portable backup whose config is sparse and names its own (SQLite) database.
    const source = temporaryRoot('rfc715-pg-assets-source-')
    writeFileSync(
      join(source, 'config.json'),
      JSON.stringify({
        database: { provider: 'sqlite' },
        backupRetentionCount: 4,
        gitFetchOnReuse: false,
        largeOutputThresholdBytes: 65_536,
        defaultPerTaskMaxDurationMs: 7_200_000,
        defaultPerTaskMaxTotalTokens: 500_000,
      }),
    )
    mkdirSync(join(source, 'skills', 'restored-skill'), { recursive: true })
    writeFileSync(join(source, 'skills', 'restored-skill', 'SKILL.md'), 'restored')
    const db = openDb({ path: join(source, 'db.sqlite') })
    let backupPath: string
    try {
      backupPath = (
        await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })
      ).path
    } finally {
      ;(db as unknown as { $client: { close(): void } }).$client.close()
    }

    const appHome = temporaryRoot('rfc715-pg-assets-home-')
    const work = join(appHome, 'work')
    mkdirSync(work, { recursive: true })
    let written = false
    await expect(
      adapterFor(appHome).stage(
        { operation: operation(), artifactPath: backupPath, workDirectory: work },
        () => {
          written = true
        },
      ),
    ).rejects.toThrow('RESTORE_TARGET_DATABASE_URL')
    expect(written).toBeFalse()

    const staged = JSON.parse(readFileSync(join(work, 'staged', 'config.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(staged.database).toEqual(TARGET_DATABASE)
    expect(staged.backupRetentionCount).toBe(4)
    expect(staged).toEqual(
      JSON.parse(
        JSON.stringify(
          resolveConfigurationValue({ database: TARGET_DATABASE, backupRetentionCount: 4 }),
        ),
      ),
    )
    // Nothing was swapped into the home: the live config and skills are untouched until after activation.
    expect(existsSync(join(appHome, 'config.json'))).toBe(false)
    expect(existsSync(join(appHome, 'skills'))).toBe(false)
  })

  test('config and skills swap in after activation, park the replaced files and resume idempotently', async () => {
    const appHome = temporaryRoot('rfc715-pg-assets-swap-')
    const work = join(appHome, 'work')
    const staged = join(work, 'staged')
    mkdirSync(join(staged, 'skills', 'restored-skill'), { recursive: true })
    writeFileSync(join(staged, 'skills', 'restored-skill', 'SKILL.md'), 'restored')
    const restoredConfig = { ...DEFAULT_CONFIG, database: TARGET_DATABASE }
    writeFileSync(join(staged, 'config.json'), JSON.stringify(restoredConfig))
    const liveConfig = { ...DEFAULT_CONFIG, database: TARGET_DATABASE, backupRetentionCount: 9 }
    writeFileSync(join(appHome, 'config.json'), JSON.stringify(liveConfig))
    mkdirSync(join(appHome, 'skills', 'newer-skill'), { recursive: true })
    writeFileSync(join(appHome, 'skills', 'newer-skill', 'SKILL.md'), 'must be parked')

    const adapter = adapterFor(appHome)
    const input = {
      operation: operation(),
      artifactPath: join(work, 'unused.tar.gz'),
      workDirectory: work,
    }
    // A resumed operation calls the same steps again (a kill after either step).
    for (let round = 0; round < 2; round++) {
      await adapter.replaceStep('config-swapped', input)
      await adapter.replaceStep('skills-swapped', input)
    }

    expect(JSON.parse(readFileSync(join(appHome, 'config.json'), 'utf8'))).toEqual(restoredConfig)
    expect(JSON.parse(readFileSync(join(work, 'previous', 'config.json'), 'utf8'))).toEqual(
      liveConfig,
    )
    expect(existsSync(join(appHome, 'skills', 'newer-skill'))).toBe(false)
    expect(readFileSync(join(appHome, 'skills', 'restored-skill', 'SKILL.md'), 'utf8')).toBe(
      'restored',
    )
    expect(readFileSync(join(work, 'previous', 'skills', 'newer-skill', 'SKILL.md'), 'utf8')).toBe(
      'must be parked',
    )
  })

  test('PostgreSQL restores cannot be rolled back (the previous generation is not kept)', async () => {
    const appHome = temporaryRoot('rfc715-pg-assets-rollback-')
    const work = join(appHome, 'work')
    await expect(
      adapterFor(appHome).rollback({
        operation: operation(),
        artifactPath: '',
        workDirectory: work,
      }),
    ).rejects.toMatchObject({ code: 'restore-rollback-not-eligible', category: 'conflict' })
  })
})
