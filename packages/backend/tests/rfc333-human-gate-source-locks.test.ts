// RFC-333 — one public command answers each human gate, from REST and from MCP; the open of a gate is prepared, parked in one
// task-execution transaction and only then projected.
//
// RFC-735: the checks are tables of clauses with a control. Gone are the bans on files and names that no longer exist (an
// import of either does not compile) and the control that altered the real route text.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src/modules', path), 'utf8')

const HTTP = 'collaboration/inbound/http'
const GATE_TOOLS = 'collaboration/inbound/mcp/gateTools.ts'
const OPEN = 'collaboration/infrastructure/humanGateOpenParticipant.ts'
const LIFECYCLE = 'task-execution/infrastructure/humanGateTaskLifecyclePersistence.ts'

/** A route takes one public command and does not advance the task itself; the durable receipt is its answer. */
const route = (file: string, path: string, command: string): PlacedLock => ({
  at: `${HTTP}/${file}`,
  says: [path, 'receipt: '],
  times: { [command]: 1 },
  never: ['resumeTask(', 'resumeFailure'],
})
/** A tool reaches from its name to the end of its definition. */
const tool = (name: string, operation: string): PlacedLock => ({
  at: GATE_TOOLS,
  within: [`name: '${name}'`, '\n  }),\n'],
  says: [operation],
})

const SURFACES = {
  reviewRoute: route(
    'reviewRoutes.ts',
    "path: '/api/reviews/:nodeRunId/decision'",
    '.submitDecision({',
  ),
  clarifyRoute: route(
    'clarifyRoutes.ts',
    "path: '/api/clarify/:nodeRunId/answers'",
    '.submitDecision({',
  ),
  questionRoute: route(
    'taskQuestionRoutes.ts',
    "path: '/api/tasks/:id/questions/dispatch'",
    '.dispatch({',
  ),
  reviewTool: tool('submit_review', 'ctx.operations.reviewSubmit({'),
  clarifyTool: tool('answer_clarify', 'ctx.operations.clarifyAnswer({'),
  questionTool: tool('dispatch_task_questions', 'ctx.operations.taskQuestionsDispatch({'),
} satisfies Record<string, PlacedLock>

const OPENS = {
  // RFC-687 / RFC-684: the use cases prepare, park through one port, and project what was committed.
  review: {
    at: 'collaboration/application/review/reviewDispatch.ts',
    within: ['async function dispatchReviewNodeUnlocked(', '\n}\n'],
    order: [
      'await prepareReviewGateOpen(',
      'await dependencies.park.park({',
      'await finalizeCommittedHumanGate(',
    ],
    times: { 'park.park(': 1 },
    never: ['setTaskStatus('],
  },
  clarify: {
    at: 'collaboration/application/clarify/openRound.ts',
    within: ['export async function createClarifyRound(', '\n}\n'],
    order: [
      'await prepareClarifyGateOpen(',
      'await dependencies.park.park({',
      'await dependencies.reads.roundById(',
    ],
    times: { 'park.park(': 1 },
    never: ['setTaskStatus(', 'broadcastSelfCreated(', 'broadcastCrossCreated('],
  },
  parkPort: {
    at: 'collaboration/infrastructure/clarify/roundStore.ts',
    times: { 'parkPreparedHumanGate({': 1 },
  },
  // The park is one transaction: the gate is consumed, the task moves, and the events go out after the commit.
  park: {
    at: LIFECYCLE,
    within: ['  async parkPrepared(', '\n  }\n'],
    order: [
      'consumePreparedGateTx({',
      'transitionHumanGateTask(tx, {',
      'await publishCommittedEventsAfterCommit(this.db, result.eventRefs)',
    ],
  },
  // RFC-654: the gate-opened text event goes through task-execution's in-transaction participant.
  reviewRows: {
    at: OPEN,
    within: ['async function projectReviewGateOpen(', '\n}\n'],
    says: ['nodeRunMint.mint({', 'tx.insert(docVersions)', 'textEvents.appendTextEvent({'],
  },
  clarifyRows: {
    at: OPEN,
    within: ['async function projectClarifyGateOpen(', '\n}\n'],
    says: [
      'nodeRunMint.mint({',
      'insertOne(tx, clarifyRounds, ',
      'insertOne(tx, taskQuestions, ',
      'textEvents.appendTextEvent({',
    ],
  },
  openedEvents: { at: OPEN, times: { 'await appendHumanGateOpenedCommittedEvent(': 2 } },
} satisfies Record<string, PlacedLock>

