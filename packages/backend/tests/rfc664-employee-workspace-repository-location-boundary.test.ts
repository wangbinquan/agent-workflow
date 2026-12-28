// RFC-664 (RFC-294 S17 batch 8) — repository locations, sealed URLs and the employee rows are read and written by their owners.
//
// Behaviour on both providers: the owners run the removed statements (inlined below as the oracle) — same SQL and values, same
// rows and order, the same two-statement current workspace, the approval saga's read-back in its own transaction, the
// publication's two updates rolled back with an enclosing transaction, and the doctor's sealed URLs. Source: every new dependency
// is required, and bootstrap binds the owners — the session's "facts changed" sink reaches the approval writes
// (RFC-633 §2.3 / D7; `WIRING`, with a control).
// That no other module references the five tables is rfc317-table-ownership's rule.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { and, desc, eq } from 'drizzle-orm'
import { composeDevelopmentEmployeeStores } from '@/bootstrap/developmentEmployeeStores'
import type { DevelopmentAutomationCompositionOptions } from '@/modules/development-automation/composition'
import type { DevelopmentMissionOperationCompositionOptions } from '@/modules/development-automation/composition/missionOperations'
import type { composeDevelopmentEmployeeWorkspace } from '@/modules/development-automation/composition/digitalEmployeeWorkspace'
import type { createDevelopmentEmployeeCaseWorkspaceDetailReader } from '@/modules/development-automation/composition/digitalEmployeeWorkspace'
import type { composeDevelopmentEmployeePlatformWorkItems } from '@/modules/development-automation/composition/digitalEmployeePlatformWorkItems'
import type { composeGraphDevelopment } from '@/modules/development-automation/composition/graphDevelopment'
import { createEmployeePlatformWorkItemPersistence } from '@/modules/development-automation/infrastructure/employeePlatformWorkItemPersistence'
import { createEmployeeWorkspacePersistence } from '@/modules/development-automation/infrastructure/employeeWorkspacePersistence'
import { createMissionReadModelQueries } from '@/modules/development-automation/infrastructure/missionReadModels'
import type { getMissionMergeRequestView } from '@/modules/development-automation/infrastructure/missionReadModels'
import { createEmployeePlatformWorkItemRows } from '@/modules/digital-employee/infrastructure/employeePlatformWorkItemRows'
import { createRepositoryIdentityQueries } from '@/modules/source-control/composition'
import { listSealedRepositoryUrls } from '@/modules/source-control/composition/sealedRepositoryUrls'
import {
  checkPostgresqlSealedCredentials,
  checkSealedCredentials,
} from '@/modules/system-operations/infrastructure/local/doctorDiagnostics'
import type {
  checkConfiguredDatabase,
  createLocalDoctorDiagnostics,
  createLocalDoctorDiagnosticsFactory,
} from '@/modules/system-operations/infrastructure/local/doctorDiagnostics'
import { createSecretBox } from '@/platform/crypto/secretBox'
import type { ProcessFactChange } from '@/platform/contracts/processFactChanges'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { Paths } from '@/platform/configuration/installationPaths'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { openDb } from './helpers/sqliteDatabase'
import type { Database } from 'bun:sqlite'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const T0 = 1_700_000_000_000
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')

