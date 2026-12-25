// RFC-633 (design/RFC-633-observability-complete-live-statistics/design.md §3.3, §4 step 6, §5.3,
// §5.4, §6): the digital-employee facts the statistics projection reads, on both providers. None of
// them takes a viewer: the projection projects every case and applies visibility when it is read.
//
// What this file locks:
//   - casesByIds: the rows `case` returns to a viewer who reads every case, any state, whoever owns them;
//   - caseViewers: the owner and the members of each case — exactly whom `canViewCase` lets read it;
//   - casePage: case ids newest first by primary key (not by creation time), strictly before the
//     cursor, none created before notBefore;
//   - activeCaseIds / unfinishedCaseIds: by state, any age, by id after the cursor;
//   - caseTerminalBetween: terminal cases with their terminal moment in [from, to), oldest first, after
//     the cursor;
//   - outboxPending: a case is pending while one of its lifecycle events waits in the outbox or is
//     claimed by a worker; a published one, a terminally failed one and other outbox work do not count;
//   - the id batch rule, and that a list read with no room reads nothing.
import { expect, test } from 'bun:test'
import { createProcessEmployeeFacts } from '@/modules/digital-employee/composition/processFacts'
import type { EmployeeCaseRecord } from '@/modules/digital-employee/domain/runtimeModel'
import { createRuntimePersistence } from '@/modules/digital-employee/infrastructure/runtimeStore'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { PROCESS_FACT_ID_BATCH, type ProcessViewer } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 10, 1)

/** No case of these fixtures is of a registered type: nothing here asks a type anything. */
const NO_TYPES: Parameters<typeof createProcessEmployeeFacts>[1] = {
  typePackages: [],
  contextCodecs: [],
}

const AUDITOR: ProcessViewer = { userId: 'auditor-1', canReadAll: true }

function caseRecord(id: string, overrides: Partial<EmployeeCaseRecord> = {}): EmployeeCaseRecord {
  return {
    id,
    name: `Case ${id}`,
    employeeRef: { id: 'employee-a', revision: 1 },
    typeRef: { typeId: 'fixture.type', revision: 1 },
    primaryContextId: `${id}-context`,
    executionPolicyRevision: 1,
    maxDurationMs: null,
    consumedDurationMs: 0,
    maxTotalTokens: null,
    consumedTotalTokens: 0,
    ownerUserId: 'owner-1',
    launchOrigin: 'manual',
    state: 'active',
    terminalKind: null,
    blockReason: null,
    currentWorkItemRef: null,
    activeRoundId: null,
    revision: 1,
    writerGeneration: 1,
    createdAt: T0,
    updatedAt: T0,
    terminalAt: null,
    ...overrides,
  }
}

/** Creates the case the way the runtime does: with its primary context and its first lifecycle event. */
async function seedCase(
  db: PersistenceDb,
  id: string,
  overrides: Partial<EmployeeCaseRecord> = {},
): Promise<void> {
  const record = caseRecord(id, overrides)
  await createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES }).createCase({
    caseRecord: record,
    primaryContext: {
      id: record.primaryContextId,
      caseId: id,
      typeId: 'fixture.root',
      schemaVersion: 1,
      revision: 1,
      lifecycleState: 'active',
      stateJson: '{}',
      artifactRefs: [],
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
    },
    contextDigest: '0'.repeat(64),
    externalSubject: { typeId: 'fixture.subject', subjectRef: `subject:${id}` },
    eventOrigin: null,
    uploadClaims: [],
    initialMembers: [],
  })
}

async function seedUser(db: PersistenceDb, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status: 'active',
    createdAt: T0,
    updatedAt: T0,
  })
}

/** What the runtime's outbox worker does with every due entry once it was published. */
async function publishAll(db: PersistenceDb): Promise<void> {
  const store = createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES })
  for (;;) {
    const outbox = await store.claimOutbox({
      workerId: 'rfc633-fixture',
      now: T0 + DAY,
      leaseMs: MINUTE,
    })
    if (outbox === null) return
    await store.completeOutbox(outbox.id, 'rfc633-fixture', T0 + DAY)
  }
}

