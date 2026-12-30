// Explicit graph requests enter the existing durable Case inbox; no second scheduler.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { createGraphCaseIntake } from '@/modules/development-automation/application/graph-development/caseIntake'
import {
  GRAPH_EVENT_SOURCE,
  graphEmployeeTypePackage,
} from '@/modules/development-automation/application/graph-development/employeeType'
import { composeGraphDeliveryLifecycleTypePackage } from '@/modules/development-automation/composition/graphDeliveryLifecycle'
import { GRAPH_MR_JOB_ID } from '@/modules/development-automation/application/graph-development/deliveryJobs'
import { GRAPH_DELIVERY_EMPLOYEE_TYPE } from '@/modules/development-automation/application/graph-development/deliveryLifecycle'
import { describeEachProvider } from './helpers/eachProvider'
import { employeeAutomationFixture } from './helpers/daemonEmployeeAutomationBundle'
import { memoryGraphArtifacts } from './helpers/graphDesign'
import { ensureDigitalEmployeeAgentTemplates } from '@/modules/development-automation/application/digitalEmployeeAgentTemplates'
import {
  effectiveReactionPriority,
  employeeTypePackageDescriptorSchema,
  reactionLaneIds,
} from '@/modules/digital-employee/domain/model'

describeEachProvider('RFC-396 durable Case work requests', (harness) => {
  const homes: string[] = []
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })
  /** A Case that stopped at `verify-change`, and a request of the person that has not reached it yet. */
  async function blockedCase(
    change: { readonly createdAt?: number; readonly maxTotalTokens?: number } = {},
  ) {
    const home = mkdtempSync(join(tmpdir(), 'rfc396-case-'))
    homes.push(home)
    const f = employeeAutomationFixture(harness, home),
      module = f.employee.module
    await ensureDigitalEmployeeAgentTemplates(f.tasks.resourceCatalog.digitalEmployeeAgentTemplates)
    await f.employee.platformTools.load()
    await module.maintenance.ready()
    await f.employee.ready()
    await f.employeeInput.integration.eventCenter.initialize()
    // The current build executes only the newest graph revision; a fresh database registers no
    // older one, so the job and employee follow the built-in constants (RFC-628 moved them to @3).
    const typeRef = GRAPH_DELIVERY_EMPLOYEE_TYPE
    const job = (await module.queries.listJobTemplates(typeRef)).find(
      (candidate) => candidate.id === GRAPH_MR_JOB_ID,
    )!
    const employee = await module.commands.createEmployee({
      typeRef,
      actorUserId: null,
      body: {
        name: 'graph fixture',
        jobTemplateRef: { id: job.id, revision: job.publishedRevision },
        workScope: { kind: 'task' },
        toolOverrides: [],
      },
    })
    const runtime = module.runtime!
    const launched = await runtime.commands.launchWork({
      employeeId: employee.id,
      actorUserId: null,
      intake: {
        name: '预约需求',
        kind: 'body',
        body: '预约',
        uploads: [],
        target: { repositoryId: 'repo-fixture' },
        advanced: { typeOptions: {} },
        executionOptions: {},
        externalId: null,
        idempotencyKey: 'launch',
      },
    })
    const caseId = launched.caseRef.id
    // This fixture represents an already-settled blocked Case. Its attention is registered with the real Event Center.
    await f.employeeInput.integration.eventCenter.participant.subscribe({
      eventTypeRef: { id: 'graph-development.clarification-requested', revision: 1 },
      subject: { typeId: 'graph-development.case', subjectRef: caseId },
      subscriber: { kind: 'employee-case', subscriberRef: caseId },
    })
    const { employeeCases, employeeReactionRounds, employeeCaseInbox } = tablesOf(harness.db)
    await harness.db
      .update(employeeCases)
      .set({
        state: 'blocked',
        currentWorkItemRef: 'verify-change',
        blockReason: 'verification failed',
        ...change,
      })
      .where(eq(employeeCases.id, caseId))
    const caseRow = async () =>
      (await harness.db.select().from(employeeCases).where(eq(employeeCases.id, caseId)))[0]!
    const inboxRows = () =>
      harness.db.select().from(employeeCaseInbox).where(eq(employeeCaseInbox.caseId, caseId))
    const roundOf = async (roundId: string | null) =>
      (
        await harness.db
          .select()
          .from(employeeReactionRounds)
          .where(eq(employeeReactionRounds.id, roundId ?? ''))
      )[0]
    const input = {
      sourceRef: GRAPH_EVENT_SOURCE,
      eventTypeRef: { id: 'graph-development.clarification-requested', revision: 1 },
      subject: { typeId: 'graph-development.case', subjectRef: caseId },
      occurredAt: Date.now(),
      dedupeKey: 'explicit',
      summary: '补充需求',
      payloadArtifactRef: 'request-material',
    }
    const request = () => f.employeeInput.integration.eventCenter.participant.observe(input)
    return { runtime, employeeCaseInbox, caseRow, inboxRows, roundOf, request }
  }

  test('a blocked continuation resumes only after its explicit request is admitted and then selects that request', async () => {
    const { runtime, inboxRows, roundOf, request } = await blockedCase()
    expect(await runtime.worker.planOneReaction()).toBeNull()
    const receipt = await request()
    expect((await request()).eventId).toBe(receipt.eventId)
    // Passive event observation alone does not race the existing continuation.
    expect(await runtime.worker.planOneReaction()).toBeNull()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const round = await runtime.worker.planOneReaction()
    expect((await roundOf(round))?.workItemRef).toBe('design-and-clarify')
    expect((await inboxRows()).filter((row) => row.eventId === receipt.eventId)).toHaveLength(1)
    expect(await runtime.worker.planOneReaction()).toBeNull()
  }, 30_000)

  // Only the first waiting entry was looked at. An event of the merge request ranks above every request and resumes
  // nothing by itself, so an accepted request ("verify again", "implement") did not start until somebody pressed
  // "continue" (found by the design review of RFC-748, 2026-12-26).
  test('an accepted request starts although an event of the merge request waits in front of it', async () => {
    const { runtime, employeeCaseInbox, caseRow, inboxRows, roundOf, request } = await blockedCase()
    const receipt = await request()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const own = (await inboxRows()).find((row) => row.eventId === receipt.eventId)!
    const descriptor = employeeTypePackageDescriptorSchema.parse(
      JSON.parse(composeGraphDeliveryLifecycleTypePackage(graphEmployeeTypePackage).descriptorJson),
    )
    const rule = descriptor.reactionRules.find(
      (candidate) => candidate.eventTypeId === 'development.lifecycle-updated',
    )!
    const priority = effectiveReactionPriority({
      descriptor,
      reactionLaneOrder: reactionLaneIds(descriptor),
      rule,
    })
    expect([priority > own.priority, rule.resumesBlocked === true]).toEqual([true, false])
    await harness.db.insert(employeeCaseInbox).values({
      ...own,
      id: 'merge-request-event',
      deliveryId: 'merge-request-delivery',
      eventId: 'merge-request-event',
      eventTypeId: rule.eventTypeId,
      priority,
    })
    // The event keeps its place: it is taken first. This Case has no merge request, so nothing is planned for it.
    expect(await runtime.worker.planOneReaction()).toBeNull()
    expect((await caseRow()).state).toBe('active')
    expect((await roundOf(await runtime.worker.planOneReaction()))?.workItemRef).toBe(
      'design-and-clarify',
    )
  }, 30_000)

  // A recheck of the pipeline that is due ranks above every request too, and unlike an event of the merge request it does
  // not interrupt a continuation. The resumed Case then ran the failed step again and stopped again, and the accepted
  // request stayed where it was (RFC-748: the button is offered while such a recheck waits).
  test('an accepted request starts although a recheck of the pipeline is due in front of it', async () => {
    const { runtime, employeeCaseInbox, inboxRows, roundOf, request } = await blockedCase()
    const receipt = await request()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const own = (await inboxRows()).find((row) => row.eventId === receipt.eventId)!
    const rule = employeeTypePackageDescriptorSchema
      .parse(
        JSON.parse(
          composeGraphDeliveryLifecycleTypePackage(graphEmployeeTypePackage).descriptorJson,
        ),
      )
      .reactionRules.find(
        (candidate) => candidate.eventTypeId === 'development.pipeline-check-due',
      )!
    expect([rule.preemptsContinuation === true, rule.resumesBlocked === true]).toEqual([
      false,
      false,
    ])
    await harness.db.insert(employeeCaseInbox).values({
      ...own,
      id: 'pipeline-recheck',
      deliveryId: 'pipeline-recheck-delivery',
      eventId: 'pipeline-recheck-event',
      eventTypeId: rule.eventTypeId,
      priority: own.priority + 1,
    })
    expect((await roundOf(await runtime.worker.planOneReaction()))?.workItemRef).toBe(
      'design-and-clarify',
    )
    expect(
      Object.fromEntries((await inboxRows()).map((row) => [row.eventId, row.state])),
    ).toMatchObject({ [receipt.eventId]: 'claimed', 'pipeline-recheck-event': 'pending' })
  }, 30_000)

  test('a merge request event alone resumes nothing', async () => {
    const { runtime, employeeCaseInbox, caseRow, inboxRows, request } = await blockedCase()
    const receipt = await request()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const own = (await inboxRows()).find((row) => row.eventId === receipt.eventId)!
    await harness.db
      .update(employeeCaseInbox)
      .set({ eventTypeId: 'development.lifecycle-updated' })
      .where(eq(employeeCaseInbox.id, own.id))
    expect(await runtime.worker.planOneReaction()).toBeNull()
    expect(await caseRow()).toMatchObject({ state: 'blocked', blockReason: 'verification failed' })
  }, 30_000)

  // The round it started is over and the Case was stopped again: the same request is no reason to go on by itself.
  test('a request that has been taken already resumes nothing', async () => {
    const { runtime, employeeCaseInbox, caseRow, inboxRows, request } = await blockedCase()
    const receipt = await request()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const own = (await inboxRows()).find((row) => row.eventId === receipt.eventId)!
    for (const state of ['settled', 'coalesced', 'obsolete'] as const) {
      await harness.db
        .update(employeeCaseInbox)
        .set({ state, settledAt: Date.now() })
        .where(eq(employeeCaseInbox.id, own.id))
      expect(await runtime.worker.planOneReaction()).toBeNull()
      expect(await caseRow()).toMatchObject({
        state: 'blocked',
        blockReason: 'verification failed',
      })
    }
  }, 30_000)

  // The request resumed the Case and the plan blocked it again, on every turn of the worker: two writes and two
  // events each time, for good.
  test('a request on a Case past its budget is answered once with the reason', async () => {
    const { runtime, caseRow, request } = await blockedCase({
      createdAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
    })
    await request()
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    expect(await runtime.worker.planOneReaction()).toBeNull()
    const answered = await caseRow()
    expect(answered).toMatchObject({ state: 'blocked', blockReason: 'case-budget-exhausted' })
    for (let turn = 0; turn < 3; turn += 1)
      expect(await runtime.worker.planOneReaction()).toBeNull()
    expect((await caseRow()).revision).toBe(answered.revision)
  }, 30_000)

  // RFC-748: whether a failed verification can go back to the implementing tool is said by the Case, and one reason to stop
  // rules it out. Its time limit shows in that reason only after the next attempt to go on, and an accepted request is at
  // first just an entry in its inbox, so both have to be readable before.
  test('the work of a Case names why it stopped, its time limit, its own limits, what waits for it and what runs', async () => {
    const { runtime, caseRow, inboxRows, request } = await blockedCase()
    const { id, createdAt } = await caseRow()
    const intake = intakeFor((caseId) => runtime.queries.getCase(caseId))
    const stopped = await intake.work(id)
    expect(stopped).toMatchObject({
      state: 'blocked',
      blockReason: 'verification failed',
      expiresAt: createdAt + 30 * 24 * 60 * 60 * 1000,
      limited: false,
    })
    expect(stopped.contexts.map((context) => context.typeId)).toContain(
      'graph-development.design-context',
    )
    const receipt = await request()
    expect((await intake.work(id)).inbox.map((entry) => entry.eventId)).not.toContain(
      receipt.eventId,
    )
    expect(await runtime.worker.pumpOneDelivery()).toBe(true)
    const { occurredAt } = (await inboxRows()).find((row) => row.eventId === receipt.eventId)!
    const waiting = {
      eventId: receipt.eventId,
      eventTypeId: 'graph-development.clarification-requested',
      state: 'pending',
      occurredAt,
    }
    expect((await intake.work(id)).inbox).toContainEqual(waiting)
    const round = await runtime.worker.planOneReaction()
    const running = await intake.work(id)
    expect(running.blockReason).toBeNull()
    expect(running.inbox).toContainEqual({ ...waiting, state: 'claimed' })
    expect(running.rounds[0]).toMatchObject({
      id: round,
      workItemRef: 'design-and-clarify',
      state: 'planned',
    })
  }, 30_000)

  test('a Case with a limit of its own says so', async () => {
    const { runtime, caseRow } = await blockedCase({ maxTotalTokens: 1_000 })
    const intake = intakeFor((caseId) => runtime.queries.getCase(caseId))
    expect((await intake.work((await caseRow()).id)).limited).toBe(true)
  }, 30_000)
})

