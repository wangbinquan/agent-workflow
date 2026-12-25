// RFC-679 (RFC-294 S15 batch 3) — what the room's use cases hand the room session, driven through fakes of the session and
// of Task Execution's participant (the application layer takes only ports).
//
// Why this file exists: RFC-679 moved the room's decisions out of its statements. HEAD's requeue statement decided its own
// target (and the cards came from the shard keys inside it); now a domain rule names the cards and their target, the use
// case calls the session only for a non-empty list and announces the cards the statement moved, and the session writes as
// told. Likewise the completion gate's rejected comment is computed at the call site and handed to `decideGate`. The
// rules test pins the domain half and RFC-678's HEAD goldens pin the statements, but the goldens' world has no batch
// shard, no requested card that fails to move and no approval carrying a comment, and their free-collaboration dismissal
// keeps no statement hash — so these hand-overs were pinned by no CI test (implementation gate mutations that passed every
// suite: frames announced for every requested card, the raw shard keys handed to the requeue, an approval comment stored
// as the rejected comment). The same gate found three continuations, unchanged since HEAD, that no CI test pinned either
// (the goldens hash only the room's own statements, not what Task Execution's participant is asked): a post continuing a
// parked or interrupted room from the status it read and as its author, and the dismissed-humans kick continuing from the
// status it reads fresh and as the system user. They are pinned here too.
import { testTaskCommandContext } from './helpers/taskCommandContext'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import {
  buildBatchShardKey,
  buildMsgShardKey,
  decodeTaskWorkgroupConfig,
} from '@agent-workflow/shared'
import { createWorkgroupTaskRoomCommands } from '@/modules/task-execution/application/workgroup/taskRoomCommands'
import type {
  WorkgroupTaskRoomEvent,
  WorkgroupTaskRoomSession,
  WorkgroupTaskRoomTaskParticipantInTx,
  WorkgroupTaskRoomTransactionRunner,
} from '@/modules/task-execution/application/ports/workgroupTaskRoom'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'

const member = (id: string, memberType: 'agent' | 'human', displayName: string, ref: string) => ({
  id,
  memberType,
  agentName: memberType === 'agent' ? displayName : null,
  agentId: memberType === 'agent' ? ref : null,
  userId: memberType === 'human' ? ref : null,
  displayName,
  roleDesc: '',
})

function roomConfig(mode: 'free_collab' | 'leader_worker') {
  return {
    workgroupId: 'wg-1',
    workgroupName: 'squad',
    mode,
    leaderMemberId: mode === 'leader_worker' ? 'm-lead' : null,
    switches: { shareOutputs: false, directMessages: true, blackboard: true },
    maxRounds: 5,
    completionGate: mode === 'leader_worker',
    instructions: '',
    goal: 'ship',
    members: [
      member('m-lead', 'agent', 'lead', 'ag-1'),
      member('m-work', 'agent', 'worker', 'ag-2'),
      member('m-carol', 'human', 'carol', 'u-carol'),
    ],
  }
}

/**
 * The room's commands over a fake session and participant: the task is a running (or gate-parked) room of `mode`; its
 * dismissal hands back `shardKeys`; the requeue moves the requested ids listed in `moved`. Records what the session got.
 */
