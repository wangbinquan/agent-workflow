import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
// RFC-395 BF-D27: AF-D1 leaves reads unfenced, fences every mutation and caches the
// first-write marker per runtime. SQL keyword case follows the capability renderer.
import { createEpoch2PostgresqlMetadata } from './helpers/epoch2PostgresqlMetadata'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  patchTaskFixture,
  readClarifyRoundFixtures,
  readNodeRunOutputFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { withNativeTransactions } from './helpers/nativeTransactions'
import { sha256Hex } from '@/platform/contracts/hash'
import { insertOne } from '@/platform/persistence/singleInsert'

import { first } from '@/platform/persistence/queryHelpers'
import { beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { createClarifyRepairParticipant } from '@/modules/collaboration/infrastructure/clarifyRepairParticipant'
import { createReviewRepairParticipant } from '@/modules/collaboration/infrastructure/reviewRepairParticipant'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import type { WorkgroupTaskRoomClarifyParticipantFactory as TaskExecutionClarifyParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { describeEachProvider } from './helpers/eachProvider'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'

const SRC = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')

function rows(values: readonly (readonly unknown[])[]): SqlRows {
  return Object.assign(
    Promise.resolve(values.map(() => ({})) as readonly Record<string, unknown>[]),
    {
      async values() {
        return values
      },
    },
  )
}

function postgresqlFixture(responses: Array<readonly (readonly unknown[])[]>) {
  const executions: Array<{ readonly sql: string; readonly parameters?: readonly unknown[] }> = []
  const epoch2Metadata = createEpoch2PostgresqlMetadata()
  const run = (query: string, parameters?: readonly unknown[]) => {
    executions.push({ sql: query, parameters })
    const metadata = epoch2Metadata(query)
    if (metadata) return metadata
    // RFC-349: the one-shot live-write marker and the per-transaction
    // generation fence are infrastructure, not part of the adapter contract
    // each case queues responses for. Answer them without consuming the queue.
    if (query.includes('generations')) return rows([['rfc349_collaboration_runtime']])
    return rows(responses.shift() ?? [])
  }
  const connection: PostgresqlReservedConnection = withNativeTransactions({
    unsafe: run,
    release() {},
  })
  const pool: PostgresqlPool = {
    async reserve() {
      return connection
    },
    unsafe: run,
    async close() {},
  }
  const runtime: PostgresqlDatabaseRuntime = {
    provider: 'postgresql',
    generationId: 'rfc349_collaboration_runtime',
    async health() {
      throw new Error('not used')
    },
    async readiness() {
      throw new Error('not used')
    },
    async acquireMigrationAdvisoryLock() {
      throw new Error('not used')
    },
    providerPool: () => pool,
    async close() {},
  }
  return {
    db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
    executions,
  }
}

describe('RFC-349 collaboration runtime mechanics', () => {
  async function seedTask(db: PersistenceDb, config: unknown): Promise<string> {
    const taskId = ulid()
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: `rfc349-collaboration-${taskId}`,
      definition: '{}',
      builtin: true,
    })
    await taskFixture(db, {
      id: taskId,
      executionLineageId: taskId,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
      ]),
      name: 'rfc349 collaboration runtime',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/never-read',
      worktreePath: '/tmp/never-read-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'awaiting_human',
      inputs: '{}',
      startedAt: Date.now(),
      workgroupId: 'wg-rfc349',
      workgroupConfigJson: JSON.stringify(config),
    })
    return taskId
  }

  describeEachProvider('persisted runtime mechanics', (harness) => {
    let db: PersistenceDb

    beforeEach(() => {
      db = harness.db
    })

    const mechanics = () =>
      createCollaborationRuntimeMechanics(db, {
        portArtifactReaderFor: (appHome: string) =>
          composePortArtifactOperations(createFilePortArtifactContent(appHome)),
        taskExecutionParticipants,
        taskRolePolicy: composeCollaborationTaskRolePolicy(),
        ...epoch2RuntimeTestPorts(db),
        taskLock: o2Ports(db).taskLock,
        ...{ upstreamAgents: o2Ports(db).upstreamAgents },
        realtime: testTaskRealtimeTopic(),
      })

    test('SQLite composition owns live suppression and closes orphaned clarify rounds', async () => {
      const taskId = await seedTask(db, { members: [{ memberType: 'agent' }] })
      const runtime = mechanics()

      await expect(runtime.isTaskClarifySuppressed({ taskId })).resolves.toBe(true)
      const { clarifyRounds } = tablesOf(db)
      await patchTaskFixture(
        db,
        { id: taskId },
        {
          workgroupConfigJson: JSON.stringify({
            members: [{ memberType: 'agent' }, { memberType: 'human' }],
            clarifyBudget: 2,
          }),
        },
      )
      await expect(
        runtime.isTaskClarifySuppressed({ taskId, nodeId: '__wg_leader__', shardKey: null }),
      ).resolves.toBe(false)

      const runId = ulid()
      const roundId = ulid()
      await insertClarifyRoundRaw(db, {
        id: roundId,
        taskId,
        kind: 'self',
        askingNodeId: '__wg_leader__',
        askingNodeRunId: runId,
        askingShardKey: null,
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: runId,
        loopIter: 0,
        iteration: 0,
        questions: '[]',
        status: 'awaiting_human',
        createdAt: Date.now(),
      })

      await expect(
        runtime.dismissOpenClarifyParksForAutonomous({ taskId, mode: 'leader_worker' }),
      ).resolves.toEqual({
        dismissedSessions: 1,
        canceledParkRuns: [],
        requeuedAssignments: [],
      })
      const round = await first(
        db.select().from(clarifyRounds).where(eq(clarifyRounds.id, roundId)),
      )
      expect(round?.status).toBe('canceled')
    })

    // A wrapper that starts anew gives up what its body before had asked people (RFC-751). What is closed too much here is
    // lost to them without a word, and what is left open can be answered although nobody hears it.
    test('takes back what some gates wait for, and nothing else', async () => {
      const taskId = await seedTask(db, { members: [{ memberType: 'agent' }] })
      const {
        clarifyRounds,
        contentObjects,
        contentPublications,
        docVersions,
        reviewComments,
        taskQuestions,
      } = tablesOf(db)
      const gateRun = async (nodeId: string) => {
        const id = ulid()
        await nodeRunFixture(db, { id, taskId, nodeId, status: 'awaiting_human' })
        return id
      }
      const document = async (reviewNodeRunId: string, decision: 'pending' | 'iterated') => {
        const id = ulid()
        await insertOne(db, docVersions, {
          id,
          taskId,
          reviewNodeId: 'review',
          reviewNodeRunId,
          sourceNodeId: 'writer',
          sourcePortName: 'document',
          versionIndex: 1,
          reviewIteration: 0,
          ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', `${id}.md`)),
          decision,
        })
        const text = Buffer.from('shorter, please', 'utf8')
        const published = { sha256: sha256Hex(text), size: text.byteLength }
        await insertOne(db, contentObjects, {
          contentId: id,
          contentVersion: 1,
          ...published,
          mediaType: null,
          kind: 'database-bytes',
          locationJson: JSON.stringify({ codec: 'content-bytes', value: id }),
          createdAt: 1,
        })
        await insertOne(db, contentPublications, {
          id: `comment-on-${id}`,
          owner: 'review-comment',
          logicalKey: `comment-on-${id}`,
          attempt: id,
          state: 'ready',
          ...published,
          epoch: 1,
          contentId: id,
          createdAt: 1,
          updatedAt: 1,
        })
        await insertOne(db, reviewComments, {
          id: `comment-on-${id}`,
          docVersionId: id,
          anchorSectionPath: 'p0',
          anchorParagraphIdx: 0,
          anchorOffsetStart: 0,
          anchorOffsetEnd: 3,
          selectedText: 'old',
          contextBefore: '',
          contextAfter: '',
          occurrenceIndex: 0,
          ...contentRowColumns({
            version: 1,
            kind: 'database-bytes',
            location: { codec: 'content-bytes', value: id },
            contentId: id,
            contentVersion: 1,
            ...published,
            mediaType: 'text/plain',
          }),
        })
        return id
      }
      /** A round with one question that is sent and one that is not. */
      const round = async (
        gateRunId: string,
        kind: 'self' | 'cross',
        status: 'awaiting_human' | 'answered',
      ) => {
        await insertClarifyRoundRaw(db, {
          id: `round-${gateRunId}`,
          taskId,
          kind,
          askingNodeId: 'asker',
          askingNodeRunId: ulid(),
          intermediaryNodeId: 'gate',
          intermediaryNodeRunId: gateRunId,
          ...(kind === 'cross' ? { targetConsumerNodeId: 'writer' } : {}),
          questions: '[]',
          ...(status === 'answered' ? { answers: '[]', answeredAt: 2 } : {}),
          status,
          createdAt: 1,
        })
        for (const questionId of ['sent', 'unsent'])
          await insertOne(db, taskQuestions, {
            id: ulid(),
            taskId,
            originNodeRunId: gateRunId,
            questionId,
            questionTitle: questionId,
            sourceKind: kind,
            roleKind: kind === 'self' ? 'self' : 'designer',
            iteration: 0,
            loopIter: 0,
            defaultTargetNodeId: 'writer',
            dispatchedAt: questionId === 'sent' ? 2 : null,
            createdAt: 1,
            updatedAt: 1,
          })
      }
      const [review, self, cross, answered, otherReview, otherGate] = [
        await gateRun('review'),
        await gateRun('gate'),
        await gateRun('gate'),
        await gateRun('gate'),
        await gateRun('review'),
        await gateRun('gate'),
      ]
      const [decided, waiting, elsewhere] = [
        await document(review, 'iterated'),
        await document(review, 'pending'),
        await document(otherReview, 'pending'),
      ]
      await round(self, 'self', 'awaiting_human')
      await round(cross, 'cross', 'awaiting_human')
      await round(answered, 'self', 'answered')
      await round(otherGate, 'self', 'awaiting_human')

      const runtime = mechanics()
      const takeBack = () =>
        runtime.callOffGates({
          taskId,
          gateRunIds: [review, self, cross, answered],
          reason: 'no-longer-needed',
        })
      await takeBack()

      const documents = async () =>
        Object.fromEntries(
          (await db.select().from(docVersions).where(eq(docVersions.taskId, taskId))).map((doc) => [
            doc.id,
            [doc.decision, doc.decisionReason, doc.decidedBy, doc.decidedAt !== null],
          ]),
        )
      const left = async () => ({
        documents: await documents(),
        comments: (await db.select().from(reviewComments))
          .map((comment) => comment.docVersionId)
          .filter((id) => [decided, waiting, elsewhere].includes(id))
          .sort(),
        /** What is stored for the text of a comment, and whether the hourly clean-up may take it away. */
        texts: Object.fromEntries(
          (await db.select().from(contentPublications))
            .filter(({ contentId }) => [decided, waiting, elsewhere].includes(contentId ?? ''))
            .map(({ contentId, state }) => [contentId, state]),
        ),
        rounds: (await db.select().from(clarifyRounds).where(eq(clarifyRounds.taskId, taskId)))
          .map((each) => `${each.intermediaryNodeRunId} ${each.status}`)
          .sort(),
        questions: (await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)))
          .map((question) => `${question.originNodeRunId} ${question.questionId}`)
          .sort(),
      })
      const expected = {
        documents: {
          [decided]: ['iterated', null, null, false],
          [waiting]: ['superseded', 'no-longer-needed', 'system', true],
          [elsewhere]: ['pending', null, null, false],
        },
        comments: [decided, elsewhere].sort(),
        texts: { [decided]: 'ready', [waiting]: 'releasing', [elsewhere]: 'ready' },
        rounds: [
          `${self} canceled`,
          `${cross} abandoned`,
          `${answered} answered`,
          `${otherGate} awaiting_human`,
        ].sort(),
        questions: [
          `${self} sent`,
          `${cross} sent`,
          // Its answers are there, and somebody can still send them.
          ...['sent', 'unsent'].map((question) => `${answered} ${question}`),
          ...['sent', 'unsent'].map((question) => `${otherGate} ${question}`),
        ].sort(),
      }
      expect(await left()).toEqual(expected)
      // The service was stopped before the runs of the gates were ended, and the next one begins from here again.
      const before = await db.select().from(docVersions).where(eq(docVersions.id, waiting))
      await takeBack()
      expect(await left()).toEqual(expected)
      expect(await db.select().from(docVersions).where(eq(docVersions.id, waiting))).toEqual(before)
    })

    test('reopens a closed clarify round only through an exact CAS', async () => {
      const taskId = await seedTask(db, { members: [{ memberType: 'agent' }] })
      const roundId = ulid()
      const runId = ulid()
      await insertClarifyRoundRaw(db, {
        id: roundId,
        taskId,
        kind: 'self',
        askingNodeId: '__wg_leader__',
        askingNodeRunId: runId,
        askingShardKey: null,
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: runId,
        loopIter: 0,
        iteration: 0,
        questions: '[]',
        answers: '[]',
        status: 'answered',
        createdAt: 1,
        answeredAt: 2,
      })

      const sqlite = createClarifyRepairParticipant(db)
      await expect(sqlite.hasOpenForNodeRun({ taskId, nodeRunId: runId })).resolves.toBe(false)
      await expect(sqlite.latestClosedForNodeRun({ taskId, nodeRunId: runId })).resolves.toEqual({
        roundId,
        status: 'answered',
      })
      await expect(
        sqlite.reopen({
          taskId,
          roundId,
          expectedStatus: 'canceled',
          occurredAt: 3,
        }),
      ).resolves.toBe(false)
      await expect(
        sqlite.reopen({
          taskId,
          roundId,
          expectedStatus: 'answered',
          occurredAt: 3,
        }),
      ).resolves.toBe(true)
      expect((await readClarifyRoundFixtures(db, { id: roundId }))[0]).toMatchObject({
        status: 'awaiting_human',
        answers: null,
        answeredAt: null,
      })

      const postgresql = postgresqlFixture([
        [['round-open']],
        [['round-pg', 'answered']],
        [], // BEGIN
        [], // round lock
        [['round-pg']],
        [], // answer rows cleared after the CAS
        [], // COMMIT
      ])
      const repair = createClarifyRepairParticipant(postgresql.db)
      await expect(
        repair.hasOpenForNodeRun({ taskId: 'task-pg', nodeRunId: 'run-pg' }),
      ).resolves.toBe(true)
      await expect(
        repair.latestClosedForNodeRun({ taskId: 'task-pg', nodeRunId: 'run-pg' }),
      ).resolves.toEqual({ roundId: 'round-pg', status: 'answered' })
      await expect(
        repair.reopen({
          taskId: 'task-pg',
          roundId: 'round-pg',
          expectedStatus: 'answered',
          occurredAt: 4,
        }),
      ).resolves.toBe(true)
      // Epoch 2 keeps the round lock, CAS and answer-row reset in one transaction.
      // AF-D1 fences each mutation after the lock and records the first write only once.
      expect(postgresql.executions.map((entry) => entry.sql)).toEqual([
        expect.stringContaining('select'),
        expect.stringContaining('select'),
        'BEGIN',
        expect.stringMatching(/^select .*"clarify_rounds".*for update$/),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('SELECT first_live_write_at'),
        expect.stringContaining('UPDATE "agent_workflow_meta"."first_write"'),
        expect.stringContaining('update "agent_workflow"."clarify_rounds"'),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('delete from "agent_workflow"."clarify_answers"'),
        'COMMIT',
      ])
      const reopened = postgresql.executions.find((entry) =>
        entry.sql.startsWith('update "agent_workflow"."clarify_rounds"'),
      )
      expect(reopened?.sql).toContain('returning')
      for (const value of ['round-pg', 'task-pg', 'self', 'answered', 'awaiting_human']) {
        expect(reopened?.parameters).toContain(value)
      }

      // The same runtime keeps fencing later mutations, but its committed marker
      // is cached. A missed CAS also leaves the answer rows untouched.
      const afterCommit = postgresql.executions.length
      await expect(
        repair.reopen({
          taskId: 'task-pg',
          roundId: 'round-pg',
          expectedStatus: 'answered',
          occurredAt: 5,
        }),
      ).resolves.toBe(false)
      expect(postgresql.executions.slice(afterCommit).map(({ sql }) => sql)).toEqual([
        'BEGIN',
        expect.stringMatching(/^select .*"clarify_rounds".*for update$/),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('update "agent_workflow"."clarify_rounds"'),
        'COMMIT',
      ])

      const postgresqlMiss = postgresqlFixture([[], [], [], []])
      await expect(
        createClarifyRepairParticipant(postgresqlMiss.db).reopen({
          taskId: 'task-pg',
          roundId: 'round-pg',
          expectedStatus: 'canceled',
          occurredAt: 4,
        }),
      ).resolves.toBe(false)
      expect(postgresqlMiss.executions.map(({ sql }) => sql)).toEqual([
        'BEGIN',
        expect.stringMatching(/^select .*"clarify_rounds".*for update$/),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('SELECT first_live_write_at'),
        expect.stringContaining('UPDATE "agent_workflow_meta"."first_write"'),
        expect.stringContaining('update "agent_workflow"."clarify_rounds"'),
        'COMMIT',
      ])
    })

    test('owns review repair inspection, approval outputs, and document unapproval', async () => {
      const taskId = await seedTask(db, { members: [{ memberType: 'agent' }] })
      const nodeRunId = ulid()
      const docVersionId = ulid()
      const { docVersions } = tablesOf(db)
      await nodeRunFixture(db, {
        id: nodeRunId,
        taskId,
        nodeId: 'review',
        status: 'awaiting_review',
      })
      await insertOne(db, docVersions, {
        id: docVersionId,
        taskId,
        reviewNodeId: 'review',
        reviewNodeRunId: nodeRunId,
        sourceNodeId: 'writer',
        sourcePortName: 'document',
        versionIndex: 3,
        reviewIteration: 2,
        ...contentRowColumns(
          legacyContentRef(
            'review-body-path',
            'local-file',
            `runs/${taskId}/review/review/document/v3.md`,
          ),
        ),
        sourceFilePath: 'docs/result.md',
        decision: 'approved',
      })

      const sqlite = createReviewRepairParticipant(db, taskExecutionParticipants)
      const identity = { taskId, docVersionId, nodeRunId }
      await expect(sqlite.inspect(identity)).resolves.toEqual({
        decision: 'approved',
        versionIndex: 3,
        reviewIteration: 2,
        sourceFilePath: 'docs/result.md',
        hasApprovedDocOutput: false,
        hasApprovalMetaOutput: false,
      })
      await expect(sqlite.completeApproved({ ...identity, occurredAt: 9 })).resolves.toBe(true)
      await expect(sqlite.inspect(identity)).resolves.toMatchObject({
        hasApprovedDocOutput: true,
        hasApprovalMetaOutput: true,
      })
      const outputs = await readNodeRunOutputFixtures(db, { nodeRunId }).then((rows) =>
        rows.map((row) => ({ portName: row.portName, content: row.content })),
      )
      expect(
        Object.fromEntries(outputs.map(({ portName, content }) => [portName, content])),
      ).toEqual({
        approved_doc: 'docs/result.md',
        approval_meta: JSON.stringify({
          decision: 'approved',
          decidedAt: 9,
          decidedBy: 'rfc057-repair',
          reviewIteration: 2,
          versionIndex: 3,
        }),
      })
      await expect(sqlite.unapprove(identity)).resolves.toBe(true)
      await expect(sqlite.unapprove(identity)).resolves.toBe(false)
      expect(
        await first(
          db
            .select({ decision: docVersions.decision })
            .from(docVersions)
            .where(eq(docVersions.id, docVersionId)),
        ),
      ).toEqual({ decision: 'pending' })

      const postgresql = postgresqlFixture([
        [['approved', 3, 2, 'docs/result.md']],
        [['approved_doc'], ['approval_meta']],
      ])
      await expect(
        createReviewRepairParticipant(postgresql.db, taskExecutionParticipants).inspect({
          taskId: 'task-pg',
          docVersionId: 'doc-pg',
          nodeRunId: 'review-run-pg',
        }),
      ).resolves.toEqual({
        decision: 'approved',
        versionIndex: 3,
        reviewIteration: 2,
        sourceFilePath: 'docs/result.md',
        hasApprovedDocOutput: true,
        hasApprovalMetaOutput: true,
      })
      expect(postgresql.executions).toHaveLength(2)

      const postgresqlComplete = postgresqlFixture([
        [], // BEGIN
        [['approved', 3, 2, 'docs/result.md']],
        [], // existing ports
        [['task-pg']], // approved_doc owner
        [], // previous approved_doc reference
        [], // approved_doc write
        [['task-pg']], // approval_meta owner
        [], // previous approval_meta reference
        [], // approval_meta write
        [], // COMMIT
      ])
      await expect(
        createReviewRepairParticipant(
          postgresqlComplete.db,
          taskExecutionParticipants,
        ).completeApproved({
          taskId: 'task-pg',
          docVersionId: 'doc-pg',
          nodeRunId: 'review-run-pg',
          occurredAt: 9,
        }),
      ).resolves.toBe(true)
      expect(postgresqlComplete.executions.map(({ sql }) => sql)).toEqual([
        'BEGIN',
        expect.stringContaining('from "agent_workflow"."doc_versions"'),
        expect.stringContaining('from "agent_workflow"."node_run_outputs"'),
        expect.stringContaining('from "agent_workflow"."node_runs"'),
        expect.stringContaining('from "agent_workflow"."node_run_outputs"'),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('SELECT first_live_write_at'),
        expect.stringContaining('UPDATE "agent_workflow_meta"."first_write"'),
        expect.stringContaining('insert into "agent_workflow"."node_run_outputs"'),
        expect.stringContaining('from "agent_workflow"."node_runs"'),
        expect.stringContaining('from "agent_workflow"."node_run_outputs"'),
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('insert into "agent_workflow"."node_run_outputs"'),
        'COMMIT',
      ])
      const outputWrites = postgresqlComplete.executions.filter(({ sql }) =>
        sql.startsWith('insert into "agent_workflow"."node_run_outputs"'),
      )
      expect(outputWrites).toHaveLength(2)
      expect(
        outputWrites.map(({ parameters }) => {
          const bytes = parameters?.find(
            (value): value is Uint8Array => value instanceof Uint8Array,
          )
          expect(bytes).toBeInstanceOf(Uint8Array)
          return new TextDecoder().decode(bytes)
        }),
      ).toEqual([
        'docs/result.md',
        JSON.stringify({
          decision: 'approved',
          decidedAt: 9,
          decidedBy: 'rfc057-repair',
          reviewIteration: 2,
          versionIndex: 3,
        }),
      ])

      const postgresqlUnapprove = postgresqlFixture([[], [['doc-pg']], []])
      await expect(
        createReviewRepairParticipant(postgresqlUnapprove.db, taskExecutionParticipants).unapprove({
          taskId: 'task-pg',
          docVersionId: 'doc-pg',
          nodeRunId: 'review-run-pg',
        }),
      ).resolves.toBe(true)
      expect(postgresqlUnapprove.executions.map(({ sql }) => sql)).toEqual([
        'BEGIN',
        expect.stringMatching(/^SELECT generation_id .*"generations".*for share$/i),
        expect.stringContaining('SELECT first_live_write_at'),
        expect.stringContaining('UPDATE "agent_workflow_meta"."first_write"'),
        expect.stringContaining('update "agent_workflow"."doc_versions"'),
        'COMMIT',
      ])
    })
  })

  // RFC-359 W7：这一对适配器已合一。旧断言（PG 那份自带 withSerializableTaskExecution /
  // createNodeRunMintParticipantInTx / nodeRunLifecycle.inTransaction 的原生重写）随
  // `postgresqlCollaborationRuntimeMechanics.ts` 一并退役——2026-09-07 的双引擎对拍
  // （`rfc359-w7-collaboration-mechanics-conformance.test.ts`）照出那份重写的一处真实分叉：
  // `dismissOpenClarifyParksForAutonomous` 跑在裸 `db.transaction` 上、不可重入，外层事务
  // 回滚带不走它的写（实测：合一实现回滚后仍 awaiting_human，那份重写回滚后已 canceled）。
  test('运行期机制只有一个工厂，契约仍不含任何 provider 类型', () => {
    const reservedTransactionFactory: TaskExecutionClarifyParticipantFactory =
      composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants)
    // RFC-481: the contract is Task Execution's required port now; collaboration's factory implements it.
    const contract = SRC(
      'modules/task-execution/application/ports/collaborationRuntimeMechanics.ts',
    )
    const factory = SRC('modules/collaboration/infrastructure/collaborationRuntimeMechanics.ts')
    // RFC-359 W9：已提交事件投影也合一了。正典搬到中立的 WS 投影文件里，
    // `postgresqlCollaborationCommittedEventProjection.ts` 随之退役（对拍见
    // `rfc359-w9-collaboration-committed-event-projection-conformance.test.ts`）。
    const projection = SRC(
      'modules/collaboration/infrastructure/collaborationCommittedEventWsProjector.ts',
    )

    expect(contract).not.toContain('DbClient')
    expect(contract).not.toContain('PostgresqlDatabaseClient')
    expect(factory).not.toContain('@/modules/resource-catalog/')
    expect(factory).toContain('createCollaborationRuntimeMechanics')
    expect(factory).toContain('PersistenceDb')
    expect(factory).not.toMatch(/\bPostgresqlDatabaseClient\b|\bDbClient\b|\$provider/)
    expect(() =>
      SRC('modules/collaboration/infrastructure/postgresqlCollaborationRuntimeMechanics.ts'),
    ).toThrow()
    expect(projection).not.toContain('DbClient')
    expect(projection).not.toContain('PostgresqlDatabaseClient')
    expect(projection).toContain('createCollaborationCommittedEventProjection')
    // 判「声明」而不是「出现」：合一的头注释要留下退役前那个名字，才说得清这份文件的来历。
    expect(projection).not.toContain(
      'export function createSqliteCollaborationCommittedEventProjection',
    )
    expect(() =>
      SRC(
        'modules/collaboration/infrastructure/postgresqlCollaborationCommittedEventProjection.ts',
      ),
    ).toThrow()
    expect(typeof reservedTransactionFactory.inTransaction).toBe('function')
  })

  describeEachProvider('native reserved transaction', (harness) => {
    let db: PersistenceDb

    beforeEach(() => {
      db = harness.db
    })

    test('reserved transaction participant projects per-asker stops and CAS-cancels open self clarifies', async () => {
      const taskId = await seedTask(db, { members: [{ memberType: 'agent' }] })
      await insertClarifyRoundRaw(db, {
        id: 'round-open-a',
        taskId,
        kind: 'self',
        askingNodeId: '__wg_member__',
        askingNodeRunId: 'asking-run-a',
        askingShardKey: 'asg:a',
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: 'park-run-a',
        questions: '[]',
        status: 'awaiting_human',
      })
      await insertClarifyRoundRaw(db, {
        id: 'round-open-b',
        taskId,
        kind: 'self',
        askingNodeId: '__wg_member__',
        askingNodeRunId: 'asking-run-b',
        askingShardKey: 'batch:a,b',
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: 'park-run-b',
        questions: '[]',
        status: 'awaiting_human',
      })
      await insertClarifyRoundRaw(db, {
        id: 'round-answered',
        taskId,
        kind: 'self',
        askingNodeId: '__wg_member__',
        askingNodeRunId: 'asking-run-old',
        askingShardKey: 'asg:old',
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: 'park-run-old',
        questions: '[]',
        answers: '[]',
        status: 'answered',
      })
      const { taskNodeClarifyDirectives } = tablesOf(db)
      await db.insert(taskNodeClarifyDirectives).values([
        {
          taskId,
          nodeId: '__wg_member__',
          shardKey: 'asg:a',
          directive: 'stop',
          updatedAt: 1,
        },
        {
          taskId,
          nodeId: '__wg_member__',
          shardKey: 'asg:b',
          directive: 'continue',
          updatedAt: 2,
        },
        {
          taskId,
          nodeId: '__wg_leader__',
          shardKey: '',
          directive: 'stop',
          updatedAt: 3,
        },
      ])

      const { projection, dismissal } = await harness.session.transaction(async (transaction) => {
        const participant =
          composeWorkgroupTaskRoomClarifyParticipantFactory(
            taskExecutionParticipants,
          ).inTransaction(transaction)
        return {
          projection: await participant.loadProjection(taskId),
          dismissal: await participant.dismissOpenSelfClarifies({ taskId, occurredAt: 4 }),
        }
      })

      // Neither read names an order.
      expect({
        ...projection,
        askingNodeRunIds: [...projection.askingNodeRunIds].sort(),
      }).toEqual({
        askingNodeRunIds: ['asking-run-a', 'asking-run-b'],
        stopDirectives: [
          {
            nodeId: '__wg_member__',
            shardKey: 'asg:a',
            directive: 'stop',
          },
        ],
      })
      expect({
        ...dismissal,
        parks: [...dismissal.parks].sort((a, b) => a.nodeRunId.localeCompare(b.nodeRunId)),
      }).toEqual({
        dismissedSessions: 2,
        parks: [
          {
            nodeRunId: 'park-run-a',
            nodeId: '__wg_clarify__',
            assignmentShardKey: 'asg:a',
          },
          {
            nodeRunId: 'park-run-b',
            nodeId: '__wg_clarify__',
            assignmentShardKey: 'batch:a,b',
          },
        ],
      })
      const states = await readClarifyRoundFixtures(db).then((rows) =>
        rows.map((row) => ({ id: row.id, status: row.status })),
      )
      expect(Object.fromEntries(states.map((round) => [round.id, round.status]))).toEqual({
        'round-answered': 'answered',
        'round-open-a': 'canceled',
        'round-open-b': 'canceled',
      })
    })
  })

  // RFC-359 W7：原来这里用一个「记录 SQL 文本」的假客户端跑 PG 侧的 live-suppression 查询。
  // 那份重写已退役，同一判据现在由真库对拍覆盖（`rfc359-w7-collaboration-mechanics-conformance`
  // 的 isTaskClarifySuppressed 系列在两个引擎上各跑一遍）。
})
