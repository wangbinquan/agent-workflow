// RFC-748: whether a failed verification can go back to the implementing tool, as the page is told and as a request is
// answered. Both follow from the same state. These cases catch a button that leads to a refusal, a second round while
// one is under way, a request that waits for ever in a Case that takes no further step, a failure that is still offered
// for repair when the merge request has long moved on, one that a clarification or one more review took off the page
// although nothing about it had changed, and a candidate that is verified although a tool has written only half of it.
import { afterEach, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, type GraphVerificationRepair } from '@agent-workflow/shared'
import { createGraphAcceptanceReview } from '@/modules/development-automation/application/graph-development/acceptanceReview'
import { implementationBinding } from '@/modules/development-automation/domain/graph-development/verificationPlan'
import type { GraphDesignRouteHandle } from '@/modules/development-automation/application/ports/graphDesignRoutes'
import { mountGraphDesignRoutes } from '@/modules/development-automation/inbound/http/graphDesignRoutes'
import { errorHandler } from '@/platform/http/errorResponse'
import { describeEachProvider } from './helpers/eachProvider'
import {
  bookingReport,
  DESIGN,
  graphVerificationBench,
  type BenchOptions,
  type GraphVerificationBench,
} from './helpers/graphVerificationBench'
import { LOST } from './helpers/graphNewsDuringWork'
import { useScopedSpy } from './helpers/scopedSpy'

type State = GraphVerificationRepair['state']
const spies = useScopedSpy()
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const DAY = 24 * 60 * 60 * 1_000
/** What a person can ask a Case for, the step that does it, and what a repair is told meanwhile. */
const ASKED_FOR = [
  ['verification', 'verify-change', 'busy'],
  ['clarification', 'design-and-clarify', 'busy'],
  ['review', 'review-design', 'busy'],
  ['implementation', 'implement-change', 'requested'],
] as const

const ALREADY_REQUESTED =
  '有一轮实现或修复还没有做完，做完后会自动重新验证。停住了的话，请到“概览”页签点“已处理，继续工作”；那里没有这个按钮，就重新发起实现。'

