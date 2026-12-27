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
// So every case here runs the real path: launch, a runtime child process (the scenario double), the envelope, the
// clarify round, the answer and the continuation.

import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/composition'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { buildActor } from './helpers/auth/actor'
import { setNodeClarifyDirective } from './helpers/clarifyDirectives'
import { autoDispatchClarifyRound } from './helpers/clarifyUseCases'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import {
  patchTaskFixture,
  readClarifyRoundFixtures,
  readNodeRunFixtures,
  readTaskFixtures,
} from './helpers/model'
import { createAgent, createWorkgroup } from './helpers/model/resourceWrites'
import { o2Ports } from './helpers/o2Closure'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { createResumeEngine } from './helpers/resumeEngine'
import { useScopedEnv } from './helpers/scopedEnv'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology,
} from './helpers/taskExecutionTestTopology'

const scopedEnv = useScopedEnv()

const SCENARIO_STUB = resolve(import.meta.dir, 'fixtures', 'scenario-opencode.ts')
const RUNTIME_COMMAND = ['bun', 'run', SCENARIO_STUB]
const LEADER = '__wg_leader__'
const MEMBER = '__wg_member__'
const HUMAN_ID = 'u-owner'

/** What a turn that may still ask is told, and what a turn whose question was refused is told. */
const INVITED_TO_ASK = 'If you need a human decision first'
const TOLD_TO_DECIDE = 'Proceed with your best judgment'

/** Several child processes per case; an allowance for a loaded machine, not a tolerance for slower turns. */
const CASE_TIMEOUT_MS = 90_000

/** A step with `waitFile` holds its process until that file appears in the state directory. */
type Step = ({ output: Record<string, string> } | { clarify: { questions: unknown[] } }) & {
  waitFile?: string
}

const asks = (questionId: string): Step => ({
  clarify: {
    questions: [
      {
        id: questionId,
        title: `Question ${questionId}`,
        kind: 'single',
        options: [{ label: 'JSON', recommended: true }, { label: 'YAML' }],
      },
    ],
  },
})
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
const PLANS_ONE_CARD: Step = {
  output: {
    wg_result: JSON.stringify({ summary: 'planned' }),
    wg_tasks_add: JSON.stringify([{ title: 'alpha', brief: 'do it' }]),
  },
}
const REPORTS_BATCH: Step = {
  output: {
    wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'alpha done' }]),
  },
}

const actor = buildActor({
  user: { id: HUMAN_ID, username: 'owner', displayName: 'owner', role: 'admin', status: 'active' },
  source: 'daemon',
})

interface GroupScript {
  readonly mode?: 'leader_worker' | 'free_collab'
  /** Left out: the group does not set it, and the default of 3 applies. */
  readonly clarifyBudget?: number
  /** Agent members in roster order with what each does turn by turn; the last step repeats. */
  readonly agents: Readonly<Record<string, readonly Step[]>>
  /** Awaited between the moment a turn's question is stored and the turn's second look at the permit. */
  readonly onceStored?: OnceStored
}
type OnceStored = (db: DbClient, taskId: string, gateRunId: string) => Promise<void>

/** Tells the runtime double what each agent does turn by turn. */
function writePlan(home: string, script: GroupScript): void {
  const stateDir = join(home, 'state')
  const planFile = join(home, 'plan.json')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(planFile, JSON.stringify(script.agents))
  scopedEnv.set('SCENARIO_PLAN_FILE', planFile)
  scopedEnv.set('SCENARIO_STATE_DIR', stateDir)
}

/** The real scheduler driver; with `onceStored` its collaboration runtime calls that right after it stored a question. */
function launchDriver(db: DbClient, onceStored: OnceStored | undefined) {
  const { schedulerDriver } = createTaskExecutionTestTopology({ db, driver: 'real' })
  if (onceStored === undefined) return schedulerDriver
  const drive: typeof schedulerDriver.drive = (request) => {
    const collaboration = createCollaborationRuntimeMechanics(db, {
      ...epoch2RuntimeTestPorts(db),
      portArtifactReaderFor: (appHome: string) =>
        composePortArtifactOperations(createFilePortArtifactContent(appHome)),
      taskExecutionParticipants,
      taskRolePolicy: composeCollaborationTaskRolePolicy(),
      taskLock: o2Ports(db).taskLock,
      upstreamAgents: o2Ports(db).upstreamAgents,
      realtime: testTaskRealtimeTopic(),
    })
    const openAgentClarify: typeof collaboration.openAgentClarify = async (input) => {
      const receipt = await collaboration.openAgentClarify(input)
      await onceStored(db, input.taskId, receipt.intermediaryNodeRunId)
      return receipt
    }
    return runTaskWithRealTestTopology({
      ...request,
      db,
      collaborationRuntime: { ...collaboration, openAgentClarify },
    })
  }
  return { ...schedulerDriver, drive }
}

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
    answers: [
      {
        questionId,
        selectedOptionIndices: [0],
        selectedOptionLabels: ['JSON'],
        customText: answerTo(questionId),
      },
    ],
    directive,
    actor: { userId: HUMAN_ID, role: 'owner' },
  })
}

/** One launched group: what the human sees of its questions, and the answer and continuation path. */
class RunningGroup {
  private constructor(
    private readonly db: DbClient,
    private readonly home: string,
    readonly taskId: string,
  ) {}