// Compile-time: every new dependency is required (an optional one would compile at a construction site that forgot it
// and fail only when a workspace, a work item, a baseline, an MR link or the doctor first reaches for it). Effective under
// `bun run typecheck`.
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredKey<DevelopmentAutomationCompositionOptions, 'repositories'>,
  'required' satisfies RequiredKey<DevelopmentMissionOperationCompositionOptions, 'repositories'>,
  'required' satisfies RequiredKey<
    Parameters<typeof composeDevelopmentEmployeeWorkspace>[0],
    'stores'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeDevelopmentEmployeePlatformWorkItems>[0],
    'stores'
  >,
  'required' satisfies RequiredKey<Parameters<typeof composeGraphDevelopment>[0], 'stores'>,
  'required' satisfies RequiredArgument<
    Parameters<typeof createDevelopmentEmployeeCaseWorkspaceDetailReader>,
    []
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createEmployeeWorkspacePersistence>,
    [never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createEmployeePlatformWorkItemPersistence>,
    []
  >,
  'required' satisfies RequiredArgument<Parameters<typeof createMissionReadModelQueries>, [never]>,
  'required' satisfies RequiredArgument<Parameters<typeof getMissionMergeRequestView>, [never]>,
  'required' satisfies RequiredArgument<Parameters<typeof checkSealedCredentials>, []>,
  'required' satisfies RequiredArgument<
    Parameters<typeof checkPostgresqlSealedCredentials>,
    [never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof checkConfiguredDatabase>,
    [never, never, never]
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof createLocalDoctorDiagnostics>[0],
    'repositories'
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createLocalDoctorDiagnosticsFactory>,
    [never, never, never, never]
  >,
]

const WIRING = {
  // bootstrap hands the owners to each consumer, on the root handle
  developmentEmployeeStores: {
    at: 'bootstrap/developmentEmployeeStores.ts',
    compact: true,
    says: [
      'caseWorkspaces:createEmployeeCaseWorkspaceRows(db),',
      'platformWorkItems:createEmployeePlatformWorkItemRows(db,processFactChanges),',
      'repositories:createRepositoryIdentityQueries(db),',
    ],
  },
  digitalEmployee: {
    at: 'bootstrap/daemonModules/digitalEmployee.ts',
    compact: true,
    says: [
      'constemployeeStores=composeDevelopmentEmployeeStores(db,input.processFactChanges)',
      'createDevelopmentEmployeeCaseWorkspaceDetailReader(employeeStores)',
    ],
    times: {
      'stores:employeeStores,': 3,
    },
  },
  // Implementation gate: the daemon hands the bundle the statistics session's sink (the chain's first link).
  daemonApplication: {
    at: 'bootstrap/daemonApplication.ts',
    compact: true,
    says: ['processFactChanges:statistics.factChanges,'],
  },
  developmentAutomation: {
    at: 'bootstrap/daemonModules/developmentAutomation.ts',
    compact: true,
    says: ['constrepositories=createRepositoryIdentityQueries(db)'],
  },
  doctorDiagnostics: {
    at: 'bootstrap/doctorDiagnostics.ts',
    compact: true,
    says: ['composeDefaultRuntimeBinaryProbe(),{listSealedUrls:listSealedRepositoryUrls},'],
  },
  // the compositions bind what bootstrap handed them and build no owner read of their own
  developmentAutomationComposition: {
    at: 'modules/development-automation/composition.ts',
    compact: true,
    says: [
      'constrepositories=deps.repositories',
      'repositoryLocations:repositories,',
      'createRepositoryFactsCollectorFromLocations(repositories,',
    ],
  },
  missionOperations: {
    at: 'modules/development-automation/composition/missionOperations.ts',
    compact: true,
    says: [
      'repositories:deps.repositories,',
      'createMissionReadModelQueries(deps.db,deps.repositories)',
    ],
  },
  graphDevelopment: {
    at: 'modules/development-automation/composition/graphDevelopment.ts',
    compact: true,
    says: [
      'createEmployeeWorkspacePersistence(input.stores.caseWorkspaces,input.stores.repositories,)',
      'createEmployeePlatformWorkItemPersistence(input.stores)',
      'createDevelopmentEmployeeCaseWorkspaceDetailReader(input.stores)',
    ],
  },
  developmentAutomationQueries: {
    at: 'bootstrap/daemonModules/developmentAutomation.ts',
    within: ['composeDevelopmentAutomation({', '\n  })'],
    says: [/\n\s+repositories,\n/],
  },
  developmentMissionOperations: {
    at: 'bootstrap/daemonModules/developmentAutomation.ts',
    within: ['composeDevelopmentMissionOperations({', '\n  })'],
    says: [/\n\s+repositories,\n/],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-664 — wiring', () => {
  test('every new dependency is required', () => {
    expect(REQUIRED).toHaveLength(15)
  })

  test('the owners are bound on the root handle, and the compositions build no owner read of their own', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })
})