const unused = async (): Promise<never> => {
  throw new Error('not used by this test')
}
/** The intake of a Case that is only read. */
const intakeFor = (readCase: Parameters<typeof createGraphCaseIntake>[0]['readCase']) =>
  createGraphCaseIntake({
    readCase,
    owner: unused,
    launchWork: unused,
    cancelTask: unused,
    events: { observe: unused },
    humanInputs: { clarificationRounds: async () => [], reviewDecision: unused },
    artifacts: memoryGraphArtifacts(),
  })

// The request used to end as a failure of the platform without a word for the person who pressed the button.
test('a finished Case refuses a request as a conflict and starts nothing', async () => {
  const intake = intakeFor(async () => ({
    projectionJson: JSON.stringify({
      case: {
        id: 'case',
        employeeRef: { id: 'employee' },
        state: 'terminal',
        blockReason: null,
        currentWorkItemRef: null,
        maxDurationMs: null,
        maxTotalTokens: null,
      },
      expiresAt: null,
      contexts: [],
      activeRound: null,
      inbox: [],
      rounds: [],
    }),
  }))
  await expect(
    intake.requestWork({
      caseId: 'case',
      requestId: 'late',
      kind: 'implementation',
      withdrawReview: false,
      payloadRef: { artifactRef: 'request', digest: 'request' },
    }),
  ).rejects.toMatchObject({ category: 'conflict', code: 'graph-case-terminal' })
})

