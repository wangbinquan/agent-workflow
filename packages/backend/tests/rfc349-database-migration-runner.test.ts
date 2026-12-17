import '@/bootstrap/persistenceSchema'
// AF-D21: exercise the live epoch-2 provider-move protocol.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabaseMigrationControlPlane } from '@/modules/system-operations/application/databaseMigrationControlPlane'
import {
  classifyDatabaseMigrationFailure,
  createDatabaseMigrationRunner,
  type DatabaseMigrationAdmissionPort,
} from '@/modules/system-operations/application/databaseMigrationRunner'
import { createFileDatabaseMigrationStore } from '@/modules/system-operations/infrastructure/fileDatabaseMigrationStore'
import { createFileDatabaseMigrationArtifactStore } from '@/modules/system-operations/infrastructure/fileDatabaseMigrationArtifactStore'
import {
  encodeLogicalRow,
  type CanonicalLogicalRow,
} from '@/platform/persistence/logicalDatabaseArtifact'
import { readDatabaseGeneration } from '@/platform/persistence/generationStore'
import type { PostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type {
  LogicalColumnContract,
  LogicalSchemaContract,
  LogicalTableContract,
} from '@/platform/persistence/schemaContract'
import type {
  SqliteLogicalSource,
  SqliteLogicalSourceSnapshot,
} from '@/platform/persistence/sqliteLogicalSource'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import {
  writeGenerationPointerV2,
  readGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import type { EpochMetadataSnapshot } from '@/platform/persistence/schema/history/metadataSnapshot'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

const roots: string[] = []
const DIGEST = `sha256:${'a'.repeat(64)}`
const PLAN_DIGEST = `sha256:${'b'.repeat(64)}`

function column(name: string, codec: LogicalColumnContract['logicalCodec']): LogicalColumnContract {
  return {
    name,
    logicalCodec: codec,
    nullable: false,
    primary: name === 'id',
    hasDefault: false,
    defaultKind: 'none',
    defaultValue: null,
    providerDefault: { sqlite: null, postgresql: null },
    identity: false,
    uniqueName: null,
    enumValues: [],
    providerType: { sqlite: 'text', postgresql: 'text' },
  }
}

const TABLE: LogicalTableContract = {
  id: 'fixture_rows',
  schemaSymbol: 'fixtureRows',
  ownerContext: 'system-operations',
  disposition: 'KEEP',
  sourceTable: 'fixture_rows',
  providerTables: { sqlite: 'fixture_rows', postgresql: 'fixture_rows' },
  migrationKey: ['id'],
  columns: [column('id', 'text-identity'), column('value', 'text')],
  primaryKey: ['id'],
  unique: [],
  foreignKeys: [],
  checks: [],
  indexes: [],
  retention: { class: 'owner-managed-business', owner: 'system-operations', rule: 'fixture' },
  consumers: {
    productionReader: 'owner-required',
    productionWriter: 'owner-required-or-immutable',
    backgroundRecoveryDiagnostic: 'owner-reviewed',
    evidence: 'fixture',
  },
  rationale: 'fixture',
}

const CONTRACT: LogicalSchemaContract = {
  contractVersion: 2,
  sourceProjection: 'sqlite',
  sourceTableCount: 1,
  activeTableCount: 1,
  archiveOnlyTableCount: 0,
  tables: [TABLE],
  digest: DIGEST,
}

const SOURCE_ROWS: readonly CanonicalLogicalRow[] = [
  encodeLogicalRow(TABLE, { id: 'a', value: 'one' }),
  encodeLogicalRow(TABLE, { id: 'b', value: 'two' }),
]

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function harness(
  options: {
    failFirstChunk?: boolean
    firstLiveWriteAt?: number | null
    cancelAfterFirstChunk?: boolean
    failFinalizeOnce?: boolean
    frozenSourceFingerprint?: string
    targetSchemaDigest?: () => string
    failAt?: 'target-activation' | 'target-readiness' | 'admission-activation' | 'admission-open'
    /** RFC-714: whether the daemon still holds the source composition (absent: an offline admission). */
    sourceAvailable?: boolean
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'rfc349-runner-'))
  roots.push(root)
  const migrationsDir = join(root, 'database-migrations')
  const store = createFileDatabaseMigrationStore({ root: migrationsDir })
  const controlPlane = createDatabaseMigrationControlPlane({
    store,
    newOperationId: () => 'dbm_operation_01',
    newOwnerId: () => 'dbo_owner_0001',
  })
  const sourceSnapshot: SqliteLogicalSourceSnapshot = {
    databaseFingerprint: 'sqlite:fixture',
    dataVersion: 1,
    pageCount: 1,
    pageSize: 4096,
    fileBytes: 4096,
    totalRows: 2,
    tableRows: { fixture_rows: 2 },
  }
  const source: SqliteLogicalSource = {
    provider: 'sqlite',
    path: join(root, 'db.sqlite'),
    preflight: async () =>
      options.frozenSourceFingerprint === undefined
        ? sourceSnapshot
        : { ...sourceSnapshot, databaseFingerprint: options.frozenSourceFingerprint },
    assertUnchanged: async () => undefined,
    readChunk: async (_table, afterKey) => (afterKey === null ? SOURCE_ROWS : []),
    close: async () => undefined,
    readMetadata: async () =>
      ({ payload: { version: 1, tables: [] }, digest: DIGEST }) satisfies EpochMetadataSnapshot,
  }
  const calls: string[] = []
  let failFirstChunk = options.failFirstChunk === true
  let failFinalize = options.failFinalizeOnce === true
  const target: PostgresqlLogicalTarget = {
    provider: 'postgresql',
    operationId: 'dbm_operation_01',
    restoreMetadata: async (snapshot) => {
      expect(snapshot.payload.version).toBe(1)
    },
    prepare: async () => {
      calls.push('target:prepare')
    },
    copyChunk: async (_table, chunk) => {
      calls.push(`target:chunk:${chunk.payload.chunkIndex}`)
      if (options.cancelAfterFirstChunk === true) {
        controlPlane.requestCancel('dbm_operation_01', 5)
      }
      if (failFirstChunk) {
        failFirstChunk = false
        throw Object.assign(new Error('temporary target outage'), { code: 'target-unreachable' })
      }
    },
    finalizeSchema: async () => {
      calls.push('target:verify')
    },
    prepareGeneration: async () => {
      calls.push('target:generation-prepared')
    },
    activateGeneration: async () => {
      // AF-D6: the target commits its active state before the external pointer moves.
      if (!calls.includes('target:active')) {
        expect(
          readGenerationPointerV2(join(root, 'database-generation.json')).payload.provider,
        ).toBe('sqlite')
        expect(readFileSync(join(root, '.dbm_operation_01-previous-pointer.json'))).toEqual(
          readFileSync(join(root, 'database-generation.json')),
        )
      }
      calls.push('target:active')
      if (options.failAt === 'target-activation') {
        throw Object.assign(new Error('target activation failed'), {
          code: 'target-activation-failed',
        })
      }
    },
    assertReady: async () => {
      if (options.failAt === 'target-readiness') {
        throw Object.assign(new Error('target readiness failed'), {
          code: 'target-readiness-failed',
        })
      }
    },
    firstLiveWriteAt: async () => options.firstLiveWriteAt ?? null,
    retireGenerationIfUnwritten: async () => {
      calls.push('target:retired')
      return options.firstLiveWriteAt == null
    },
    markFinalized: async () => {
      calls.push('target:finalized')
      if (failFinalize) {
        failFinalize = false
        throw Object.assign(new Error('target finalize interrupted'), {
          code: 'target-finalize-interrupted',
        })
      }
    },
    close: async () => undefined,
  }
  const runtime = {
    provider: 'postgresql',
    generationId: 'dbg_target_0001',
    health: async () => ({
      provider: 'postgresql',
      generationId: 'dbg_target_0001',
      ok: true,
      latencyMs: 1,
      databaseFingerprint: 'pg:fixture',
      serverVersion: 'PostgreSQL 17',
      errorCategory: null,
    }),
    readiness: async () => {
      return {
        provider: 'postgresql',
        generationId: 'dbg_target_0001',
        ok: true as const,
        latencyMs: 1,
        databaseFingerprint: 'pg:fixture',
        serverVersion: 'PostgreSQL 17',
        errorCategory: null,
      }
    },
    acquireMigrationAdvisoryLock: async () => null,
    providerPool: () => {
      throw new Error('not used by runner fixture')
    },
    close: async () => undefined,
  } satisfies PostgresqlDatabaseRuntime
  const admission: DatabaseMigrationAdmissionPort = {
    freezeAndDrain: async () => {
      calls.push('admission:frozen')
    },
    reopenSqlite: async () => {
      calls.push('admission:sqlite')
    },
    activatePostgresql: async () => {
      calls.push('admission:postgresql')
      if (options.failAt === 'admission-activation') {
        throw Object.assign(new Error('admission activation failed'), {
          code: 'admission-activation-failed',
        })
      }
    },
    openPostgresqlAdmission: async () => {
      calls.push('admission:open')
      if (options.failAt === 'admission-open') {
        throw Object.assign(new Error('admission open failed'), {
          code: 'admission-open-failed',
        })
      }
    },
    ...(options.sourceAvailable === undefined
      ? {}
      : {
          rollbackSourceAvailable: async () => {
            calls.push('admission:source-available')
            return options.sourceAvailable!
          },
        }),
  }
  controlPlane.start({
    idempotencyKey: 'start-operation-01',
    sourceGenerationId: 'dbg_source_0001',
    sourceSchemaDigest: DIGEST,
    sourceDatabaseFingerprint: sourceSnapshot.databaseFingerprint,
    target: {
      provider: 'postgresql',
      urlEnv: 'RFC349_DATABASE_URL',
      poolMax: 4,
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      idleTimeoutMs: 30_000,
    },
    tableCounts: { source: 1, active: 1, archiveOnly: 0 },
    ownerLeaseMs: 60_000,
    now: 1,
  })
  let clock = 10
  const head = persistenceHead()
  writeGenerationPointerV2({
    pointerPath: join(root, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId: 'dbg_source_0001',
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'databases/dbg_source_0001/db.sqlite' },
      contractDigest: head.contract.contract.digest,
      planDigest: head.sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  const runner = createDatabaseMigrationRunner({
    schemaHistory: persistenceSchemaBinding.history,
    controlPlane,
    source,
    sourceSnapshot,
    target,
    targetRuntime: runtime,
    contract: CONTRACT,
    targetSchemaDigest: options.targetSchemaDigest,
    admission,
    safetyBackup: {
      create: async () => ({ path: join(root, 'backup.sqlite'), digest: PLAN_DIGEST }),
    },
    artifacts: createFileDatabaseMigrationArtifactStore({ operationsRoot: migrationsDir }),
    generationPointerPath: join(root, 'database-generation.json'),
    chunkRows: 10,
    now: () => ++clock,
    preflightTarget: async () => ({ databaseFingerprint: 'pg:fixture' }),
  })
  return { root, migrationsDir, controlPlane, runner, calls }
}

describe('RFC-349 database migration runner', () => {
  test('classifies connection/socket failures as retryable target outages', () => {
    expect(
      classifyDatabaseMigrationFailure(
        Object.assign(new Error('redacted connection failure'), {
          code: 'FailedToOpenSocket',
        }),
      ),
    ).toEqual({
      category: 'target-unreachable',
      detailCode: 'failedtoopensocket',
      retryable: true,
    })
  })

  // 2026-09-23：复制阶段撞上迁移会话的 lock_timeout（55P03）此前被记成 copy-permanent，迁移不可续跑；
  // 真 PG 故障矩阵（rfc349-postgresql-target-faults）的锁超时那一格照出。
  test('a copy-phase lock timeout (55P03) is a retryable transient, like statement timeout and deadlock', () => {
    for (const sqlState of ['55P03', '57014', '40P01']) {
      expect(
        classifyDatabaseMigrationFailure(
          Object.assign(new Error('canceling statement due to lock wait'), { code: sqlState }),
          'copying',
        ),
      ).toMatchObject({ category: 'copy-transient', retryable: true })
    }
  })

  test('classifies phase-specific failures without confusing target and source integrity', () => {
    const classify = (
      code: string,
      phase: Parameters<typeof classifyDatabaseMigrationFailure>[1],
    ) => classifyDatabaseMigrationFailure(Object.assign(new Error(code), { code }), phase)

    expect(classify('database-admission-drain-timeout', 'preflighted')).toMatchObject({
      category: 'drain-timeout',
      retryable: true,
    })
    expect(classify('sqlite-migration-safety-backup-failed', 'source-frozen')).toMatchObject({
      category: 'backup-failed',
      retryable: true,
    })
    expect(classify('postgresql-permission-probe-failed', 'planned')).toMatchObject({
      category: 'target-permission',
      retryable: false,
    })
    expect(classify('target-unreachable', 'copying')).toMatchObject({
      category: 'copy-transient',
      retryable: true,
    })
    for (const code of ['ECONNRESET', '57014', '40001', '40P01']) {
      expect(classify(code, 'copying')).toEqual({
        category: 'copy-transient',
        detailCode: code.toLowerCase(),
        retryable: true,
      })
    }
    expect(
      classifyDatabaseMigrationFailure(
        Object.assign(new Error('redacted driver wrapper'), {
          cause: Object.assign(new Error('redacted PostgreSQL failure'), { code: '40001' }),
        }),
        'copying',
      ),
    ).toEqual({
      category: 'copy-transient',
      detailCode: '40001',
      retryable: true,
    })
    expect(
      classifyDatabaseMigrationFailure(
        Object.assign(new Error('terminating connection due to administrator command'), {
          code: 'ERR_POSTGRES_SERVER_ERROR',
        }),
        'copying',
      ),
    ).toEqual({
      category: 'copy-transient',
      detailCode: 'err_postgres_server_error',
      retryable: true,
    })
    expect(
      classifyDatabaseMigrationFailure(
        Object.assign(new Error('canceling statement due to statement timeout'), {
          code: 'ERR_POSTGRES_SERVER_ERROR',
          errno: '57014',
        }),
        'copying',
      ),
    ).toEqual({
      category: 'copy-transient',
      detailCode: '57014',
      retryable: true,
    })
    for (const code of ['23505', '53100']) {
      expect(classify(code, 'copying')).toEqual({
        category: 'copy-permanent',
        detailCode: code,
        retryable: false,
      })
    }
    expect(classify('postgresql-target-chunk-conflict', 'copying')).toMatchObject({
      category: 'copy-permanent',
      retryable: false,
    })
    expect(classify('postgresql-target-verification', 'verifying')).toMatchObject({
      category: 'verification-mismatch',
      retryable: false,
    })
    expect(classify('postgresql-target-schema-finalize', 'verifying')).toMatchObject({
      category: 'target-schema',
      retryable: false,
    })
    expect(classify('target-readiness-failed', 'switched')).toMatchObject({
      category: 'health-failed',
      retryable: true,
    })
    expect(classify('database-generation-pointer-failed', 'health-checked')).toMatchObject({
      category: 'cutover-failed',
      retryable: false,
    })
  })

  test('one action runs all safe phases, writes a verified pointer and leaves finalize explicit', async () => {
    const fixture = harness()
    const status = await fixture.runner.run('dbm_operation_01')
    expect(status.phase).toBe('accepting-writes')
    expect(status.progress).toMatchObject({ tablesCompleted: 1, rowsCopied: 2 })
    expect(fixture.calls).toEqual([
      'admission:frozen',
      'target:prepare',
      'target:chunk:0',
      'target:verify',
      'target:generation-prepared',
      'target:active',
      'admission:postgresql',
      'admission:open',
    ])
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload.provider,
    ).toBe('postgresql')
    expect(
      existsSync(join(fixture.migrationsDir, 'dbm_operation_01', 'logical-manifest.json')),
    ).toBe(true)
    expect((await fixture.runner.finalize('dbm_operation_01')).phase).toBe('finalized')
    expect(fixture.calls.at(-1)).toBe('target:finalized')
  })

  test('fixes the authoritative source snapshot only after admission drains live writers', async () => {
    const fixture = harness({ frozenSourceFingerprint: 'sqlite:frozen' })

    const status = await fixture.runner.run('dbm_operation_01')

    expect(status.phase).toBe('accepting-writes')
    expect(
      fixture.controlPlane.readManifest('dbm_operation_01').payload.source.databaseFingerprint,
    ).toBe('sqlite:frozen')
    expect(fixture.calls[0]).toBe('admission:frozen')
  })

  test('a transient chunk failure keeps SQLite live and explicit resume reuses the operation', async () => {
    const fixture = harness({ failFirstChunk: true })
    await expect(fixture.runner.run('dbm_operation_01')).rejects.toThrow('temporary target outage')
    expect(fixture.controlPlane.get('dbm_operation_01')).toMatchObject({
      phase: 'copying',
      failure: { category: 'copy-transient', retryable: true },
    })
    expect(fixture.calls).toContain('admission:sqlite')

    const resumed = await fixture.runner.run('dbm_operation_01', { resumeFailed: true })
    expect(resumed.phase).toBe('accepting-writes')
    expect(fixture.calls.filter((call) => call === 'target:chunk:0')).toHaveLength(2)
  })

  test('a requested cancellation settles at a checkpoint without touching the target', async () => {
    const fixture = harness()
    fixture.controlPlane.requestCancel('dbm_operation_01', 2)
    const status = await fixture.runner.run('dbm_operation_01')
    expect(status.failure).toMatchObject({ category: 'cancelled', retryable: true })
    expect(fixture.calls).toEqual(['admission:sqlite'])
  })

  test('an in-flight cancellation stops at the next copied chunk boundary', async () => {
    const fixture = harness({ cancelAfterFirstChunk: true })
    const status = await fixture.runner.run('dbm_operation_01')
    expect(status.failure).toMatchObject({ category: 'cancelled', retryable: true })
    expect(status.progress).toMatchObject({ tablesCompleted: 0, rowsCopied: 0 })
    expect(fixture.calls).toEqual([
      'admission:frozen',
      'target:prepare',
      'target:chunk:0',
      'admission:sqlite',
    ])
  })

  for (const [failAt, failedPhase] of [
    ['target-activation', 'switched'],
    ['target-readiness', 'switched'],
    ['admission-activation', 'health-checked'],
    ['admission-open', 'accepting-writes'],
  ] as const) {
    test(`${failAt} failure before a live write atomically restores SQLite`, async () => {
      const fixture = harness({ failAt })
      const sourcePointer = readFileSync(join(fixture.root, 'database-generation.json'))
      await expect(fixture.runner.run('dbm_operation_01')).rejects.toThrow('failed')

      const status = fixture.controlPlane.get('dbm_operation_01')
      expect(status).toMatchObject({
        phase: failedPhase,
        failure: { phase: failedPhase },
        firstLiveWriteAt: null,
        rolledBackAt: expect.any(Number),
        rollback: { eligible: false, reason: 'operation-rolled-back' },
      })
      expect(fixture.calls).toContain('target:retired')
      expect(fixture.calls.at(-1)).toBe('admission:sqlite')
      expect(readFileSync(join(fixture.root, 'database-generation.json'))).toEqual(sourcePointer)
      expect(
        readDatabaseGeneration({
          pointerPath: join(fixture.root, 'database-generation.json'),
          migrationsDir: fixture.migrationsDir,
          expectedSchemaDigest: DIGEST,
        }).payload,
      ).toMatchObject({ provider: 'sqlite', generationId: 'dbg_source_0001' })
      expect(
        existsSync(join(fixture.migrationsDir, 'dbm_operation_01', 'rollback-receipt.json')),
      ).toBe(true)
    })
  }

  test('a target live write wins the recovery CAS and permanently blocks stale SQLite fallback', async () => {
    const fixture = harness({ failAt: 'target-readiness', firstLiveWriteAt: 99 })
    await expect(fixture.runner.run('dbm_operation_01')).rejects.toThrow('target readiness failed')

    expect(fixture.controlPlane.get('dbm_operation_01')).toMatchObject({
      phase: 'switched',
      failure: { phase: 'switched' },
      firstLiveWriteAt: 99,
      rolledBackAt: null,
      rollback: { eligible: false, reason: 'reverse-migration-required' },
    })
    expect(fixture.calls).not.toContain('admission:sqlite')
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload.provider,
    ).toBe('postgresql')
  })

  test('instant rollback retires an unwritten target and atomically restores SQLite', async () => {
    const fixture = harness()
    await fixture.runner.run('dbm_operation_01')
    const status = await fixture.runner.rollback('dbm_operation_01')
    expect(status).toMatchObject({
      phase: 'accepting-writes',
      rolledBackAt: expect.any(Number),
      rollback: { eligible: false, reason: 'operation-rolled-back' },
    })
    expect(fixture.calls.slice(-3)).toEqual([
      'admission:frozen',
      'target:retired',
      'admission:sqlite',
    ])
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload,
    ).toMatchObject({ provider: 'sqlite', generationId: 'dbg_source_0001' })
    expect(
      existsSync(join(fixture.migrationsDir, 'dbm_operation_01', 'rollback-receipt.json')),
    ).toBe(true)
    expect(await fixture.runner.rollback('dbm_operation_01')).toEqual(status)
    await expect(fixture.runner.finalize('dbm_operation_01')).rejects.toThrow(
      'rolled-back database migration',
    )
  })

  test('rollback loses the generation CAS after a live write and reopens PostgreSQL', async () => {
    const fixture = harness({ firstLiveWriteAt: 99 })
    await fixture.runner.run('dbm_operation_01')
    await expect(fixture.runner.rollback('dbm_operation_01')).rejects.toThrow(
      'reverse-migration-required',
    )
    expect(fixture.calls.at(-1)).toBe('admission:open')
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload.provider,
    ).toBe('postgresql')
  })

  // RFC-714 (design §0 第 3.5 条): every refusal is decided before the first irreversible step. Before RFC-714 a rollback
  // whose source composition was gone (the daemon restarted since the cutover) froze the candidate, retired the target,
  // restored the pointer and recorded the rollback before it failed to reopen SQLite — business answered 503 until a
  // restart.
  test('RFC-714: a rollback without the source composition answers restart-required before it freezes anything', async () => {
    const fixture = harness({ sourceAvailable: false })
    await fixture.runner.run('dbm_operation_01')
    const before = fixture.calls.length
    await expect(fixture.runner.rollback('dbm_operation_01')).rejects.toMatchObject({
      code: 'database-migration-rollback-restart-required',
    })
    expect(fixture.calls.slice(before)).toEqual(['admission:source-available'])
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload.provider,
    ).toBe('postgresql')
    expect(fixture.controlPlane.get('dbm_operation_01').rolledBackAt).toBeNull()
  })

  test('RFC-714: an ineligible rollback answers its reason before it asks for the source or freezes', async () => {
    const fixture = harness({ firstLiveWriteAt: 99, sourceAvailable: true })
    await fixture.runner.run('dbm_operation_01')
    const before = fixture.calls.length
    await expect(fixture.runner.rollback('dbm_operation_01')).rejects.toMatchObject({
      code: 'database-migration-rollback-not-eligible',
      details: { reason: 'reverse-migration-required' },
    })
    expect(fixture.calls.slice(before)).toEqual([])
  })

  test('RFC-714: an eligible rollback with the source held asks first, then freezes, retires and reopens SQLite', async () => {
    const fixture = harness({ sourceAvailable: true })
    await fixture.runner.run('dbm_operation_01')
    const before = fixture.calls.length
    await fixture.runner.rollback('dbm_operation_01')
    expect(fixture.calls.slice(before)).toEqual([
      'admission:source-available',
      'admission:frozen',
      'target:retired',
      'admission:sqlite',
    ])
  })

  test('finalize replays the immutable receipt after target metadata interruption', async () => {
    const fixture = harness({ failFinalizeOnce: true })
    await fixture.runner.run('dbm_operation_01')

    await expect(fixture.runner.finalize('dbm_operation_01')).rejects.toThrow(
      'target finalize interrupted',
    )
    expect(fixture.controlPlane.get('dbm_operation_01').phase).toBe('accepting-writes')
    expect(existsSync(join(fixture.migrationsDir, 'dbm_operation_01', 'receipt.json'))).toBe(true)

    expect((await fixture.runner.finalize('dbm_operation_01')).phase).toBe('finalized')
    expect(fixture.calls.filter((call) => call === 'target:finalized')).toHaveLength(2)
  })

  test('schema upgrade preserves the frozen copy receipt while finalize refreshes the live pointer', async () => {
    let currentDigest = DIGEST
    const fixture = harness({ targetSchemaDigest: () => currentDigest, failFinalizeOnce: true })
    await fixture.runner.run('dbm_operation_01')
    const manifest = fixture.controlPlane.readManifest('dbm_operation_01')
    currentDigest = `sha256:${'c'.repeat(64)}`
    await expect(fixture.runner.finalize('dbm_operation_01')).rejects.toThrow(
      'target finalize interrupted',
    )
    const receiptPath = join(fixture.migrationsDir, 'dbm_operation_01', 'receipt.json')
    const originalReceipt = readFileSync(receiptPath, 'utf8')
    expect(JSON.parse(originalReceipt).schemaDigest).toBe(manifest.payload.source.schemaDigest)
    expect((await fixture.runner.finalize('dbm_operation_01')).phase).toBe('finalized')
    expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt)
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: currentDigest,
      }).payload.schemaDigest,
    ).toBe(currentDigest)
  })

  test('rollback after a schema upgrade selects the original SQLite contract', async () => {
    let currentDigest = DIGEST
    const fixture = harness({ targetSchemaDigest: () => currentDigest })
    await fixture.runner.run('dbm_operation_01')
    currentDigest = `sha256:${'c'.repeat(64)}`
    await fixture.runner.rollback('dbm_operation_01')
    expect(
      readDatabaseGeneration({
        pointerPath: join(fixture.root, 'database-generation.json'),
        migrationsDir: fixture.migrationsDir,
        expectedSchemaDigest: DIGEST,
      }).payload,
    ).toMatchObject({ provider: 'sqlite', schemaDigest: DIGEST, generationId: 'dbg_source_0001' })
  })
})
