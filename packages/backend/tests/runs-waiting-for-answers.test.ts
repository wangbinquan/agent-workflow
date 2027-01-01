// Which runs of a task have asked and have not been told the answer yet. Their agent has not finished, so what they have
// changed must stay in their folders (RFC-130 D19). The recovery before each drive asks for them, because a run that has
// asked looks to it like one whose merge was cut short (`engine/kernel/mergeRecovery.ts`).
//
// A run that is left out here is merged. A run that is in here by mistake would hold its task for good, once nobody is going
// to tell it anything: when all its questions have gone to other nodes, or when its round was called off.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { describeEachProvider } from './helpers/eachProvider'
import { patchClarifyRoundFixture, readClarifyRoundFixtures } from './helpers/model'
import {
  ASKER,
  DESIGNER,
  freshTaskId,
  insertEntry,
  mkQ,
  OTHER,
  seedRound,
  seedRun,
  seedTask,
} from './helpers/questionDispatchFixture'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'

describeEachProvider('the runs that have not been told', (harness) => {
  const waiting = async (taskId: string) => [
    ...(await createTaskDagCollaborationOperations(
      harness.db,
      taskExecutionParticipants,
    ).loadRunsWaitingForAnswers(taskId)),
  ]
  /** A round with one question for each entry, which is as `entries` say; what comes back is the run that has asked. */
  const round = async (
    taskId: string,
    kind: 'self' | 'cross',
    entries: readonly Readonly<Record<string, unknown>>[],
    status: 'awaiting_human' | 'answered' | 'canceled' | 'abandoned' = 'answered',
  ) => {
    const questions = entries.map((_, index) => mkQ(`q${index}`))
    const { roundId, origin } = await seedRound(harness.db, taskId, kind, questions, {
      status: status === 'awaiting_human' ? status : 'answered',
    })
    if (status === 'canceled' || status === 'abandoned')
      await patchClarifyRoundFixture(harness.db, { id: roundId }, { status })
    const asks = kind === 'cross' ? ASKER : DESIGNER
    const { taskQuestions } = tablesOf(harness.db)
    for (const [index, entry] of entries.entries()) {
      const roleKind = (entry.roleKind ?? (kind === 'cross' ? 'questioner' : 'self')) as 'self'
      const id = await insertEntry(harness.db, taskId, {
        originNodeRunId: origin,
        questionId: `q${index}`,
        roleKind,
        sourceKind: kind,
        defaultTargetNodeId: roleKind === ('designer' as string) ? DESIGNER : asks,
      })
      if (Object.keys(entry).length > 0)
        await harness.db.update(taskQuestions).set(entry).where(eq(taskQuestions.id, id))
    }
    return (await readClarifyRoundFixtures(harness.db, { id: roundId }))[0]!.askingNodeRunId!
  }

  const SENT = { dispatchedAt: 1, dispatchedBy: 'u1' }
  const GIVEN_AWAY = { overrideTargetNodeId: OTHER }
  test.each<[string, boolean, Parameters<typeof round>[1], Parameters<typeof round>[2]]>([
    ['the answer is written and not sent', true, 'self', [{}]],
    ['it is sent, and another node has to run first', true, 'self', [SENT]],
    ['one of two answers is still to be sent', true, 'self', [{ confirmation: 'confirmed' }, {}]],
    ['one of two questions has gone to another node', true, 'self', [GIVEN_AWAY, {}]],
    ['it has come back from there', true, 'self', [{ overrideTargetNodeId: DESIGNER }]],
    ['both have gone to other nodes', false, 'self', [GIVEN_AWAY, { ...GIVEN_AWAY, ...SENT }]],
    ['somebody has closed it', false, 'self', [{ confirmation: 'confirmed' }]],
    [
      'the asking side waits, however far the other one is',
      true,
      'cross',
      [{}, { roleKind: 'designer' }],
    ],
    ['only the other node is to hear it', false, 'cross', [{ roleKind: 'designer' }]],
  ])('answered, and %s: %j', async (_, isWaiting, kind, entries) => {
    const taskId = freshTaskId()
    await seedTask(harness.db, taskId)
    const asker = await round(taskId, kind, entries)
    expect(await waiting(taskId)).toEqual(isWaiting ? [asker] : [])
  })

  test('answered, sent and heard by the next run: no', async () => {
    const taskId = freshTaskId()
    await seedTask(harness.db, taskId)
    const triggerRunId = await seedRun(harness.db, taskId, DESIGNER, { status: 'pending' })
    await round(taskId, 'self', [{ ...SENT, triggerRunId }])
    expect(await waiting(taskId)).toEqual([])
  })

  test('nobody has answered: yes, even when the questions are to go to others; not once the round is called off', async () => {
    const [taskId, another] = [freshTaskId(), freshTaskId()]
    await seedTask(harness.db, taskId)
    await seedTask(harness.db, another)
    const open = [
      await round(taskId, 'self', [{ sealedAt: null }], 'awaiting_human'),
      await round(taskId, 'cross', [{ ...GIVEN_AWAY, sealedAt: null }], 'awaiting_human'),
    ]
    await round(taskId, 'self', [{}], 'canceled')
    await round(taskId, 'cross', [{}], 'abandoned')
    const elsewhere = await round(another, 'self', [{}])
    expect((await waiting(taskId)).sort()).toEqual(open.sort())
    expect(await waiting(another)).toEqual([elsewhere])
  })
})