/** The removed statements, verbatim from HEAD `3416b803` (the oracle). */
const removed = {
  async currentWorkspace(db: PersistenceDb, caseId: string) {
    const { employeeCaseWorkspaces, cachedRepos } = tablesOf(db)
    const row = (
      await db
        .select()
        .from(employeeCaseWorkspaces)
        .where(eq(employeeCaseWorkspaces.caseId, caseId))
        .limit(1)
    )[0]
    if (row === undefined) return null
    const repository = (
      await db
        .select({ localPath: cachedRepos.localPath })
        .from(cachedRepos)
        .where(eq(cachedRepos.id, row.cachedRepoId))
        .limit(1)
    )[0]
    return repository === undefined ? null : { row, repositoryLocalPath: repository.localPath }
  },
  async localPath(db: PersistenceDb, id: string) {
    const { cachedRepos } = tablesOf(db)
    const row = (
      await db
        .select({ localPath: cachedRepos.localPath })
        .from(cachedRepos)
        .where(eq(cachedRepos.id, id))
        .limit(1)
    )[0]
    return row?.localPath ?? null
  },
  async mergeRequestUrl(db: PersistenceDb, repositoryId: string) {
    const { cachedRepos } = tablesOf(db)
    const repository = (
      await db
        .select({ urlRedacted: cachedRepos.urlRedacted })
        .from(cachedRepos)
        .where(eq(cachedRepos.id, repositoryId))
        .limit(1)
    )[0]
    return repository?.urlRedacted ?? null
  },
  async latestRoundState(db: PersistenceDb, roundId: string) {
    const { employeeRoundWorkspaceStates } = tablesOf(db)
    const row = (
      await db
        .select()
        .from(employeeRoundWorkspaceStates)
        .where(eq(employeeRoundWorkspaceStates.roundId, roundId))
        .orderBy(desc(employeeRoundWorkspaceStates.attemptOrdinal))
        .limit(1)
    )[0]
    return row === undefined ? null : row
  },
  async roundState(db: PersistenceDb, roundId: string, attemptOrdinal: number) {
    const { employeeRoundWorkspaceStates } = tablesOf(db)
    const row = (
      await db
        .select()
        .from(employeeRoundWorkspaceStates)
        .where(
          and(
            eq(employeeRoundWorkspaceStates.roundId, roundId),
            eq(employeeRoundWorkspaceStates.attemptOrdinal, attemptOrdinal),
          ),
        )
        .limit(1)
    )[0]
    return row === undefined ? null : row
  },
  async latestRoundValidation(db: PersistenceDb, roundId: string) {
    const { employeeRoundWorkspaceStates } = tablesOf(db)
    const row = (
      await db
        .select({ validationJson: employeeRoundWorkspaceStates.validationJson })
        .from(employeeRoundWorkspaceStates)
        .where(eq(employeeRoundWorkspaceStates.roundId, roundId))
        .orderBy(desc(employeeRoundWorkspaceStates.attemptOrdinal))
        .limit(1)
    )[0]
    return row?.validationJson ?? null
  },
  async approvalSaga(db: PersistenceDb, idempotencyKey: string) {
    const { employeeApprovalSagas } = tablesOf(db)
    const row = (
      await db
        .select()
        .from(employeeApprovalSagas)
        .where(eq(employeeApprovalSagas.idempotencyKey, idempotencyKey))
        .limit(1)
    )[0]
    return row === undefined ? null : row
  },
  async candidate(db: PersistenceDb, candidateRef: string) {
    const { employeeChangeCandidates } = tablesOf(db)
    const row = (
      await db
        .select()
        .from(employeeChangeCandidates)
        .where(eq(employeeChangeCandidates.candidateRef, candidateRef))
        .limit(1)
    )[0]
    return row === undefined ? null : row
  },
}

/** Runs `body`, returning its value with the statements it executed (text and bound values). */
async function recorded<T>(harness: ProviderHarness, body: () => Promise<T>) {
  const recording = harness.recordStatements()
  try {
    const value = await body()
    return {
      value,
      statements: recording.statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values,
      })),
    }
  } finally {
    recording.stop()
  }
}

