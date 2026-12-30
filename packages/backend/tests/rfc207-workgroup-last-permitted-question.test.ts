// The last question a workgroup member may ask must stay open until the human answers it.
//
// The defect these cases lock: a host turn asks the permit twice, before and after it creates the clarify round. The
// second look exists for one situation only (the last human member is removed while the round is being created), but it
// also looked at the asker's budget and so counted the round just created. With a budget of N the N-th question was
// created and dismissed in the same turn: the default 3 worked as 2, and 1 as none. The dismissal covers the whole task,
// so the open questions of the other members were closed with it. RFC-207 design.md §1.3 says the opposite: a used-up
// budget only refuses new questions and never closes an open one. It came with RFC-207 G8 (commit e03369c4e). Its first
// record is the first finding in design/RFC-207-workgroup-human-derived-clarify/codex-impl-gate-2026-07-22.md, which also
// recommends the repair made here; reproducing it on 2026-12-25 is what triggered the repair.
//
// The second look no longer backs up the checks before the insert, so two cases change the budget and the stop directive
// while the agent is working: those checks must read both live, not trust what held when the turn started.
//
// The permit function alone was always right, and the cases that drove a real turn asked only once, below the budget.
// The second look had one more gap: it told a turn whose question was answered in that moment from one whose question was
// closed only by whether its own call had closed a round. When the removal had closed the round itself, the turn went on
// waiting for an answer: the card stayed `awaiting_human` with a canceled question. The same happened when a human was
// added back before the second look, because it then found somebody to ask and looked no further. Now the round itself is
// asked after every stored question. The request that removes the human is refused (409) while the task waits for a human
// and its turns still run, so the removal reaches that moment only after an answer has sent the task on: that is why a
// question is answered first in each of those cases. They run inside the application: launch, answer, removal and
// addition are the requests the browser sends, and the turns are held by awaiting steps.
//
// So every case here runs the real path: launch, a runtime child process (the scenario double), the envelope, the
// clarify round, the answer and the continuation.

import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { buildActor } from './helpers/auth/actor'
import { setNodeClarifyDirective } from './helpers/clarifyDirectives'
import { autoDispatchClarifyRound } from './helpers/clarifyUseCases'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import {
  patchTaskFixture,
  readClarifyRoundFixtures,
  readNodeRunFixtures,
  readTaskFixtures,
} from './helpers/model'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { createResumeEngine } from './helpers/resumeEngine'
import {
  answerWith,
  asks,
  CASE_TIMEOUT_MS,
  createGroup,
  GroupView,
  HUMAN_ID,
  launchDriver,
  LEADER,
  meetingPoint,
  MEMBER,
  NOTES,
  outcomeOf,
  PLANS_ONE_CARD,
  REPORTS_BATCH,
  roomGroups,
  runtimeCommand,
  TOLD_TO_DECIDE,
  until,
  untilCardWaits,
  writePlan,
  type GroupScript,
  type Step,
  type StoredGroup,
} from './helpers/roomGroup'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'

/** What a turn that may still ask is told. */
const INVITED_TO_ASK = 'If you need a human decision first'

const decides = (action: 'continue' | 'done'): Step => ({
  output: { wg_decision: JSON.stringify({ action, summary: action }) },
})
const dispatches = (...members: string[]): Step => ({
  output: {
    wg_assignments: JSON.stringify(
      members.map((member) => ({ member, title: `card of ${member}`, brief: 'do it' })),
    ),
    wg_decision: JSON.stringify({ action: 'continue' }),
  },
})
const REPORTS_RESULT: Step = { output: { wg_result: JSON.stringify({ summary: 'did the work' }) } }
const PLANS_TWO_CARDS: Step = {
  output: {
    wg_result: JSON.stringify({ summary: 'planned' }),
    wg_tasks_add: JSON.stringify([
      { title: 'alpha', brief: 'do it' },
      { title: 'beta', brief: 'do it' },
    ]),
  },
}

const actor = buildActor({
  user: { id: HUMAN_ID, username: 'owner', displayName: 'owner', role: 'admin', status: 'active' },
  source: 'daemon',
})