function fakeRoom(
  mode: 'free_collab' | 'leader_worker',
  options: Readonly<{
    status?: 'running' | 'awaiting_review' | 'awaiting_human' | 'interrupted'
    shardKeys?: readonly string[]
    moved?: readonly string[]
    /** What the dismissed-humans kick reads fresh (its first read only; absent: the task is gone). */
    fresh?: 'awaiting_human' | 'interrupted'
  }> = {},
) {
  const handed: Array<readonly [string, unknown]> = []
  const frames: WorkgroupTaskRoomEvent[] = []
  const workgroupConfig = decodeTaskWorkgroupConfig(JSON.stringify(roomConfig(mode)))
  expect(workgroupConfig.runtime.config).not.toBeNull()
  const status = options.status ?? 'running'
  const shardKeys = options.shardKeys ?? []
  const snapshot = {
    subject: { kind: 'workgroup', sourceId: 'wg-1' },
    id: 't-1',
    name: 'task',
    ownerUserId: 'u-owner',
    status,
    workgroupId: 'wg-1',
    workgroupConfig,
    workflowSnapshot: '{}',
    triggerContextJson: null,
  }
  let loads = 0
  const participant = {
    loadVisible: async () => snapshot,
    load: async () =>
      options.fresh !== undefined && loads++ === 0 ? { ...snapshot, status: options.fresh } : null,
    listHostRuns: async () => [],
    replaceConfig: async () => true,
    dismissOpenClarifyParksForAutonomous: async () => ({
      dismissedSessions: shardKeys.length,
      canceledParkRuns: [],
      assignmentShardKeys: shardKeys,
    }),
    continueTask: async (input: unknown) => {
      handed.push(['continueTask', input])
      return { intentId: 'intent-1', closedHolderIds: [] }
    },
  } as unknown as WorkgroupTaskRoomTaskParticipantInTx
  const session = {
    loadState: async () => ({
      gateStatus: status === 'awaiting_review' ? 'awaiting_confirmation' : 'idle',
      gateSummary: null,
      gateRejectedComment: null,
      pauseReason: null,
      dw: null,
    }),
    resolveAddedAgents: async () => new Map(),
    listMessageIds: () => Promise.resolve([]),
    listAssignments: () => Promise.resolve([]),
    requeueAwaitingHuman: async (input: { readonly assignmentIds: readonly string[] }) => {
      handed.push(['requeueAwaitingHuman', input])
      return input.assignmentIds.filter((id) => (options.moved ?? []).includes(id))
    },
    decideGate: async (input: unknown) => {
      handed.push(['decideGate', input])
      return true
    },
    insertMessage: async () => undefined,
  } as unknown as WorkgroupTaskRoomSession
  const runner: WorkgroupTaskRoomTransactionRunner = (body) => body(session, participant)
  let sequence = 0
  const commands = createWorkgroupTaskRoomCommands(
    {
      work: openApplicationWork(),
      continuation: {
        assertResumable: async () => {},
        canResume: async () => true,
        driveAfterCommit: async () => {},
      },
      activeUsers: { findActiveUserIds: async (ids) => new Set(ids) },
      dynamicWorkflow: {
        validateGenerated: async (_authority, input) => input.definition,
        create: async () => ({ id: 'wf', name: 'wf' }),
      },
      systemUserId: 'system',
      broadcast: (_taskId, event) => frames.push(event),
      now: () => 1_000,
      id: () => `id-${++sequence}`,
      processFactChanges: NO_PROCESS_FACT_CHANGES,
    },
    runner,
  )
  const authority = { user: { id: 'u-owner' } } as never
  const submission = (value: unknown) => ({
    kind: 'json-body' as const,
    body: JSON.stringify(value),
  })
  return { commands, authority, submission, handed, frames }
}

/** One updateConfig that removes the room's last human; what the requeue got and which cards were announced. */
async function dismiss(
  mode: 'free_collab' | 'leader_worker',
  shardKeys: readonly string[],
  moved: readonly string[],
) {
  const room = fakeRoom(mode, { shardKeys, moved })
  await room.commands.updateConfig(
    room.authority,
    {
      taskId: 't-1',
      submission: room.submission({ removeMemberIds: ['m-carol'] }),
    },
    testTaskCommandContext(),
  )
  return {
    requeues: room.handed
      .filter(([name]) => name === 'requeueAwaitingHuman')
      .map(([, input]) => input),
    cards: room.frames.filter((frame) => frame.type === 'wg.assignment.updated'),
  }
}

describe('RFC-679 the room use case wires the dismissal requeue', () => {
  test('free collaboration: the expanded card ids, once each in first-seen order, go back on the list without their assignee; only the moved cards are announced', async () => {
    const { requeues, cards } = await dismiss(
      'free_collab',
      [
        'asg-a',
        buildMsgShardKey('m-work', 'msg-1'),
        buildBatchShardKey('m-work', ['asg-b', 'asg-a', 'asg-ghost']),
        'asg-b',
      ],
      ['asg-a', 'asg-b'],
    )
    expect(requeues).toEqual([
      {
        taskId: 't-1',
        assignmentIds: ['asg-a', 'asg-b', 'asg-ghost'],
        status: 'open',
        clearAssignee: true,
        now: 1_000,
      },
    ])
    expect(cards).toEqual([
      { type: 'wg.assignment.updated', assignmentId: 'asg-a', status: 'open' },
      { type: 'wg.assignment.updated', assignmentId: 'asg-b', status: 'open' },
    ])
  })

  test('leader-worker: the cards go back to their assignee, dispatched', async () => {
    const { requeues, cards } = await dismiss('leader_worker', ['asg-c'], ['asg-c'])
    expect(requeues).toEqual([
      {
        taskId: 't-1',
        assignmentIds: ['asg-c'],
        status: 'dispatched',
        clearAssignee: false,
        now: 1_000,
      },
    ])
    expect(cards).toEqual([
      { type: 'wg.assignment.updated', assignmentId: 'asg-c', status: 'dispatched' },
    ])
  })

  test('a dismissal that hands back only message shards (or nothing) issues no requeue', async () => {
    expect(
      (await dismiss('free_collab', [buildMsgShardKey('m-work', 'msg-1')], [])).requeues,
    ).toEqual([])
    expect((await dismiss('leader_worker', [], [])).requeues).toEqual([])
  })
})