describeEachProvider('RFC-664 — the owners run the removed statements', (harness) => {
  test('reads: same SQL, values, rows and order as the removed statements', async () => {
    const db = harness.db
    const fixture = await seedFixture(db)
    const stores = composeDevelopmentEmployeeStores(db, undefined)
    const platform = createEmployeePlatformWorkItemPersistence(stores)
    const workspaces = createEmployeeWorkspacePersistence(
      stores.caseWorkspaces,
      stores.repositories,
    )
    const pairs: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ...[fixture.caseId, fixture.orphanCaseId, 'case-missing'].map(
        (caseId) =>
          [
            `currentWorkspace(${caseId})`,
            () => platform.currentWorkspace(caseId),
            () => removed.currentWorkspace(db, caseId),
          ] as [string, () => Promise<unknown>, () => Promise<unknown>],
      ),
      ...[fixture.repoId, 'repo-missing'].flatMap(
        (id) =>
          [
            [
              `repositoryLocalPath(${id})`,
              () => workspaces.repositoryLocalPath(id),
              () => removed.localPath(db, id),
            ],
            [
              `localPath(${id})`,
              () => stores.repositories.localPath(id),
              () => removed.localPath(db, id),
            ],
          ] as [string, () => Promise<unknown>, () => Promise<unknown>][],
      ),
      ...[fixture.roundId, 'round-missing'].flatMap(
        (roundId) =>
          [
            [
              `latestRoundState(${roundId})`,
              () => workspaces.latestRoundState(roundId),
              () => removed.latestRoundState(db, roundId),
            ],
            [
              `roundState(${roundId}, 1)`,
              () => workspaces.roundState(roundId, 1),
              () => removed.roundState(db, roundId, 1),
            ],
            [
              `latestRoundValidation(${roundId})`,
              () => platform.latestRoundValidation(roundId),
              () => removed.latestRoundValidation(db, roundId),
            ],
          ] as [string, () => Promise<unknown>, () => Promise<unknown>][],
      ),
      ...[fixture.sagaKey, 'saga-missing'].map(
        (idempotencyKey) =>
          [
            `approvalSaga(${idempotencyKey})`,
            () => platform.approvalSaga(idempotencyKey),
            () => removed.approvalSaga(db, idempotencyKey),
          ] as [string, () => Promise<unknown>, () => Promise<unknown>],
      ),
      ...[fixture.candidateRef, 'candidate-missing'].map(
        (candidateRef) =>
          [
            `candidate(${candidateRef})`,
            () => platform.candidate(candidateRef),
            () => removed.candidate(db, candidateRef),
          ] as [string, () => Promise<unknown>, () => Promise<unknown>],
      ),
    ]
    for (const [name, owner, oracle] of pairs) {
      const actual = await recorded(harness, owner)
      const expected = await recorded(harness, oracle)
      expect([name, actual]).toEqual([name, expected])
    }
    // The seeded order is the point: the highest attempt wins regardless of insertion order.
    expect((await workspaces.latestRoundState(fixture.roundId))?.attemptOrdinal).toBe(2)
    expect(await platform.latestRoundValidation(fixture.roundId)).toBe('{"ok":true}')
    expect(await platform.currentWorkspace(fixture.orphanCaseId)).toBeNull()
  })

  test('the session sink reaches the approval writes after commit; without one nobody is told', async () => {
    const db = harness.db
    const { caseId, roundId } = await seedCaseAndRound(db)
    const told: ProcessFactChange[] = []
    const stores = composeDevelopmentEmployeeStores(db, { changed: (change) => told.push(change) })
    const persistence = createEmployeePlatformWorkItemPersistence(stores)
    await persistence.prepareApprovalSaga(sagaInput(caseId, roundId, `k-told-${caseId}`))
    expect(told).toEqual([])
    await persistence.recordApprovalSubmission(submission(`k-told-${caseId}`))
    await persistence.recordApprovalObservation(observation(`k-told-${caseId}`))
    // A write that matched no saga announces nothing.
    await persistence.recordApprovalSubmission(submission('k-missing'))
    expect(told).toEqual([{ caseIds: [caseId] }, { caseIds: [caseId] }])
    const silent = createEmployeePlatformWorkItemPersistence(
      composeDevelopmentEmployeeStores(db, undefined),
    )
    await silent.recordApprovalSubmission(submission(`k-told-${caseId}`))
    expect(told).toHaveLength(2)
  })

  // Implementation gate: inside a transaction the notification waits for the commit and is dropped on rollback (a
  // direct notify would pass the test above, whose writes run outside any transaction).
  test('an approval write inside a transaction tells the sink only after commit, never on rollback', async () => {
    const db = harness.db
    const { caseId, roundId } = await seedCaseAndRound(db)
    const told: ProcessFactChange[] = []
    const persistence = createEmployeePlatformWorkItemPersistence(
      composeDevelopmentEmployeeStores(db, { changed: (change) => told.push(change) }),
    )
    await persistence.prepareApprovalSaga(sagaInput(caseId, roundId, `k-commit-${caseId}`))
    let toldInside = -1
    await databaseSessionFor(db).transaction(async () => {
      await persistence.recordApprovalSubmission(submission(`k-commit-${caseId}`))
      toldInside = told.length
    })
    expect(toldInside).toBe(0)
    expect(told).toEqual([{ caseIds: [caseId] }])
    await expect(
      databaseSessionFor(db).transaction(async () => {
        await persistence.recordApprovalSubmission(submission(`k-commit-${caseId}`))
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(told).toHaveLength(1)
  })

  test('the mission MR view reads the redacted URL only when a claim exists, as before', async () => {
    const db = harness.db
    const fixture = await seedFixture(db)
    const missions = createMissionReadModelQueries(db, createRepositoryIdentityQueries(db))
    const withClaim = await seedMissionClaim(db, fixture.repoId)
    const withoutUrl = await seedMissionClaim(db, fixture.bareRepoId)
    for (const [missionId, repositoryId, href] of [
      [withClaim, fixture.repoId, 'https://git.example.test/team/app/-/merge_requests/7'],
      [withoutUrl, fixture.bareRepoId, null],
    ] as const) {
      const actual = await recorded(harness, () => missions.mergeRequest(missionId, repositoryId))
      expect(actual.value).toEqual({ iid: '7', state: 'opened', href })
      expect(actual.statements).toHaveLength(2)
      const url = await recorded(harness, () => removed.mergeRequestUrl(db, repositoryId))
      expect(actual.statements[1]).toEqual(url.statements[0])
    }
    const none = await recorded(harness, () =>
      missions.mergeRequest('mission-unclaimed', fixture.repoId),
    )
    expect(none.value).toBeNull()
    expect(none.statements).toHaveLength(1)
    expect(none.statements[0]!.sql).toContain('development_mr_claims')
  })

  // RFC-741 moved this here from the two files that read the URL for the capability matrix. The merge request view above
  // is what still reads it.
  test('the redacted URL of a repository that does not exist is null, like one without a URL', async () => {
    const db = harness.db
    const fixture = await seedFixture(db)
    const repositories = createRepositoryIdentityQueries(db)
    expect(await repositories.redactedUrl(fixture.repoId)).toBe(
      await removed.mergeRequestUrl(db, fixture.repoId),
    )
    expect(await repositories.redactedUrl(fixture.repoId)).not.toBeNull()
    expect(await repositories.redactedUrl(fixture.bareRepoId)).toBeNull()
    expect(await repositories.redactedUrl('repository-that-never-was')).toBeNull()
  })

  test('writes land as before; the saga reads back its own insert; the publication rolls back with an enclosing transaction', async () => {
    const db = harness.db
    const fixture = await seedFixture(db)
    const stores = composeDevelopmentEmployeeStores(db, undefined)
    const platform = createEmployeePlatformWorkItemPersistence(stores)
    const workspaces = createEmployeeWorkspacePersistence(
      stores.caseWorkspaces,
      stores.repositories,
    )
    const { caseId, roundId } = await seedCaseAndRound(db)

    // The saga's idempotent prepare: the insert and the read-back in one transaction; a replay returns the first row.
    const first = await platform.prepareApprovalSaga(sagaInput(caseId, roundId, `k-${caseId}`))
    expect(first).toEqual(await removed.approvalSaga(db, `k-${caseId}`))
    const replay = await platform.prepareApprovalSaga({
      ...sagaInput(caseId, roundId, `k-${caseId}`),
      id: `saga-replay-${caseId}`,
      adapterRevision: 9,
    })
    expect(replay).toEqual(first)

    await workspaces.insertWorkspace(workspaceRow(caseId, fixture.repoId))
    await workspaces.insertRoundState(roundRow(roundId, caseId, 0, null), 'error')
    await workspaces.insertRoundState(roundRow(roundId, caseId, 0, '{"ignored":true}'), 'ignore')
    await expect(
      workspaces.insertRoundState(roundRow(roundId, caseId, 0, '{"duplicate":true}'), 'error'),
    ).rejects.toThrow()
    await workspaces.upsertRoundState(roundRow(roundId, caseId, 1, '{"ok":"upserted"}'))
    await workspaces.upsertRoundState({
      ...roundRow(roundId, caseId, 1, '{"ok":"again"}'),
      updatedAt: T0 + 5,
    })
    await workspaces.updateRoundState({
      roundId,
      attemptOrdinal: 0,
      patch: { validationJson: '{"ok":"patched"}', updatedAt: T0 + 6 },
    })
    expect(await removed.roundState(db, roundId, 0)).toMatchObject({
      validationJson: '{"ok":"patched"}',
      updatedAt: T0 + 6,
    })
    expect(await removed.latestRoundState(db, roundId)).toMatchObject({
      attemptOrdinal: 1,
      validationJson: '{"ok":"again"}',
      updatedAt: T0 + 5,
    })

    const candidateRef = `cand-${caseId}`
    await platform.insertCandidate(candidateInput(candidateRef, caseId, roundId))
    await platform.insertCandidate({
      ...candidateInput(candidateRef, caseId, roundId),
      treeOid: 'u'.repeat(40),
    })
    await platform.recordCandidateCommit({
      candidateRef,
      commitSha: 'c'.repeat(40),
      updatedAt: T0 + 1,
    })
    expect(await removed.candidate(db, candidateRef)).toMatchObject({
      state: 'committed',
      treeOid: 't'.repeat(40),
      commitSha: 'c'.repeat(40),
    })

    // An enclosing transaction that throws takes both of the publication's updates with it (the nested transaction reuses
    // the enclosing one, exactly as the removed statements did).
    const before = await removed.currentWorkspace(db, caseId)
    await expect(
      databaseSessionFor(db).transaction(async () => {
        await platform.publishCandidateAndWorkspace({
          candidateRef,
          caseId,
          commitSha: 'd'.repeat(40),
          pushReceiptJson: '{"pushed":true}',
          updatedAt: T0 + 2,
        })
        throw new Error('rfc664-rollback')
      }),
    ).rejects.toThrow('rfc664-rollback')
    expect(await removed.candidate(db, candidateRef)).toMatchObject({ state: 'committed' })
    expect(await removed.currentWorkspace(db, caseId)).toEqual(before)
    await platform.publishCandidateAndWorkspace({
      candidateRef,
      caseId,
      commitSha: 'd'.repeat(40),
      pushReceiptJson: '{"pushed":true}',
      updatedAt: T0 + 2,
    })
    expect(await removed.candidate(db, candidateRef)).toMatchObject({
      state: 'published',
      commitSha: 'd'.repeat(40),
      pushReceiptJson: '{"pushed":true}',
    })
    expect((await removed.currentWorkspace(db, caseId))?.row).toMatchObject({
      baselineSha: 'd'.repeat(40),
      remoteHeadSha: 'd'.repeat(40),
      state: 'published',
      updatedAt: T0 + 2,
    })
    await platform.updateWorkspaceHead({
      caseId,
      baselineSha: 'e'.repeat(40),
      remoteHeadSha: 'f'.repeat(40),
      updatedAt: T0 + 3,
    })
    expect<unknown>(await platform.currentWorkspace(caseId)).toEqual(
      await removed.currentWorkspace(db, caseId),
    )
    expect((await platform.currentWorkspace(caseId))?.row).toMatchObject({
      baselineSha: 'e'.repeat(40),
      remoteHeadSha: 'f'.repeat(40),
      state: 'published',
    })
  })

  test('the publication is one transaction: when the workspace update fails, the candidate update is rolled back', async () => {
    const db = harness.db
    const fixture = await seedFixture(db)
    const platform = createEmployeePlatformWorkItemPersistence(
      composeDevelopmentEmployeeStores(db, undefined),
    )
    const binding = harness.applicationBinding
    const hide =
      binding.provider === 'sqlite'
        ? async (from: string, to: string) => {
            binding.db.$client.run(`ALTER TABLE ${from} RENAME TO ${to}`)
          }
        : async (from: string, to: string) => {
            await binding.runtime
              .providerPool()
              .unsafe(`ALTER TABLE agent_workflow.${from} RENAME TO ${to}`)
          }
    // The second statement (the workspace update) fails; the first (the candidate update) must not survive it.
    await hide('employee_case_workspaces', 'employee_case_workspaces_rfc664_hidden')
    try {
      await expect(
        platform.publishCandidateAndWorkspace({
          candidateRef: fixture.candidateRef,
          caseId: fixture.caseId,
          commitSha: 'd'.repeat(40),
          pushReceiptJson: '{"pushed":true}',
          updatedAt: T0 + 2,
        }),
      ).rejects.toThrow()
    } finally {
      await hide('employee_case_workspaces_rfc664_hidden', 'employee_case_workspaces')
    }
    expect(await removed.candidate(db, fixture.candidateRef)).toMatchObject({
      state: 'prepared',
      commitSha: null,
      pushReceiptJson: null,
    })
  })

  test('the doctor’s sealed URLs: the removed statement’s rows, on the native handle the doctor opens', async () => {
    const db = harness.db
    const { cachedRepos } = tablesOf(db)
    for (const [id, urlEnc] of [
      ['sealed-a', 'enc-a'],
      ['sealed-b', 'enc-b'],
      ['sealed-empty', ''],
      ['sealed-null', null],
    ] as const)
      await insertOne(db, cachedRepos, {
        id,
        urlHash: id,
        urlEnc,
        localPath: `/tmp/${id}`,
        lastFetchedAt: T0,
        createdAt: T0,
      })
    const binding = harness.applicationBinding
    const source =
      binding.provider === 'sqlite'
        ? { provider: 'sqlite' as const, db: binding.db.$client }
        : { provider: 'postgresql' as const, pool: binding.runtime.providerPool() }
    const oracle =
      source.provider === 'sqlite'
        ? (
            source.db
              .query(
                "SELECT url_enc AS urlEnc FROM cached_repos WHERE url_enc IS NOT NULL AND url_enc != ''",
              )
              .all() as { urlEnc: string }[]
          ).map((row) => row.urlEnc)
        : (
            await source.pool.unsafe(
              'SELECT url_enc AS "urlEnc" FROM agent_workflow.cached_repos WHERE url_enc IS NOT NULL AND url_enc != \'\'',
            )
          ).map((row: { urlEnc?: unknown }) => String(row.urlEnc ?? ''))
    const listed = await listSealedRepositoryUrls(source)
    expect([...listed].sort()).toEqual(['enc-a', 'enc-b'])
    expect(listed).toEqual(oracle)
  })
})

// The PostgreSQL branch of the doctor reads through the port and reports as before (the SQLite branch opens the file and
// is driven end to end by rfc213-credential-brick).
describeEachProvider('RFC-664 — the doctor’s report over the owner’s read', (harness) => {
  let home: string
  let previous: string | undefined
  beforeEach(() => {
    previous = process.env.AGENT_WORKFLOW_HOME
    home = mkdtempSync(join(tmpdir(), 'rfc664-doctor-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  })
  afterEach(() => {
    if (previous === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
    else scopedEnv.set('AGENT_WORKFLOW_HOME', previous)
    rmSync(home, { recursive: true, force: true })
  })

  test('decryptable, undecryptable and empty sets report exactly as the removed read did', async () => {
    const binding = harness.applicationBinding
    const calls: string[] = []
    const port = {
      async listSealedUrls(source: Parameters<typeof listSealedRepositoryUrls>[0]) {
        calls.push(source.provider)
        return await listSealedRepositoryUrls(source)
      },
    }
    if (binding.provider !== 'postgresql') {
      // SQLite: the doctor opens the database file itself (read-only, the daemon may be down). No file yet: no read.
      expect(await checkSealedCredentials(port)).toEqual({
        name: 'repo credentials',
        ok: true,
        message: '(no database yet)',
      })
      expect(calls).toEqual([])
      // A file with one decryptable and one undecryptable sealed URL (and an empty one the read skips).
      const file = openDb({ path: Paths.db })
      const box = createSecretBox(Paths.secretKeyFile)
      const { cachedRepos } = tablesOf(file)
      for (const [id, urlEnc] of [
        ['doctor-good', box.seal('https://user:token@git.example.test/a.git')],
        ['doctor-empty', ''],
      ] as const)
        await insertOne(file, cachedRepos, {
          id,
          urlHash: id,
          urlEnc,
          localPath: `/tmp/${id}`,
          lastFetchedAt: T0,
          createdAt: T0,
        })
      const client = (file as unknown as { $client: Database }).$client
      client.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      expect(await checkSealedCredentials(port)).toEqual({
        name: 'repo credentials',
        ok: true,
        message: '1 sealed, all decryptable',
      })
      await insertOne(file, cachedRepos, {
        id: 'doctor-bad',
        urlHash: 'doctor-bad',
        urlEnc: 'not-a-sealed-value',
        localPath: '/tmp/doctor-bad',
        lastFetchedAt: T0,
        createdAt: T0,
      })
      client.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      client.close()
      expect(await checkSealedCredentials(port)).toMatchObject({
        name: 'repo credentials',
        ok: false,
        message: expect.stringContaining('1/2 sealed repo credential(s) cannot be decrypted'),
      })
      expect(calls).toEqual(['sqlite', 'sqlite'])
      return
    }
    expect(await checkPostgresqlSealedCredentials(binding.runtime, port)).toEqual({
      name: 'repo credentials',
      ok: true,
      message: 'no sealed credentials',
    })
    const box = createSecretBox(Paths.secretKeyFile)
    const { cachedRepos } = tablesOf(harness.db)
    await insertOne(harness.db, cachedRepos, {
      id: 'doctor-good',
      urlHash: 'doctor-good',
      urlEnc: box.seal('https://user:token@git.example.test/a.git'),
      localPath: '/tmp/doctor-good',
      lastFetchedAt: T0,
      createdAt: T0,
    })
    expect(await checkPostgresqlSealedCredentials(binding.runtime, port)).toEqual({
      name: 'repo credentials',
      ok: true,
      message: '1 sealed, all decryptable',
    })
    await insertOne(harness.db, cachedRepos, {
      id: 'doctor-bad',
      urlHash: 'doctor-bad',
      urlEnc: 'not-a-sealed-value',
      localPath: '/tmp/doctor-bad',
      lastFetchedAt: T0,
      createdAt: T0,
    })
    expect(await checkPostgresqlSealedCredentials(binding.runtime, port)).toMatchObject({
      name: 'repo credentials',
      ok: false,
      message: expect.stringContaining('1/2 sealed repo credential(s) cannot be decrypted'),
    })
    // A failing read still reaches the doctor's "(unavailable: …)" fallback instead of an empty set.
    const failing = {
      async listSealedUrls() {
        throw new Error('rfc664 sealed read failed')
      },
    }
    expect(await checkPostgresqlSealedCredentials(binding.runtime, failing)).toEqual({
      name: 'repo credentials',
      ok: true,
      message: '(unavailable: rfc664 sealed read failed)',
    })
    expect(calls).toEqual(['postgresql', 'postgresql', 'postgresql'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------

async function seedCaseAndRound(db: PersistenceDb): Promise<{ caseId: string; roundId: string }> {
  const suffix = `${Math.random().toString(36).slice(2, 10)}`
  const caseId = `case-${suffix}`
  const roundId = `round-${suffix}`
  const { employeeCases, employeeReactionRounds } = tablesOf(db)
  await insertOne(db, employeeCases, {
    id: caseId,
    employeeId: 'emp-1',
    employeeRevision: 1,
    typeId: 'type-1',
    typeRevision: 1,
    primaryContextId: `ctx-${caseId}`,
    executionPolicyRevision: 1,
    createdAt: T0,
    updatedAt: T0,
  })
  await insertOne(db, employeeReactionRounds, {
    id: roundId,
    caseId,
    caseRevision: 1,
    employeeId: 'emp-1',
    employeeRevision: 1,
    ruleId: 'rule-1',
    workItemRef: 'work-1',
    workContractId: 'contract-1',
    workContractVersion: 1,
    executionPolicyRevision: 1,
    inputContextRefsJson: '[]',
    planJson: '{}',
    createdAt: T0,
    updatedAt: T0,
  })
  return { caseId, roundId }
}

function workspaceRow(caseId: string, cachedRepoId: string) {
  return {
    caseId,
    repositoryId: 'repo-logical',
    cachedRepoId,
    baselineSha: 'a'.repeat(40),
    targetBranch: 'main',
    sourceBranch: `aw/${caseId}`,
    remoteHeadSha: null,
    state: 'active' as const,
    createdAt: T0,
    updatedAt: T0,
  }
}

function roundRow(
  roundId: string,
  caseId: string,
  attemptOrdinal: number,
  validationJson: string | null,
) {
  return {
    roundId,
    attemptOrdinal,
    caseId,
    baselineSha: 'a'.repeat(40),
    preStateJson: '{}',
    checkpointDigest: 'k'.repeat(64),
    validationJson,
    createdAt: T0,
    updatedAt: T0,
  }
}

function sagaInput(caseId: string, roundId: string, idempotencyKey: string) {
  return {
    id: `saga-${idempotencyKey}`,
    caseId,
    submitRoundId: roundId,
    adapterId: 'adapter-1',
    adapterRevision: 2,
    validatedDraftRef: 'draft-1',
    intentDigest: 'i'.repeat(64),
    deadlineAt: '2026-01-02T00:00:00.000Z',
    idempotencyKey,
    correlationRef: null,
    externalRequestRef: null,
    submittedRevision: null,
    submittedAt: null,
    latestStatus: 'prepared' as const,
    observedRevision: null,
    evidenceRef: null,
    observedAt: null,
    createdAt: T0,
    updatedAt: T0,
  }
}

function submission(idempotencyKey: string) {
  return {
    idempotencyKey,
    correlationRef: 'corr-1',
    externalRequestRef: 'ext-1',
    submittedRevision: 'r1',
    submittedAt: '2026-01-01T00:00:01.000Z',
    updatedAt: T0 + 1,
  }
}

function observation(idempotencyKey: string) {
  return {
    idempotencyKey,
    latestStatus: 'approved' as const,
    observedRevision: 'r2',
    evidenceRef: 'evidence-1',
    observedAt: '2026-01-01T00:00:02.000Z',
    updatedAt: T0 + 2,
  }
}

function candidateInput(candidateRef: string, caseId: string, roundId: string) {
  return {
    candidateRef,
    caseId,
    roundId,
    baselineSha: 'a'.repeat(40),
    treeOid: 't'.repeat(40),
    receiptJson: '{"files":1}',
    summarySource: 'agent',
    createdAt: T0,
    updatedAt: T0,
  }
}

async function seedMissionClaim(db: PersistenceDb, repositoryId: string): Promise<string> {
  const { developmentMissions, developmentMrClaims } = tablesOf(db)
  const missionId = `mission-${Math.random().toString(36).slice(2, 10)}`
  await insertOne(db, developmentMissions, {
    id: missionId,
    status: 'working',
    repositoryId,
    sourceKind: 'direct',
    deliveryKind: 'create-merge-request',
    launchIdempotencyKey: `idem-${missionId}`,
    createdAt: T0,
    updatedAt: T0,
  })
  await insertOne(db, developmentMrClaims, {
    id: `claim-${missionId}`,
    codeHostEndpointRef: 'gitlab-endpoint',
    stableProjectRef: `project-${missionId}`,
    mrIid: '7',
    missionId,
    epoch: 0,
    state: 'opened',
    createdAt: T0,
  })
  return missionId
}

/** Two repositories (one without a redacted URL), a case with a workspace, an orphan case and three attempts. */
async function seedFixture(db: PersistenceDb) {
  const { cachedRepos, employeeCaseWorkspaces, employeeRoundWorkspaceStates } = tablesOf(db)
  const suffix = Math.random().toString(36).slice(2, 10)
  const repoId = `repo-${suffix}`
  const bareRepoId = `bare-${suffix}`
  await insertOne(db, cachedRepos, {
    id: repoId,
    urlHash: `h-${repoId}`,
    urlRedacted: 'https://git.example.test/team/app.git',
    localPath: `/tmp/aw-repos/${repoId}`,
    lastFetchedAt: T0,
    createdAt: T0,
  })
  await insertOne(db, cachedRepos, {
    id: bareRepoId,
    urlHash: `h-${bareRepoId}`,
    urlRedacted: null,
    localPath: `/tmp/aw-repos/${bareRepoId}`,
    lastFetchedAt: T0,
    createdAt: T0,
  })
  const { caseId, roundId } = await seedCaseAndRound(db)
  const { caseId: orphanCaseId } = await seedCaseAndRound(db)
  await insertOne(db, employeeCaseWorkspaces, workspaceRow(caseId, repoId))
  await insertOne(db, employeeCaseWorkspaces, workspaceRow(orphanCaseId, 'repo-missing'))
  for (const [attemptOrdinal, validationJson] of [
    [0, '{"ok":false}'],
    [2, '{"ok":true}'],
    [1, null],
  ] as const)
    await insertOne(
      db,
      employeeRoundWorkspaceStates,
      roundRow(roundId, caseId, attemptOrdinal, validationJson),
    )
  const sagaKey = `fixture-${suffix}`
  const platform = createEmployeePlatformWorkItemRows(db)
  await platform.prepareApprovalSaga(sagaInput(caseId, roundId, sagaKey))
  const candidateRef = `fixture-cand-${suffix}`
  await platform.insertCandidate(candidateInput(candidateRef, caseId, roundId))
  return { repoId, bareRepoId, caseId, orphanCaseId, roundId, sagaKey, candidateRef }
}