/** The human submits the answer to one question; what runs next is up to the caller. */
async function submitAnswer(
  db: DbClient,
  gateRunId: string,
  questionId: string,
  directive: 'continue' | 'stop' = 'continue',
): Promise<void> {
  await autoDispatchClarifyRound({
    taskExecutionParticipants,
    db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
    originNodeRunId: gateRunId,
    answers: [answerWith(questionId)],
    directive,
    actor: { userId: HUMAN_ID, role: 'owner' },
  })
}

/** A group without the application around it: the case itself launches it and lets it go on after an answer. */
class RunningGroup extends GroupView {
  static async launch(db: DbClient, home: string, script: GroupScript): Promise<RunningGroup> {
    const groupId = await createGroup(db, script)
    const participant = createTestTaskExecutionLaunchParticipant({
      db,
      appHome: home,
      schedulerDriver: launchDriver(db, script),
      runConfig: { binaryOverride: runtimeCommand(home) },
    })
    const task = await launchWorkgroupTaskViaParticipant(participant, db, actor, groupId, {
      name: 'last-question',
      goal: 'produce alpha',
      scratch: true,
    })
    return new RunningGroup(db, home, task.id)
  }

  /** The human answers one open question; the task then runs on until it settles again. */
  async answer(questionId: string, directive: 'continue' | 'stop' = 'continue'): Promise<void> {
    const round = (await this.rounds()).find((entry) => entry.questionIds.includes(questionId))
    if (round === undefined) throw new Error(`${questionId} was never asked`)
    await submitAnswer(this.db, round.gateRunId, questionId, directive)
    await createResumeEngine(this.db, {
      appHome: this.home,
      schedulerDriver: createTaskExecutionTestTopology({ db: this.db, driver: 'real' })
        .schedulerDriver,
      awaitScheduler: true,
      runConfig: { binaryOverride: runtimeCommand(this.home), awaitScheduler: true },
    }).resume(this.taskId)
  }
}

const WENT_WELL = { status: 'done', failureCode: null, toldToDecide: false }
/** A turn whose question was refused, and the turn that follows it. */
const REFUSED_THEN_DECIDES = [
  { status: 'failed', failureCode: 'clarify-forbidden', toldToDecide: false },
  { status: 'done', failureCode: null, toldToDecide: true },
]

/** Released by `whileTheLeaderWorks`; the leader's process waits for it before it asks. */
const LEADER_MAY_GO_ON = 'leader-may-go-on'

/**
 * Makes a change while the leader's first process is running: its prompt is written and its question has not arrived. The
 * process is let go in every case, so that a failure here cannot leave the launch waiting for it.
 */
async function whileTheLeaderWorks(
  db: DbClient,
  home: string,
  change: (db: DbClient, taskId: string) => Promise<void>,
): Promise<void> {
  const stateDir = join(home, 'state')
  try {
    const deadline = Date.now() + 25_000
    while (!existsSync(join(stateDir, 'count-lead'))) {
      if (Date.now() > deadline) throw new Error('the first turn of the leader never started')
      await Bun.sleep(20)
    }
    const [task] = await readTaskFixtures(db)
    await change(db, task!.id)
  } finally {
    writeFileSync(join(stateDir, LEADER_MAY_GO_ON), '')
  }
}

async function patchGroup(
  db: DbClient,
  taskId: string,
  change: (group: StoredGroup) => Partial<StoredGroup>,
): Promise<void> {
  const [task] = await readTaskFixtures(db, { id: taskId })
  const group = JSON.parse(task!.workgroupConfigJson!) as StoredGroup
  await patchTaskFixture(
    db,
    { id: taskId },
    { workgroupConfigJson: JSON.stringify({ ...group, ...change(group) }) },
  )
}

/** The stored effect of setting the group's ask-back limit in the task room. */
const setBudget = (db: DbClient, taskId: string, clarifyBudget: number): Promise<void> =>
  patchGroup(db, taskId, () => ({ clarifyBudget }))

/** The stored effect of removing the human in the task room when no question is open. */
const removeHuman = (db: DbClient, taskId: string): Promise<void> =>
  patchGroup(db, taskId, ({ members }) => ({
    members: members.filter((member) => member.memberType !== 'human'),
  }))

