import '@/bootstrap/persistenceSchema'
// RFC-713 design §0 第 6 条 (RFC-294 P1, review-2026-12-16 R43; RFC-712 implementation gate N-2) — what the freeze still
// had in flight when it timed out is recorded beside the migration operation and shown by the status read model.
//
// Before RFC-713 the drain timeout's in-flight kinds lived only in the error message and the daemon log; the operation
// kept `{category, detailCode}`. The detail now goes to `failure-detail.json` beside `manifest.json` — never into the
// manifest: its failure schema is `.strict()`, so a binary rolled back to an older version would refuse every manifest
// carrying a new key. These cases lock: the runner records it for a drain or pause timeout (and nothing for other
// failures), the manifest it writes still verifies with the unchanged strict schema and carries exactly the old keys,
// the store still lists and reads the operation beside the extra file, and the read model shows the detail only while
// the failure it belongs to is current (a later failure, or a resumed operation, never inherits it).
// RFC-746: the row whose text PostgreSQL refused is recorded there on the same terms, and the rows whose text the copy
// replaces stand in a file of their own; their number is shown once the copy is done.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { databaseMigrationStatusViewSchema } from '@agent-workflow/shared'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { sourceTextRules } from '@/modules/system-operations/domain/sourceTexts'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { createDatabaseMigrationControlPlane } from '@/modules/system-operations/application/databaseMigrationControlPlane'
import {
  createDatabaseMigrationRunner,
  failureInFlightFromError,
  type DatabaseMigrationAdmissionPort,
} from '@/modules/system-operations/application/databaseMigrationRunner'
import { createFileDatabaseGenerationPointer } from '@/modules/system-operations/infrastructure/fileDatabaseGenerationPointer'
import { createDatabaseMigrationCoordinator } from '@/modules/system-operations/infrastructure/databaseMigrationCoordinator'
import { createFileDatabaseMigrationStore } from '@/modules/system-operations/infrastructure/fileDatabaseMigrationStore'
import {
  createFileDatabaseMigrationArtifactStore,
  DATABASE_MIGRATION_FAILURE_DETAIL_FILE,
} from '@/modules/system-operations/infrastructure/fileDatabaseMigrationArtifactStore'
import { DatabaseMigrationDaemonAdmissionError } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import {
  DATABASE_MIGRATION_PHASES,
  DatabaseMigrationManifestSchema,
  failureInFlightOf,
  verifyDatabaseMigrationManifest,
} from '@/modules/system-operations/domain/databaseMigration'
import { PostgresqlLogicalTargetError } from '@/platform/persistence/postgresqlLogicalTarget'

const OPERATION_ID = 'dbm_operation_0713'
const DIGEST = `sha256:${'a'.repeat(64)}`
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** The failure keys the manifest has always had — an older binary's strict schema accepts exactly these. */
const MANIFEST_FAILURE_KEYS = [
  'category',
  'detailCode',
  'failedAt',
  'nextRetryAt',
  'phase',
  'retryCount',
  'retryable',
]

const TARGET = {
  provider: 'postgresql' as const,
  urlEnv: 'RFC713_FAILURE_DETAIL_URL',
  poolMax: 4,
  connectTimeoutMs: 5_000,
  statementTimeoutMs: 30_000,
  idleTimeoutMs: 30_000,
}

function operation() {
  const root = mkdtempSync(join(tmpdir(), 'rfc713-failure-detail-'))
  roots.push(root)
  const operationsRoot = join(root, 'database-migrations')
  const store = createFileDatabaseMigrationStore({ root: operationsRoot })
  const control = createDatabaseMigrationControlPlane({
    store,
    newOperationId: () => OPERATION_ID,
    newOwnerId: () => 'dbo_owner_0713',
  })
  control.start({
    idempotencyKey: 'settings-click-0713',
    sourceGenerationId: 'dbg_source_0713',
    sourceSchemaDigest: DIGEST,
    sourceDatabaseFingerprint: 'sqlite:fixture',
    target: TARGET,
    tableCounts: { source: 1, active: 1, archiveOnly: 0 },
    ownerLeaseMs: 60_000,
    now: 1,
  })
  const owner = control.readManifest(OPERATION_ID).payload.owner
  control.advance(OPERATION_ID, {
    expectedPhase: 'planned',
    nextPhase: 'preflighted',
    ownerId: owner.id,
    ownerFence: owner.fence,
    idempotencyKey: 'phase-preflighted-0713',
    now: 2,
    targetDatabaseFingerprint: 'pg:fixture',
  })
  const artifacts = createFileDatabaseMigrationArtifactStore({ operationsRoot })
  return { root, operationsRoot, store, control, artifacts }
}

