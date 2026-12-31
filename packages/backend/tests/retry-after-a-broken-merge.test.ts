// The agent of a node has ended, and the merge of its change into the task's folder breaks off, because git finds the folder
// locked, say. What was done there is not known then, so only a person may have it repeated. The task fails. Resuming it does
// not try that merge again: the node has failed, and stays so until a person retries it.
//
// Found on 2026-12-30 with the gate of RFC-751, and older than that: what a person allowed was good for the drive of that one
// command only. A retry after a resume had nothing left of it, nor had the drive after an answer, when the agent asked before
// it handed over its change; and in a task that a node has called it never counted. The agent ran again, its merge was refused,
// and so it went with every further retry: the task could not be finished any more. RFC-328 names this among what must not
// happen (design §12, “永久拒绝新manual command”).
import { describe, expect, test } from 'bun:test'
import { and, desc, eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { requestHash } from '@/modules/task-execution/domain/executionEffect'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { createVerifiedOutcomeUnknownClosure } from '@/modules/task-execution/domain/ownership'
import { DrizzleTaskExecutionEffectPersistence } from '@/modules/task-execution/infrastructure/taskExecutionEffectPersistence'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { submitContinuation } from './helpers/continuationAdmission'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture } from './helpers/model'
import { ACTED, ASK, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import { rejectionOf } from './helpers/rejectionOf'
import { createTaskExecutionTestModule } from './helpers/taskExecutionModule'
import {
  adds,
  CALLS_ANOTHER,
  tellsTheCaller,
  theOtherWorkflow,
  wrapperScenes,
  type Scene,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }

describeEachProvider('a merge that broke off', (provider) => {
  describe('in a task', () => {
    // As the service drives a task: only then does it ask who has allowed what.
    const scene = wrapperScenes(provider, { leased: true })
    /** The merge of the coder, whose turn is the `turn`th, breaks off; afterwards the folder is free again. */
    const breaksOff = async (f: Scene, turn: number) => {
      const release = await f.duringTurn(turn, () => f.jam(f.worktree))
      release()
    }

    test.each([1, 2])(
      'the node is retried after the task has been resumed %d times: its change is there then',
      async (times) => {
        const f = await scene(
          { agents: { first: { req: 'in' }, coder: { doc: 'first' } } },
          { first: [say('doc')], coder: [{ ...adds('a'), waitFile: ACTED }, adds('a b')] },
          { unstarted: true },
        )
        await breaksOff(f, 2)
        const failed = { task: 'failed', turns: 'first coder', files: '' }
        await f.shows(failed)
        for (let resumed = 0; resumed < times; resumed += 1) {
          await f.goOn()
          await f.shows(failed)
        }
        await f.retry('coder', 'alone')
        await f.shows({ turns: 'first coder coder', files: 'a b' })
      },
      TURNS_LIMIT,
    )

    test(
      'an answer to somebody else in between is taken, and the retry comes through as well',
      async () => {
        const f = await scene(
          {
            agents: { first: { req: 'in' }, coder: { doc: 'first' }, asker: { req: 'in' } },
            asks: ['asker'],
          },
          {
            first: [say('doc')],
            coder: [{ ...adds('a'), waitFile: ACTED }, adds('a b')],
            asker: [CRASH, ASK, DONE],
          },
          { unstarted: true },
        )
        await breaksOff(f, 3)
        await f.shows({ task: 'failed', files: '' })
        // The asker is started again, and asks now. For the coder nothing is tried.
        await f.goOn()
        await f.shows({ task: 'awaiting_human', files: '' })
        await f.answer('continue')
        await f.goOn()
        await f.shows({ task: 'failed', files: '' })
        await f.retry('coder', 'alone')
        await f.shows({ files: 'a b' })
      },
      TURNS_LIMIT,
    )

    test(
      'the agent asks before it hands over its change again: once it is answered, the change is there',
      async () => {
        const f = await scene(
          { agents: { first: { req: 'in' }, coder: { doc: 'first' } }, asks: ['coder'] },
          { first: [say('doc')], coder: [{ ...adds('a'), waitFile: ACTED }, ASK, adds('a b')] },
          { unstarted: true },
        )
        await breaksOff(f, 2)
        await f.retry('coder', 'alone')
        await f.shows({ task: 'awaiting_human', files: '' })
        await f.answer('continue')
        await f.goOn()
        await f.shows({ task: 'done', turns: 'first coder coder coder', files: 'a b' })
      },
      TURNS_LIMIT,
    )

    test(
      'it was in a task that a node has called: that node is retried, and the change is there',
      async () => {
        const uninstall = tellsTheCaller(provider)
        try {
          const f = await scene(
            { agents: { coder: { req: 'in' } }, git: { box: ['coder'] }, more: CALLS_ANOTHER },
            { coder: [adds('a')], worker: [{ ...adds('w'), waitFile: ACTED }, adds('w x')] },
            { unstarted: true, columns: theOtherWorkflow(provider.db) },
          )
          const release = await f.duringTurn(2, async () =>
            f.jam((await f.newest('call')).isoWorktreePath!),
          )
          release()
          await f.shows({ task: 'failed', files: 'a' })
          await f.retry('call', 'alone')
          await f.shows({ task: 'done', turns: 'coder worker worker', files: 'a w x' })
        } finally {
          uninstall()
        }
      },
      TURNS_LIMIT,
    )
  })

  describe('what a person allowed', () => {
    const module = createTaskExecutionTestModule('daemon-broken-merge')
    const ROOT = { stableNodeKey: 'task-root', workflowRevision: null }
    /** A task that has failed; `calledBy`: its node `call` has started it. */
    const drawn = async (calledBy?: string) => {
      const id = `task_${ulid()}`
      const slots = [
        { ...ROOT, frozenOccurrenceKey: calledBy ?? id },
        { stableNodeKey: 'call', frozenOccurrenceKey: 'root', workflowRevision: null },
      ]
      const slotPathJson = encodeLineageSlotPath(calledBy === undefined ? slots.slice(0, 1) : slots)
      const executionLineageId = calledBy ?? id
      await taskFixture(provider.db, {
        id,
        name: id,
        workflowId: 'workflow',
        workflowSnapshot: '{"nodes":[],"edges":[]}',
        repoPath: '/tmp/r',
        worktreePath: '/tmp/r',
        baseBranch: 'main',
        branch: id,
        inputs: '{}',
        startedAt: 1,
        status: 'failed',
        ...(calledBy === undefined
          ? {}
          : { parentTaskId: calledBy, executionLineageId, lineageSlotPathJson: slotPathJson }),
      })
      return { id, executionLineageId, slotPathJson }
    }
    type Drawn = Awaited<ReturnType<typeof drawn>>

    const merge = (task: Drawn) => ({
      executionLineageId: task.executionLineageId,
      operationFamilyKey: `merge ${task.id}`,
      requestHash: requestHash(task.id),
      slotPathJson: task.slotPathJson,
      slotPathDigest: requestHash(task.slotPathJson),
    })
    /** A merge of the task has broken off: nobody knows what was done. */
    const brokeOff = async (task: Drawn) => {
      const { taskExecutionLineageOperationRecords } = tablesOf(provider.db)
      const record = {
        ...merge(task),
        lastOutcome: 'outcome-unknown' as const,
        rootAnchorTaskId: task.executionLineageId,
        recordRevision: 1,
        createdAt: 1,
        updatedAt: 1,
      }
      await insertOne(provider.db, taskExecutionLineageOperationRecords, {
        ...record,
        id: ulid(),
        recordKind: 'generation-watermark',
        highestSettledGeneration: 0,
      })
      await insertOne(provider.db, taskExecutionLineageOperationRecords, {
        ...record,
        id: ulid(),
        recordKind: 'replay-decision',
        operationGeneration: 0,
        decisionState: 'requires-actor',
      })
    }
    /** What is decided about the last time that it broke off. */
    const decided = async (task: Drawn) => {
      const { taskExecutionLineageOperationRecords: records } = tablesOf(provider.db)
      const [decision] = await provider.db
        .select({ state: records.decisionState })
        .from(records)
        .where(
          and(
            eq(records.recordKind, 'replay-decision'),
            eq(records.operationFamilyKey, merge(task).operationFamilyKey),
          ),
        )
        .orderBy(desc(records.operationGeneration))
        .limit(1)
      return decision!.state
    }

    /** Somebody has the task go on: a person who resumes it, or one who answers a question, which allows nothing. */
    const goesOn = async (task: Drawn, how: 'resumed' | 'answered') => {
      const { intentId } = await submitContinuation(provider.db, {
        taskId: task.id,
        intentId: ulid(),
        kind: how === 'resumed' ? 'resume' : 'gate-continuation',
        source: how === 'resumed' ? 'rest' : 'internal',
        actorUserId: 'actor-1',
        payload: { v: 1 },
        now: Date.now(),
        advanceOperationGeneration: how === 'resumed',
      })
      const { taskExecutionIntents } = tablesOf(provider.db)
      return {
        /** The drive ends without having come to the merge. */
        ends: () =>
          provider.db
            .update(taskExecutionIntents)
            .set({ state: 'completed', completedAt: Date.now() })
            .where(eq(taskExecutionIntents.id, intentId)),
        /** The drive comes to the merge, and repeats it. What comes back has that one break off as well, and the drive end. */
        repeatsTheMerge: async () => {
          const { token, permit } = await module.claim({ db: provider.db, intentId })
          module.claimGate.leave(permit)
          const effects = new DrizzleTaskExecutionEffectPersistence(provider.db)
          const { effectId } = await effects.prepareAndAcquire({
            ...merge(task),
            token,
            intentId,
            operationKey: 'merge again',
            operationGeneration: 1,
            kind: 'isolation-merge',
            candidateId: 'merge',
            recoveryClass: 'test',
            classifierVersion: 'test-v1',
            transportPolicyVersion: 'test-v1',
            retryAuthority: 'none',
            resourceKeys: [`folder:${task.id}`],
          })
          return async () => {
            const owner = (await module.ownershipFor(provider.db).read(task.id))!
            await effects.closeOutcomeUnknownAndRelease({
              token,
              intentId,
              proof: createVerifiedOutcomeUnknownClosure({
                taskId: task.id,
                ownerRevision: owner.revision,
                epoch: owner.epoch,
                quiescenceDigest: 'nothing is at work',
                unresolvedEffectIds: [effectId],
                verifiedAt: Date.now(),
              }),
            })
          }
        },
      }
    }

    test('nobody repeats the merge before', async () => {
      const task = await drawn()
      const drive = await goesOn(task, 'answered')
      await brokeOff(task)
      expect(await rejectionOf(drive.repeatsTheMerge())).toMatchObject({
        code: 'task-execution-outcome-unknown',
      })
      expect(await decided(task)).toBe('requires-actor')
    })

    test('holds until the merge is repeated, whoever has the task go on by then', async () => {
      const task = await drawn()
      await brokeOff(task)
      await (await goesOn(task, 'resumed')).ends()
      expect(await decided(task)).toBe('actor-replay-authorized')
      await (await goesOn(task, 'answered')).repeatsTheMerge()
      expect(await decided(task)).toBe('consumed')
    })

    test('is used up then: a merge that breaks off once more needs a person once more', async () => {
      const task = await drawn()
      await brokeOff(task)
      const breaksOffAgain = await (await goesOn(task, 'resumed')).repeatsTheMerge()
      expect(await decided(task)).toBe('consumed')
      await breaksOffAgain()
      expect(await decided(task)).toBe('requires-actor')
    })

    test('for a task holds for those that it has called as well', async () => {
      const caller = await drawn()
      const called = await drawn(caller.id)
      await brokeOff(called)
      await goesOn(caller, 'resumed')
      await (await goesOn(called, 'answered')).repeatsTheMerge()
      expect(await decided(called)).toBe('consumed')
    })

    test('for a task that has been called does not hold for the one that has called it', async () => {
      const caller = await drawn()
      const called = await drawn(caller.id)
      await brokeOff(caller)
      await brokeOff(called)
      await goesOn(called, 'resumed')
      expect(await decided(called)).toBe('actor-replay-authorized')
      expect(await decided(caller)).toBe('requires-actor')
    })
  })
})