/**
 * The narrowest form of "the last human member is removed while the round is being created": the removal happens in the
 * very statement that stores the round, after the turn's check and before its second look. PostgreSQL keeps DDL between
 * cases, so the caller must drop it again.
 */
async function removeHumanWhenARoundIsCreated(
  harness: ProviderHarness,
): Promise<() => Promise<void>> {
  if (harness.capabilities.provider === 'sqlite') {
    await harness.executeFixtureDdl(
      'CREATE TRIGGER last_human_leaves AFTER INSERT ON clarify_rounds BEGIN ' +
        "UPDATE workgroup_task_state SET runtime_config_json = json_remove(runtime_config_json, '$.members[#-1]') " +
        'WHERE task_id = NEW.task_id; END',
    )
    return () => harness.executeFixtureDdl('DROP TRIGGER last_human_leaves')
  }
  await harness.executeFixtureDdl(
    'CREATE OR REPLACE FUNCTION last_human_leaves() RETURNS trigger AS $$ BEGIN ' +
      "UPDATE workgroup_task_state SET runtime_config_json = (runtime_config_json::jsonb #- '{members,-1}')::text " +
      'WHERE task_id = NEW.task_id; RETURN NEW; END; $$ LANGUAGE plpgsql',
  )
  await harness.executeFixtureDdl(
    'CREATE TRIGGER last_human_leaves AFTER INSERT ON clarify_rounds ' +
      'FOR EACH ROW EXECUTE FUNCTION last_human_leaves()',
  )
  return async () => {
    await harness.executeFixtureDdl('DROP TRIGGER last_human_leaves ON clarify_rounds')
    await harness.executeFixtureDdl('DROP FUNCTION last_human_leaves()')
  }
}