describeEachProvider('RFC-633 digital-employee facts for the statistics projection', (harness) => {
  test('cases by id, any state and whoever owns them: the rows `case` returns to a read-all viewer', async () => {
    const db = harness.db
    const { employeeDefinitions } = tablesOf(db)
    await insertOne(db, employeeDefinitions, {
      id: 'employee-a',
      name: 'Alpha',
      typeId: 'fixture.type',
      typeRevision: 1,
      configurationJson: '{}',
      createdAt: T0,
      updatedAt: T0,
    })
    await seedCase(db, 'c-active', { createdAt: T0 + 1 * HOUR, launchOrigin: 'webhook' })
    await seedCase(db, 'c-blocked', {
      createdAt: T0 + 2 * HOUR,
      state: 'blocked',
      blockReason: 'waiting for a decision',
    })
    await seedCase(db, 'c-ended', {
      createdAt: T0 + 3 * HOUR,
      state: 'terminal',
      terminalKind: 'canceled',
      terminalAt: T0 + 4 * HOUR,
      employeeRef: { id: 'employee-gone', revision: 2 },
    })
    await seedCase(db, 'c-foreign', { createdAt: T0 + 4 * HOUR, ownerUserId: 'owner-2' })
    const facts = createProcessEmployeeFacts(db, NO_TYPES)

    const rows = await facts.casesByIds([
      'c-foreign',
      'c-ended',
      'c-missing',
      'c-active',
      'c-blocked',
      'c-active',
    ])
    expect(rows.map((row) => row.caseId)).toEqual(['c-active', 'c-blocked', 'c-ended', 'c-foreign'])
    for (const row of rows) expect(row).toEqual((await facts.case(AUDITOR, row.caseId))!)
    expect(rows.find((row) => row.caseId === 'c-active')).toMatchObject({
      employeeName: 'Alpha',
      origin: 'webhook',
      state: 'active',
    })
    expect(rows.find((row) => row.caseId === 'c-ended')).toMatchObject({
      employeeName: null,
      state: 'terminal',
      terminalAt: T0 + 4 * HOUR,
    })
    // No viewer: a case its viewer could not read is answered all the same.
    expect(await facts.case({ userId: 'owner-1', canReadAll: false }, 'c-foreign')).toBeNull()
  })

  test('the owner and the members of each case: exactly whom canViewCase lets read it', async () => {
    const db = harness.db
    for (const id of ['member-1', 'member-2']) await seedUser(db, id)
    await seedCase(db, 'v-own', { ownerUserId: 'owner-1' })
    await seedCase(db, 'v-ownerless', { ownerUserId: null })
    await seedCase(db, 'v-solo', { ownerUserId: 'owner-2' })
    const store = createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES })
    await store.replaceCaseMembers({
      caseId: 'v-own',
      ownerUserId: 'owner-1',
      members: [
        { userId: 'member-2', role: 'collaborator' },
        { userId: 'member-1', role: 'observer' },
      ],
      addedBy: 'fixture',
      now: T0,
    })
    await store.replaceCaseMembers({
      caseId: 'v-ownerless',
      ownerUserId: null,
      members: [{ userId: 'member-1', role: 'collaborator' }],
      addedBy: 'fixture',
      now: T0,
    })
    const facts = createProcessEmployeeFacts(db, NO_TYPES)
    const cases = ['v-own', 'v-ownerless', 'v-solo']

    const rows = await facts.caseViewers([...cases, 'v-missing'])
    // Either member role is a member; owners first.
    expect(rows).toEqual([
      { unitId: 'v-own', userId: 'owner-1', role: 'owner' },
      { unitId: 'v-own', userId: 'member-1', role: 'member' },
      { unitId: 'v-own', userId: 'member-2', role: 'member' },
      { unitId: 'v-ownerless', userId: 'member-1', role: 'member' },
      { unitId: 'v-solo', userId: 'owner-2', role: 'owner' },
    ])

    // Whoever the rows name may read the case, and nobody else may: the module's own rule.
    const named = new Set(rows.map((row) => `${row.unitId}|${row.userId}`))
    for (const userId of ['owner-1', 'owner-2', 'member-1', 'member-2', 'stranger-1'])
      for (const caseId of cases)
        expect([caseId, userId, named.has(`${caseId}|${userId}`)]).toEqual([
          caseId,
          userId,
          (await facts.case({ userId, canReadAll: false }, caseId)) !== null,
        ])
  })

  test('case pages: newest id first, strictly before the cursor, none created before notBefore', async () => {
    const db = harness.db
    await seedCase(db, 'case-00', { createdAt: T0 - 1 })
    for (let index = 1; index <= 6; index++)
      await seedCase(db, `case-0${index}`, { createdAt: T0 + (index - 1) * HOUR })
    // The order is the primary key's: a ULID is minted in creation order, so an id is never compared
    // with a clock that disagrees with it. This one was stamped earlier than the case before it.
    await seedCase(db, 'case-07', { createdAt: T0 + 30 * MINUTE })
    const facts = createProcessEmployeeFacts(db, NO_TYPES)

    const everything = [
      { caseId: 'case-07', createdAt: T0 + 30 * MINUTE },
      { caseId: 'case-06', createdAt: T0 + 5 * HOUR },
      { caseId: 'case-05', createdAt: T0 + 4 * HOUR },
      { caseId: 'case-04', createdAt: T0 + 3 * HOUR },
      { caseId: 'case-03', createdAt: T0 + 2 * HOUR },
      { caseId: 'case-02', createdAt: T0 + 1 * HOUR },
      { caseId: 'case-01', createdAt: T0 },
    ]
    expect(await facts.casePage({ before: null, notBefore: T0, limit: 100 })).toEqual(everything)
    const walked: { caseId: string; createdAt: number }[] = []
    let before: string | null = null
    for (let pages = 0; pages < 10; pages++) {
      const page: readonly { readonly caseId: string; readonly createdAt: number }[] =
        await facts.casePage({ before, notBefore: T0, limit: 3 })
      if (!page.length) break
      expect(page.length).toBeLessThanOrEqual(3)
      walked.push(...page)
      before = page[page.length - 1]!.caseId
    }
    expect(walked).toEqual(everything)
    expect(await facts.casePage({ before: 'case-03', notBefore: T0, limit: 100 })).toEqual(
      everything.slice(5),
    )
    expect(await facts.casePage({ before: null, notBefore: T0 - 1, limit: 100 })).toHaveLength(8)
    expect(await facts.casePage({ before: null, notBefore: T0, limit: 0 })).toEqual([])
    expect(await facts.casePage({ before: null, notBefore: T0, limit: -1 })).toEqual([])
  })

  test('active and unfinished cases of any age by id after the cursor; terminal ones by their terminal moment', async () => {
    const db = harness.db
    const from = T0 + DAY
    const to = T0 + 2 * DAY
    await seedCase(db, 'k-active-1', { createdAt: T0 })
    // Created long before any window: still open now.
    await seedCase(db, 'k-active-2', { createdAt: T0 - 400 * DAY })
    await seedCase(db, 'k-waiting', { state: 'waiting' })
    await seedCase(db, 'k-blocked', { state: 'blocked', blockReason: 'needs a decision' })
    const ended = (terminalAt: number): Partial<EmployeeCaseRecord> => ({
      state: 'terminal',
      terminalKind: 'completed',
      terminalAt,
    })
    await seedCase(db, 'k-ended-before', ended(from - 1))
    await seedCase(db, 'k-ended-a', ended(from))
    // Ended in the same millisecond: the id decides.
    await seedCase(db, 'k-ended-c', ended(from + HOUR))
    await seedCase(db, 'k-ended-b', ended(from + HOUR))
    await seedCase(db, 'k-ended-at-to', ended(to))
    const facts = createProcessEmployeeFacts(db, NO_TYPES)

    expect(await facts.activeCaseIds(100)).toEqual(['k-active-1', 'k-active-2'])
    expect(await facts.activeCaseIds(1)).toEqual(['k-active-1'])
    expect(await facts.unfinishedCaseIds(null, 100)).toEqual([
      'k-active-1',
      'k-active-2',
      'k-blocked',
      'k-waiting',
    ])
    expect(await facts.unfinishedCaseIds('k-active-2', 1)).toEqual(['k-blocked'])
    expect(await facts.unfinishedCaseIds('k-waiting', 100)).toEqual([])

    const window = [
      { caseId: 'k-ended-a', terminalAt: from },
      { caseId: 'k-ended-b', terminalAt: from + HOUR },
      { caseId: 'k-ended-c', terminalAt: from + HOUR },
    ]
    expect(await facts.caseTerminalBetween({ from, to, after: null, limit: 100 })).toEqual(window)
    expect(await facts.caseTerminalBetween({ from, to, after: null, limit: 2 })).toEqual(
      window.slice(0, 2),
    )
    expect(
      await facts.caseTerminalBetween({
        from,
        to,
        after: { at: from + HOUR, caseId: 'k-ended-b' },
        limit: 100,
      }),
    ).toEqual(window.slice(2))
    expect(
      await facts.caseTerminalBetween({ from: to, to: to + 1, after: null, limit: 100 }),
    ).toEqual([{ caseId: 'k-ended-at-to', terminalAt: to }])

    for (const limit of [0, -1]) {
      expect(await facts.activeCaseIds(limit)).toEqual([])
      expect(await facts.unfinishedCaseIds(null, limit)).toEqual([])
      expect(await facts.caseTerminalBetween({ from, to, after: null, limit })).toEqual([])
    }

    // Takeover review (2026-12-02), A-F4: the 60-second sweep read the first 5,000 active cases
    // and nothing after them. Active cases are paged like the unfinished ones.
    expect(await facts.activeCaseIds(100, 'k-active-1')).toEqual(['k-active-2'])
    expect(await facts.activeCaseIds(100, 'k-active-2')).toEqual([])
    expect(await facts.activeCaseIds(100, null)).toEqual(['k-active-1', 'k-active-2'])
  })

  // Takeover review (2026-12-02), A-F6: what the history backfill has to cover, so its progress is
  // the share of the history there is and not of the whole retention period.
  test('the oldest creation at or after a moment, whatever the state', async () => {
    const db = harness.db
    const facts = createProcessEmployeeFacts(db, NO_TYPES)
    expect(await facts.oldestCaseCreatedAt(T0 - 500 * DAY)).toBeNull()
    await seedCase(db, 'o-new', { createdAt: T0 + 5 * HOUR })
    await seedCase(db, 'o-mid', {
      createdAt: T0 + 2 * HOUR,
      state: 'terminal',
      terminalKind: 'completed',
      terminalAt: T0 + 3 * HOUR,
    })
    await seedCase(db, 'o-ancient', { createdAt: T0 - 400 * DAY })
    expect(await facts.oldestCaseCreatedAt(T0)).toBe(T0 + 2 * HOUR)
    expect(await facts.oldestCaseCreatedAt(T0 + 2 * HOUR)).toBe(T0 + 2 * HOUR)
    expect(await facts.oldestCaseCreatedAt(T0 + 2 * HOUR + 1)).toBe(T0 + 5 * HOUR)
    expect(await facts.oldestCaseCreatedAt(T0 - 500 * DAY)).toBe(T0 - 400 * DAY)
    expect(await facts.oldestCaseCreatedAt(T0 + 6 * HOUR)).toBeNull()
  })

  test('a case is pending while a lifecycle event waits in the outbox or is claimed, not once it is published or given up', async () => {
    const db = harness.db
    const store = createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES })
    const cases = ['c-published', 'c-claimed', 'c-failed', 'c-pending', 'c-other']
    for (const [index, caseId] of cases.entries())
      await seedCase(db, caseId, { createdAt: T0 + index * MINUTE })
    const facts = createProcessEmployeeFacts(db, NO_TYPES)
    const asked = [...cases, 'c-missing']

    // Creating a case writes its first lifecycle event; nothing has been published yet.
    expect(await facts.outboxPending(asked)).toEqual(new Set(cases))
    await publishAll(db)
    expect(await facts.outboxPending(asked)).toEqual(new Set())

    // Each of three cases changes state again: one more lifecycle event each, oldest first.
    await store.blockCase('c-claimed', 'needs a decision', T0 + 10 * MINUTE)
    await store.blockCase('c-failed', 'needs a decision', T0 + 11 * MINUTE)
    await store.blockCase('c-pending', 'needs a decision', T0 + 12 * MINUTE)
    // Outbox work of another kind is not a lifecycle event.
    const { employeeOsOutbox } = tablesOf(db)
    await insertOne(db, employeeOsOutbox, {
      id: 'subscribe:c-other',
      caseId: 'c-other',
      kind: 'event-subscribe',
      payloadJson: '{}',
      dedupeKey: 'event-subscribe:c-other',
      state: 'pending',
      attemptCount: 0,
      nextAttemptAt: T0 + 13 * MINUTE,
      createdAt: T0 + 13 * MINUTE,
      updatedAt: T0 + 13 * MINUTE,
    })
    // A worker holds one event; another one is given up for good.
    const claimed = await store.claimOutbox({
      workerId: 'worker-1',
      now: T0 + DAY,
      leaseMs: MINUTE,
    })
    expect(claimed?.caseId).toBe('c-claimed')
    const givenUp = await store.claimOutbox({
      workerId: 'worker-1',
      now: T0 + DAY,
      leaseMs: MINUTE,
    })
    expect(givenUp?.caseId).toBe('c-failed')
    await store.retryOutbox({
      id: givenUp!.id,
      workerId: 'worker-1',
      now: T0 + DAY,
      nextAttemptAt: T0 + DAY,
      error: 'the event center refused it',
      terminal: true,
    })

    expect(await facts.outboxPending(asked)).toEqual(new Set(['c-claimed', 'c-pending']))
    expect(await facts.outboxPending(['c-pending'])).toEqual(new Set(['c-pending']))
    expect(await facts.outboxPending(['c-published', 'c-failed', 'c-other'])).toEqual(new Set())
  })

  test('an id list holds at most 500 ids, repeats count once, and an empty list answers empty', async () => {
    const db = harness.db
    await seedCase(db, 'case-one', { ownerUserId: 'owner-1' })
    const facts = createProcessEmployeeFacts(db, NO_TYPES)
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `case-${index}`)
    const reads: Record<string, (caseIds: readonly string[]) => Promise<unknown>> = {
      casesByIds: (caseIds) => facts.casesByIds(caseIds),
      caseViewers: (caseIds) => facts.caseViewers(caseIds),
      outboxPending: async (caseIds) => [...(await facts.outboxPending(caseIds))],
    }
    for (const [name, read] of Object.entries(reads)) {
      await expect(read(ids(PROCESS_FACT_ID_BATCH + 1)), name).rejects.toThrow(RangeError)
      expect([name, await read(ids(PROCESS_FACT_ID_BATCH))]).toEqual([name, []])
      expect([name, await read([])]).toEqual([name, []])
    }
    expect(await facts.casesByIds(['case-one', 'case-one', 'case-one'])).toHaveLength(1)
    expect(await facts.caseViewers(['case-one', 'case-one'])).toEqual([
      { unitId: 'case-one', userId: 'owner-1', role: 'owner' },
    ])
    expect(await facts.outboxPending(['case-one', 'case-one'])).toEqual(new Set(['case-one']))
  })
})