type RunnerDependencies = Parameters<typeof createDatabaseMigrationRunner>[0]

/** A dependency a failed freeze never reaches: any use throws. */
function unreachable<T>(name: string): T {
  return new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`${name}.${String(property)} is not reached by a failed freeze`)
      },
    },
  ) as T
}

/** A runner whose freeze fails with `error` (the preflighted phase's first step). */
function runnerFailingFreezeWith(fx: ReturnType<typeof operation>, error: unknown) {
  const snapshot: RunnerDependencies['sourceSnapshot'] = {
    databaseFingerprint: 'sqlite:fixture',
    dataVersion: 1,
    pageCount: 1,
    pageSize: 4096,
    fileBytes: 4096,
    totalRows: 0,
    tableRows: {},
  }
  const unused = async (): Promise<never> => {
    throw new Error('not reached by a failed freeze')
  }
  const admission: DatabaseMigrationAdmissionPort = {
    freezeAndDrain: async () => {
      throw error
    },
    reopenSqlite: async () => undefined,
    activatePostgresql: unused,
    openPostgresqlAdmission: unused,
  }
  let clock = 1_000
  return createDatabaseMigrationRunner({
    schemaHistory: persistenceSchemaBinding.history,
    controlPlane: fx.control,
    source: unreachable<RunnerDependencies['source']>('source'),
    sourceSnapshot: snapshot,
    target: unreachable<RunnerDependencies['target']>('target'),
    targetRuntime: unreachable<RunnerDependencies['targetRuntime']>('targetRuntime'),
    contract: getLogicalSchemaContract(),
    sourceTexts: sourceTextRules(gateOperationDigests),
    admission,
    safetyBackup: { create: unused },
    artifacts: fx.artifacts,
    generationPointer: createFileDatabaseGenerationPointer(
      join(fx.root, 'database-generation.json'),
    ),
    now: () => (clock += 7),
  })
}

function coordinatorOn(fx: ReturnType<typeof operation>) {
  return createDatabaseMigrationCoordinator({
    schemaHistory: persistenceSchemaBinding.history,
    fileSnapshots: createFileSnapshotTracker(),
    headContract: getLogicalSchemaContract(),
    contract: getLogicalSchemaContract(),
    gateOperationDigests,
    sqlitePath: join(fx.root, 'db.sqlite'),
    operationsRoot: fx.operationsRoot,
    generationPointerPath: join(fx.root, 'database-generation.json'),
    env: {},
    admission: {
      async freezeAndDrain() {},
      async reopenSqlite() {},
      async activatePostgresql() {},
      async openPostgresqlAdmission() {},
    },
    activateTargetConfig() {},
    activateSourceConfig() {},
  })
}

const drainTimeout = () =>
  new DatabaseMigrationDaemonAdmissionError(
    'database-admission-drain-timeout',
    'database drain exceeded 30000ms: 2 business request(s), application work {intent-turn=1, mcp-tool=2}',
    {
      activeBusinessRequests: 2,
      applicationWork: { 'intent-turn': 1, 'mcp-tool': 2 },
      pendingBackgroundWriters: [],
    },
  )