describeEachProvider('RFC-207 — the last permitted workgroup question', (harness) => {
  const { withRoom } = roomGroups(harness)
  const withGroup = async (
    script: GroupScript,
    body: (group: RunningGroup) => Promise<void>,
    duringTheFirstTurn?: (db: DbClient, taskId: string) => Promise<void>,
  ): Promise<void> => {
    const home = mkdtempSync(join(tmpdir(), 'aw-wg-last-question-'))
    try {
      writePlan(home, script)
      const db = harness.db as DbClient
      // Both are awaited to the end: nothing may still run when the home is removed.
      const [launched, changed] = await Promise.allSettled([
        RunningGroup.launch(db, home, script),
        duringTheFirstTurn === undefined
          ? Promise.resolve()
          : whileTheLeaderWorks(db, home, duringTheFirstTurn),
      ])
      if (launched.status === 'rejected') throw launched.reason
      if (changed.status === 'rejected') throw changed.reason
      await body(launched.value)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  test(
    'budget 1: the only question stays open, and its answer reaches the leader',
    async () => {
      await withGroup(
        { clarifyBudget: 1, agents: { lead: [asks('q1'), decides('done')] } },
        async (group) => {
          expect(await group.questions()).toEqual({ q1: 'awaiting_human' })
          expect(await group.taskStatus()).toBe('awaiting_human')

          await group.answer('q1')

          expect(await group.questions()).toEqual({ q1: 'answered' })
          expect(await group.turnsTold(LEADER, 'q1')).toBe(1)
          expect((await group.turns(LEADER)).map((turn) => turn.status)).toEqual(['done', 'done'])
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  for (const clarifyBudget of [3, undefined]) {
    test(
      `budget ${clarifyBudget ?? 'not set (3)'}: three questions are answered, the fourth is refused and the leader is told to decide by itself`,
      async () => {
        await withGroup(
          {
            ...(clarifyBudget === undefined ? {} : { clarifyBudget }),
            agents: { lead: [asks('q1'), asks('q2'), asks('q3'), asks('q4'), decides('done')] },
          },
          async (group) => {
            expect(await group.questions()).toEqual({ q1: 'awaiting_human' })
            await group.answer('q1')
            expect(await group.questions()).toEqual({ q1: 'answered', q2: 'awaiting_human' })
            await group.answer('q2')
            expect(await group.questions()).toEqual({
              q1: 'answered',
              q2: 'answered',
              q3: 'awaiting_human',
            })
            expect(await group.taskStatus()).toBe('awaiting_human')
            await group.answer('q3')

            // q4 was asked by the turn that got the third answer; it never became a question.
            expect(await group.questions()).toEqual({
              q1: 'answered',
              q2: 'answered',
              q3: 'answered',
            })
            const turns = await group.turns(LEADER)
            expect(
              turns.map((turn) => ({
                status: turn.status,
                failureCode: turn.failureCode,
                invited: turn.prompt.includes(INVITED_TO_ASK),
                toldToDecide: turn.prompt.includes(TOLD_TO_DECIDE),
              })),
            ).toEqual([
              { status: 'done', failureCode: null, invited: true, toldToDecide: false },
              { status: 'done', failureCode: null, invited: true, toldToDecide: false },
              { status: 'done', failureCode: null, invited: true, toldToDecide: false },
              {
                status: 'failed',
                failureCode: 'clarify-forbidden',
                invited: false,
                toldToDecide: false,
              },
              { status: 'done', failureCode: null, invited: false, toldToDecide: true },
            ])
            expect(await group.taskStatus()).toBe('done')
          },
        )
      },
      CASE_TIMEOUT_MS,
    )
  }

  test(
    'budget 2, a dispatched member: both of its questions are answered and it finishes its card',
    async () => {
      await withGroup(
        {
          clarifyBudget: 2,
          agents: {
            lead: [dispatches('writer'), decides('done')],
            writer: [asks('m1'), asks('m2'), REPORTS_RESULT],
          },
        },
        async (group) => {
          expect(await group.questions()).toEqual({ m1: 'awaiting_human' })
          await group.answer('m1')
          expect(await group.questions()).toEqual({ m1: 'answered', m2: 'awaiting_human' })
          expect(await group.cards()).toEqual({ 'card of writer': 'awaiting_human' })
          await group.answer('m2')

          expect(await group.questions()).toEqual({ m1: 'answered', m2: 'answered' })
          expect(await group.turnsTold(MEMBER, 'm2')).toBe(1)
          expect((await group.turns(MEMBER)).map((turn) => turn.status)).toEqual([
            'done',
            'done',
            'done',
          ])
          expect(await group.cards()).toEqual({ 'card of writer': 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    "two members: one asking its last question leaves the other's open question open and answerable",
    async () => {
      await withGroup(
        {
          clarifyBudget: 2,
          agents: {
            // The leader wakes up when the first card is finished; it must wait for the second.
            lead: [dispatches('writer', 'tester'), decides('continue'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
            tester: [asks('t1'), asks('t2'), REPORTS_RESULT],
          },
        },
        async (group) => {
          expect(await group.questions()).toEqual({ w1: 'awaiting_human', t1: 'awaiting_human' })
          await group.answer('t1')
          // t2 is the tester's last permitted question; w1 has been waiting for the human all along.
          expect(await group.questions()).toEqual({
            w1: 'awaiting_human',
            t1: 'answered',
            t2: 'awaiting_human',
          })
          expect(await group.cards()).toEqual({
            'card of writer': 'awaiting_human',
            'card of tester': 'awaiting_human',
          })

          await group.answer('w1')
          expect(await group.turnsTold(MEMBER, 'w1')).toBe(1)
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'awaiting_human',
          })

          await group.answer('t2')
          expect(await group.questions()).toEqual({
            w1: 'answered',
            t1: 'answered',
            t2: 'answered',
          })
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'free collaboration, budget 1: the only question about a claimed card is answered and the card is finished',
    async () => {
      await withGroup(
        {
          mode: 'free_collab',
          clarifyBudget: 1,
          agents: { solo: [PLANS_ONE_CARD, asks('c1'), REPORTS_BATCH] },
        },
        async (group) => {
          expect(await group.questions()).toEqual({ c1: 'awaiting_human' })
          expect(await group.cards()).toEqual({ alpha: 'awaiting_human' })
          await group.answer('c1')

          expect(await group.questions()).toEqual({ c1: 'answered' })
          expect(await group.turnsTold(MEMBER, 'c1')).toBe(1)
          expect(await group.cards()).toEqual({ alpha: 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'free collaboration, budget 1: the only question of a message turn stays open next to a card question',
    async () => {
      await withGroup(
        {
          mode: 'free_collab',
          clarifyBudget: 1,
          agents: {
            // The planner adds a card and claims it (first idle member in roster order). The question about the card
            // and the one of the message turn each keep the task waiting; here the latter is answered first.
            planner: [PLANS_ONE_CARD, asks('c1'), REPORTS_BATCH],
            thinker: [asks('p1'), { output: { wg_result: JSON.stringify({ summary: 'noted' }) } }],
          },
        },
        async (group) => {
          expect(await group.questions()).toEqual({ p1: 'awaiting_human', c1: 'awaiting_human' })
          expect((await group.turns(MEMBER)).map((turn) => turn.status)).toEqual([
            'done',
            'done',
            'done',
          ])

          await group.answer('p1')
          expect(await group.questions()).toEqual({ p1: 'answered', c1: 'awaiting_human' })
          expect(await group.turnsTold(MEMBER, 'p1')).toBe(1)
          expect(await group.taskStatus()).toBe('awaiting_human')

          await group.answer('c1')
          expect(await group.questions()).toEqual({ p1: 'answered', c1: 'answered' })
          expect(await group.cards()).toEqual({ alpha: 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'an asker told to stop asking is refused its next question although its budget is not used up',
    async () => {
      await withGroup(
        { clarifyBudget: 3, agents: { lead: [asks('q1'), asks('q2'), decides('done')] } },
        async (group) => {
          await group.answer('q1', 'stop')

          expect(await group.questions()).toEqual({ q1: 'answered' })
          expect(
            (await group.turns(LEADER)).map((turn) => [
              turn.status,
              turn.failureCode,
              turn.prompt.includes(TOLD_TO_DECIDE),
            ]),
          ).toEqual([
            ['done', null, false],
            ['failed', 'clarify-forbidden', false],
            ['done', null, true],
          ])
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  // The checks before the insert must be asked about the asker itself. Asked without its shard, they judge a member by
  // the leader's count; asked as the leader, by the leader's stop directive as well.
  const leaderIsDone = [
    { what: 'used up its limit of 1', clarifyBudget: 1, directive: 'continue' },
    { what: 'was told to stop asking', clarifyBudget: 3, directive: 'stop' },
  ] as const
  for (const { what, clarifyBudget, directive } of leaderIsDone) {
    test(
      `the leader ${what}: a member it then dispatches may still ask, and gets its answer`,
      async () => {
        await withGroup(
          {
            clarifyBudget,
            agents: {
              lead: [asks('q1'), dispatches('writer'), decides('done')],
              writer: [asks('m1'), REPORTS_RESULT],
            },
          },
          async (group) => {
            expect(await group.questions()).toEqual({ q1: 'awaiting_human' })
            await group.answer('q1', directive)

            expect(await group.questions()).toEqual({ q1: 'answered', m1: 'awaiting_human' })
            expect(await group.cards()).toEqual({ 'card of writer': 'awaiting_human' })
            expect(await group.taskStatus()).toBe('awaiting_human')

            await group.answer('m1')
            expect(await group.questions()).toEqual({ q1: 'answered', m1: 'answered' })
            expect(await group.turnsTold(MEMBER, 'm1')).toBe(1)
            expect((await group.turns(MEMBER)).map((turn) => turn.status)).toEqual(['done', 'done'])
            expect(await group.cards()).toEqual({ 'card of writer': 'done' })
            expect(await group.taskStatus()).toBe('done')
          },
        )
      },
      CASE_TIMEOUT_MS,
    )
  }

  const midTurnChanges = [
    {
      what: 'the limit is lowered to 0',
      change: (db: DbClient, taskId: string) => setBudget(db, taskId, 0),
    },
    {
      what: 'the leader is told to stop asking',
      change: (db: DbClient, taskId: string) =>
        setNodeClarifyDirective(db, taskId, LEADER, 'stop', HUMAN_ID, 'leader'),
    },
  ]
  for (const { what, change } of midTurnChanges) {
    test(
      `${what} while it works: the question it then asks is refused and it is told to decide by itself`,
      async () => {
        await withGroup(
          {
            clarifyBudget: 3,
            agents: { lead: [{ ...asks('q1'), waitFile: LEADER_MAY_GO_ON }, decides('done')] },
          },
          async (group) => {
            expect(await group.questions()).toEqual({})
            const [asking, retry, ...more] = await group.turns(LEADER)
            // It was invited to ask, so only a live look at the limit and the directive can refuse it.
            expect(asking!.prompt).toContain(INVITED_TO_ASK)
            expect(asking).toMatchObject({ status: 'failed', failureCode: 'clarify-forbidden' })
            expect(retry).toMatchObject({ status: 'done', failureCode: null })
            expect(retry!.prompt).toContain(TOLD_TO_DECIDE)
            expect(more).toEqual([])
            expect(await group.taskStatus()).toBe('done')
          },
          change,
        )
      },
      CASE_TIMEOUT_MS,
    )
  }

  test(
    'the last human is removed while the question is being created: the question is dismissed and the leader is told to decide by itself',
    async () => {
      const dropTrigger = await removeHumanWhenARoundIsCreated(harness)
      try {
        await withGroup(
          { clarifyBudget: 3, agents: { lead: [asks('q1'), decides('done')] } },
          async (group) => {
            // The question was allowed when it was asked, was stored, and lost its only reader in that moment.
            const [asking, retry, ...more] = await group.turns(LEADER)
            expect(asking!.prompt).toContain(INVITED_TO_ASK)
            expect(await group.humanMembers()).toBe(0)
            expect(await group.questions()).toEqual({ q1: 'canceled' })
            expect(asking).toMatchObject({ status: 'failed', failureCode: 'clarify-forbidden' })
            expect(retry).toMatchObject({ status: 'done', failureCode: null })
            expect(retry!.prompt).toContain(TOLD_TO_DECIDE)
            expect(more).toEqual([])
            expect(await group.taskStatus()).toBe('done')
          },
        )
      } finally {
        await dropTrigger()
      }
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'the last human answers the question and leaves before the second look: the answer counts and the turn is not rejected',
    async () => {
      await withGroup(
        {
          clarifyBudget: 3,
          agents: { lead: [asks('q1'), decides('done')] },
          onceStored: async (db, taskId, gateRunId) => {
            await submitAnswer(db, gateRunId, 'q1')
            await removeHuman(db, taskId)
          },
        },
        async (group) => {
          expect(await group.humanMembers()).toBe(0)
          expect(await group.questions()).toEqual({ q1: 'answered' })
          expect(
            (await group.turns(LEADER)).map(({ status, failureCode }) => ({ status, failureCode })),
          ).toEqual([
            { status: 'done', failureCode: null },
            { status: 'done', failureCode: null },
          ])
          expect(await group.turnsTold(LEADER, 'q1')).toBe(1)
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  const DISMISSED = (count: number): string =>
    `dismissed ${count} open clarify session(s) (no human member left)`

  test(
    'the removal of the last human closes a question before the second look: the member is told to decide by itself and finishes its card',
    async () => {
      let changes: readonly string[] = []
      await withRoom(
        (room) => ({
          agents: {
            lead: [dispatches('writer', 'tester'), decides('continue'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
            tester: [asks('t1'), REPORTS_RESULT],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 't1') return
            await untilCardWaits(db, 'card of writer')
            await room.answer(taskId, 'w1')
            changes = await room.removeTheHuman(taskId)
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner', DISMISSED(1)])
          expect(await group.humanMembers()).toBe(0)
          expect(await group.questions()).toEqual({ w1: 'answered', t1: 'canceled' })
          expect(await group.cardTurns('card of tester')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('card of writer')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.turnsTold(MEMBER, 'w1')).toBe(1)
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'the removal closes the question of the leader before the second look: the leader is told to decide by itself',
    async () => {
      let changes: readonly string[] = []
      await withRoom(
        (room) => ({
          agents: {
            // After its refused question it is woken once by the note about the roster and once by the tester's result.
            lead: [
              dispatches('writer', 'tester'),
              asks('l1'),
              decides('continue'),
              decides('continue'),
              decides('done'),
            ],
            writer: [REPORTS_RESULT],
            tester: [asks('t1'), REPORTS_RESULT],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 'l1') return
            await untilCardWaits(db, 'card of tester')
            await room.answer(taskId, 't1')
            changes = await room.removeTheHuman(taskId)
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner', DISMISSED(1)])
          expect(await group.questions()).toEqual({ t1: 'answered', l1: 'canceled' })
          expect((await group.turns(LEADER)).map(outcomeOf)).toEqual([
            WENT_WELL,
            ...REFUSED_THEN_DECIDES,
            WENT_WELL,
            WENT_WELL,
          ])
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'free collaboration, the removal closes the question about a claimed card before the second look: the card is finished',
    async () => {
      let changes: readonly string[] = []
      await withRoom(
        (room) => ({
          mode: 'free_collab',
          agents: {
            // Each claims one card, in roster order.
            planner: [PLANS_TWO_CARDS, asks('p1'), REPORTS_BATCH],
            helper: [NOTES, asks('h1'), REPORTS_BATCH],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 'h1') return
            await untilCardWaits(db, 'alpha')
            await room.answer(taskId, 'p1')
            changes = await room.removeTheHuman(taskId)
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner', DISMISSED(1)])
          expect(await group.questions()).toEqual({ p1: 'answered', h1: 'canceled' })
          expect(await group.cardTurns('beta')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('alpha')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.cards()).toEqual({ alpha: 'done', beta: 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'free collaboration, the removal closes the question of a message turn before the second look: the turn has failed, the room says so, and the task ends',
    async () => {
      let changes: readonly string[] = []
      await withRoom(
        (room) => ({
          mode: 'free_collab',
          agents: { first: [asks('f1'), NOTES], second: [asks('s1')] },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 's1') return
            await until('the turn that asked f1 has ended', async () =>
              (await readNodeRunFixtures(db, { taskId })).some(
                (run) => run.nodeId === MEMBER && run.status === 'done',
              ),
            )
            await room.answer(taskId, 'f1')
            changes = await room.removeTheHuman(taskId)
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner', DISMISSED(1)])
          expect(await group.questions()).toEqual({ f1: 'answered', s1: 'canceled' })
          // A message turn has no card that somebody could take up again, so it is not repeated.
          const turns = (await group.turns(MEMBER)).map(outcomeOf)
          expect(turns.filter((turn) => turn.failureCode === null)).toEqual([WENT_WELL, WENT_WELL])
          expect(turns.filter((turn) => turn.failureCode !== null)).toEqual([
            REFUSED_THEN_DECIDES[0]!,
          ])
          expect(await group.turnsTold(MEMBER, 'f1')).toBe(1)
          expect(await group.notes()).toContain('messageTurnFailed')
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'the last human is removed and added back before the second look: the member does not wait on the closed question and finishes its card',
    async () => {
      const changes: Array<readonly string[]> = []
      await withRoom(
        (room) => ({
          agents: {
            lead: [dispatches('writer', 'tester'), decides('continue'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
            tester: [asks('t1'), REPORTS_RESULT],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 't1') return
            await untilCardWaits(db, 'card of writer')
            await room.answer(taskId, 'w1')
            changes.push(await room.removeTheHuman(taskId), await room.addTheHumanBack(taskId))
          },
        }),
        async (group) => {
          expect(changes).toEqual([['removed @owner', DISMISSED(1)], ['added @owner (human)']])
          expect(await group.humanMembers()).toBe(1)
          expect(await group.questions()).toEqual({ w1: 'answered', t1: 'canceled' })
          expect(await group.cardTurns('card of tester')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('card of writer')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'free collaboration, the last human is removed and added back before the second look: the claimed card is finished',
    async () => {
      const changes: Array<readonly string[]> = []
      await withRoom(
        (room) => ({
          mode: 'free_collab',
          agents: {
            // Each claims one card, in roster order.
            planner: [PLANS_TWO_CARDS, asks('p1'), REPORTS_BATCH],
            helper: [NOTES, asks('h1'), REPORTS_BATCH],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId !== 'h1') return
            await untilCardWaits(db, 'alpha')
            await room.answer(taskId, 'p1')
            changes.push(await room.removeTheHuman(taskId), await room.addTheHumanBack(taskId))
          },
        }),
        async (group) => {
          expect(changes).toEqual([['removed @owner', DISMISSED(1)], ['added @owner (human)']])
          expect(await group.humanMembers()).toBe(1)
          expect(await group.questions()).toEqual({ p1: 'answered', h1: 'canceled' })
          expect(await group.cardTurns('beta')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('alpha')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.cards()).toEqual({ alpha: 'done', beta: 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'the question is answered before the removal, which then closes nothing: the member gets its answer and is not rejected',
    async () => {
      let changes: readonly string[] = []
      await withRoom(
        (room) => ({
          agents: {
            lead: [dispatches('writer'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
          },
          onceStored: async (_db, taskId) => {
            await room.answer(taskId, 'w1')
            changes = await room.removeTheHuman(taskId)
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner'])
          expect(await group.humanMembers()).toBe(0)
          expect(await group.questions()).toEqual({ w1: 'answered' })
          expect(await group.cardTurns('card of writer')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.turnsTold(MEMBER, 'w1')).toBe(1)
          expect(await group.cards()).toEqual({ 'card of writer': 'done' })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    'the removal closes the questions of two members before their second looks: each is told once to decide by itself',
    async () => {
      let changes: readonly string[] = []
      const testerStored = meetingPoint()
      const removed = meetingPoint()
      await withRoom(
        (room) => ({
          agents: {
            lead: [dispatches('writer', 'tester', 'reader'), decides('continue'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
            tester: [asks('t1'), REPORTS_RESULT],
            reader: [asks('r1'), REPORTS_RESULT],
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId === 't1') {
              testerStored.reach()
              await removed.reached
            }
            if (questionId === 'r1') {
              try {
                await testerStored.reached
                await untilCardWaits(db, 'card of writer')
                await room.answer(taskId, 'w1')
                changes = await room.removeTheHuman(taskId)
              } finally {
                removed.reach()
              }
            }
          },
        }),
        async (group) => {
          expect(changes).toEqual(['removed @owner', DISMISSED(2)])
          expect(await group.questions()).toEqual({
            w1: 'answered',
            t1: 'canceled',
            r1: 'canceled',
          })
          expect(await group.cardTurns('card of tester')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('card of reader')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cardTurns('card of writer')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
            'card of reader': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )

  test(
    "a second look that closes only another member's question: the answered member is not rejected, the other one is told to decide",
    async () => {
      const testerWasAllowed = meetingPoint()
      const testerMayStore = meetingPoint()
      const testerStored = meetingPoint()
      await withRoom(
        (room) => ({
          agents: {
            lead: [dispatches('writer', 'tester'), decides('continue'), decides('done')],
            writer: [asks('w1'), REPORTS_RESULT],
            tester: [asks('t1'), REPORTS_RESULT],
          },
          // The tester was allowed to ask; the human leaves before its question is stored.
          beforeStored: async (questionId) => {
            if (questionId !== 't1') return
            testerWasAllowed.reach()
            await testerMayStore.reached
          },
          onceStored: async (db, taskId, _gateRunId, questionId) => {
            if (questionId === 'w1') {
              try {
                await testerWasAllowed.reached
                await room.answer(taskId, 'w1')
                expect(await room.removeTheHuman(taskId)).toEqual(['removed @owner'])
              } finally {
                testerMayStore.reach()
              }
              await testerStored.reached
            } else {
              testerStored.reach()
              await until("the writer's second look closed t1", async () =>
                (await readClarifyRoundFixtures(db, { taskId })).some(
                  (row) => row.status === 'canceled',
                ),
              )
            }
          },
        }),
        async (group) => {
          expect(await group.questions()).toEqual({ w1: 'answered', t1: 'canceled' })
          expect(await group.cardTurns('card of writer')).toEqual([WENT_WELL, WENT_WELL])
          expect(await group.turnsTold(MEMBER, 'w1')).toBe(1)
          expect(await group.cardTurns('card of tester')).toEqual(REFUSED_THEN_DECIDES)
          expect(await group.cards()).toEqual({
            'card of writer': 'done',
            'card of tester': 'done',
          })
          expect(await group.taskStatus()).toBe('done')
        },
      )
    },
    CASE_TIMEOUT_MS,
  )
})
