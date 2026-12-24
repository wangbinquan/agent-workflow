// RFC-349 — the PostgreSQL restore administration: staging is visible and cancelable, a live non-empty target is
// refused with stable guidance, and a staged restore is applied by the exact operation that was admitted.
// RFC-715: the stubbed `postgresqlAdminRestoreCoordinator.ts` / `postgresqlPendingRestore.ts` are gone — a PostgreSQL
// restore is a restore operation like a SQLite one (`application/restoreOperations.ts`, journal
// `restore-operations/<op>/operation.json`, PostgreSQL mechanism `infrastructure/postgresqlRestoreGeneration.ts`).
// This file locks, without a server, what the operation decides for a PostgreSQL installation: the staged operation
// and its cancel, the refusal of a second restore while one is open, the stale binding of a staged restore whose
// generation was replaced, and the adoption of a pre-RFC-715 `.restore-pending-postgresql/` marker (bound by its own
// `generationId`). The real-server cases — the empty-target staging applied before preparation, the non-empty-target
// refusal and the cold restore of an installation's own backup — run in `rfc359-t19h-logical-backup-restore`.
import { syntheticArchive } from './helpers/backups'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import type { GenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import {
  createFileRestoreOperationJournal,
  restoreArtifactFacts,
} from '@/modules/system-operations/infrastructure/local/fileRestoreOperationJournal'
import {
  newRestoreOperation,
  restoreOperationIdentity,
} from '@/modules/system-operations/domain/restoreOperation'
import { restoreOperationsForTest } from './helpers/restoreOperations'
import { PostgresqlPreflightError } from '@/platform/persistence/postgresqlPreflight'

const DATABASE = Object.freeze({
  provider: 'postgresql',
  urlEnv: 'RFC349_RESTORE_TARGET_URL',
  poolMax: 4,
  connectTimeoutMs: 10_000,
  statementTimeoutMs: 60_000,
  idleTimeoutMs: 30_000,
} satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>)

const LIVE_GENERATION = 'dbg_postgresql_live_01'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(): string {
  const root = mkdtempSync(join(tmpdir(), 'rfc349-postgresql-restore-'))
  roots.push(root)
  return root
}

function publishPointer(appHome: string, generationId = LIVE_GENERATION): GenerationPointerV2 {
  const head = persistenceSchemaBinding.history.head()
  return writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'postgresql',
      role: 'installed',
      database: { kind: 'postgresql-target', profileRef: `env:${DATABASE.urlEnv}` },
      contractDigest: head.contract.contract.digest,
      planDigest: head.postgresql.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
}

function archive(appHome: string, name: string): string {
  const path = join(appHome, name)
  // RFC-716: an intact archive (the restore door reads it before anything else); its bytes still name it.
  writeFileSync(path, syntheticArchive(`portable-archive:${name}`))
  return path
}

const OPTIONS = { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false }

/** A staged PostgreSQL operation accepted against `bound`, as a running daemon would have accepted it. */
async function acceptStaged(
  appHome: string,
  artifactPath: string,
  bound: GenerationPointerV2 | null,
) {
  const facts = await restoreArtifactFacts(artifactPath)
  const operation = newRestoreOperation({
    mode: 'staged',
    provider: 'postgresql',
    artifactDigest: facts.digest,
    artifactBytes: facts.bytes,
    boundGenerationId: bound?.payload.generationId ?? null,
    boundPointerDigest: bound?.digest ?? null,
    options: { ...OPTIONS, noMigrate: true },
    owner: { pid: process.pid, host: 'test', nonce: 'n', at: 5 },
    now: 5,
  })
  const accepted = await createFileRestoreOperationJournal({ appHome }).accept(
    operation,
    artifactPath,
  )
  expect(accepted).not.toBeNull()
  return accepted!
}

describe('RFC-349 / RFC-715 PostgreSQL restore administration', () => {
  test('rejects a live non-empty target with stable operator guidance and stages nothing', async () => {
    // RFC-349 T10-A oracle (`tests/helpers/rfc349FunctionalEvidence.ts`, group "restore"): staging onto the live,
    // non-empty configured database is refused before anything is accepted. RFC-715 keeps the refusal (staging into
    // another empty database is a separate capability, proposal §3); the PostgreSQL mechanism's validation runs before
    // the journal accepts the operation (`application/restoreOperations.ts`), so nothing is staged.
    const appHome = home()
    publishPointer(appHome)
    const artifactPath = archive(appHome, 'agent-workflow-live.tar.gz')
    const operations = restoreOperationsForTest({
      appHome,
      databaseConfig: DATABASE,
      // Resolvable but never dialed: the preflight seam answers before any connection is made.
      env: { [DATABASE.urlEnv]: 'postgresql://unused:unused@127.0.0.1:9/unused' },
      inspectBackup: (async () => ({
        manifest: { database: { schemaDigest: 'sha256:rfc349-live-target' } },
      })) as never,
      preflightTarget: async () => {
        throw new PostgresqlPreflightError('postgresql-target-not-empty', 'the target holds tables')
      },
    })
    await expect(
      operations.request({ artifactPath, mode: 'staged', options: OPTIONS }),
    ).rejects.toMatchObject({
      code: 'postgresql-restore-target-not-empty',
      message:
        'PostgreSQL restore requires the configured database profile to point at an empty target or the same resumable restore operation; stop writes, switch the profile to an empty target, and retry',
    })
    const root = join(appHome, 'restore-operations')
    expect(
      existsSync(root) ? readdirSync(root).filter((name) => !name.startsWith('.')) : [],
    ).toEqual([])
    expect((await operations.status()).operation).toBeNull()
  })

  test('a staged operation is visible with its identity and options, and cancel ends it before anything is staged', async () => {
    const appHome = home()
    const pointer = publishPointer(appHome)
    const artifact = archive(appHome, 'backup.tar.gz')
    const staged = await acceptStaged(appHome, artifact, pointer)
    expect(staged.payload.operationId).toBe(
      restoreOperationIdentity({
        artifactDigest: staged.payload.artifactDigest,
        boundGenerationId: LIVE_GENERATION,
      }).operationId,
    )
    // The new generation is never the live one (research M9).
    expect(staged.payload.generationId).not.toBe(LIVE_GENERATION)
    expect(staged.payload.generationId).toMatch(/^dbg_restore_[a-f0-9]{32}$/)

    const operations = restoreOperationsForTest({ appHome, databaseConfig: DATABASE })
    const status = await operations.status()
    expect(status.operation?.payload).toMatchObject({
      operationId: staged.payload.operationId,
      mode: 'staged',
      provider: 'postgresql',
      phase: 'accepted',
      status: 'open',
      boundGenerationId: LIVE_GENERATION,
      options: { noMigrate: true },
    })
    // PostgreSQL restores are never rollback-eligible.
    expect(status.rollback).toEqual({ eligible: false, reason: 'postgresql' })

    const canceled = await operations.cancel()
    expect(canceled.cleared).toBe(true)
    expect(canceled.operation?.payload).toMatchObject({
      status: 'canceled',
      endReason: 'requested',
    })
    // The archived copy of the backup is gone with it; the journal stays as the record.
    expect(
      existsSync(
        join(appHome, 'restore-operations', staged.payload.operationId, 'artifact.tar.gz'),
      ),
    ).toBe(false)
    expect((await operations.cancel()).cleared).toBe(false)
  })

  // Implementation gate (mutation M20 survived): canceling an operation past acceptance answers "not canceled" and leaves
  // it intact — the guard is the application's, not a thrown illegal transition.
  test('cancel leaves an operation past acceptance intact and says nothing was cleared', async () => {
    const appHome = home()
    const pointer = publishPointer(appHome)
    const artifact = archive(appHome, 'backup-staged.tar.gz')
    const accepted = await acceptStaged(appHome, artifact, pointer)
    const journal = createFileRestoreOperationJournal({ appHome })
    const staged = journal.revise(
      accepted,
      {
        kind: 'staged',
        staged: {
          direction: 'same',
          migrated: false,
          safetyBackupPath: null,
          filesystemSafetyBackupPath: null,
          restoredConfig: true,
          restoredSkills: false,
          includesWorktrees: false,
          sourceGenerationId: 'dbg_postgresql_source_01',
          tableRows: { users: 1 },
        },
      },
      6,
    )
    const operations = restoreOperationsForTest({ appHome, databaseConfig: DATABASE })
    const canceled = await operations.cancel()
    expect(canceled.cleared).toBe(false)
    expect(canceled.operation?.payload).toMatchObject({
      operationId: staged.payload.operationId,
      phase: 'staged',
      status: 'open',
    })
    expect(journal.read(staged.payload.operationId)?.payload.status).toBe('open')
  })

  test('a second, different restore is refused while one is open and names it; nothing more is staged', async () => {
    const appHome = home()
    const pointer = publishPointer(appHome)
    const first = await acceptStaged(appHome, archive(appHome, 'first.tar.gz'), pointer)

    const operations = restoreOperationsForTest({ appHome, databaseConfig: DATABASE })
    await expect(
      operations.request({
        artifactPath: archive(appHome, 'second.tar.gz'),
        mode: 'staged',
        options: OPTIONS,
      }),
    ).rejects.toMatchObject({
      code: 'recovery-operation-open',
      category: 'conflict',
      details: { kind: 'restore', operationId: first.payload.operationId, phase: 'accepted' },
    })
    // A cold request is refused the same way.
    await expect(
      operations.request({
        artifactPath: archive(appHome, 'third.tar.gz'),
        mode: 'cold',
        options: OPTIONS,
      }),
    ).rejects.toMatchObject({ code: 'recovery-operation-open' })
    expect(
      createFileRestoreOperationJournal({ appHome })
        .list()
        .map((operation) => operation.payload.operationId),
    ).toEqual([first.payload.operationId])
  })

  test('the boot step does not apply a staged restore whose generation was replaced: it ends stale-bound', async () => {
    const appHome = home()
    const original = publishPointer(appHome, 'dbg_postgresql_original_01')
    const staged = await acceptStaged(appHome, archive(appHome, 'backup.tar.gz'), original)
    // An older binary (or a manual switch) replaced the live generation after the restore was staged.
    publishPointer(appHome, LIVE_GENERATION)

    const operations = restoreOperationsForTest({ appHome, databaseConfig: DATABASE })
    expect(await operations.applyDue()).toBe('canceled')
    const status = await operations.status()
    expect(status.operation?.payload).toMatchObject({
      operationId: staged.payload.operationId,
      status: 'canceled',
      endReason: 'stale-binding',
    })
    // Nothing else is due afterwards: the next boot serves.
    expect(await operations.applyDue()).toBe('none')
  })

  test('a pre-RFC-715 PostgreSQL marker is adopted bound to its own generation, or quarantined when stale', async () => {
    const appHome = home()
    const pointer = publishPointer(appHome)
    const legacy = join(appHome, '.restore-pending-postgresql')
    const writeMarker = (generationId: string) => {
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'staged.tar.gz'), `legacy-archive:${generationId}`)
      writeFileSync(
        join(legacy, 'restore-pending.json'),
        JSON.stringify({
          version: 1,
          provider: 'postgresql',
          operationId: `dbm_restore_${'a'.repeat(32)}`,
          generationId,
          stagedTarball: join(legacy, 'staged.tar.gz'),
          noSafetyBackup: false,
          noMigrate: true,
          skipIntegrityCheck: false,
          requestedAt: 7,
        }),
      )
    }
    const journal = createFileRestoreOperationJournal({ appHome })
    const adoptAll = () =>
      journal.adoptLegacyPending({
        binding: {
          generationId: pointer.payload.generationId,
          pointerDigest: pointer.digest,
          activatedAt: pointer.payload.activatedAt,
          provider: 'postgresql',
        },
        provider: 'postgresql',
        digestOf: restoreArtifactFacts,
        now: 11,
        owner: { pid: process.pid, host: 'test', nonce: 'n', at: 11 },
      })
    const adopt = async () => (await adoptAll()).adopted

    // Staged against another generation: quarantined in the legacy failed list, never applied.
    writeMarker('dbg_postgresql_other_01')
    // Reported, so the boot can say why it was not applied (implementation gate: set aside silently before).
    expect(await adoptAll()).toEqual({
      adopted: [],
      setAside: [
        {
          marker: '.restore-pending-postgresql',
          reason: 'not applied: the live database generation changed after this restore was staged',
          movedTo: `${legacy}.failed-11`,
        },
      ],
    })
    expect(existsSync(legacy)).toBe(false)
    expect(readFileSync(join(`${legacy}.failed-11`, 'error.txt'), 'utf8').trim()).toBe(
      'not applied: the live database generation changed after this restore was staged',
    )

    // Staged against the live generation: one staged operation, its options and request time preserved.
    writeMarker(LIVE_GENERATION)
    const adopted = await adopt()
    expect(adopted).toHaveLength(1)
    expect(adopted[0]!.payload).toMatchObject({
      mode: 'staged',
      provider: 'postgresql',
      phase: 'accepted',
      status: 'open',
      boundGenerationId: LIVE_GENERATION,
      boundPointerDigest: pointer.digest,
      options: { noSafetyBackup: false, noMigrate: true, skipIntegrityCheck: false },
      times: { acceptedAt: 7 },
    })
    // RFC-723: the request that staged a legacy marker is unknown, so the adopted journal records none.
    expect('request' in adopted[0]!.payload).toBe(false)
    expect(existsSync(legacy)).toBe(false)
    expect(readFileSync(journal.artifactPath(adopted[0]!.payload.operationId), 'utf8')).toBe(
      `legacy-archive:${LIVE_GENERATION}`,
    )
  })
})
