// RFC-370 A3 / RFC-734: before a terminal task is brought back its folder is asked for, and the answer can take a while (a hosted
// deployment asks a remote volume). Whatever happens to the task meanwhile wins: the resume's compare-and-set admits only the row
// the answer was about.
//
// These cases used to drive the live status writer, which held a second copy of this gate that no production caller reached. The
// gate and its race are the resume's alone now; the writers refuse to bring a task back at all (last section). Which answer the
// resume gives for a missing folder, a failing question or an earlier reclamation is in `rfc370-task-resume-presence.test.ts`.
import {
  type TaskFixtureSpec,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { describeEachProvider } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import { admitTaskResume } from './helpers/resumeAdmission'

const TASK_ID = 'selected-terminal-revival'
async function seed(db: PersistenceDb) {
  await workflowFixture(db, { id: 'revival-workflow', name: 'Revival', definition: '{}' })
  await taskFixture(db, {
    id: TASK_ID,
    name: 'Selected terminal revival',
    workflowId: 'revival-workflow',
    workflowSnapshot: '{}',
    repoPath: '',
    worktreePath: 'workspace:selected',
    spaceKind: 'scratch',
    baseBranch: 'main',
    branch: 'agent-workflow/revival',
    status: 'failed',
    errorSummary: 'boom',
    errorMessage: 'node exploded',
    failedNodeId: 'n1',
    inputs: '{}',
    startedAt: 100,
    finishedAt: 200,
    lifecycleEventRevision: 7,
    executionLineageId: TASK_ID,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: TASK_ID, workflowRevision: null },
    ]),
  })
}
async function stored(db: PersistenceDb) {
  const { committedEvents, taskExecutionIntents } = tablesOf(db)
  return {
    task: (await readTaskFixtures(db, { id: TASK_ID }))[0]!,
    events: await db.select().from(committedEvents),
    intents: await db.select().from(taskExecutionIntents),
  }
}

/** A resume held at its folder question until `answer` is called; `outcome` is null when it was admitted. */
function heldResume(db: PersistenceDb) {
  const asked = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const outcome = admitTaskResume(db, TASK_ID, {
    workspacePresence: {
      async exists(reference) {
        expect<unknown>(reference).toBe('workspace:selected')
        asked.resolve()
        await answered.promise
        return true
      },
    },
  }).then(
    () => null,
    (error: unknown) => error,
  )
  return { asked: asked.promise, answer: answered.resolve, outcome }
}

describeEachProvider(
  'RFC-370 a resume admits only the row its folder answer was about',
  (harness) => {
    const changes: readonly (readonly [string, Partial<TaskFixtureSpec>])[] = [
      ['another status', { status: 'interrupted' }],
      ['another lifecycle revision', { lifecycleEventRevision: 8 }],
      ['a reclamation that started', { workspacePruningAt: 250 }],
      ['a reclamation that finished', { workspacePrunedAt: 250 }],
      ['a closed source', { sourceTerminationFence: 'closed' }],
      ['a merged source', { sourceTerminationFence: 'merged' }],
    ]
    for (const [change, patch] of changes) {
      test(`${change} meanwhile: the late answer brings nothing back`, async () => {
        await seed(harness.db)
        const before = await stored(harness.db)
        const resume = heldResume(harness.db)
        try {
          await resume.asked
          await patchTaskFixture(harness.db, { id: TASK_ID }, patch)
        } finally {
          resume.answer()
        }
        expect(await resume.outcome).toMatchObject({ code: 'task-not-resumable' })
        expect<unknown>(await stored(harness.db)).toEqual({
          ...before,
          task: { ...before.task, ...patch },
        })
      })
    }

    test('nothing changed meanwhile: the same answer admits the task, with its intent and its event', async () => {
      await seed(harness.db)
      const before = await stored(harness.db)
      const resume = heldResume(harness.db)
      try {
        await resume.asked
        expect(await stored(harness.db)).toEqual(before)
      } finally {
        resume.answer()
      }
      expect(await resume.outcome).toBeNull()
      const after = await stored(harness.db)
      expect(after.task).toMatchObject({
        status: 'pending',
        lifecycleEventRevision: 8,
        finishedAt: null,
        errorSummary: null,
        errorMessage: null,
        failedNodeId: null,
        workspacePrunedAt: null,
      })
      expect(after.intents.map((intent) => [intent.kind, intent.state])).toEqual([
        ['resume', 'pending'],
      ])
      expect(after.events.map((event) => JSON.parse(event.payloadJson).payload)).toMatchObject([
        { previousStatus: 'failed', status: 'pending', errorSummary: null },
      ])
    })
  },
)

describeEachProvider('RFC-734 the status writers bring no terminal task back', (harness) => {
  const write = {
    taskId: TASK_ID,
    to: 'pending' as const,
    allowedFrom: ['failed' as const],
    allowTerminal: true,
    now: 300,
    reason: 'selected-terminal-revival',
  }
  for (const writer of ['runtime', 'human-gate'] as const) {
    test(`${writer}: refused, and the task stays as it was`, async () => {
      await seed(harness.db)
      const before = await stored(harness.db)
      const persistence = createTaskExecutionPersistence(harness.db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
        collaborationReads: o2Ports(harness.db).collaborationReads,
        activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(harness.db).recoveryEvents,
      })
      if (writer === 'runtime') expect(await persistence.runtimeLifecycle.trySet(write)).toBe(false)
      else
        expect(
          await persistence.humanGateLifecycle.trySetWhenNoManualQuestionParks(write),
        ).toMatchObject({ kind: 'settled', won: false })
      expect(await stored(harness.db)).toEqual(before)
    })
  }
})
