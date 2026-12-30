// RFC-746 D — a gate goes on after a text in its operation was replaced for the move to PostgreSQL.
//
// The record of an operation that opens a gate is only read when a digest over its content fits, and a request that comes a
// second time is recognised by a hash over it. What an agent wrote stands in both. With `�` in that text and the digests of
// the old one, a round that waits for a person can never be opened, and a decision that is sent again counts as another one.
// Every case makes the row an earlier version stored, changes it as the copy does, and lets the program go on with it.
import { afterEach, expect, test } from 'bun:test'
import { cleanJsonText } from '@agent-workflow/shared'
import { eq, getTableColumns } from 'drizzle-orm'
import { ulid } from 'ulid'

import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { CommittedHumanGateFinalizer } from '@/modules/collaboration/application/finalizeCommittedHumanGate'
import { ReviewGateOpenPreparation } from '@/modules/collaboration/application/prepareReviewGateOpen'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { createContentHumanGateArtifactStore } from '@/modules/collaboration/infrastructure/humanGateOperationJournal'
import { createContentStore } from '@/platform/content/infrastructure/contentStore'
import { decodeLogicalRow, encodeLogicalRow } from '@/platform/persistence/logicalDatabaseArtifact'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { storableRow, storedTexts } from '@/platform/persistence/unstorableText'

import { describeEachProvider } from './helpers/eachProvider'
import { readClarifyRoundFixtures } from './helpers/model'
import { withO2Closure } from './helpers/o2Closure'
import {
  OLD_TEXT,
  operationWith,
  STAND_IN,
  STORED_TEXT,
  type StoredGateOperation,
} from './helpers/oldGateOperations'
import { DESIGNER } from './helpers/questionDispatchFixture'
import { seedReviewRound, type ReviewRound } from './helpers/reviewDecisionFixture'
import { submitReviewDecision } from './helpers/reviewUseCases'
import {
  answerAndStop,
  askNode,
  gatesOf,
  goOnWithAnswer,
  NOW,
  operationsOf,
  prepareClarifyOpening,
  seedRunningTask,
  statusOf,
} from './helpers/waitingGates'

const OPERATIONS = getLogicalSchemaContract().tables.find(
  ({ id }) => id === 'collaboration_gate_operations',
)!

async function operationOf(db: PersistenceDb, id: string) {
  const { collaborationGateOperations } = tablesOf(db)
  const rows = await db
    .select()
    .from(collaborationGateOperations)
    .where(eq(collaborationGateOperations.id, id))
  return rows[0]!
}

async function storeRecord(
  db: PersistenceDb,
  id: string,
  record: { readonly manifestJson: string; readonly requestHash: string },
): Promise<void> {
  const { collaborationGateOperations } = tablesOf(db)
  await db
    .update(collaborationGateOperations)
    .set({ manifestJson: record.manifestJson, requestHash: record.requestHash })
    .where(eq(collaborationGateOperations.id, id))
}

/** What the copy makes of the record of an operation. */
function copyOf(
  db: PersistenceDb,
  operation: StoredGateOperation,
): { readonly manifestJson: string; readonly requestHash: string } {
  const values: Readonly<Record<string, unknown>> = { ...operation }
  const byColumn = Object.fromEntries(
    Object.entries(getTableColumns(tablesOf(db).collaborationGateOperations)).map(
      ([property, column]) => [column.name, values[property]],
    ),
  )
  const copied = decodeLogicalRow(
    OPERATIONS,
    storableRow(
      OPERATIONS,
      storedTexts(OPERATIONS),
      encodeLogicalRow(OPERATIONS, byColumn),
      gateOperationDigests,
    ),
  )
  return {
    manifestJson: String(copied.manifest_json),
    requestHash: String(copied.request_hash),
  }
}

/** The operation as the copy leaves it, when an earlier version stored it around the old text. */
async function moveOperation(db: PersistenceDb, id: string): Promise<void> {
  const stored = await operationOf(db, id)
  const record = copyOf(db, operationWith(stored, OLD_TEXT))
  // The same operation as if the agent had written `�` in the first place.
  const { manifestJson, requestHash } = operationWith(stored, STORED_TEXT)
  expect(record).toEqual({ manifestJson, requestHash })
  await storeRecord(db, id, record)
}

