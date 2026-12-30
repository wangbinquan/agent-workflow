// A workgroup that works inside the whole application, over the database of the provider under test: launch, answer,
// message, confirmation and changes of the roster are the requests the browser sends, and every turn is a child process
// of the scenario double. A turn can be held at work, and the service can stop and start anew. Shared by
// `rfc207-workgroup-last-permitted-question.test.ts` and `workgroup-message-turn-question-in-the-room.test.ts`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/composition'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { WORKGROUP_LATE_KICK_WORK_KIND } from '@/modules/task-execution/application/workgroup/taskRoomCommands'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { reapOrphanRuns } from '@/modules/task-execution/infrastructure/local/orphanRunReap'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'

import { createSession } from './auth/sessionStore'
import type { ProviderHarness } from './eachProvider'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { seedTestDefaultOpencodeRuntime } from './executionRuntimeFixture'
import { readClarifyRoundFixtures, readNodeRunFixtures, readTaskFixtures } from './model'
import { createAgent, createWorkgroup } from './model/resourceWrites'
import { o2Ports } from './o2Closure'
import {
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './providerHttpApplication'
import { testTaskRealtimeTopic } from './realtimeTopics'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology,
} from './taskExecutionTestTopology'
import { taskRecoveryOperations } from './taskRecoveryOperations'
import { roomNotes } from './workgroupTaskRoom'

export const LEADER = '__wg_leader__'
export const MEMBER = '__wg_member__'
export const HUMAN_ID = 'u-owner'

/** What a turn whose question was refused is told. */
export const TOLD_TO_DECIDE = 'Proceed with your best judgment'

/** Several child processes per case; an allowance for a loaded machine, not a tolerance for slower turns. */
export const CASE_TIMEOUT_MS = 90_000

const SCENARIO_STUB = resolve(import.meta.dir, '..', 'fixtures', 'scenario-opencode.ts')
/** The double, told where the steps of this home lie. */
export const runtimeCommand = (home: string): string[] => [
  'bun',
  'run',
  SCENARIO_STUB,
  '--scenario-plan',
  join(home, 'plan.json'),
  '--scenario-state',
  join(home, 'state'),
]

/**
 * A step with `waitFile` holds its process until that file appears in the state directory (30 seconds at most). A step
 * with `whenPromptHas` is only for turns whose prompt has this text; they count their steps on their own.
 */
export type Step = (
  | { output: Record<string, string> }
  | { clarify: { questions: unknown[] } }
  | { crash: true }
  | { streamBreaks: true }
) & {
  waitFile?: string
  whenPromptHas?: string
}

/** Several questions make one round. */
export const asks = (...questionIds: string[]): Step => ({
  clarify: {
    questions: questionIds.map((questionId) => ({
      id: questionId,
      title: `Question ${questionId}`,
      kind: 'single',
      options: [{ label: 'JSON', recommended: true }, { label: 'YAML' }],
    })),
  },
})
export const PLANS_ONE_CARD: Step = {
  output: {
    wg_result: JSON.stringify({ summary: 'planned' }),
    wg_tasks_add: JSON.stringify([{ title: 'alpha', brief: 'do it' }]),
  },
}
export const NOTES: Step = { output: { wg_result: JSON.stringify({ summary: 'noted' }) } }
/** The program ends without a word, and the turn has failed. */
export const BREAKS_DOWN: Step = { crash: true }
/** The stream of the program breaks: the engine repeats the turn by itself. */
export const STREAM_BREAKS: Step = { streamBreaks: true }
export const REPORTS_BATCH: Step = {
  output: {
    wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'alpha done' }]),
  },
}

export interface GroupScript {
  readonly mode?: 'leader_worker' | 'free_collab'
  /** Left out: the group does not set it, and the default of 3 applies. */
  readonly clarifyBudget?: number
  /** A person confirms the end of the work. */
  readonly completionGate?: boolean
  readonly maxRounds?: number
  /** Agent members in roster order with what each does turn by turn; the last step repeats. */
  readonly agents: Readonly<Record<string, readonly Step[]>>
  /** Awaited between the moment a turn's question is stored and the turn's second look at the permit. */
  readonly onceStored?: OnceStored
  /** Awaited between a turn's last check before it stores its question and that store. */
  readonly beforeStored?: (questionId: string) => Promise<void>
  /** Awaited when the engine has read how things stand and is about to end or stop for it; the task still runs. */
  readonly beforeItStops?: () => Promise<void>
}
type OnceStored = (
  db: DbClient,
  taskId: string,
  gateRunId: string,
  questionId: string,
) => Promise<void>
/** Sends one of the human's requests to the application and returns what it answers; refused, it throws. */
export type SendRequest = (
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
) => Promise<unknown>
type HeldSteps = Pick<GroupScript, 'onceStored' | 'beforeStored' | 'beforeItStops'>

