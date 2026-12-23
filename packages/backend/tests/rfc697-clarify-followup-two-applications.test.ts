// RFC-697 — two applications on one database keep their own clarify follow-up registries (RFC-294 S20, collaboration).
//
// Why this file exists: before RFC-697 the follow-up registry was module-level, so a generation running in one
// application blocked every other application of the process from sealing that round (the SQLite test pool composes
// many applications per process; an RFC-349 provider switch composes a candidate application next to the frozen source).
// Each application now builds one registry (the task bundle) and hands it to its route operations and its quick decision
// command. Here two applications are composed the way the bootstrap composes one — `composeCollaborationRouteOperations`
// over a command context whose `clarifyDecisions` is `createClarifyDecisionCommand`, both given the application's
// registry — on the same database, on both engines:
// · a generation in flight in the holder makes the holder's route seal (the control channel, `defer=true`) and the
//   holder's quick decision (`defer=false`) refuse with 409 `clarify-followup-busy` and leave the round untouched, as
//   does a different follow-up request in the holder (`launch()`'s own busy text); the other application's cancel of the
//   holder's request does not reach the holder's generation;
// · the other application seals the same round (control channel one way, quick channel the other way) without being
//   blocked, and its round detail reports no generation;
// · the holder's generation then lands on a closed question: `clarify-followup-closed`, reported as its failure.
// The guard for the wiring is `rfc697-clarify-followup-activity-instance-boundary.test.ts`.
import { appendFollowup } from './helpers/clarifyFollowups'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ClarifyQuestionSchema,
  clarifyAnswerBasis,
  clarifyContentKey,
  clarifyFollowupContext,
  clarifyQuestionSetKey,
  type ClarifyAnswer,
  type ClarifyFollowup,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import type { ClarifyFollowupGenerator } from '@/modules/collaboration/application/ports/clarifyFollowup'