test.each([
  { revision: 1, deliveryMode: undefined },
  { revision: 2, deliveryMode: 'merge-request' },
] as const)(
  'graph@$revision review withdrawal and follow-on preserve original material with independent MR source branches',
  async ({ revision, deliveryMode }) => {
    const artifacts = memoryGraphArtifacts(),
      canceled: string[] = [],
      launches: unknown[] = []
    const context = {
      caseId: 'case',
      designId: 'design',
      repositoryId: 'repo',
      request: {
        body: 'old',
        kind: 'body',
        targetBranch: 'main',
        publicationBranch: 'existing-mr-source',
        ...(deliveryMode === undefined ? {} : { deliveryMode }),
        uploads: [],
      },
      consumedRevision: 1,
      basisId: null,
      basisDigest: null,
      reviewReceiptId: null,
      reviewDecision: null,
      candidateRef: null,
      candidateTreeOid: null,
      evidenceIds: [],
      result: 'awaiting-request',
    }
    const payload = await artifacts.put([
      {
        path: 'request.json',
        content: JSON.stringify({ document: { title: '原始设计' }, instruction: '新条件' }),
      },
    ])
    const events = {
      async observe() {
        return { eventId: 'event' }
      },
      async subscribe() {},
      async unsubscribe() {},
      async pendingDeliveries() {
        return []
      },
      async acceptDelivery() {},
    }
    const intake = createGraphCaseIntake({
      readCase: async () => ({
        projectionJson: JSON.stringify({
          case: {
            id: 'case',
            typeRef: { typeId: 'graph-development', revision },
            employeeRef: { id: 'employee' },
            state: 'waiting',
            blockReason: null,
            currentWorkItemRef: 'review-design',
            maxDurationMs: null,
            maxTotalTokens: null,
          },
          expiresAt: null,
          contexts: [
            { typeId: 'graph-development.design-context', stateJson: JSON.stringify(context) },
          ],
          activeRound: { workItemRef: 'review-design', executionRef: 'review-task' },
          inbox: [],
          rounds: [],
        }),
      }),
      owner: async () => ({ ownerUserId: 'owner' }),
      cancelTask: async (id) => {
        canceled.push(id)
      },
      launchWork: async (request) => {
        launches.push(request)
        return { caseRef: { id: 'follow-on' } }
      },
      events: events as unknown as Parameters<typeof createGraphCaseIntake>[0]['events'],
      humanInputs: { clarificationRounds: async () => [], reviewDecision: async () => null },
      artifacts,
    })
    expect(
      (
        await intake.requestWork({
          caseId: 'case',
          requestId: 'clarify',
          kind: 'clarification',
          withdrawReview: true,
          payloadRef: payload,
        })
      ).queued,
    ).toBe(true)
    expect(canceled).toEqual(['review-task'])
    expect(
      await intake.followOn({
        caseId: 'case',
        requestId: 'next',
        body: '新条件',
        artifactRef: payload,
      }),
    ).toEqual({ caseId: 'follow-on' })
    expect(launches[0]).toMatchObject({
      actorUserId: 'owner',
      intake: {
        advanced: { typeOptions: { 'working-branch': 'main' } },
        idempotencyKey: 'graph-follow-on:case:next',
        body: expect.stringContaining('原始设计'),
      },
    })
    expect(
      (launches[0] as { intake: { advanced: { typeOptions: Record<string, string> } } }).intake
        .advanced.typeOptions,
    ).toEqual(
      revision === 1
        ? { 'working-branch': 'main', 'publication-branch': 'existing-mr-source' }
        : { 'working-branch': 'main' },
    )
  },
)