/** Tells the runtime double what each agent does turn by turn. */
export function writePlan(home: string, script: GroupScript): void {
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(join(home, 'plan.json'), JSON.stringify(script.agents))
}

/** The real scheduler driver; it awaits the given steps around the store of a question and before the group stops. */
export function launchDriver(db: DbClient, { onceStored, beforeStored, beforeItStops }: HeldSteps) {
  const { schedulerDriver } = createTaskExecutionTestTopology({ db, driver: 'real' })
  if (onceStored === undefined && beforeStored === undefined && beforeItStops === undefined)
    return schedulerDriver
  const board = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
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
      const questionId = input.questions[0]!.id
      await beforeStored?.(questionId)
      const receipt = await collaboration.openAgentClarify(input)
      await onceStored?.(db, input.taskId, receipt.intermediaryNodeRunId, questionId)
      return receipt
    }
    return runTaskWithRealTestTopology({
      ...request,
      db,
      collaborationRuntime: { ...collaboration, openAgentClarify },
      taskDagCollaboration: {
        ...board,
        loadUnsentQuestions: async (taskId) => {
          await beforeItStops?.()
          return await board.loadUnsentQuestions(taskId)
        },
      },
    })
  }
  return { ...schedulerDriver, drive }
}

export const answerTo = (questionId: string): string => `ANSWER-TO-${questionId}`

export const answerWith = (questionId: string) => ({
  questionId,
  selectedOptionIndices: [0],
  selectedOptionLabels: ['JSON'],
  customText: answerTo(questionId),
})

export const outcomeOf = (turn: {
  status: string
  failureCode: string | null
  prompt: string
}) => ({
  status: turn.status,
  failureCode: turn.failureCode,
  toldToDecide: turn.prompt.includes(TOLD_TO_DECIDE),
})

export interface StoredGroup {
  members: Array<{ id: string; memberType: string; displayName: string }>
  clarifyBudget?: number
}

