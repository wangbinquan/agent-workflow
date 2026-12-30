// A workgroup whose turns really run, on top of the task of `questionTurns.ts`, and what a person can do in its room and
// on its board. Shared by `workgroup-question-for-the-leader.test.ts` and
// `workgroup-message-turn-question-holds.test.ts`.
import type { WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import { tablesOf } from '@/platform/persistence/sessionTables'

import type { ProviderHarness } from './eachProvider'
import { patchNodeRunFixture, patchTaskFixture, readNodeRunFixtures } from './model'
import { ASKING_PERSON, PERSON, taskTurns, type Step } from './questionTurns'
import { testTaskCommandContext } from './taskCommandContext'
import { composeTestWorkgroupTaskRoom, roomDocument, roomNotes } from './workgroupTaskRoom'

export const LEADER = '__wg_leader__'
export const MEMBER = '__wg_member__'
export const COMMENT = 'Name the owner too'

/** A card for the writer, and cards for other members. */
export const HAND_OUT = (title: string, others: Readonly<Record<string, string>> = {}): Step => ({
  output: {
    wg_assignments: JSON.stringify(
      Object.entries({ writer: title, ...others }).map(([member, title]) => ({
        member,
        title,
        brief: 'do it',
      })),
    ),
    wg_decision: JSON.stringify({ action: 'continue' }),
  },
})
/** The leader neither ends the work nor hands any out. */
export const WAIT: Step = { output: { wg_decision: JSON.stringify({ action: 'continue' }) } }
export const WORK: Step = { output: { wg_result: JSON.stringify({ summary: 'did the work' }) } }
/** What a member without a leader does first: it puts a task on the list, which it then takes. */
export const TASK: Step = {
  output: { wg_tasks_add: JSON.stringify([{ title: 'alpha', brief: 'do it' }]) },
}
/** What it says of the task it took. */
export const TASK_DONE: Step = {
  output: {
    wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'did the task' }]),
  },
}

/** The person of `questionTurns.ts`, as the commands and the queries of the room take one. */
export const PERSON_IN_THE_ROOM = {
  ...PERSON,
  userId: ASKING_PERSON.userId,
} as unknown as DirectAuthenticatedAuthority

export interface GroupOptions {
  readonly mode?: 'leader_worker' | 'free_collab'
  readonly writer?: readonly Step[]
  /** A second member that works, if there is one. */
  readonly checker?: readonly Step[]
  readonly maxRounds?: number
}

/** The agents in the order they are given (`lead` only where there is a leader), then the person. */
export function groupConfig(
  agents: Readonly<Record<string, string>>,
  completionGate: boolean,
  { mode = 'leader_worker', maxRounds = 10 }: Pick<GroupOptions, 'mode' | 'maxRounds'> = {},
): WorkgroupRuntimeConfig {
  const led = mode === 'leader_worker'
  const member = (id: string) => ({
    id,
    memberType: 'agent' as const,
    agentId: agents[id]!,
    agentName: id,
    userId: null,
    displayName: id,
    roleDesc: id,
  })
  return {
    workgroupId: 'group',
    workgroupName: 'group',
    mode,
    leaderMemberId: led ? 'lead' : null,
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds,
    completionGate,
    clarifyBudget: 3,
    instructions: 'Hand out the work.',
    goal: 'Write alpha.',
    members: [
      ...Object.keys(agents)
        .filter((id) => led || id !== 'lead')
        .map(member),
      {
        id: 'owner',
        memberType: 'human',
        agentId: null,
        agentName: null,
        userId: ASKING_PERSON.userId,
        displayName: 'owner',
        roleDesc: 'decides',
      },
    ],
  }
}

/** What a launch stores of the group in its task. */
export const groupTask = (config: WorkgroupRuntimeConfig) => ({
  snapshot: buildWorkgroupHostSnapshot(config),
  columns: { workgroupId: config.workgroupId, workgroupConfigJson: JSON.stringify(config) },
})