const QUESTIONS = {
  // T7: new rounds bring their questions; a round of an older build is reconciled by the seal.
  seal: {
    at: 'collaboration/application/clarify/sealRound.ts',
    says: ['await session.reconcileRoundEntries({'],
  },
  sealStore: {
    at: 'collaboration/infrastructure/clarify/sealStore.ts',
    says: ['return reconcileRoundEntriesTx(tx, round)'],
  },
  // RFC-688: a manual question is one journalled operation; the park waits for the task's owner to settle.
  manualQuestion: {
    at: 'collaboration/application/questions/taskQuestionBoard.ts',
    within: ['export async function createManualTaskQuestion(', '\n}\n'],
    times: { 'await createManualQuestionOpen(': 1 },
    never: ['insert(taskQuestions)'],
  },
  open: {
    at: 'collaboration/application/createManualQuestionOpen.ts',
    order: [
      'await session.beginOperation({',
      'await session.insertQuestion(question)',
      'await session.markOperationPrepared({',
    ],
  },
  writer: {
    at: 'collaboration/infrastructure/manualQuestionOpenWriter.ts',
    says: [
      'journal.beginTx({ tx, ...begin })',
      'insertOne(tx, taskQuestions, question)',
      'journal.markPreparedTx({ tx, ...prepared })',
    ],
  },
  // An operation that waits for its owner on purpose is not claimed by the recovery.
  journal: {
    at: 'collaboration/infrastructure/humanGateOperationJournal.ts',
    says: ["ne(collaborationGateOperations.operationKind, 'manual-question-open')"],
  },
  claimSettle: {
    at: 'task-execution/engine/task/runTask.ts',
    compact: true,
    times: { 'humanGateLifecycle.settleManualQuestionParks({': 1 },
  },
  driveSettle: {
    at: 'task-execution/engine/task/taskSettlement.ts',
    compact: true,
    times: {
      'humanGateLifecycle.settleManualQuestionParks({': 3,
      'humanGateLifecycle.trySetWhenNoManualQuestionParks({': 4,
    },
    says: [
      "if(statusBeforeReviewPark==='awaiting_human')",
      "reason:'active-clarify-released-before-review'",
    ],
  },
} satisfies Record<string, PlacedLock>

/** Every production continuation — resume, preparation retry, gate decision, task room — takes the one RFC-328 admission. */
const admitted = (file: string): PlacedLock => ({
  at: `task-execution/infrastructure/${file}`,
  says: [/\bsubmitTaskContinuation\(tx, /],
})
const CONTINUATION = {
  admission: {
    at: 'task-execution/infrastructure/taskContinuationAdmission.ts',
    times: { 'export async function submitTaskContinuation(': 1 },
  },
  resume: admitted('taskContinuationStore.ts'),
  decision: admitted('taskDecisionParticipant.ts'),
  taskRoom: admitted('workgroupTaskRoomTaskParticipant.ts'),
} satisfies Record<string, PlacedLock>

describe('RFC-333 — the answer to a gate and its open', () => {
  test('REST and MCP reach the same three commands, and no route resumes the task itself', () => {
    expect(brokenPlaces(read, SURFACES)).toEqual([])
  })

  test('an open is prepared, parked in one transaction, and projected after the commit', () => {
    expect(brokenPlaces(read, OPENS)).toEqual([])
  })

  test('questions: eager for new rounds, reconciled for old ones, one journalled operation for a manual one', () => {
    expect(brokenPlaces(read, QUESTIONS)).toEqual([])
  })

  test('the canonical continuation authority stays the one RFC-328 admission', () => {
    expect(brokenPlaces(read, CONTINUATION)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses({ ...SURFACES, ...OPENS, ...QUESTIONS, ...CONTINUATION })).toEqual([])
  })
})