/** Waits until the stored facts say so; a step that awaits it keeps its turn held. */
export async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
  // Ends before the case does, so that the failure says what did not happen.
  const deadline = Date.now() + CASE_TIMEOUT_MS - 10_000
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`)
    await Bun.sleep(20)
  }
}

/** A card waits for its answer: the turn that asked has ended. */
export const untilCardWaits = (db: DbClient, title: string): Promise<void> =>
  until(`${title} waits for an answer`, async () => {
    const { workgroupAssignments } = tablesOf(db)
    const rows = await db.select().from(workgroupAssignments)
    return rows.some((row) => row.title === title && row.status === 'awaiting_human')
  })

/** Something one turn waits for and another one reaches. */
export function meetingPoint(): { readonly reached: Promise<void>; readonly reach: () => void } {
  const { promise, resolve: reach } = Promise.withResolvers<void>()
  return { reached: promise, reach: () => reach() }
}

/** The human user, the agents and the group with the human as its last member; returns the group. */
export async function createGroup(db: DbClient, script: GroupScript): Promise<string> {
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
    maxRounds: script.maxRounds ?? 20,
    completionGate: script.completionGate ?? false,
    ...(script.clarifyBudget === undefined ? {} : { clarifyBudget: script.clarifyBudget }),
    members,
  } as Parameters<typeof createWorkgroup>[1])
  return group.id
}

/** One launched group: what the human sees of its questions, its turns and its cards. */
export class GroupView {
  constructor(
    protected readonly db: DbClient,
    protected readonly home: string,
    readonly taskId: string,
  ) {}

  async taskStatus(): Promise<string | undefined> {
    return (await readTaskFixtures(this.db, { id: this.taskId }))[0]?.status
  }

  protected async rounds() {
    const rows = await readClarifyRoundFixtures(this.db, { taskId: this.taskId })
    return rows.map((row) => ({
      questionIds: (JSON.parse(row.questions ?? '[]') as Array<{ id: string }>).map(({ id }) => id),
      status: row.status,
      gateRunId: row.intermediaryNodeRunId,
    }))
  }

  /** Every question ever asked in this task, by question id, with where its round stands now. */
  async questions(): Promise<Record<string, string>> {
    return Object.fromEntries(
      (await this.rounds()).flatMap((round) => round.questionIds.map((id) => [id, round.status])),
    )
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
      turns.push({
        status: row.status,
        failureCode: row.failureCode,
        shardKey: row.shardKey,
        prompt,
      })
    }
    return turns
  }

  /** The turns worked on one card, oldest first, and whether each was told to decide by itself. */
  async cardTurns(title: string) {
    const { workgroupAssignments } = tablesOf(this.db)
    const card = (await this.db.select().from(workgroupAssignments)).find(
      (row) => row.title === title,
    )
    if (card === undefined) throw new Error(`there is no card ${title}`)
    return (await this.turns(MEMBER))
      .filter((turn) => turn.shardKey?.includes(card.id) === true)
      .map(outcomeOf)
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

  /** What the platform has written in the room by itself, by the name of the text. */
  notes(): Promise<readonly string[]> {
    return roomNotes(this.db, this.taskId)
  }

  /** The confirmations that were ever asked for, each with its state. */
  async confirmations(): Promise<readonly string[]> {
    return (await readNodeRunFixtures(this.db, { taskId: this.taskId }))
      .filter((run) => run.rerunCause === 'wg-gate')
      .sort((left, right) => (left.id < right.id ? -1 : 1))
      .map((run) => run.status)
  }
}

/** What the human does, each as the request the browser sends. */
export interface Room {
  /** Answers a question where it was asked, which sends the answer. */
  answer(taskId: string, questionId: string): Promise<void>
  /** Answers questions of one round in the pane of the board, which sends nothing yet. */
  answerOnTheBoard(taskId: string, ...questionIds: string[]): Promise<void>
  /** Presses "send all" on the board. */
  sendFromTheBoard(taskId: string): Promise<void>
  say(taskId: string, body: string): Promise<void>
  /** Confirms the end of the work, or turns it down. */
  decide(taskId: string, decision: 'approve' | 'reject'): Promise<void>
  /** Takes agents out of the group; returns what the room is told about the change. */
  remove(taskId: string, ...names: string[]): Promise<readonly string[]>
  /** Returns what the room is told about the change. */
  removeTheHuman(taskId: string): Promise<readonly string[]>
  /** Adds the same user to the roster again; returns what the room is told about the change. */
  addTheHumanBack(taskId: string): Promise<readonly string[]>
}

/** Sends each of them to the application. */
function roomOf(db: DbClient, send: SendRequest): Room {
  const answers = async (taskId: string, questionId: string, body: object): Promise<void> => {
    const rounds = await readClarifyRoundFixtures(db, { taskId })
    const round = rounds.find((row) => row.questions?.includes(`"${questionId}"`) === true)
    if (round === undefined) throw new Error(`${questionId} was never asked`)
    await send('POST', `/api/clarify/${round.intermediaryNodeRunId}/answers`, body)
  }
  const changeRoster = async (taskId: string, change: object): Promise<readonly string[]> => {
    const path = `/api/workgroup-tasks/${taskId}/config`
    return ((await send('PUT', path, change)) as { changes: string[] }).changes
  }
  const remove = async (
    taskId: string,
    leaves: (member: StoredGroup['members'][number]) => boolean,
  ): Promise<readonly string[]> => {
    const [task] = await readTaskFixtures(db, { id: taskId })
    const { members } = JSON.parse(task!.workgroupConfigJson!) as StoredGroup
    return await changeRoster(taskId, {
      removeMemberIds: members.filter(leaves).map((member) => member.id),
    })
  }
  return {
    answer: (taskId, questionId) =>
      answers(taskId, questionId, { answers: [answerWith(questionId)] }),
    answerOnTheBoard: (taskId, ...questionIds) =>
      answers(taskId, questionIds[0]!, {
        answers: questionIds.map(answerWith),
        defer: true,
        questionIds,
      }),
    async sendFromTheBoard(taskId) {
      const path = `/api/tasks/${taskId}/questions`
      const cards = (await send('GET', path)) as Array<{ id: string; phase: string }>
      const entryIds = cards.filter((card) => card.phase === 'staged').map((card) => card.id)
      await send('POST', `${path}/dispatch`, { entryIds })
    },
    async say(taskId, body) {
      await send('POST', `/api/workgroup-tasks/${taskId}/messages`, { body })
    },
    async decide(taskId, decision) {
      const comment = 'Name the owner too'
      await send('POST', `/api/workgroup-tasks/${taskId}/confirm`, { decision, comment })
    },
    remove: (taskId, ...names) => remove(taskId, (member) => names.includes(member.displayName)),
    removeTheHuman: (taskId) => remove(taskId, (member) => member.memberType === 'human'),
    addTheHumanBack: (taskId) =>
      changeRoster(taskId, {
        addMembers: [
          { memberType: 'human', userId: HUMAN_ID, displayName: 'owner', roleDesc: 'decides' },
        ],
      }),
  }
}

/** The program that runs the groups of one case. */
export interface RoomService {
  readonly db: DbClient
  readonly home: string
  readonly send: SendRequest
  readonly room: Room
  /** What went wrong in a step that held a turn: alone, that would only fail the turn. */
  readonly failures: readonly unknown[]
  application(): ProviderHttpApplication
  group(taskId: string): RoomGroup
  /** Stops as the program does when it is told to: whatever is at work is cut short. */
  stops(): Promise<void>
  /** Starts over the same database and folder. `goesOnByItself`: the setting that takes up interrupted tasks is on. */
  startsAnew(options?: { readonly goesOnByItself?: boolean }): Promise<void>
}

/** A group in this program. What the human does here comes back once the task rests again. */
export class RoomGroup extends GroupView {
  constructor(
    private readonly service: RoomService,
    taskId: string,
  ) {
    super(service.db, service.home, taskId)
  }

  private async intents() {
    const { taskExecutionIntents } = tablesOf(this.db)
    const rows = await this.db.select().from(taskExecutionIntents)
    return rows.filter((intent) => intent.taskId === this.taskId)
  }

  /** Waits until nothing is at work and nothing is about to be: the task has ended, or waits for somebody. */
  async rests(): Promise<void> {
    const { applicationWork, runtime } = this.service.application()
    await until('the task rests', async () => {
      // Some time after a member has left, the room looks at the task once more. This is asked first: what a look that
      // is over has started is seen below, and what a look is about to start is not taken from it.
      const work = await applicationWork.drain(Date.now())
      const willLookAgain = !work.drained && WORKGROUP_LATE_KICK_WORK_KIND in work.inFlight
      const intents = await this.intents()
      if (intents.some((intent) => intent.state === 'claimed')) return false
      const status = await this.taskStatus()
      if (status === 'done') return true
      if (willLookAgain) return false
      // The drive is over. The daemon's background worker would now take up what an answer admitted.
      const admitted = intents.find((intent) => intent.state === 'pending')
      if (admitted !== undefined) {
        const { gateContinuation } = runtime.taskExecutionModules
        await gateContinuation({ taskId: this.taskId, continuationRef: admitted.id })
        return false
      }
      return status !== 'pending' && status !== 'running'
    })
    if (this.service.failures.length > 0) throw this.service.failures[0]
  }

  /** Takes up what an answer admitted, as the background worker does; the turns are then at work. */
  async goesOn(): Promise<void> {
    const admitted = (await this.intents()).find((intent) => intent.state === 'pending')
    if (admitted === undefined) throw new Error('nothing was admitted for this task')
    const { gateContinuation } = this.service.application().runtime.taskExecutionModules
    await gateContinuation({ taskId: this.taskId, continuationRef: admitted.id })
  }

  /** The program of the agent's n-th turn has started. */
  async atWork(agent: string, n: number): Promise<void> {
    const trace = join(this.home, 'state', 'trace.jsonl')
    await until(`turn ${n} of ${agent} is at work`, async () => {
      const started = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n') : []
      return started.filter((line) => line.startsWith(`{"agent":"${agent}",`)).length >= n
    })
  }

  /** Lets the turn go on that waits for this file. */
  letGo(file: string): void {
    writeFileSync(join(this.home, 'state', file), '')
  }

  /** What the page of the group shows. */
  async page() {
    const path = `/api/workgroup-tasks/${this.taskId}/room`
    const view = (await this.service.send('GET', path)) as {
      pauseReason: string | null
      gate: { awaitingConfirmation: boolean }
    }
    return {
      status: await this.taskStatus(),
      pauseReason: view.pauseReason,
      canConfirm: view.gate.awaitingConfirmation,
    }
  }

  async answer(questionId: string): Promise<void> {
    await this.service.room.answer(this.taskId, questionId)
    await this.rests()
  }

  async sendFromTheBoard(): Promise<void> {
    await this.service.room.sendFromTheBoard(this.taskId)
    await this.rests()
  }

  async say(body: string): Promise<void> {
    await this.service.room.say(this.taskId, body)
    await this.rests()
  }

  async decide(decision: 'approve' | 'reject'): Promise<void> {
    await this.service.room.decide(this.taskId, decision)
    await this.rests()
  }

  /** Returns what the room is told about the change. */
  async remove(...names: string[]): Promise<readonly string[]> {
    const changes = await this.service.room.remove(this.taskId, ...names)
    await this.rests()
    return changes
  }

  /** Returns what the room is told about the change. */
  async removeTheHuman(): Promise<readonly string[]> {
    const changes = await this.service.room.removeTheHuman(this.taskId)
    await this.rests()
    return changes
  }
}

export function roomGroups(harness: ProviderHarness) {
  /** Opens the application with the agents of the script at hand; what is launched there is up to the body. */
  const withService = async (
    scriptIn: (room: Room) => GroupScript,
    body: (service: RoomService, script: GroupScript) => Promise<void>,
  ): Promise<void> => {
    const home = mkdtempSync(join(tmpdir(), 'aw-wg-room-'))
    const db = harness.db as DbClient
    let running: ProviderHttpApplication | undefined
    const application = (): ProviderHttpApplication => {
      if (running === undefined) throw new Error('the service is stopped')
      return running
    }
    const send: SendRequest = async (method, path, payload) => {
      const { token } = await createSession({ db, userId: HUMAN_ID })
      const response = await application().app.request(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
      const answer: unknown = await response.json()
      if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(answer)}`)
      return answer
    }
    const room = roomOf(db, send)
    const script = scriptIn(room)
    // A step that fails would only fail the turn it holds; the case must see it.
    const failures: unknown[] = []
    const reported =
      <A extends unknown[]>(step: ((...args: A) => Promise<void>) | undefined) =>
      async (...args: A): Promise<void> => {
        try {
          await step?.(...args)
        } catch (error) {
          failures.push(error)
          throw error
        }
      }
    const driver = launchDriver(db, {
      onceStored: reported(script.onceStored),
      beforeStored: reported(script.beforeStored),
      beforeItStops: reported(script.beforeItStops),
    })
    const open = async (config: Readonly<Record<string, unknown>> = {}): Promise<void> => {
      running = await createProviderHttpApplication(harness, {
        token: 'a'.repeat(64),
        opencodeVersion: '1.14.25',
        dbVersion: 1,
        appHome: home,
        config,
        schedulerDriver: {
          ...driver,
          drive: (request) => driver.drive({ ...request, binaryOverride: runtimeCommand(home) }),
        },
      })
    }
    const service: RoomService = {
      db,
      home,
      send,
      room,
      failures,
      application,
      group: (taskId) => new RoomGroup(service, taskId),
      async stops() {
        const stopping = application()
        running = undefined
        await stopping.dispose()
      },
      async startsAnew({ goesOnByItself = false } = {}) {
        // As the program does at its start: first the runs that nobody drives any more, then the tasks it goes on with.
        await reapOrphanRuns(taskRecoveryOperations(db))
        await open({ autoResumeOnBoot: goesOnByItself })
        const { background } = application().runtime.taskExecution
        await background.start({ read: () => loadConfig(join(home, 'config.json')) })
        await background.awaitIdle()
      },
    }
    try {
      writePlan(home, script)
      await open()
      await body(service, script)
    } finally {
      await running?.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  /** Launches the group; the body begins while its first turns are at work. */
  const withRunningRoom = (
    scriptIn: (room: Room) => GroupScript,
    body: (group: RoomGroup, service: RoomService) => Promise<void>,
  ): Promise<void> =>
    withService(scriptIn, async (service, script) => {
      const groupId = await createGroup(service.db, script)
      const task = (await service.send('POST', `/api/workgroups/${groupId}/tasks`, {
        name: 'last-question',
        goal: 'produce alpha',
        scratch: true,
      })) as { id: string }
      await body(service.group(task.id), service)
    })

  /** Launches the group and lets it work until the task rests. */
  const withRoom: typeof withRunningRoom = (scriptIn, body) =>
    withRunningRoom(scriptIn, async (group, service) => {
      await group.rests()
      await body(group, service)
    })

  return { withService, withRunningRoom, withRoom }
}
