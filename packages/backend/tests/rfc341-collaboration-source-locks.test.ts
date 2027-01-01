// RFC-341 — who announces and who continues a decision of a human gate: the durable outbox and the one continuation worker.
// A decision commits, then the restart barrier, then the wake; a replay takes the same finish.
//
// RFC-735: the checks are tables of clauses with a control. Gone are the bans on names and files that no longer exist (an
// import of either does not compile).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')

const APP = 'modules/collaboration/application'
const INFRA = 'modules/collaboration/infrastructure'
const TE = 'modules/task-execution'
const AUTO_DISPATCH = `${APP}/clarify/autoDispatch.ts`
const SEAL = `${APP}/clarify/sealRound.ts`
const BARRIER = 'await dependencies.waitAtHumanGateDecisionCommitBarrier({'

/** What these files change is announced by the committed events, never by a frame of their own. */
const SILENT = Object.fromEntries(
  [
    'modules/collaboration/inbound/http/reviewRoutes.ts',
    'modules/collaboration/inbound/http/clarifyRoutes.ts',
    'modules/collaboration/inbound/http/taskQuestionRoutes.ts',
    `${INFRA}/reviewDecisionCommand.ts`,
    `${INFRA}/clarifyDecisionCommand.ts`,
    `${INFRA}/questionDispatchCommand.ts`,
    `${APP}/review/reviewDispatch.ts`,
    `${INFRA}/review/reviewDispatchStore.ts`,
    `${INFRA}/review/reviewDispatchEntry.ts`,
    `${APP}/clarify/openRound.ts`,
    `${APP}/clarify/designerReadiness.ts`,
    `${APP}/clarify/crossClarifyShortCircuit.ts`,
    `${APP}/clarify/workgroupClarify.ts`,
    SEAL,
    `${INFRA}/clarify/sealStore.ts`,
    AUTO_DISPATCH,
    `${INFRA}/clarify/autoDispatchStore.ts`,
    `${APP}/clarify/clarifyDecision.ts`,
    `${INFRA}/clarify/clarifyDecisionStore.ts`,
    `${APP}/questions/questionDispatch.ts`,
    `${INFRA}/questions/questionDispatchStore.ts`,
    `${INFRA}/questions/questionDispatchEntry.ts`,
    `${INFRA}/questions/questionBorrowEntry.ts`,
  ].map((at) => [at, { at, never: ["from '@/platform/websocket/broadcaster'"] }] as const),
)

const BARRIERS = {
  // The compiled restart barrier stands after the commit and before every immediate wake; the commands know nothing of it.
  review: {
    at: `${APP}/review/reviewDecision.ts`,
    order: [BARRIER, 'await dependencies.publishAfterCommit(committed.eventRefs)'],
  },
  question: {
    at: `${APP}/questions/questionDispatch.ts`,
    order: [BARRIER, 'await dependencies.publishAfterCommit(committedEventRefs)'],
  },
  reviewCommand: { at: `${INFRA}/reviewDecisionCommand.ts`, never: ['CommitBarrier'] },
  clarifyCommand: { at: `${INFRA}/clarifyDecisionCommand.ts`, never: ['CommitBarrier'] },
  questionCommand: { at: `${INFRA}/questionDispatchCommand.ts`, never: ['CommitBarrier'] },
  // Clarify: a replay finishes the committed operation and never reaches the barrier…
  clarifyReplay: {
    at: AUTO_DISPATCH,
    within: ['  if (replay !== null) {', '\n  }\n'],
    says: ['await finishCommittedClarifyAutoDispatch(dependencies, {', 'return {'],
    never: ['CommitBarrier'],
  },
  // …a fresh one hands it to the seal, which waits there as soon as its transaction has committed.
  clarifyFresh: {
    at: AUTO_DISPATCH,
    within: ['export async function autoDispatchClarifyRoundWithDecision(', '\n}\n'],
    order: [
      'if (replay !== null)',
      'committedOperationId: prepared.operationId',
      'afterSealCommit: async () =>',
      BARRIER,
      '} finally {',
      'await dependencies.publishAfterCommit(prepared.capture.eventRefs)',
    ],
    times: { [BARRIER]: 1 },
  },
  clarifySeal: {
    at: AUTO_DISPATCH,
    within: ['async function sealRoundAsWholeFinalize(', '\n}\n'],
    order: [
      'await sealRoundQuestions(dependencies.seal, {',
      '{ afterCommit: args.afterSealCommit }',
      'await dependencies.memoryDistillEnqueuer',
    ],
  },
  sealTransaction: {
    at: SEAL,
    order: [
      'const committed = await store.transaction(async (session) => {',
      'await session.writeSeal(round.id, transition)',
      'await session.setDirective(',
      'await args.afterCommit?.()',
      'return committed',
    ],
    // Nothing else is awaited between the end of the transaction and the barrier.
    says: [/\n {4}\}\)\n(?:(?!await|yield)[\s\S])*await args\.afterCommit\?\.\(\)/],
  },
} satisfies Record<string, PlacedLock>