describe('RFC-713 the freeze timeout detail beside the operation', () => {
  test('a drain timeout records its in-flight detail beside the manifest, which keeps the old strict shape', async () => {
    const fx = operation()
    await expect(
      runnerFailingFreezeWith(fx, drainTimeout()).run(OPERATION_ID),
    ).rejects.toMatchObject({
      code: 'database-admission-drain-timeout',
    })
    const manifest = fx.control.readManifest(OPERATION_ID)
    expect(manifest.payload.failure).toMatchObject({
      category: 'drain-timeout',
      detailCode: 'database-admission-drain-timeout',
      retryable: true,
    })
    const detail = fx.artifacts.readFailureDetail(OPERATION_ID)
    expect(detail).toEqual({
      version: 1,
      operationId: OPERATION_ID,
      failedAt: manifest.payload.failure!.failedAt,
      detailCode: 'database-admission-drain-timeout',
      inFlight: {
        businessRequests: 2,
        applicationWork: { 'intent-turn': 1, 'mcp-tool': 2 },
        backgroundWriters: [],
      },
    })
    // The manifest on disk: verified by the unchanged strict schema (what an older binary runs), the old keys only.
    const operationDir = join(fx.operationsRoot, OPERATION_ID)
    const raw = JSON.parse(readFileSync(join(operationDir, 'manifest.json'), 'utf8')) as {
      payload: { failure: Record<string, unknown> }
    }
    expect(Object.keys(raw.payload.failure).sort()).toEqual(MANIFEST_FAILURE_KEYS)
    expect(DatabaseMigrationManifestSchema.safeParse(raw).success).toBe(true)
    expect(verifyDatabaseMigrationManifest(raw).payload.failure?.detailCode).toBe(
      'database-admission-drain-timeout',
    )
    expect(JSON.stringify(raw)).not.toContain('inFlight')
    // The detail lives in its own file; the store still lists and reads the operation beside it.
    expect(existsSync(join(operationDir, DATABASE_MIGRATION_FAILURE_DETAIL_FILE))).toBe(true)
    const store = createFileDatabaseMigrationStore({ root: fx.operationsRoot })
    expect(store.list().map((entry) => entry.payload.operationId)).toEqual([OPERATION_ID])
    expect(store.read(OPERATION_ID)?.digest).toBe(manifest.digest)
  })

  test('a pause timeout records the background writer the pause waited on', async () => {
    const fx = operation()
    const error = new DatabaseMigrationDaemonAdmissionError(
      'database-admission-pause-timeout',
      'database pause exceeded 10000ms: still waiting on {memory-distill}',
      {
        activeBusinessRequests: 0,
        applicationWork: {},
        pendingBackgroundWriters: ['memory-distill'],
      },
    )
    await expect(runnerFailingFreezeWith(fx, error).run(OPERATION_ID)).rejects.toBe(error)
    const failure = fx.control.readManifest(OPERATION_ID).payload.failure!
    expect(failure).toMatchObject({
      category: 'drain-timeout',
      detailCode: 'database-admission-pause-timeout',
      retryable: true,
    })
    expect(fx.artifacts.readFailureDetail(OPERATION_ID)?.inFlight).toEqual({
      businessRequests: 0,
      applicationWork: {},
      backgroundWriters: ['memory-distill'],
    })
  })

  test('other failures record no detail', async () => {
    const fx = operation()
    await expect(
      runnerFailingFreezeWith(
        fx,
        Object.assign(new Error('nope'), { code: 'database-admission-state' }),
      ).run(OPERATION_ID),
    ).rejects.toThrow('nope')
    expect(fx.control.readManifest(OPERATION_ID).payload.failure?.detailCode).toBe(
      'database-admission-state',
    )
    expect(fx.artifacts.readFailureDetail(OPERATION_ID)).toBeNull()
    expect(failureInFlightFromError(new Error('plain'))).toBeNull()
    expect(failureInFlightFromError({ details: { activeBusinessRequests: 'x' } })).toBeNull()
  })

  test('the read model shows the detail while its failure is current, and the shared view accepts it', async () => {
    const fx = operation()
    await expect(
      runnerFailingFreezeWith(fx, drainTimeout()).run(OPERATION_ID),
    ).rejects.toBeDefined()
    const coordinator = coordinatorOn(fx)
    const status = await coordinator.get({ operationId: OPERATION_ID })
    expect(status.failure?.inFlight).toEqual({
      businessRequests: 2,
      applicationWork: { 'intent-turn': 1, 'mcp-tool': 2 },
      backgroundWriters: [],
    })
    expect(
      databaseMigrationStatusViewSchema.parse(status).failure?.inFlight?.businessRequests,
    ).toBe(2)
    expect((await coordinator.list())[0]?.failure?.inFlight).toEqual(status.failure?.inFlight)
    // A resumed operation clears its failure: the detail is no longer shown.
    fx.control.resume(OPERATION_ID, {
      requesterOwnerId: 'dbo_owner_0713',
      ownerLeaseMs: 60_000,
      now: 5_000,
    })
    expect((await coordinator.get({ operationId: OPERATION_ID })).failure).toBeNull()
    // A later failure with another time or code never inherits the old record.
    const owner = fx.control.readManifest(OPERATION_ID).payload.owner
    fx.control.fail(OPERATION_ID, {
      category: 'drain-timeout',
      detailCode: 'database-admission-drain-timeout',
      retryable: true,
      retryCount: 0,
      nextRetryAt: null,
      now: 6_000,
      ownerId: owner.id,
      ownerFence: owner.fence,
    })
    const later = await coordinator.get({ operationId: OPERATION_ID })
    expect(later.failure?.detailCode).toBe('database-admission-drain-timeout')
    expect(later.failure?.inFlight).toBeUndefined()
    expect(databaseMigrationStatusViewSchema.parse(later).failure).not.toHaveProperty('inFlight')
  })

  test('an unreadable or foreign detail record is ignored, not fatal', async () => {
    const fx = operation()
    await expect(
      runnerFailingFreezeWith(fx, drainTimeout()).run(OPERATION_ID),
    ).rejects.toBeDefined()
    const path = join(fx.operationsRoot, OPERATION_ID, DATABASE_MIGRATION_FAILURE_DETAIL_FILE)
    writeFileSync(path, '{ not json')
    expect(fx.artifacts.readFailureDetail(OPERATION_ID)).toBeNull()
    expect(
      (await coordinatorOn(fx).get({ operationId: OPERATION_ID })).failure?.inFlight,
    ).toBeUndefined()
    writeFileSync(path, JSON.stringify({ version: 2, operationId: OPERATION_ID }))
    expect(fx.artifacts.readFailureDetail(OPERATION_ID)).toBeNull()
    // Implementation gate: a well-formed record of another operation (a copied directory) is foreign, not shown.
    const failure = fx.control.readManifest(OPERATION_ID).payload.failure!
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        operationId: 'dbm_operation_other',
        failedAt: failure.failedAt,
        detailCode: failure.detailCode,
        inFlight: { businessRequests: 1, applicationWork: {}, backgroundWriters: [] },
      }),
    )
    expect(fx.artifacts.readFailureDetail(OPERATION_ID)).toBeNull()
  })

  test('the detail belongs to exactly one failure', () => {
    const record = {
      version: 1 as const,
      operationId: OPERATION_ID,
      failedAt: 10,
      detailCode: 'database-admission-drain-timeout',
      inFlight: { businessRequests: 1, applicationWork: {}, backgroundWriters: [] },
    }
    expect(
      failureInFlightOf({ failedAt: 10, detailCode: 'database-admission-drain-timeout' }, record),
    ).toBe(record.inFlight)
    expect(
      failureInFlightOf({ failedAt: 11, detailCode: 'database-admission-drain-timeout' }, record),
    ).toBeNull()
    expect(failureInFlightOf({ failedAt: 10, detailCode: 'other' }, record)).toBeNull()
    expect(failureInFlightOf(null, record)).toBeNull()
    expect(failureInFlightOf({ failedAt: 10, detailCode: 'x' }, null)).toBeNull()
  })

  test('a retry refused while the source still recovers keeps showing what the recovery waits for (design gate S6)', () => {
    const record = {
      version: 1 as const,
      operationId: OPERATION_ID,
      failedAt: 10,
      detailCode: 'database-admission-pause-timeout',
      inFlight: { businessRequests: 0, applicationWork: {}, backgroundWriters: ['memory-distill'] },
    }
    expect(
      failureInFlightOf({ failedAt: 12, detailCode: 'database-admission-recovering' }, record),
    ).toBe(record.inFlight)
    // Never a record written after the refusal, and never for any other failure.
    expect(
      failureInFlightOf({ failedAt: 9, detailCode: 'database-admission-recovering' }, record),
    ).toBeNull()
    expect(
      failureInFlightOf({ failedAt: 12, detailCode: 'database-admission-drain-timeout' }, record),
    ).toBeNull()
    // Implementation gate: a refusal keeps showing only a pause timeout's record. A pause that failed without a detail
    // (a rejected drain) recovers too; an older drain timeout's record beside it describes another failure.
    expect(
      failureInFlightOf(
        { failedAt: 12, detailCode: 'database-admission-recovering' },
        { ...record, detailCode: 'database-admission-drain-timeout' },
      ),
    ).toBeNull()
  })
})

