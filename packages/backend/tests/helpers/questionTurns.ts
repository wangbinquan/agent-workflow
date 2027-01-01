// Tasks whose agents really run (`fixtures/scenario-opencode.ts` stands in for the runtime) while a person answers,
// asks on the question board and sends questions. Shared by the tests about when a manual question stops its task.
import { afterEach, beforeEach, expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'
import {
  migrateWorkflowDefinitionToLatest,
  type DwState,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'

import { createQuestionDispatchCommand } from '@/modules/collaboration/infrastructure/questionDispatchCommand'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'
import { COMMIT_AGENT_NAME } from '@/modules/task-execution/domain/commitAgent'
import { reapOrphanRuns } from '@/modules/task-execution/infrastructure/local/orphanRunReap'
import { runGit } from '@/platform/execution/local/gitProcess'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { reenterScheduler } from '../reenter-scheduler'
import { buildActor } from './auth/actor'
import { autoDispatchClarifyRound, sealRoundQuestions } from './clarifyUseCases'
import { submitContinuation } from './continuationAdmission'
import type { ProviderHarness } from './eachProvider'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { testExecutionPermits } from './executionPermits'
import { pendingRequest } from './leasedTaskDrive'
import { setDwStateTx } from './legacyWorkgroupState'
import { createSqliteMemoryDistillEnqueuer } from './memoryDistill'
import {
  patchWorkflowFixture,
  readNodeRunFixtures,
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
} from './model'
import { createAgent } from './model/resourceWrites'
import { o2Ports } from './o2Closure'
import {
  createProviderTaskExecutionTestTopology,
  type ProviderTaskExecutionTestTopology,
} from './providerTaskExecutionTestTopology'
import {
  createManualTaskQuestion,
  listTaskQuestions,
  reassignTaskQuestion,
  stageTaskQuestion,
} from './questionUseCases'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { taskRecoveryOperations } from './taskRecoveryOperations'

export const newId = monotonicFactory()
const STAND_IN = resolve(import.meta.dir, '..', 'fixtures', 'scenario-opencode.ts')
export const ASKING_PERSON = { userId: 'u1', role: 'owner' as const }
/** The same person, as a request carries them. */
export const PERSON = buildActor({
  source: 'session',
  user: { id: 'u1', username: 'u1', displayName: 'u1', role: 'admin', status: 'active' },
})
export const IN_FLIGHT = { code: 'task-question-node-dispatch-in-flight' }

/** The limit of a case with real turns: each turn starts programs, which takes seconds on a busy machine. */
export const TURNS_LIMIT = 180_000
/** On PostgreSQL every case composes the application first. */
const SETUP_LIMIT = 60_000

export type Step = ({ output: Record<string, string> } | { clarify: unknown } | { crash: true }) & {
  /** The turn waits for this file: until `duringTurn` has acted, or before that `letGo`, or until somebody kills it. */
  waitFile?: typeof ACTED | typeof SOONER | typeof NEVER
  /** The step is for the turns that are told this, which count their steps on their own. */
  whenPromptHas?: string
  /** What it changes in the folder it works in, before it says anything. */
  writeFiles?: Readonly<Record<string, string>>
  removeFiles?: readonly string[]
  /** The session that the agent says it works in. */
  sessionId?: string
}

/** The files whose appearance ends the wait of a step, and one that nobody writes. */
export const ACTED = 'acted'
export const SOONER = 'sooner'
export const NEVER = 'never'

export const ask = (...titles: readonly string[]): Step => ({
  clarify: {
    questions: titles.map((title, index) => ({
      id: `q${index + 1}`,
      title,
      kind: 'single',
      recommended: false,
      options: [
        { label: 'A', description: '', recommended: true, recommendationReason: '' },
        { label: 'B', description: '', recommended: false, recommendationReason: '' },
      ],
    })),
  },
})
export const ASKED = 'Which database?'
export const ASKED_TOO = 'Which region?'
export const ASK = ask(ASKED)
export const ASK_TWO = ask(ASKED, ASKED_TOO)

export async function seedAgent(
  db: PersistenceDb,
  name: string,
  ports: readonly string[],
  more: Partial<Parameters<typeof createAgent>[1]> = {},
): Promise<string> {
  const agent = await createAgent(db, {
    name,
    description: '',
    outputs: [...ports],
    outputKinds: Object.fromEntries(ports.map((port) => [port, 'markdown'])),
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
    ...more,
  })
  return agent.id
}

export const lineage = (taskId: string) => ({
  executionLineageId: taskId,
  lineageSlotPathJson: JSON.stringify([
    { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
  ]),
})

/** The obligations to stop for a manual question, in the order they were written. */
export async function obligations(db: PersistenceDb, taskId: string): Promise<string[]> {
  const { collaborationGateOperations } = tablesOf(db)
  const rows = await db
    .select()
    .from(collaborationGateOperations)
    .where(
      and(
        eq(collaborationGateOperations.taskId, taskId),
        eq(collaborationGateOperations.operationKind, 'manual-question-open'),
      ),
    )
  return rows.sort((a, b) => (a.id < b.id ? -1 : 1)).map((row) => row.state)
}

export async function addManualQuestion(
  db: PersistenceDb,
  taskId: string,
  targetNodeId: string,
  body: string,
): Promise<string> {
  const { id } = await createManualTaskQuestion(
    db,
    taskExecutionParticipants,
    taskId,
    { title: body, body, targetNodeId },
    ASKING_PERSON,
    o2Ports(db).taskLock,
    epoch2RuntimeTestPorts(db).historyRestrictions,
    composeCollaborationTaskRolePolicy(),
  )
  return id
}

/** What a person answers. */
export const answersTo = (questions: readonly { readonly id: string }[]) =>
  questions.map(({ id }) => ({
    questionId: id,
    selectedOptionIndices: [0],
    selectedOptionLabels: ['A'],
    customText: '',
  }))

/** Answers questions of one round in the pane of the board, which sends nothing yet. */
export const storeAnswers = (
  db: PersistenceDb,
  originNodeRunId: string,
  questions: readonly { readonly id: string }[],
) =>
  sealRoundQuestions({
    taskExecutionParticipants,
    db,
    originNodeRunId,
    answers: answersTo(questions),
    directive: 'continue',
    sealedBy: ASKING_PERSON.userId,
    sealedByRole: ASKING_PERSON.role,
    autoStage: true,
  })

/**
 * Sends questions of the board in the state the task is in, which the command changes as well. `isDriven`: whether somebody
 * drives the task, where that is not to be read from its owner.
 */
export const sendQuestions = (
  db: PersistenceDb,
  taskId: string,
  questionIds: readonly string[],
  isDriven?: () => boolean,
) =>
  createQuestionDispatchCommand(db, o2Ports(db).taskLock, {
    taskExecutionParticipants:
      isDriven === undefined
        ? taskExecutionParticipants
        : {
            ...taskExecutionParticipants,
            createTaskGateQueries: (handle) => ({
              ...taskExecutionParticipants.createTaskGateQueries(handle),
              isDriven: async () => isDriven(),
            }),
          },
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
  }).dispatch({
    actor: PERSON,
    actorRole: ASKING_PERSON.role,
    taskId,
    entryIds: [...questionIds],
  })

/** What a person does with the questions of a task: they answer them, or go to the board. */
export function personOf(db: PersistenceDb, taskId: string, isDriven?: () => boolean) {
  /** The rounds that nobody has answered to the end yet, each with its questions, the newest last. */
  const waitingRounds = async () => {
    const { clarifyRounds } = tablesOf(db)
    const rows = await db
      .select()
      .from(clarifyRounds)
      .where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.status, 'awaiting_human')))
    return rows
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((row) => ({
        originNodeRunId: row.intermediaryNodeRunId,
        questions: JSON.parse(row.questionsJson) as { id: string; title: string }[],
      }))
  }
  /** The newest of them, or the newest that holds this question. */
  const waitingRound = async (title?: string) => {
    const round = (await waitingRounds())
      .filter(
        ({ questions }) =>
          title === undefined || questions.some((question) => question.title === title),
      )
      .at(-1)
    expect(round, `an agent waits for an answer to ${title ?? 'a question'}`).toBeDefined()
    return round!
  }
  const board = () => listTaskQuestions(db, taskExecutionParticipants, taskId)
  const dispatch = (...questionIds: string[]) => sendQuestions(db, taskId, questionIds, isDriven)
  return {
    /** Submits a round, which sends the answers: the newest that waits, or the one with this question. */
    answer: async (directive: 'continue' | 'stop' = 'stop', title?: string) => {
      const { originNodeRunId, questions } = await waitingRound(title)
      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db as never),
        originNodeRunId,
        answers: answersTo(questions),
        directive,
        actor: ASKING_PERSON,
      })
    },
    /** Answers in the pane of the board, which sends nothing yet: a whole round, or only the question with this title. */
    answerOnTheBoard: async (title?: string) => {
      const { originNodeRunId, questions } = await waitingRound(title)
      const answered = questions.filter(
        (question) => title === undefined || question.title === title,
      )
      await storeAnswers(db, originNodeRunId, answered)
    },
    /** The questions that still wait for an answer, by title. */
    openQuestions: async () => {
      const answered = (await board()).filter((card) => card.sealed)
      return (await waitingRounds())
        .flatMap(({ questions }) => questions.map(({ title }) => title))
        .filter((title) => !answered.some((card) => card.questionTitle === title))
    },
    addQuestion: (nodeId: string, body: string) => addManualQuestion(db, taskId, nodeId, body),
    /** Gives a question that an agent asked to another node. */
    giveTo: async (nodeId: string, title = ASKED) => {
      const card = (await board()).find((candidate) => candidate.questionTitle === title)
      await reassignTaskQuestion(db, taskExecutionParticipants, card!.id, nodeId, ASKING_PERSON)
    },
    /** Puts a card into 待下发, and takes it out again. */
    stage: (questionId: string) =>
      stageTaskQuestion(db, testExecutionPermits, questionId, true, ASKING_PERSON),
    takeBack: (questionId: string) =>
      stageTaskQuestion(db, testExecutionPermits, questionId, false, ASKING_PERSON),
    /** What waits on the board to be sent: all of it, or what belongs to one question. */
    unsent: async (title?: string) =>
      (await board())
        .filter((card) => ['pending', 'staged'].includes(card.phase))
        .filter((card) => title === undefined || card.questionTitle === title)
        .map((card) => card.id),
    /** Those that the board does not say go by themselves. While there is one, the page has its button, 全部下发. */
    leftToThePerson: async () =>
      (await board())
        .filter((card) => ['pending', 'staged'].includes(card.phase) && !card.autoDispatchDeferred)
        .map((card) => card.id),
    /** The one that waits on the board for this node. */
    unsentFor: async (nodeId: string) => {
      const waiting = (await board()).filter((card) => ['pending', 'staged'].includes(card.phase))
      return waiting.find((card) => card.effectiveTargetNodeId === nodeId)!.id
    },
    dispatch,
    /** Presses 全部下发, which sends what lies in 待下发 and nothing else. */
    sendStaged: async () =>
      await dispatch(
        ...(await board()).filter((card) => card.phase === 'staged').map((card) => card.id),
      ),
    /** The cards of the board: the state each question is shown in. */
    cards: async () =>
      Object.fromEntries((await board()).map((card) => [card.questionTitle, card.phase])),
    /** By the node that hears it: what each card says comes of sending it. */
    announced: async (only?: Parameters<typeof listTaskQuestions>[3]) =>
      Object.fromEntries(
        (await listTaskQuestions(db, taskExecutionParticipants, taskId, only)).map(
          ({ effectiveTargetNodeId, goesOn, stepsAside }) => [
            effectiveTargetNodeId,
            { goesOn, stepsAside },
          ],
        ),
      ),
  }
}