/** Call inside a `describe`: it holds the folder and the runtime of one case. */
export function questionGroup(provider: ProviderHarness) {
  const startTask = taskTurns(provider)

  /** A group after its first drive, whatever that came to. */
  return async function group(
    lead: readonly Step[],
    completionGate: boolean,
    options: GroupOptions = {},
  ) {
    const { writer = [WORK], checker } = options
    const f = await startTask({ lead, writer, ...(checker && { checker }) }, [], (agents) =>
      groupTask(groupConfig(agents, completionGate, options)),
    )
    const room = composeTestWorkgroupTaskRoom(f.db)
    /** What the page of the group shows. */
    const page = async () => {
      const view = roomDocument<{
        pauseReason: string | null
        gate: { awaitingConfirmation: boolean; summary: string | null }
      }>(await room.queries.room(PERSON_IN_THE_ROOM, { taskId: f.taskId }))
      const status: string = (await f.task()).status
      return {
        status,
        pauseReason: view.pauseReason,
        canConfirm: view.gate.awaitingConfirmation,
        summary: view.gate.summary,
      }
    }
    return {
      ...f,
      page,
      /** The runs that hold the place of a confirmation. */
      gateRuns: async () =>
        (await readNodeRunFixtures(f.db, { taskId: f.taskId }))
          .filter((run) => run.rerunCause === 'wg-gate')
          .map((run) => run.status),
      decide: async (decision: 'approve' | 'reject') => {
        const submission = {
          kind: 'json-body' as const,
          body: JSON.stringify({ decision, comment: COMMENT }),
        }
        await room.commands.confirmGate(
          PERSON_IN_THE_ROOM,
          { taskId: f.taskId, submission },
          testTaskCommandContext(),
        )
        await f.goOn()
      },
      /** Answers the round that waits, or the one with this question. */
      answered: async (directive: 'continue' | 'stop' = 'continue', title?: string) => {
        await f.answer(directive, title)
        await f.goOn()
      },
      send: async (question: string) => {
        await f.dispatch(question)
        await f.goOn()
      },
      /** "Send all" on the board. */
      sendAll: async () => {
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
      },
      say: async (body: string) => {
        const submission = { kind: 'json-body' as const, body: JSON.stringify({ body }) }
        await room.commands.postMessage(
          PERSON_IN_THE_ROOM,
          { taskId: f.taskId, submission },
          testTaskCommandContext(),
        )
        await f.goOn()
      },
      /** The tasks of the group, by title. */
      tasks: async (): Promise<Record<string, string>> => {
        const { workgroupAssignments } = tablesOf(f.db)
        const rows = await f.db
          .select({ title: workgroupAssignments.title, status: workgroupAssignments.status })
          .from(workgroupAssignments)
          .where(eq(workgroupAssignments.taskId, f.taskId))
        return Object.fromEntries(rows.map((row) => [row.title, row.status]))
      },
      notes: () => roomNotes(f.db, f.taskId),
      /** Why the leader was run, turn by turn. */
      leaderCauses: async () =>
        (await readNodeRunFixtures(f.db, { taskId: f.taskId }))
          .filter((run) => run.nodeId === LEADER)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .map((run) => run.rerunCause),
      /** An older version opened the confirmation and stopped for the question at once: neither led on. */
      stoppedByAnOlderVersion: () =>
        patchTaskFixture(f.db, { id: f.taskId }, { status: 'awaiting_human' }),
      /** What a service that stops while a program of the group runs leaves behind once it is up again. */
      serviceStopped: async () => {
        for (const run of await readNodeRunFixtures(f.db, { taskId: f.taskId, status: 'failed' }))
          await patchNodeRunFixture(f.db, { id: run.id }, { status: 'interrupted' })
        await patchTaskFixture(f.db, { id: f.taskId }, { status: 'interrupted' })
      },
    }
  }
}