/** The addresses of the product on this bench; every caller may see and edit the Case. */
function client(b: GraphVerificationBench) {
  const app = new Hono()
  app.onError(errorHandler)
  app.use('*', async (context, next) => {
    context.set(
      'actor' as never,
      {
        user: {
          id: 'person-a',
          username: 'person-a',
          displayName: 'Person A',
          role: 'admin',
          status: 'active',
        },
        permissions: new Set(['digital-employees:read', 'development-missions:interact']),
        source: 'session',
      } as never,
    )
    await next()
  })
  const reviews = createGraphAcceptanceReview({
    ...b,
    acceptance: b.acceptance,
    evidenceStore: b.evidence,
    readCase: async () => ({ projectionJson: '{}' }),
  })
  mountGraphDesignRoutes(
    app,
    {
      commands: b.commands,
      queries: b.queries,
      reviews,
      evidence: b.acceptance.evidence,
      accept: b.acceptance.accept,
      requestVerification: b.acceptance.requestVerification,
    } as unknown as GraphDesignRouteHandle,
    { authorize: async () => undefined },
  )
  const url = `/api/development-designs/${DESIGN}`
  async function answer(pending: Response | Promise<Response>) {
    const response = await pending
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  return {
    get: (path: string) => answer(app.request(`${url}/${path}`)),
    post: (path: string, body: unknown) =>
      answer(
        app.request(`${url}/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      ),
  }
}

describeEachProvider('RFC-748 repair of a failed verification', (harness) => {
  async function bench(options?: BenchOptions) {
    const root = mkdtempSync(join(tmpdir(), 'rfc748-requests-'))
    roots.push(root)
    return await graphVerificationBench(harness.db, root, options)
  }
  /** Stopped because a step failed that the implementing tool can repair. */
  async function stopped(options?: BenchOptions) {
    const b = await bench(options)
    b.world.answers.unit = { exitCode: 7, output: 'expected booked, got null' }
    await b.implement('build-1')
    expect((await b.verify('verify-1')).passed).toBe(false)
    return b
  }
  const state = async (b: GraphVerificationBench) => (await b.repair())?.state ?? null
  const wait = (
    b: GraphVerificationBench,
    eventTypeId: string,
    entry: 'pending' | 'claimed' = 'pending',
    occurredAt = b.clock(),
  ) => {
    b.caseWork.inbox = [{ eventId: `event:${eventTypeId}`, eventTypeId, state: entry, occurredAt }]
  }
  async function rewrite(
    b: GraphVerificationBench,
    edit: (payload: Record<string, unknown>) => Record<string, unknown>,
  ) {
    const record = (await b.store.record(DESIGN, 'verification:verify-1'))!
    await b.store.updateRecord(
      {
        ...record,
        version: record.version + 1,
        payloadJson: canonicalJson(edit(JSON.parse(record.payloadJson))),
      },
      record.version,
    )
  }
  /** One more review of the basis that was approved. */
  async function reviewedLater(
    b: GraphVerificationBench,
    id: string,
    decision: 'approved' | 'rejected',
  ) {
    const receipt = { ...b.approved.receipt, id, decision, decidedAt: b.clock() }
    b.setReview(receipt)
    await b.commands.recordReview(DESIGN, receipt)
  }
  /** What a round keeps before its tool starts. */
  const scene = (b: GraphVerificationBench, round: string) =>
    b.store.insertRecord({
      designId: DESIGN,
      id: `scene:${round}:0`,
      kind: 'scene',
      requestDigest: 'e'.repeat(64),
      status: 'prepared',
      version: 1,
      createdAt: b.clock(),
      updatedAt: b.clock(),
      payloadJson: canonicalJson({
        checkpointDigest: 'c'.repeat(64),
        baselineSha: 'a'.repeat(40),
        business: [],
        protected: {},
      }),
    })

  test('the reasons against a repair in their order: as each one goes away, the next one shows', async () => {
    const b = await bench()
    // A conflict candidate that lacks only what a person has to settle: the last two reasons hold from the start.
    await b.implement('build-1', bookingReport({ limitations: ['没有处理并发'] }))
    await b.verify('verify-1', { startedBy: 'publish-conflict' })
    b.setReview({ ...b.approved.receipt, decision: 'rejected' })
    const read = b.artifacts.read.bind(b.artifacts)
    const unreadable = spies
      .spy(b.artifacts, 'read')
      .mockImplementation(async (reference, path) =>
        path === 'execution.json' ? null : await read(reference, path),
      )
    const before = b.caseWork.rounds
    b.ran('repair-feedback', 'care-1')
    b.head.baselineSha = 'b'.repeat(40)
    Object.assign(b.host, { state: 'active' })
    wait(b, 'graph-development.implementation-requested')
    b.caseWork.expiresAt = b.clock() - DAY

    const seen: (State | null)[] = [await state(b)]
    const drop = async (reason: () => unknown) => {
      await reason()
      seen.push(await state(b))
    }
    await drop(() => (b.caseWork.expiresAt = null))
    await drop(() => (b.caseWork.inbox = []))
    await drop(() => Object.assign(b.host, { state: 'blocked' }))
    await drop(() => (b.head.baselineSha = 'a'.repeat(40)))
    await drop(() => (b.caseWork.rounds = before))
    await drop(() => unreadable.mockRestore())
    await drop(() => rewrite(b, (payload) => ({ ...payload, startedBy: 'verify-change' })))
    await drop(() =>
      rewrite(b, (payload) => ({
        ...payload,
        failures: [{ key: 'step-failed:unit', kind: 'step-failed', summary: '步骤 unit 退出码 7' }],
      })),
    )
    await drop(() => b.setReview(b.approved.receipt))
    expect(seen).toEqual([
      'expired',
      'requested',
      'busy',
      'superseded',
      'unverified',
      'unreadable',
      'conflict',
      'nothing-to-repair',
      'unapproved',
      'available',
    ])
  })

  test('nothing is said about a repair before a verification, after one that passed, and once the Case is over', async () => {
    const b = await bench()
    expect(await b.repair()).toBeNull()
    await b.implement('build-1')
    await b.verify('verify-1')
    expect(await b.repair()).toBeNull()
    b.world.answers.unit = { exitCode: 7 }
    await b.verify('verify-2')
    expect(await state(b)).toBe('available')
    Object.assign(b.host, { state: 'terminal' })
    expect(await b.repair()).toBeNull()
  })

  test('a Case past its time limit offers nothing although it was never continued since', async () => {
    const b = await stopped()
    b.caseWork.expiresAt = b.clock() + DAY
    expect(await state(b)).toBe('available')
    b.caseWork.expiresAt = b.clock()
    expect(await state(b)).toBe('expired')
  })

  test('an implementation request counts from the moment it is accepted until its round has ended', async () => {
    const b = await stopped()
    const http = client(b)
    const { status, body } = await http.post(
      'implementation-requests',
      b.repairRequest('verification:verify-1'),
    )
    expect([status, body.queued]).toEqual([202, false])
    // Accepted, and its event has not reached the Case: about a second in the product.
    b.caseWork.inbox = []
    expect(await state(b)).toBe('requested')
    const arrived = (entry: string) => {
      b.caseWork.inbox = [
        {
          eventId: String(body.eventId),
          eventTypeId: 'graph-development.implementation-requested',
          state: entry,
          occurredAt: b.clock(),
        },
      ]
    }
    for (const entry of ['pending', 'claimed']) {
      arrived(entry)
      expect(await state(b)).toBe('requested')
    }
    arrived('settled')
    const rounds = b.caseWork.rounds
    for (const running of ['planned', 'running', 'settling']) {
      b.caseWork.rounds = rounds
      b.ran('implement-change', 'build-2', running)
      expect(await state(b)).toBe('requested')
    }
    // It did not come to an end of its own: the person can ask again.
    b.caseWork.rounds = rounds
    b.ran('implement-change', 'build-2', 'failed')
    expect(await state(b)).toBe('available')
    b.caseWork.rounds = rounds
    b.ran('implement-change', 'build-2', 'completed')
    expect(await state(b)).toBe('unverified')
  })

  test('a verification that waits, one that was just accepted and any other work in progress keep it busy', async () => {
    const b = await stopped()
    for (const entry of ['pending', 'claimed'] as const) {
      wait(b, 'graph-development.verification-requested', entry)
      expect(await state(b)).toBe('busy')
    }
    b.caseWork.inbox = []
    Object.assign(b.host, { state: 'active' })
    expect(await state(b)).toBe('busy')
    Object.assign(b.host, { state: 'blocked' })
    expect(await state(b)).toBe('available')
    await b.store.insertRecord({
      designId: DESIGN,
      id: 'verify-request:again',
      kind: 'verification-request',
      requestDigest: 'e'.repeat(64),
      status: 'accepted',
      version: 1,
      createdAt: b.clock(),
      updatedAt: b.clock(),
      payloadJson: canonicalJson({ eventId: 'event:again', caseId: 'case-a', queued: false }),
    })
    expect(await state(b)).toBe('busy')
    b.caseWork.inbox = [
      {
        eventId: 'event:again',
        eventTypeId: 'graph-development.verification-requested',
        state: 'settled',
        occurredAt: b.clock(),
      },
    ]
    expect(await state(b)).toBe('available')
  })

  for (const version of [1, 2] as const)
    test(`a Case that waits goes on offering the repair until the code has moved on: design of version ${version}`, async () => {
      const b = await stopped({ version })
      const http = client(b)
      /** What the page of such a design reads. */
      const shown = async () =>
        version === 1
          ? (await http.get('evidence')).body.repair
          : ((await http.get('acceptance-review')).body.snapshot as { repair: unknown }).repair
      const rounds = b.caseWork.rounds
      expect(await shown()).toMatchObject({ state: 'available' })
      // Something was clarified, or the same basis was reviewed once more: the delivery is still held up by this.
      Object.assign(b.host, { state: 'waiting' })
      expect(await shown()).toMatchObject({ state: 'available' })
      // It looks at the pipeline again and again, and says all the while that it waits: the offer does not come and go.
      wait(b, 'development.pipeline-check-due', 'claimed')
      b.ran('collect-pipeline', 'watch-1', 'running')
      expect(await shown()).toMatchObject({ state: 'available' })
      b.caseWork.rounds = rounds
      // What a person asked for is not over in a moment, and it can change what the repair would be about.
      for (const [kind, step, expected] of ASKED_FOR) {
        for (const entry of ['pending', 'claimed'] as const) {
          wait(b, `graph-development.${kind}-requested`, entry)
          expect(await shown()).toMatchObject({ state: expected })
        }
        b.caseWork.inbox = []
        for (const running of ['planned', 'running', 'settling'] as const) {
          b.caseWork.rounds = rounds
          b.ran(step, 'asked-for', running)
          expect(await shown()).toMatchObject({ state: expected })
        }
        b.caseWork.rounds = rounds
      }
      b.ran('design-and-clarify', 'asked-for', 'failed')
      b.ran('review-design', 'asked-for-too', 'completed')
      expect(await shown()).toMatchObject({ state: 'available' })
      // News that it has yet to read, the code of somebody else, a round that wrote: the failure is about code that is
      // gone, and there is nothing to press for it.
      for (const news of ['lifecycle', 'review', 'conflict']) {
        wait(b, `development.${news}-updated`)
        expect(await shown()).toBeNull()
      }
      b.caseWork.inbox = []
      b.head.baselineSha = 'b'.repeat(40)
      expect(await shown()).toBeNull()
      b.head.baselineSha = 'a'.repeat(40)
      b.ran('repair-feedback', 'care-1')
      expect(await shown()).toBeNull()
      b.caseWork.rounds = rounds
      expect(await shown()).toMatchObject({ state: 'available' })
      // A record of an earlier version cannot say whether the code has moved on.
      await rewrite(b, ({ baselineSha: _baselineSha, ...payload }) => payload)
      expect(await shown()).toBeNull()
      Object.assign(b.host, { state: 'active' })
      expect(await shown()).toMatchObject({ state: 'busy' })
    })

  // The rule for the code comes before every other one: nobody is told to wait, or that it is too late, for a failure that
  // is about something else than what lies in the workspace.
  test('in a Case that waits, a failure whose code is gone says nothing: not that the time is up, not that a clarification runs', async () => {
    const b = await stopped()
    Object.assign(b.host, { state: 'waiting' })
    const { rounds } = b.caseWork
    b.caseWork.expiresAt = b.clock()
    expect(await state(b)).toBe('expired')
    b.head.baselineSha = 'b'.repeat(40)
    expect(await state(b)).toBeNull()
    b.caseWork.expiresAt = null
    for (const step of ['design-and-clarify', 'review-design'] as const) {
      b.caseWork.rounds = rounds
      b.ran(step, 'asked-for', 'running')
      expect(await state(b)).toBeNull()
    }
  })

  // Somebody pressed the button, and only then the merge request got another commit: the page has to go on saying that the
  // work was asked for.
  test('in a Case that waits, an implementation or a verification under way is named although the code has moved on', async () => {
    const b = await stopped()
    Object.assign(b.host, { state: 'waiting' })
    b.head.baselineSha = 'b'.repeat(40)
    expect(await state(b)).toBeNull()
    for (const [kind, expected] of [
      ['implementation', 'requested'],
      ['verification', 'busy'],
    ] as const) {
      wait(b, `graph-development.${kind}-requested`)
      expect(await state(b)).toBe(expected)
    }
  })

  test('a repair can be started in a Case that waits', async () => {
    const b = await stopped()
    Object.assign(b.host, { state: 'waiting' })
    const answer = await client(b).post(
      'implementation-requests',
      b.repairRequest('verification:verify-1'),
    )
    expect(answer.status).toBe(202)
  })

  // Several weeks can lie between a failure and the next look at it, with a design that went on meanwhile.
  for (const at of ['blocked', 'waiting'] as const)
    test(`the page offers no repair under an approval that the request then refuses: a Case that is ${at}`, async () => {
      const b = await stopped()
      Object.assign(b.host, { state: at })
      const ask = async () => {
        const shown = (await b.repair())!
        const { status, body } = await client(b).post(
          'implementation-requests',
          b.repairRequest('verification:verify-1', { reviewReceiptId: shown.reviewReceiptId }),
        )
        return [shown.state, status, body.code]
      }
      // Another review of the same basis: the last word counts.
      const review = (decision: 'approved' | 'rejected') =>
        reviewedLater(b, `later-${decision}`, decision)
      await review('rejected')
      expect(await ask()).toEqual(['unapproved', 422, 'graph-request-invalid'])
      await review('approved')
      expect(await b.repair()).toMatchObject({
        state: 'available',
        reviewReceiptId: 'later-approved',
      })
      // The design changed and was approved again: the failure is about the basis before.
      await b.change((document) => {
        document.elements[0]!.description = '同一时段最多两笔'
      })
      expect(await ask()).toEqual(['unapproved', 409, 'graph-basis-stale'])
      await b.approve()
      expect(await ask()).toEqual(['unapproved', 409, 'graph-basis-stale'])
      expect(b.requests).toEqual([])
    })

  test('in a Case that waits, a request counts from the moment it is accepted, before its event arrives', async () => {
    const b = await stopped({ version: 2 })
    const http = client(b)
    Object.assign(b.host, { state: 'waiting' })
    const { binding } = implementationBinding(await b.store.links(DESIGN))!
    const { repair: _repair, ...implementation } = b.repairRequest('verification:verify-1')
    const clarification = {
      requestId: 'clarify',
      expectedRevision: (await b.commands.document(DESIGN)).revision,
      instruction: '先把名称说清楚',
      anchor: null,
      previousSourceIds: [],
      withdrawReview: false,
    }
    for (const [path, body, expected, refusal] of [
      ['verification-requests', { requestId: 'again', binding }, 'busy', 'graph-repair-busy'],
      ['clarification-requests', clarification, 'busy', 'graph-repair-busy'],
      [
        'review-requests',
        { requestId: 'review', basisId: b.approved.basis.id },
        'busy',
        'graph-repair-busy',
      ],
      ['implementation-requests', implementation, 'requested', 'graph-repair-already-requested'],
    ] as const) {
      const { status, body: accepted } = await http.post(path, body)
      expect([path, status]).toEqual([path, 202])
      const arrived = b.caseWork.inbox
      b.caseWork.inbox = arrived.filter((event) => event.eventId !== accepted.eventId)
      expect([path, await state(b)]).toEqual([path, expected])
      const refused = await http.post('implementation-requests', {
        ...b.repairRequest('verification:verify-1'),
        requestId: `repair-during-${path}`,
      })
      expect([path, refused.status, refused.body.code]).toEqual([path, 409, refusal])
      b.caseWork.inbox = arrived
      expect([path, await state(b)]).toEqual([path, 'available'])
    }
  })

  // Nothing goes on before a person has read it, so a request that waits is not on its way.
  test('a task that stopped because finished work is gone is let go on first, whatever was asked for before', async () => {
    const b = await stopped()
    for (const [request, , otherwise] of ASKED_FOR) {
      wait(b, `graph-development.${request}-requested`)
      b.caseWork.blockReason = LOST
      expect([request, await state(b)]).toEqual([request, 'superseded'])
      b.caseWork.blockReason = '候选校验未通过。'
      expect([request, await state(b)]).toEqual([request, otherwise])
    }
  })

  // It has its turn after the work that stopped, so it starts nothing and would have kept the button away for good.
  test('a request from before the stopped work began does not hold its repair up', async () => {
    const b = await stopped()
    const { createdAt } = b.caseWork.rounds[0]!
    for (const [request, , atOnce] of ASKED_FOR) {
      const asked = `graph-development.${request}-requested`
      for (const before of [createdAt - 1, createdAt]) {
        wait(b, asked, 'pending', before)
        // An implementation that waits comes anyway, sooner or later.
        const expected = request === 'implementation' ? 'requested' : 'available'
        expect([request, await state(b)]).toEqual([request, expected])
        // A task that waits has nothing in front of it.
        Object.assign(b.host, { state: 'waiting' })
        expect([request, await state(b)]).toEqual([request, atOnce])
        Object.assign(b.host, { state: 'blocked' })
      }
      wait(b, asked)
      expect([request, await state(b)]).toEqual([request, atOnce])
    }
  })

  test('news of the merge request or another commit below the workspace makes a failure outdated', async () => {
    const b = await stopped()
    for (const news of ['lifecycle', 'review', 'conflict'] as const) {
      wait(b, `development.${news}-updated`)
      expect(await state(b)).toBe('superseded')
      b.caseWork.inbox = [{ ...b.caseWork.inbox[0]!, state: 'settled' }]
      expect(await state(b)).toBe('available')
    }
    // That time went by says nothing about the code.
    wait(b, 'development.pipeline-check-due')
    expect(await state(b)).toBe('available')
    b.head.baselineSha = 'b'.repeat(40)
    expect(await state(b)).toBe('superseded')
    // A record of an earlier version does not say what the workspace was based on.
    await rewrite(b, ({ baselineSha: _baselineSha, ...payload }) => payload)
    expect(await state(b)).toBe('available')
  })

  test('only a finished round that wrote into the workspace leaves changes that nobody verified', async () => {
    const b = await stopped()
    const rounds = b.caseWork.rounds
    for (const [workItemRef, expected] of [
      ['implement-change', 'unverified'],
      ['repair-feedback', 'unverified'],
      ['repair-pipeline', 'unverified'],
      // It works in a copy of its own.
      ['repair-conflict', 'available'],
      ['reply-feedback', 'available'],
    ] as const) {
      b.caseWork.rounds = rounds
      b.ran(workItemRef, 'later')
      expect([workItemRef, await state(b)]).toEqual([workItemRef, expected])
    }
  })

  test('a round after the failure that did not finish is announced: a repair drops what it left', async () => {
    const b = await stopped()
    expect((await b.repair())!.unfinishedRound).toBe(false)
    const rounds = b.caseWork.rounds
    b.ran('implement-change', 'build-2', 'failed')
    // It failed before it got as far as its tool, so it left nothing.
    expect((await b.repair())!.unfinishedRound).toBe(false)
    await scene(b, 'build-2')
    // While it runs nobody can say that it did not finish.
    for (const running of ['planned', 'running', 'settling']) {
      b.caseWork.rounds = rounds
      b.ran('implement-change', 'build-2', running)
      expect(await b.repair()).toMatchObject({ state: 'requested', unfinishedRound: false })
    }
    b.caseWork.rounds = rounds
    b.ran('implement-change', 'build-2', 'failed')
    expect(await b.repair()).toMatchObject({ state: 'available', unfinishedRound: true })
    // Without a baseline in the record nothing is put back, so nothing is dropped either.
    await rewrite(b, ({ baselineSha: _baselineSha, ...payload }) => payload)
    expect((await b.repair())!.unfinishedRound).toBe(false)
  })

  // The request of a waiting Case can arrive late: a comment was worked in meanwhile.
  test('a repair whose request arrives after another round has written starts on what that round left', async () => {
    const b = await stopped()
    const start = () =>
      b.repairs.start(DESIGN, { roundRef: 'build-2', verificationId: 'verification:verify-1' })
    b.ran('implement-change', 'build-2', 'running')
    expect(await start()).toEqual({ superseded: false, workspaceChanged: false, unfinished: null })
    b.ran('repair-feedback', 'care-1')
    expect(await start()).toEqual({ superseded: true, workspaceChanged: true, unfinished: null })
  })

  for (const part of ['execution', 'log', 'report', 'basis'] as const)
    test(`a failure whose ${part} is gone cannot be handed over, and is still shown`, async () => {
      const b = await bench()
      b.world.answers.unit = { exitCode: 7, output: 'why', reports: { 'reports/unit.xml': '<x/>' } }
      await b.implement('build-1')
      await b.verify('verify-1')
      expect(await state(b)).toBe('available')
      const execution = (await b.store.links(DESIGN)).find((l) => l.id.startsWith('execution:'))!
      const { artifactRef, artifactDigest } = JSON.parse(execution.payloadJson)
      const kept = JSON.parse(
        (await b.artifacts.read({ artifactRef, digest: artifactDigest }, 'execution.json'))!,
      ).receipt.steps[0]
      if (part === 'log') rmSync(b.evidence.blobPath(kept.outputTailRef))
      else if (part === 'report') rmSync(b.evidence.blobPath(kept.evidenceFiles[0].sha256))
      else {
        const read = b.artifacts.read.bind(b.artifacts)
        spies
          .spy(b.artifacts, 'read')
          .mockImplementation(async (reference, path) =>
            path === `${part}.json` ? null : await read(reference, path),
          )
      }
      const repair = (await b.repair())!
      expect(repair.state).toBe('unreadable')
      expect(repair.failures.map((failure) => failure.kind)).toEqual(['step-failed'])
    })

  test('a candidate that solves a merge conflict is not repaired here, in earlier records either', async () => {
    const b = await bench()
    b.world.answers.unit = { exitCode: 7 }
    await b.implement('build-1')
    await b.verify('verify-1', { startedBy: 'publish-conflict' })
    expect(await state(b)).toBe('conflict')
    await rewrite(b, ({ startedBy: _startedBy, ...payload }) => payload)
    expect(await state(b)).toBe('conflict')
    // The round that was running then decides, not what the Case did afterwards.
    b.ran('observe-mr', 'watch-1')
    expect(await state(b)).toBe('conflict')
  })

  test('what only a person can settle offers no repair', async () => {
    const b = await bench()
    b.world.environment = null
    await b.implement('build-1', bookingReport({ limitations: ['没有处理并发'] }))
    await b.verify('verify-1')
    const repair = (await b.repair())!
    expect([repair.state, repair.failures]).toEqual(['nothing-to-repair', []])
    expect(repair.forPeople.map((failure) => failure.kind)).toEqual([
      'limitation-reported',
      'environment-unknown',
    ])
  })

  test('the repair names the approval to go on with, how often it was tried and whether that changed anything', async () => {
    const b = await stopped()
    expect(await b.repair()).toMatchObject({
      state: 'available',
      verificationId: 'verification:verify-1',
      basisId: b.approved.basis.id,
      reviewReceiptId: b.approved.receipt.id,
      repairs: { rounds: 0, lastChangedNothing: false },
      published: false,
      limits: false,
    })
    // The candidate is the same as before the repair.
    await b.implement('build-2', bookingReport(), { verificationId: 'verification:verify-1' })
    await b.verify('verify-2')
    expect((await b.repair())!.repairs).toEqual({ rounds: 1, lastChangedNothing: true })
    b.world.files['src/booking.js'] = "export const reserve = () => 'later'\n"
    await b.implement('build-3', bookingReport(), { verificationId: 'verification:verify-2' })
    await b.verify('verify-3')
    expect((await b.repair())!.repairs).toEqual({ rounds: 2, lastChangedNothing: false })
    // Verifying the same candidate again is no repair.
    await b.verify('verify-4')
    expect((await b.repair())!.repairs).toEqual({ rounds: 2, lastChangedNothing: false })
    // A pass settles what came before it: the next failure starts to count anew.
    b.world.answers.unit = {}
    expect((await b.verify('verify-5')).passed).toBe(true)
    b.world.answers.unit = { exitCode: 7 }
    await b.verify('verify-6')
    expect((await b.repair())!.repairs).toEqual({ rounds: 0, lastChangedNothing: false })
    b.head.published = true
    b.caseWork.limited = true
    expect(await b.repair()).toMatchObject({ published: true, limits: true })
  }, 30_000)

  test('a file that a repair cannot get is named with its size and the reason', async () => {
    const b = await bench()
    const bytes = 3 * 1024 * 1024
    b.world.answers.unit = {
      exitCode: 7,
      output: 'why',
      reports: { 'reports/huge.xml': 'x'.repeat(bytes), 'reports/small.xml': '<x/>' },
    }
    await b.implement('build-1')
    await b.verify('verify-1')
    expect(await b.repair()).toMatchObject({
      state: 'available',
      omitted: [{ path: 'reports/huge.xml', bytes, reason: 'too-large' }],
    })
  })

  // ---------------------------------------------------------------- answers
  test('a repair is accepted once, however often the same request arrives, and says which failure it repairs', async () => {
    const b = await stopped()
    const http = client(b)
    const request = b.repairRequest('verification:verify-1')
    const first = await http.post('implementation-requests', request)
    expect(first).toEqual({
      status: 202,
      body: expect.objectContaining({ caseId: 'case-a', queued: false }),
    })
    const again = await http.post('implementation-requests', request)
    expect([again.status, again.body.eventId]).toEqual([202, first.body.eventId])
    expect(b.requests).toHaveLength(1)
    const stored = JSON.parse((await b.artifacts.read(b.requests[0]!.payloadRef, 'request.json'))!)
    expect(stored).toMatchObject({
      requestId: request.requestId,
      basisId: b.approved.basis.id,
      reviewReceiptId: b.approved.receipt.id,
      repair: { verificationId: 'verification:verify-1' },
    })
    // Another person presses the button while the first request waits.
    b.caseWork.inbox = [{ ...b.caseWork.inbox[0]!, state: 'pending' }]
    expect(
      await http.post('implementation-requests', b.repairRequest('verification:verify-1')),
    ).toMatchObject({ status: 409, body: { code: 'graph-repair-already-requested' } })
    expect(b.requests).toHaveLength(1)
  })

  const REFUSALS: readonly {
    readonly name: string
    readonly arrange: (b: GraphVerificationBench) => unknown
    readonly state: State | null
    readonly status: number
    readonly code: string
    readonly message?: string
  }[] = [
    {
      name: 'an implementation request that waits',
      arrange: (b) => wait(b, 'graph-development.implementation-requested'),
      state: 'requested',
      status: 409,
      code: 'graph-repair-already-requested',
      message: ALREADY_REQUESTED,
    },
    {
      name: 'a Case that does something else',
      arrange: (b) => Object.assign(b.host, { state: 'active' }),
      state: 'busy',
      status: 409,
      code: 'graph-repair-busy',
      message: '任务正在进行，等这一步的结果。',
    },
    {
      name: 'a Case that has read new commits and waits for what comes next',
      arrange: (b) => {
        Object.assign(b.host, { state: 'waiting' })
        b.head.baselineSha = 'b'.repeat(40)
      },
      state: null,
      status: 409,
      code: 'graph-repair-verification-outdated',
      message: '这次失败之后又有了新的改动或验证结果，请先看最新的。',
    },
    {
      name: 'a merge request that changed',
      arrange: (b) => wait(b, 'development.lifecycle-updated'),
      state: 'superseded',
      status: 409,
      code: 'graph-repair-verification-outdated',
      message: '这次失败之后又有了新的改动或验证结果，请先看最新的。',
    },
    {
      name: 'changes that nobody verified',
      arrange: (b) => b.ran('repair-feedback', 'care-1'),
      state: 'unverified',
      status: 409,
      code: 'graph-repair-verification-outdated',
    },
    {
      name: 'a verification that is not the latest',
      arrange: (b) => b.verify('verify-2'),
      state: 'available',
      status: 409,
      code: 'graph-repair-verification-outdated',
    },
    {
      name: 'a candidate that passed by now',
      arrange: async (b) => {
        b.world.answers.unit = {}
        await b.verify('verify-2')
        Object.assign(b.host, { state: 'blocked' })
      },
      state: null,
      status: 409,
      code: 'graph-repair-verification-outdated',
    },
    {
      name: 'evidence that is gone',
      arrange: async (b) => {
        const read = b.artifacts.read.bind(b.artifacts)
        spies
          .spy(b.artifacts, 'read')
          .mockImplementation(async (reference, path) =>
            path === 'execution.json' ? null : await read(reference, path),
          )
      },
      state: 'unreadable',
      status: 409,
      code: 'graph-repair-evidence-unreadable',
      message: '失败的执行记录暂不可读，请先重新验证候选。',
    },
    {
      name: 'a conflict candidate',
      arrange: (b) => rewrite(b, (payload) => ({ ...payload, startedBy: 'publish-conflict' })),
      state: 'conflict',
      status: 409,
      code: 'graph-repair-nothing-to-repair',
    },
    {
      name: 'a failure that only a person can settle',
      arrange: (b) => rewrite(b, (payload) => ({ ...payload, failures: [] })),
      state: 'nothing-to-repair',
      status: 409,
      code: 'graph-repair-nothing-to-repair',
      message: '这次验证没有可以交给工具修复的失败项。',
    },
    {
      name: 'a Case past its time limit',
      arrange: (b) => (b.caseWork.expiresAt = b.clock() - DAY),
      state: 'expired',
      status: 409,
      code: 'graph-case-expired',
      message: '任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。',
    },
    {
      name: 'a Case that is over',
      arrange: (b) => Object.assign(b.host, { state: 'terminal' }),
      state: null,
      status: 409,
      code: 'graph-case-terminal',
      message: '任务已经结束。',
    },
    {
      name: 'a design that was changed after its approval',
      arrange: (b) =>
        b.change((document) => {
          document.elements[0]!.description = '同一时段最多两笔'
        }),
      state: 'unapproved',
      status: 409,
      code: 'graph-basis-stale',
    },
    {
      name: 'an approval that was withdrawn',
      arrange: (b) => b.setReview({ ...b.approved.receipt, decision: 'rejected' }),
      state: 'unapproved',
      status: 409,
      code: 'graph-review-no-longer-valid',
    },
    {
      name: 'a basis that a later review rejected',
      arrange: (b) => reviewedLater(b, 'receipt-later', 'rejected'),
      state: 'unapproved',
      status: 422,
      code: 'graph-implementation-not-approved',
    },
  ]
  for (const refusal of REFUSALS)
    test(`${refusal.name}: the page does not offer a repair, or the request is refused with its own code`, async () => {
      const b = await stopped()
      await refusal.arrange(b)
      expect(await state(b)).toBe(refusal.state)
      const answer = await client(b).post(
        'implementation-requests',
        b.repairRequest('verification:verify-1'),
      )
      expect([answer.status, answer.body.code]).toEqual([refusal.status, refusal.code])
      if (refusal.message) expect(answer.body.message).toBe(refusal.message)
      expect(b.requests).toEqual([])
    })

  test('a request that is refused can be sent again when the reason is gone', async () => {
    const b = await stopped()
    const http = client(b)
    const request = b.repairRequest('verification:verify-1')
    Object.assign(b.host, { state: 'active' })
    expect((await http.post('implementation-requests', request)).status).toBe(409)
    Object.assign(b.host, { state: 'blocked' })
    expect((await http.post('implementation-requests', request)).status).toBe(202)
  })

  test('an approval that cannot be looked up just now is not called withdrawn', async () => {
    const b = await stopped()
    const lookup = spies.spy(b.execution, 'reviewReceipt').mockImplementation(async () => {
      throw new Error('the platform cannot be reached')
    })
    await expect(state(b)).rejects.toThrow('the platform cannot be reached')
    lookup.mockRestore()
    expect(await state(b)).toBe('available')
  })

  test('a request that names another approval, another basis or a field nobody knows is invalid', async () => {
    const b = await stopped()
    const http = client(b)
    const post = async (change: Record<string, unknown>) => {
      const { status, body } = await http.post(
        'implementation-requests',
        b.repairRequest('verification:verify-1', change),
      )
      return [status, body.code]
    }
    expect(await post({ reviewReceiptId: 'receipt-of-nobody' })).toEqual([
      422,
      'graph-implementation-not-approved',
    ])
    expect(await post({ repair: {} })).toEqual([422, 'graph-request-invalid'])
    expect(
      await post({ repair: { verificationId: 'verification:verify-1', force: true } }),
    ).toEqual([422, 'graph-request-invalid'])
    // The same design, frozen once more: the failure is about the first basis.
    const { basis } = await b.commands.preview(DESIGN, {
      requestId: 'another-basis',
      expectedRevision: (await b.commands.document(DESIGN)).revision,
      includedElementIds: ['booking'],
    })
    expect(await post({ basisId: basis.id })).toEqual([422, 'graph-request-invalid'])
    expect(b.requests).toEqual([])
  })

  test('an implementation without a repair is asked for as before, whatever the last verification says', async () => {
    const b = await stopped()
    Object.assign(b.host, { state: 'waiting' })
    const { repair: _repair, ...request } = b.repairRequest('verification:verify-1')
    expect((await client(b).post('implementation-requests', request)).status).toBe(202)
    const stored = JSON.parse((await b.artifacts.read(b.requests[0]!.payloadRef, 'request.json'))!)
    expect(Object.keys(stored).sort()).toEqual([
      'basis',
      'basisDigest',
      'basisId',
      'requestId',
      'review',
      'reviewReceiptId',
    ])
  })

  for (const version of [1, 2] as const)
    test(`a candidate of design version ${version} is not verified again before the implementation somebody asked for is finished`, async () => {
      const b = await stopped({ version })
      const http = client(b)
      const binding = implementationBinding(await b.store.links(DESIGN))!.binding
      const verifyAgain = (requestId: string) =>
        http.post('verification-requests', {
          requestId,
          ...(version === 2 ? { binding } : {}),
        })
      const refused = {
        status: 409,
        body: { code: 'graph-repair-already-requested', message: ALREADY_REQUESTED },
      }
      const { rounds } = b.caseWork
      wait(b, 'graph-development.implementation-requested')
      expect(await verifyAgain('again')).toMatchObject(refused)
      b.caseWork.inbox = []
      // It wrote something and stopped, and the next one stopped before it had a tool: the files are still there.
      await scene(b, 'build-2')
      b.ran('implement-change', 'build-2', 'failed')
      expect(await verifyAgain('again')).toMatchObject(refused)
      b.ran('implement-change', 'build-3', 'failed')
      expect(await verifyAgain('again')).toMatchObject(refused)
      expect(b.requests).toEqual([])
      // A repair puts them away, so it can be started.
      expect(await b.repair()).toMatchObject({ state: 'available', unfinishedRound: true })
      b.ran('implement-change', 'build-4')
      expect((await verifyAgain('after-one-that-finished')).status).toBe(202)
      // It never had a tool, so nothing was written since the last verification.
      b.caseWork.rounds = rounds
      b.ran('implement-change', 'build-3', 'failed')
      expect((await verifyAgain('again')).status).toBe(202)
      expect(b.requests.map((request) => request.kind)).toEqual(['verification', 'verification'])
    })

  for (const work of ['implement-change', 'repair-feedback', 'repair-pipeline', 'repair-conflict'])
    test(`a candidate is not verified again while ${work} is at work or has stopped halfway`, async () => {
      const b = await stopped({ version: 2 })
      const http = client(b)
      const { binding } = implementationBinding(await b.store.links(DESIGN))!
      let asked = 0
      async function verifyAgain() {
        const { status, body } = await http.post('verification-requests', {
          requestId: `again-${++asked}`,
          binding,
        })
        return status === 202 ? 'accepted' : body.message
      }
      const { rounds } = b.caseWork
      for (const running of ['planned', 'running', 'settling']) {
        b.caseWork.rounds = rounds
        b.ran(work, 'half', running)
        expect([running, await verifyAgain()]).toEqual([running, ALREADY_REQUESTED])
      }
      b.caseWork.rounds = rounds
      b.ran(work, 'half', 'failed')
      if (work === 'repair-conflict') {
        // It works in a copy: only the round itself says that the task still owes it.
        expect(await verifyAgain()).toBe(ALREADY_REQUESTED)
        b.ran('observe-mr', 'watch')
        expect(await verifyAgain()).toBe('accepted')
        return
      }
      // It never had a tool, so nothing was written.
      expect(await verifyAgain()).toBe('accepted')
      await scene(b, 'half')
      // What it wrote stays, whatever the task did afterwards.
      b.ran('observe-mr', 'watch')
      expect(await verifyAgain()).toBe(ALREADY_REQUESTED)
      const halfDone = b.caseWork.rounds
      // Another tool has gone on with it and finished.
      b.ran('repair-feedback', 'whole')
      expect(await verifyAgain()).toBe('accepted')
      // The workspace was rebuilt on another commit, and the half went with it.
      b.caseWork.rounds = halfDone
      b.head.baselineSha = 'b'.repeat(40)
      expect(await verifyAgain()).toBe('accepted')
    })

  test('both pages of the design say the same about a repair', async () => {
    const b = await stopped({ version: 2 })
    const http = client(b)
    const repair = JSON.parse(JSON.stringify(await b.repair()))
    expect(repair.state).toBe('available')
    const evidence = await http.get('evidence')
    expect([evidence.status, evidence.body.repair]).toEqual([200, repair])
    const review = await http.get('acceptance-review')
    expect(review.status).toBe(200)
    expect((review.body.snapshot as { repair: unknown }).repair).toEqual(repair)
    b.world.answers.unit = {}
    await b.verify('verify-2')
    expect((await http.get('evidence')).body.repair).toBeNull()
  })
})