export interface TurnsTask {
  /** The frozen workflow; the agents it names are the keys of the script. */
  readonly snapshot: WorkflowDefinition
  /** More columns of the task row (a workgroup task's configuration). */
  readonly columns?: Readonly<Record<string, unknown>>
  /** How far a workgroup has come that writes its own workflow. */
  readonly generated?: DwState
  /** The folder of each of its repositories, when there are several. Without it there is one, the task's own folder. */
  readonly mounts?: readonly string[]
  /** Adds to a repository before the task starts. */
  readonly repository?: (directory: string) => Promise<void>
  /** The case makes the first drive as well, to act while it is under way. */
  readonly unstarted?: boolean
  /** How often the service itself repeats a turn that has failed. Unless it is said, not once. */
  readonly retries?: number
}

export const say = (out: string): Step => ({ output: { out } })
export const READY = 'ready'
export const DONE = say(READY)

export const agentNode = (id: string, agents: Readonly<Record<string, string>>): WorkflowNode =>
  ({ id, kind: 'agent-single', agentName: id, agentId: agents[id] }) as WorkflowNode
export const edge = (id: string, from: [string, string], to: [string, string]) => ({
  id,
  source: { nodeId: from[0], portName: from[1] },
  target: { nodeId: to[0], portName: to[1] },
})