describe('RFC-679 the room use case decides the completion gate it hands the session', () => {
  test('an approval stores no comment, even when it carries one; a rejection stores its trimmed comment', async () => {
    const decided: unknown[] = []
    for (const decision of [
      { decision: 'approve', comment: 'looks good' },
      { decision: 'reject', comment: '  redo the tests  ' },
    ]) {
      const room = fakeRoom('leader_worker', { status: 'awaiting_review' })
      await room.commands.confirmGate(
        room.authority,
        {
          taskId: 't-1',
          submission: room.submission(decision),
        },
        testTaskCommandContext(),
      )
      decided.push(
        ...room.handed.filter(([name]) => name === 'decideGate').map(([, input]) => input),
      )
    }
    expect(decided).toEqual([
      { taskId: 't-1', gateStatus: 'approved', gateRejectedComment: null, now: 1_000 },
      { taskId: 't-1', gateStatus: 'rejected', gateRejectedComment: 'redo the tests', now: 1_000 },
    ])
  })
})

describe('RFC-679 the room use cases continue the task they read', () => {
  const continued = (handed: ReadonlyArray<readonly [string, unknown]>) =>
    handed.filter(([name]) => name === 'continueTask').map(([, input]) => input)
  // RFC-722: the continuation's identity carries the command context's correlation id and, as its cause, its operation
  // id (three distinct ids, so a swap shows); the operation ref and the per-call event group stay the room's.
  const context = Object.freeze({
    ...testTaskCommandContext(),
    operation: Object.freeze({
      ...testTaskCommandContext().operation,
      operationId: 'operation-rfc722',
      correlationId: 'correlation-rfc722',
      causationId: 'cause-rfc722',
    }),
  })

  test('a post to a parked or interrupted room continues it from the status it read, as its author', async () => {
    for (const status of ['awaiting_human', 'interrupted'] as const) {
      const room = fakeRoom('free_collab', { status })
      await room.commands.postMessage(
        room.authority,
        {
          taskId: 't-1',
          submission: room.submission({ body: 'hello' }),
        },
        context,
      )
      expect(continued(room.handed)).toEqual([
        {
          taskId: 't-1',
          expectedStatus: status,
          actorUserId: 'u-owner',
          occurredAt: 1_000,
          identity: {
            operationRef: 'workgroup-task-room.post-message.v1',
            eventGroupId: 'id-2',
            eventGroupOrdinal: 0,
            correlationRef: 'correlation-rfc722',
            causationRef: 'operation-rfc722',
          },
        },
      ])
    }
  })

  test('after the last human leaves, the kick continues a room still parked from the status it reads fresh, as the system user', async () => {
    const room = fakeRoom('free_collab', { fresh: 'interrupted' })
    await room.commands.updateConfig(
      room.authority,
      {
        taskId: 't-1',
        submission: room.submission({ removeMemberIds: ['m-carol'] }),
      },
      context,
    )
    // The update itself does not continue a running room; the immediate kick does (the late one reads the task gone).
    expect(continued(room.handed)).toEqual([
      {
        taskId: 't-1',
        expectedStatus: 'interrupted',
        actorUserId: 'system',
        occurredAt: 1_000,
        identity: {
          operationRef: 'workgroup-task-room.dismissed-humans-kick.v1',
          eventGroupId: 'id-2',
          eventGroupOrdinal: 0,
          // RFC-722: the kick runs for the configuration update, with its context.
          correlationRef: 'correlation-rfc722',
          causationRef: 'operation-rfc722',
        },
      },
    ])
  })
})