describe('RFC-746 what the operation says about texts PostgreSQL cannot store', () => {
  test('the refused row is shown while its failure is the current one', async () => {
    const row = { table: 'task_feedback', key: ['feedback-1'], columns: ['body_md'] }
    const refused = new PostgresqlLogicalTargetError('source-codec-text-nul', 'refused', {
      details: row,
    })
    const fx = operation()
    await expect(runnerFailingFreezeWith(fx, refused).run(OPERATION_ID)).rejects.toBe(refused)
    const coordinator = coordinatorOn(fx)

    const shown = await coordinator.get({ operationId: OPERATION_ID })
    expect(databaseMigrationStatusViewSchema.parse(shown).failure).toMatchObject({
      category: 'source-codec',
      detailCode: 'source-codec-text-nul',
      retryable: false,
      sourceText: row,
    })
    // An older binary reads the same manifest: the row is not in it.
    const raw = readFileSync(join(fx.operationsRoot, OPERATION_ID, 'manifest.json'), 'utf8')
    expect(raw).not.toContain('sourceText')

    fx.control.resume(OPERATION_ID, {
      requesterOwnerId: 'dbo_owner_0713',
      ownerLeaseMs: 60_000,
      now: 5_000,
    })
    const owner = fx.control.readManifest(OPERATION_ID).payload.owner
    fx.control.fail(OPERATION_ID, {
      category: 'source-codec',
      detailCode: 'source-codec-text-nul',
      retryable: false,
      retryCount: 0,
      nextRetryAt: null,
      now: 6_000,
      ownerId: owner.id,
      ownerFence: owner.fence,
    })
    const later = await coordinator.get({ operationId: OPERATION_ID })
    expect(later.failure).not.toHaveProperty('sourceText')
  })

  test('the number of replaced rows is shown from the end of the copy on, not before', async () => {
    const fx = operation()
    fx.artifacts.writeTextReplacements(OPERATION_ID, {
      version: 1,
      operationId: OPERATION_ID,
      rows: ['feedback-1', 'feedback-2'].map((id) => ({
        table: 'task_feedback',
        key: [id],
        columns: ['body_md'],
      })),
    })
    const coordinator = coordinatorOn(fx)
    const shown = new Map<string, number | undefined>()
    let now = 100
    for (;;) {
      const { phase, owner } = fx.control.readManifest(OPERATION_ID).payload
      shown.set(phase, (await coordinator.get({ operationId: OPERATION_ID })).replacedRows)
      if (phase === 'verifying') break
      fx.control.advance(OPERATION_ID, {
        expectedPhase: phase,
        nextPhase: DATABASE_MIGRATION_PHASES[DATABASE_MIGRATION_PHASES.indexOf(phase) + 1]!,
        ownerId: owner.id,
        ownerFence: owner.fence,
        idempotencyKey: `phase-after-${phase}-0746`,
        now: ++now,
      })
    }
    expect([...shown]).toEqual([
      ['preflighted', undefined],
      ['source-frozen', undefined],
      ['backed-up', undefined],
      ['target-prepared', undefined],
      ['copying', undefined],
      ['verifying', 2],
    ])
  })
})