  static async launch(db: DbClient, home: string, script: GroupScript): Promise<RunningGroup> {
    await seedTestDefaultOpencodeRuntime(db)
    const { users } = tablesOf(db)
    await db.insert(users).values({
      id: HUMAN_ID,
      username: 'owner',
      displayName: 'owner',
      email: 'owner@example.test',
      gitName: 'owner',
      role: 'admin',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const members: unknown[] = []
    for (const name of Object.keys(script.agents)) {
      const agent = await createAgent(db, {
        name,
        description: name,
        outputs: [],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: `you are ${name}`,
      })
      members.push({ memberType: 'agent', agentId: agent.id, displayName: name, roleDesc: name })
    }
    // The human is the last member: `removeHumanWhenARoundIsCreated` relies on it.
    members.push({
      memberType: 'human',
      userId: HUMAN_ID,
      displayName: 'owner',
      roleDesc: 'decides',
    })
    const mode = script.mode ?? 'leader_worker'
    const group = await createWorkgroup(db, {
      name: 'last-question',
      description: '',
      instructions: 'small steps',
      mode,
      ...(mode === 'leader_worker' ? { leaderDisplayName: 'lead' } : {}),
      switches: { shareOutputs: true, directMessages: true, blackboard: true },
      maxRounds: 20,
      completionGate: false,
      ...(script.clarifyBudget === undefined ? {} : { clarifyBudget: script.clarifyBudget }),
      members,
    } as Parameters<typeof createWorkgroup>[1])

    const participant = createTestTaskExecutionLaunchParticipant({
      db,
      appHome: home,
      schedulerDriver: launchDriver(db, script.onceStored),
      runConfig: { binaryOverride: RUNTIME_COMMAND },
    })
    const task = await launchWorkgroupTaskViaParticipant(participant, db, actor, group.id, {
      name: 'last-question',
      goal: 'produce alpha',
      scratch: true,
    })
    return new RunningGroup(db, home, task.id)
  }

  async taskStatus(): Promise<string | undefined> {
    return (await readTaskFixtures(this.db, { id: this.taskId }))[0]?.status
  }

  private async rounds() {
    const rows = await readClarifyRoundFixtures(this.db, { taskId: this.taskId })
    return rows.map((row) => ({
      questionId: (JSON.parse(row.questions ?? '[]') as Array<{ id: string }>)[0]!.id,
      status: row.status,
      gateRunId: row.intermediaryNodeRunId,
    }))
  }

  /** Every question ever asked in this task, by question id, with where it stands now. */
  async questions(): Promise<Record<string, string>> {
    return Object.fromEntries(
      (await this.rounds()).map((round) => [round.questionId, round.status]),
    )
  }

  /** The human answers one open question; the task then runs on until it settles again. */
  async answer(questionId: string, directive: 'continue' | 'stop' = 'continue'): Promise<void> {
    const round = (await this.rounds()).find((entry) => entry.questionId === questionId)
    if (round === undefined) throw new Error(`${questionId} was never asked`)
    await submitAnswer(this.db, round.gateRunId, questionId, directive)
    await createResumeEngine(this.db, {
      appHome: this.home,
      schedulerDriver: createTaskExecutionTestTopology({ db: this.db, driver: 'real' })
        .schedulerDriver,
      awaitScheduler: true,
      runConfig: { binaryOverride: RUNTIME_COMMAND, awaitScheduler: true },
    }).resume(this.taskId)
  }

  /** The agent turns of one host node, oldest first. */
  async turns(nodeId: string) {
    const rows = await readNodeRunFixtures(this.db, { taskId: this.taskId })
    // A long prompt is stored as a file below the home, a short one in the row.
    const prompts = composeNodeRunPromptOperations(
      createFileNodeRunPromptContent(join(this.home, 'runs')),
    )
    const turns = []
    for (const row of rows
      .filter((entry) => entry.nodeId === nodeId)
      .sort((left, right) => (left.id < right.id ? -1 : 1))) {
      const prompt = await prompts.read(row)
      if (prompt === null) throw new Error(`the prompt of turn ${row.id} was not stored`)
      turns.push({ status: row.status, failureCode: row.failureCode, prompt })
    }
    return turns
  }

  /** The turns of one host node that were given the answer to this question. */
  async turnsTold(nodeId: string, questionId: string): Promise<number> {
    return (await this.turns(nodeId)).filter((turn) => turn.prompt.includes(answerTo(questionId)))
      .length
  }

  async humanMembers(): Promise<number> {
    const [task] = await readTaskFixtures(this.db, { id: this.taskId })
    const config = JSON.parse(task!.workgroupConfigJson!) as StoredGroup
    return config.members.filter((member) => member.memberType === 'human').length
  }

  async cards(): Promise<Record<string, string>> {
    const { workgroupAssignments } = tablesOf(this.db)
    const rows = await this.db.select().from(workgroupAssignments)
    return Object.fromEntries(rows.map((row) => [row.title, row.status]))
  }
}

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

interface StoredGroup {
  members: Array<{ memberType: string }>
  clarifyBudget?: number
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

const answerTo = (questionId: string): string => `ANSWER-TO-${questionId}`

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
            // The planner adds a card and claims it (first idle member in roster order). Its question about the card
            // keeps the task waiting: a question from a message turn alone does not.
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
})