describeEachProvider('RFC-746 a gate operation after its text was replaced', (harness) => {
  let reviewRound: ReviewRound | undefined
  afterEach(() => {
    reviewRound?.cleanup()
    reviewRound = undefined
  })

  test('questions of an agent that were not put to a person yet are put to them', async () => {
    const db = harness.db
    const task = await seedRunningTask(db, STORED_TEXT)
    const { taskId } = task
    const before = await prepareClarifyOpening(db, task, STAND_IN)
    await moveOperation(db, before.operation.id)

    const after = await prepareClarifyOpening(db, task, STORED_TEXT)
    expect(after.operation.id).toBe(before.operation.id)
    await gatesOf(db).parkPrepared({ prepared: after.prepared, now: NOW + 1 })

    expect(await statusOf(db, taskId)).toBe('awaiting_human')
    expect((await operationOf(db, before.operation.id)).state).toBe('completed')
    expect(await readClarifyRoundFixtures(db, { taskId })).toMatchObject([
      {
        status: 'awaiting_human',
        askingShardKey: STORED_TEXT,
        questions: JSON.stringify([{ id: `q-${STORED_TEXT}`, title: `Which ${STORED_TEXT}?` }]),
      },
    ])
    const { taskQuestions } = tablesOf(db)
    expect(
      await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)),
    ).toMatchObject([
      {
        questionId: `q-${STORED_TEXT}`,
        questionTitle: `Which ${STORED_TEXT}?`,
        dispatchedAt: null,
      },
    ])
  })

  test('with the digests of the old text those questions could never be put to anybody', async () => {
    const db = harness.db
    const task = await seedRunningTask(db, STORED_TEXT)
    const { operation } = await prepareClarifyOpening(db, task, STAND_IN)
    const old = operationWith(await operationOf(db, operation.id), OLD_TEXT)
    await storeRecord(db, operation.id, { ...old, manifestJson: cleanJsonText(old.manifestJson) })

    await expect(prepareClarifyOpening(db, task, STORED_TEXT)).rejects.toMatchObject({
      code: 'human-gate-operation-manifest-invalid',
    })
  })

  test('documents of an agent that were not put to a reviewer yet are put to them', async () => {
    const db = harness.db
    const { taskId, taskRevision } = await seedRunningTask(db)
    const artifacts = createContentHumanGateArtifactStore({
      db,
      content: createContentStore({
        db,
        policy: { inlineMaxBytes: 0, externalKind: 'database-bytes' },
      }),
    })
    const preparation = new ReviewGateOpenPreparation(operationsOf(db), artifacts)
    const prepare = async (text: string) => {
      const opening = await preparation.prepare({
        taskId,
        reviewNodeId: 'review',
        containerRunId: null,
        iteration: 0,
        reviewIteration: 0,
        consumedUpstreamRunsJson: '{}',
        sourceSnapshotDigest: 'b'.repeat(64),
        idempotencyKey: `open:${taskId}`,
        expectedTaskRevision: taskRevision,
        documents: [
          {
            body: '# What the agent wrote\n',
            sourceNodeId: 'writer',
            sourcePortName: 'docs',
            versionIndex: 1,
            reviewIteration: 0,
            promptSnapshot: `Read ${text} first.`,
            sourceFilePath: `docs/${text}.md`,
            itemIndex: 0,
            itemPath: `docs/${text}.md`,
          },
        ],
        now: NOW,
      })
      if (opening.kind !== 'prepared') throw new Error('the review is open already')
      return opening
    }
    const before = await prepare(STAND_IN)
    await moveOperation(db, before.operation.id)

    const after = await prepare(STORED_TEXT)
    expect(after.operation.id).toBe(before.operation.id)
    await gatesOf(db).parkPrepared({ prepared: after.prepared, now: NOW + 1 })
    expect(await statusOf(db, taskId)).toBe('awaiting_review')
    // An opening with documents has one step more: their content is made final once the task waits.
    await new CommittedHumanGateFinalizer(operationsOf(db), artifacts).finalize({
      operationId: before.operation.id,
      now: NOW + 2,
    })
    expect((await operationOf(db, before.operation.id)).state).toBe('completed')
    const { docVersions } = tablesOf(db)
    expect(await db.select().from(docVersions).where(eq(docVersions.taskId, taskId))).toMatchObject(
      [
        {
          decision: 'pending',
          promptSnapshot: `Read ${STORED_TEXT} first.`,
          sourceFilePath: `docs/${STORED_TEXT}.md`,
          itemPath: `docs/${STORED_TEXT}.md`,
        },
      ],
    )
  })

  test('a question a person wrote for a node still stops the task', async () => {
    const db = harness.db
    const { taskId } = await seedRunningTask(db)
    const { questionId, operationId } = await askNode(db, taskId, STAND_IN)
    await moveOperation(db, operationId)
    // The question has a row of its own, which the copy changes too. The operation is compared with it.
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ questionTitle: `Look at ${STORED_TEXT}`, manualBody: `It says ${STORED_TEXT}.` })
      .where(eq(taskQuestions.id, questionId))

    const settled = await gatesOf(db).settleManualQuestionParks({ taskId, now: NOW + 1 })
    expect(settled).toMatchObject({ parked: true, operationIds: [operationId] })
    expect(await statusOf(db, taskId)).toBe('awaiting_human')
    expect((await operationOf(db, operationId)).state).toBe('completed')
  })

  test('an answer of a person that nothing went on with yet is used', async () => {
    const db = harness.db
    const answer = await answerAndStop(db, STAND_IN)
    const old = operationWith(await operationOf(db, answer.operationId), OLD_TEXT)
    // The answers stand in the record as a JSON text of their own. PostgreSQL takes that, so the copy leaves it alone.
    expect(old.manifestJson).toContain('\\\\u0000')
    expect(copyOf(db, old)).toEqual({
      manifestJson: old.manifestJson,
      requestHash: old.requestHash,
    })
    await storeRecord(db, answer.operationId, old)

    expect(await goOnWithAnswer(db, answer)).toEqual([DESIGNER])
  })

  test('a review decision that is sent again is the decision that was made', async () => {
    const db = harness.db
    const round = await seedReviewRound(db)
    reviewRound = round
    const decide = (rejectReason: string) =>
      submitReviewDecision(
        withO2Closure({
          db,
          appHome: round.appHome,
          nodeRunId: round.reviewRunId,
          decision: 'rejected' as const,
          expectedReviewIteration: 0,
          author: 'tester',
          rejectReason,
        }),
      )
    const decided = await decide(`Not ${STAND_IN}.`)
    await moveOperation(db, decided.receipt.operationId)

    const again = await decide(`Not ${STORED_TEXT}.`)
    expect(again.receipt).toEqual({ ...decided.receipt, replayed: true })
    const { collaborationGateOperations } = tablesOf(db)
    const operations = await db
      .select({ kind: collaborationGateOperations.operationKind })
      .from(collaborationGateOperations)
      .where(eq(collaborationGateOperations.taskId, round.taskId))
    expect(operations.filter(({ kind }) => kind === 'decide')).toHaveLength(1)
  })

  test('an operation that was begun and not prepared yet is recognised as well', async () => {
    // Its record is the request itself: there is nothing else to keep yet.
    const db = harness.db
    const { taskId, taskRevision } = await seedRunningTask(db)
    const operations = operationsOf(db)
    const begin = (rejectReason: string) =>
      operations.begin({
        operationId: ulid(),
        idempotencyKey: 'decide-once',
        now: NOW,
        request: {
          schemaVersion: 1,
          taskId,
          gateKind: 'review',
          operationKind: 'decide',
          gateRef: 'review:run',
          actorUserId: null,
          expectedTaskRevision: taskRevision,
          expectedGateRevision: 1,
          payload: {
            kind: 'review-decision',
            decision: 'rejected',
            reviewIteration: 0,
            rejectReason,
            commentsJson: '[]',
            selectionsJson: '[]',
          },
        },
      })
    const first = await begin(`Not ${STAND_IN}.`)
    expect(first).toMatchObject({ replayed: false, operation: { state: 'preparing' } })
    await moveOperation(db, first.operation.id)

    const again = await begin(`Not ${STORED_TEXT}.`)
    expect(again).toMatchObject({ replayed: true, operation: { id: first.operation.id } })
  })
})