const CONVERGENCE = {
  // Fresh, replayed and claimed-before-the-drive decisions share one durable finish.
  dispatched: {
    at: AUTO_DISPATCH,
    within: ['export async function autoDispatchClarifyRound(', '\n}\n'],
    order: [
      'args.committedOperationId !== undefined',
      'return await finishCommittedClarifyAutoDispatch(dependencies, {',
      'const askerRows = await dependencies.reads.askerEntries(originNodeRunId)',
      'const sent = await dependencies.dispatchTaskQuestions(',
    ],
  },
  preDrive: {
    at: `${TE}/application/drive/humanGateContinuationEffects.ts`,
    says: ['await input.clarifyConvergence.finish({'],
  },
  convergence: {
    at: `${INFRA}/clarifyContinuationConvergence.ts`,
    says: ['await finishCommittedClarifyAutoDispatch(', 'createClarifyAutoDispatchDependencies({'],
  },
  claim: {
    at: `${TE}/infrastructure/gateContinuationPreDrivePersistence.ts`,
    says: ["state: 'pending'", 'eq(taskExecutionIntents.claimedEpoch, input.token.epoch)'],
  },
} satisfies Record<string, PlacedLock>

const ANSWERS = {
  // RFC-395: the attributions are frozen in the seal's transaction as rows of their own; both revisions guard a lost update.
  freeze: {
    at: 'modules/collaboration/domain/clarifyAnswers.ts',
    says: ['freezeAnswerAttributions({'],
  },
  writer: {
    at: `${INFRA}/clarifyAnswerWrite.ts`,
    says: [
      'projectClarifyAnswers(transition.state)',
      'tx.insert(clarifyAnswerAttributions)',
      'eq(clarifyAnswers.revision, previous.revision)',
      'eq(clarifyAnswerDrafts.revision, draft.revision)',
    ],
  },
  store: {
    at: `${INFRA}/clarify/sealStore.ts`,
    says: [
      'return createClarifyAnswerWritePort(db).seal(tx, roundId, transition)',
      '.createTaskClarifyDirectivePersistence(tx)',
    ],
  },
} satisfies Record<string, PlacedLock>

const WORKERS = {
  continuationWorker: {
    at: 'bootstrap/daemonSession.ts',
    says: [
      'createHumanGateContinuationWorkerDefinition',
      'drive: runtime.driveHumanGateContinuation',
    ],
  },
  continuationDriver: {
    at: 'bootstrap/daemonModules/taskExecution.ts',
    says: ['const gateContinuation = createGateContinuationDriver({'],
  },
  // Maintenance does not schedule a second recovery.
  maintenance: {
    at: 'platform/background/maintenanceCatalog.ts',
    never: ["key: 'humanGateRecovery'"],
  },
  // An idle reconciliation only reads: the queue is looked at before a transaction is opened.
  idleQueue: {
    at: 'platform/events/committed/deliveryPersistence.ts',
    within: ['async claimNext(input) {', '\n    },\n'],
    order: [
      'if (!(await hasDueDelivery(db, at))) return null',
      'return await session.transaction(async (tx) => {',
    ],
  },
  nudgeAndPeriod: {
    at: 'platform/events/committed/workerDefinitions.ts',
    says: [
      'const reconcileMs = input.reconcileMs ?? 1_000',
      'pause: () => latch.wait(reconcileMs, context.signal)',
      'nudge: () => latch.wake()',
    ],
  },
  nudgeAfterCommit: {
    at: 'platform/events/committed/afterCommitEventPump.ts',
    says: ['input.nudgeDispatcher()'],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-341 — announcing and continuing a decision', () => {
  test('the request surfaces and the durable writers publish no frame of their own', () => {
    expect(brokenPlaces(read, SILENT)).toEqual([])
  })

  test('the restart barrier stands after the commit and before every wake; a replay never enters it', () => {
    expect(brokenPlaces(read, BARRIERS)).toEqual([])
  })

  test('fresh, replayed and claimed decisions share one durable finish', () => {
    expect(brokenPlaces(read, CONVERGENCE)).toEqual([])
    expect(brokenPlaces(read, ANSWERS)).toEqual([])
  })

  test('one continuous worker drives the continuations, and an idle reconciliation only reads', () => {
    expect(brokenPlaces(read, WORKERS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    const tables = [SILENT, BARRIERS, CONVERGENCE, ANSWERS, WORKERS]
    expect(tables.flatMap((table) => blindClauses(table))).toEqual([])
    expect(blindClauses(BARRIERS)).toEqual([])
  })
})