/** writer → asker, which may ask questions. */
export const WRITER_THEN_ASKER = (
  agents: Readonly<Record<string, string>>,
): WorkflowDefinition => ({
  $schema_version: 3,
  inputs: [{ kind: 'text', key: 'req', label: 'r' }],
  nodes: [
    { id: 'in1', kind: 'input', inputKey: 'req' } as WorkflowNode,
    agentNode('writer', agents),
    agentNode('asker', agents),
    { id: 'gate', kind: 'clarify', title: 'Ask', clarifyMode: 'optional' } as WorkflowNode,
  ],
  edges: [
    edge('e1', ['in1', 'req'], ['writer', 'req']),
    edge('e2', ['writer', 'out'], ['asker', 'doc']),
    edge('e3', ['asker', '__clarify__'], ['gate', 'questions']),
    edge('e4', ['gate', 'answers'], ['asker', '__clarify_response__']),
  ],
})

export type TaskWithTurns = Awaited<ReturnType<ReturnType<typeof taskTurns>>>

/**
 * Call inside a `describe`: it holds the folder and the runtime of one case. The task is driven with an execution lease, as
 * the daemon drives it: two agents may ask at the same moment, and a drive stops when a person's act asks for a new one.
 */
export function taskTurns(provider: ProviderHarness) {
  let root = ''
  let topology: ProviderTaskExecutionTestTopology | undefined
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'aw-question-turns-'))
    topology = await createProviderTaskExecutionTestTopology(provider, root, { leased: true })
  }, SETUP_LIMIT)
  afterEach(async () => {
    try {
      await topology?.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, SETUP_LIMIT)

  /**
   * Seeds the task and drives it until it first stops. `ports`: what each scripted agent hands over; `more`: what else
   * there is about one of them.
   */
  return async function start(
    script: Readonly<Record<string, readonly Step[]>>,
    ports: readonly string[],
    task: (agents: Readonly<Record<string, string>>) => TurnsTask | Promise<TurnsTask>,
    more: Readonly<Record<string, Parameters<typeof seedAgent>[3]>> = {},
  ) {
    const db = provider.db
    const paths = { repo: join(root, 'repo'), worktree: join(root, 'wt'), state: join(root, 'st') }
    mkdirSync(paths.state)
    const plan = join(root, 'plan.json')
    writeFileSync(plan, JSON.stringify(script))
    const agentCommand = [
      'bun',
      'run',
      STAND_IN,
      '--scenario-plan',
      plan,
      '--scenario-state',
      paths.state,
    ]
    const agents: Record<string, string> = {}
    // Two belong to the platform: a script may say what they do, but they are no agents of the task.
    for (const name of Object.keys(script))
      if (name !== MERGE_AGENT_NAME && name !== COMMIT_AGENT_NAME)
        agents[name] = await seedAgent(db, name, ports, more[name])
    const { columns, generated, mounts, repository, unstarted, retries, ...given } =
      await task(agents)
    const repositories = (mounts ?? ['']).map((mountPath) => ({
      mountPath,
      repoPath: join(paths.repo, mountPath),
      worktreePath: join(paths.worktree, mountPath),
    }))
    for (const path of repositories.flatMap(({ repoPath, worktreePath }) => [
      repoPath,
      worktreePath,
    ])) {
      mkdirSync(path, { recursive: true })
      await runGit(path, ['init', '-b', 'main'])
      await runGit(path, ['config', 'user.email', 't@t.test'])
      await runGit(path, ['config', 'user.name', 't'])
      writeFileSync(join(path, 'r.md'), '# r\n')
      await runGit(path, ['add', '.'])
      await runGit(path, ['commit', '-m', 'init'])
      await repository?.(path)
    }
    // A launch stores the workflow in today's shape, whatever shape a case writes it in.
    const snapshot = migrateWorkflowDefinitionToLatest(given.snapshot)
    const taskId = newId()
    const workflowId = newId()
    await workflowFixture(db, { id: workflowId, name: 'wf', definition: JSON.stringify(snapshot) })
    await taskFixture(db, {
      id: taskId,
      name: 'manual question',
      workflowId,
      workflowSnapshot: JSON.stringify(snapshot),
      repoPath: paths.repo,
      worktreePath: paths.worktree,
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'pending',
      inputs: JSON.stringify({ req: 'x' }),
      startedAt: Date.now(),
      ...lineage(taskId),
      ...(mounts === undefined
        ? {}
        : {
            repos: repositories.map((each, repoIndex) => ({
              ...each,
              repoIndex,
              branch: `agent-workflow/${taskId}`,
              baseBranch: 'main',
            })),
          }),
      ...columns,
    })
    if (generated !== undefined) await setDwStateTx(db, taskId, generated)
    const run = {
      taskId,
      db,
      appHome: root,
      binaryOverride: agentCommand,
      defaultNodeRetries: retries ?? 0,
      sessionRestartBudget: 0,
    }
    const drive = async () => {
      if (topology === undefined) throw new Error('topology not ready')
      await topology.runTask(run)
    }
    const taskNow = async () => (await readTaskFixtures(db, { id: taskId }))[0]!
    const topLevelRuns = async (nodeId: string) =>
      (await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId }] }))
        .filter((row) => row.parentNodeRunId === null)
        .sort((a, b) => a.seq - b.seq)
    /**
     * The task goes on, as it does after a person acted: on what the act has asked for, or else because they resume it. A
     * retry does that itself, and the stand-in for it leaves only the state of the task.
     */
    const goOn = async (isResumed = false) => {
      const ended =
        isResumed || ['failed', 'canceled', 'interrupted'].includes((await taskNow()).status)
      await reenterScheduler(db, taskId)
      // Only a person may have repeated what nobody knows the outcome of, like a merge that broke off.
      if (ended && (await pendingRequest(db, taskId)) === undefined)
        await submitContinuation(db, {
          taskId,
          intentId: newId(),
          kind: 'resume',
          source: 'rest',
          actorUserId: PERSON.user.id,
          payload: { v: 1, event: 'resume' },
          now: Date.now(),
          advanceOperationGeneration: true,
        })
      await drive()
    }
    const trace = () => {
      const file = join(paths.state, 'trace.jsonl')
      return !existsSync(file)
        ? []
        : readFileSync(file, 'utf8')
            .split('\n')
            // The first agent makes the file a moment before it writes its line.
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as { agent: string; session: string | null })
    }
    /** The agents in the order they ran. */
    const turns = () => trace().map(({ agent }) => agent)
    // These drives have no owner, so the task says itself whether one is under way.
    let isDriven = false
    if (unstarted !== true) await drive()
    return {
      ...personOf(db, taskId, () => isDriven),
      db,
      taskId,
      /** The folder that holds everything of this case. */
      root,
      /** The folder of the task. */
      worktree: paths.worktree,
      /** What the service starts for an agent. */
      agentCommand,
      /** Where the documents of its reviews are. */
      content: topology!.content,
      task: taskNow,
      statuses: async (nodeId: string) => (await topLevelRuns(nodeId)).map((row) => row.status),
      /** Why each run of the node was made: of a wrapper, whether it started over or went on. */
      causes: async (nodeId: string) => (await topLevelRuns(nodeId)).map((row) => row.rerunCause),
      goOn,
      /** Somebody changes the workflow to this one, and a person brings the task up to date with it, which then goes on. */
      sync: async (changed: WorkflowDefinition) => {
        const { version } = (await readWorkflowFixtures(db, { id: workflowId }))[0]!
        const definition = JSON.stringify(migrateWorkflowDefinitionToLatest(changed))
        await patchWorkflowFixture(db, { id: workflowId }, { version: version + 1, definition })
        await topology!.syncTask(run, version + 1)
      },
      /** The service starts anew: a run that waited or was at work is marked as cut short. */
      restart: async () => {
        await reapOrphanRuns(taskRecoveryOperations(db))
      },
      /**
       * The task goes on, or `begin` has it do so, and a person acts while its n-th turn is at work: the step of that turn
       * waits for `ACTED`.
       */
      duringTurn: async <T>(
        n: number,
        act: () => Promise<T>,
        begin: () => Promise<unknown> = goOn,
      ): Promise<T> => {
        const driven = begin()
        while (turns().length < n) await Bun.sleep(20)
        isDriven = true
        const result = await act().finally(() => (isDriven = false))
        writeFileSync(join(paths.state, ACTED), '')
        await driven
        return result
      },
      /** For a case that has one turn at work end before the others, which wait until it has acted. */
      letGo: () => writeFileSync(join(paths.state, SOONER), ''),
      /** What the node's agent was told, run by run. A long prompt is kept in a file. */
      prompts: async (nodeId: string) =>
        (await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId }] }))
          .filter((run) => run.promptText !== null || run.promptPath !== null)
          .sort((a, b) => a.seq - b.seq)
          .map(
            (run) => run.promptText ?? readFileSync(join(root, 'runs', run.promptPath!), 'utf8'),
          ),
      turns,
      /** Turn by turn, the session that an agent was to go on in; `null` where it began a new one. */
      sessions: (name: string) =>
        trace().flatMap(({ agent, session }) => (agent === name ? [session] : [])),
    }
  }
}