import type { ClarifyDecisionCommandPort } from '@/modules/collaboration/application/ports/clarifyDecisionCommand'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import { composeCollaborationRouteOperations } from '@/modules/collaboration/composition/collaborationRouteOperations'
import {
  createClarifyDecisionCommand,
  createQuestionDispatchCommand,
  createReviewDecisionCommand,
} from '@/modules/collaboration/composition/decisionCommands'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { createClarifyFollowupStore } from '@/modules/collaboration/infrastructure/clarifyFollowupStore'
import { createCollaborationCommandContext } from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import { createTaskExecutionOwnReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { readClarifyRoundFixtures } from './helpers/model'
import { o2Ports, withO2Closure } from './helpers/o2Closure'
import {
  DESIGNER,
  freshTaskId,
  mkQ,
  seedRound,
  seedRun,
  seedTask,
} from './helpers/questionDispatchFixture'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'

const APP_HOME = mkdtempSync(join(tmpdir(), 'aw-rfc697-'))
afterAll(() => rmSync(APP_HOME, { recursive: true, force: true }))
const EDITOR = { userId: 'u1', displayName: 'Reviewer', role: 'owner' as const }
const ACTOR = { user: { id: 'u1' } } as Parameters<ClarifyDecisionCommandPort['submit']>[0]['actor']
const BUSY = {
  code: 'clarify-followup-busy',
  category: 'conflict',
  message: 'A follow-up is being generated. Wait for it or cancel it before submitting.',
}
const memory: CollaborationMemoryDistillPort = { enqueue: async () => ({ jobId: 'job' }) }
const generated = (id: string) =>
  '<workflow-clarify>' +
  JSON.stringify({
    questions: [
      ClarifyQuestionSchema.parse({
        id,
        title: `Question ${id}`,
        kind: 'single',
        options: ['A', 'B'],
        mindmap: { categoryPath: ['Scope'] },
      }),
    ],
  }) +
  '</workflow-clarify>'

function mindmapQ(id: string): ClarifyQuestion {
  return { ...mkQ(id), mindmap: { categoryPath: ['Scope'] } }
}
function confirmed(question: ClarifyQuestion): ClarifyAnswer {
  const answer = {
    questionId: question.id,
    selectedOptionIndices: [0],
    selectedOptionLabels: ['A'],
    customText: '',
  }
  return { ...answer, confirmedBasis: clarifyAnswerBasis(question, answer) }
}

/** One application's collaboration surface, composed as the bootstrap composes it, with its own registry. */
function application(db: PersistenceDb) {
  const clarifyFollowups = createClarifyFollowupActivity()
  const generations: Array<(text: string) => void> = []
  const generator: ClarifyFollowupGenerator = {
    generate: () => new Promise<string>((finish) => generations.push(finish)),
  }
  const context = createCollaborationCommandContext(
    withO2Closure({
      db,
      appHome: APP_HOME,
      taskExecutionReadModels: createTaskExecutionOwnReadModels(db),
      reviewDecisions: createReviewDecisionCommand(withO2Closure({ db, appHome: APP_HOME })),
      questionDispatches: createQuestionDispatchCommand(db, o2Ports(db).taskLock, {
        taskExecutionParticipants,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      }),
      clarifyDecisions: createClarifyDecisionCommand(db, memory, o2Ports(db).taskLock, {
        taskExecutionParticipants,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        clarifyFollowups,
      }),
    }),
  )
  const routes = composeCollaborationRouteOperations(
    withO2Closure({
      db,
      context,
      followupGenerator: generator,
      clarifyFollowups,
      work: openApplicationWork(),
      realtime: testTaskRealtimeTopic(),
    }),
  )
  return { clarifyFollowups, routes, generations }
}
type Application = ReturnType<typeof application>

async function mindmapRound(db: PersistenceDb) {
  const taskId = freshTaskId()
  await seedTask(db, taskId)
  await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
  const questions = [mindmapQ('m1'), mindmapQ('m2')]
  const round = await seedRound(db, taskId, 'self', questions, { status: 'awaiting_human' })
  return { taskId, questions, ...round }
}
async function followupRequest(db: PersistenceDb, origin: string): Promise<ClarifyFollowup> {
  const store = createClarifyFollowupStore(db, taskExecutionParticipants, {
    publish: async () => {},
  })
  const snapshot = await store.read(origin, 'm1')
  return {
    requestId: `req-${freshTaskId()}`,
    parentQuestionId: 'm1',
    instruction: '',
    basis: clarifyContentKey(clarifyFollowupContext(snapshot.questions, snapshot.drafts, 'm1')),
  }
}
const controlSeal = (app: Application, origin: string, answers: ClarifyAnswer[]) =>
  app.routes.clarify.seal({
    originNodeRunId: origin,
    answers,
    autoStage: true,
    directive: 'continue',
    sealedBy: 'u1',
    sealedByRole: 'owner',
  })
const quickDecision = (app: Application, origin: string, questions: ClarifyQuestion[]) =>
  app.routes.clarify.submitDecision({
    actor: ACTOR,
    actorRole: 'owner',
    nodeRunId: origin,
    answers: questions.map(confirmed),
    questionSetKey: clarifyQuestionSetKey(questions),
    directive: 'continue',
  })

describeEachProvider('RFC-697 two applications on one database', (h) => {
  for (const [holderName, otherChannel] of [
    ['A', 'control'],
    ['B', 'quick'],
  ] as const) {
    test(`a generation in ${holderName} blocks only ${holderName}'s seals; the other seals through the ${otherChannel} channel`, async () => {
      const a = application(h.db)
      const b = application(h.db)
      const holder = holderName === 'A' ? a : b
      const other = holderName === 'A' ? b : a
      const world = await mindmapRound(h.db)
      const request = await followupRequest(h.db, world.origin)
      expect(await holder.routes.clarify.followup!.start(world.origin, request, EDITOR)).toEqual({
        state: 'running',
      })
      const landed = appendFollowup(holder.routes.clarify.followup!, world.origin, request, EDITOR)
      expect(holder.generations).toHaveLength(1)
      expect(holder.clarifyFollowups.current(world.origin)?.requestId).toBe(request.requestId)
      expect(other.clarifyFollowups.current(world.origin)).toBeUndefined()
      // Each application reports only its own generation on the round detail.
      expect((await holder.routes.clarify.detail(world.origin)).followup).toMatchObject({
        requestId: request.requestId,
        state: 'running',
      })
      expect((await other.routes.clarify.detail(world.origin)).followup).toBeUndefined()

      // The holder's control channel and quick channel both refuse while its generation runs.
      await expect(
        controlSeal(holder, world.origin, [confirmed(world.questions[0]!)]),
      ).rejects.toMatchObject(BUSY)
      await expect(quickDecision(holder, world.origin, world.questions)).rejects.toMatchObject(BUSY)
      const [untouched] = await readClarifyRoundFixtures(h.db, { id: world.roundId })
      expect(untouched?.status).toBe('awaiting_human')
      expect(JSON.parse(untouched!.answers ?? '[]')).toEqual([])
      // A different request in the holder is refused by the follow-up operations' own busy check (its text, not only
      // its count, stays HEAD's), and the other application's cancel does not reach the holder's generation.
      await expect(
        holder.routes.clarify.followup!.start(
          world.origin,
          { ...request, requestId: `${request.requestId}-other` },
          EDITOR,
        ),
      ).rejects.toMatchObject({
        code: 'clarify-followup-busy',
        message: 'A follow-up is already being generated for this round.',
      })
      await other.routes.clarify.followup!.cancel(world.origin, request.requestId)
      expect(holder.clarifyFollowups.current(world.origin)?.abort.signal.aborted).toBe(false)
      expect(holder.routes.clarify.followup!.status(world.origin)?.state).toBe('running')

      // The other application seals the same round: its registry holds nothing for it.
      if (otherChannel === 'control') {
        const sealed = await controlSeal(other, world.origin, [confirmed(world.questions[0]!)])
        expect(sealed.sealedQuestionIds).toEqual(['m1'])
        expect(sealed.roundFullySealed).toBe(false)
      } else {
        const decided = await quickDecision(other, world.origin, world.questions)
        expect(decided.sealedQuestionIds).toEqual(['m1', 'm2'])
        expect(decided.roundFullySealed).toBe(true)
        expect((await readClarifyRoundFixtures(h.db, { id: world.roundId }))[0]?.status).toBe(
          'answered',
        )
      }

      // The holder's late generation lands on a sealed question.
      holder.generations[0]!(generated('late'))
      await expect(landed).rejects.toMatchObject({ code: 'clarify-followup-closed' })
      expect(holder.clarifyFollowups.current(world.origin)).toBeUndefined()
      expect(holder.routes.clarify.followup!.status(world.origin)).toMatchObject({
        requestId: request.requestId,
        state: 'failed',
        error: { code: 'clarify-followup-closed' },
      })
      expect(other.routes.clarify.followup!.status(world.origin)).toBeUndefined()
      const [after] = await readClarifyRoundFixtures(h.db, { id: world.roundId })
      expect(
        (JSON.parse(after!.questions) as ClarifyQuestion[]).map((question) => question.id),
      ).toEqual(['m1', 'm2'])
    })
  }

  test('within one application the registry is shared: its seal waits for its generation, a cancel releases the seal', async () => {
    const app = application(h.db)
    const world = await mindmapRound(h.db)
    const request = await followupRequest(h.db, world.origin)
    await app.routes.clarify.followup!.start(world.origin, request, EDITOR)
    const landed = appendFollowup(app.routes.clarify.followup!, world.origin, request, EDITOR)
    await expect(
      controlSeal(app, world.origin, [confirmed(world.questions[0]!)]),
    ).rejects.toMatchObject(BUSY)
    await app.routes.clarify.followup!.cancel(world.origin, request.requestId)
    // Canceled: the generation still occupies the round but no longer blocks the seal.
    expect(app.clarifyFollowups.current(world.origin)?.requestId).toBe(request.requestId)
    expect(
      (await controlSeal(app, world.origin, [confirmed(world.questions[0]!)])).sealedQuestionIds,
    ).toEqual(['m1'])
    app.generations[0]!(generated('late'))
    await expect(landed).rejects.toMatchObject({ code: 'clarify-followup-canceled' })
    expect(app.clarifyFollowups.current(world.origin)).toBeUndefined()
  })
})
