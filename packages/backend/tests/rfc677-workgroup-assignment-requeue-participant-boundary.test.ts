// RFC-677 (RFC-294 S17 batch 12, entry F) — collaboration's autonomous clarify dismissal requeues the parked workgroup
// assignments through task-execution's in-transaction participant (`createWorkgroupAssignmentRequeueParticipantInTx`).
//
// The order, read from the source with a negative control on made-up text: per round, node-run cancel → round cancel → requeue,
// all on the transaction callback's handle, the clock read at the call, the frames published after the transaction (RFC-684:
// the callback's steps are session members in `application/clarify/workgroupClarify.ts`, each member builds its participant on
// the transaction in `infrastructure/clarify/roundStore.ts`).
// Behaviour on both providers: the participant runs the same SQL with the same values and changes the same rows as the statement
// it took over; the dismissal's rows, result, frames and statement order; `updated_at` is the call's clock; an enclosing
// transaction's rollback takes the requeue with it.
// That collaboration references no assignment table is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { and, eq, inArray } from 'drizzle-orm'
import {
  buildBatchShardKey,
  type TaskWsMessage,
  type WorkgroupAssignmentStatus,
} from '@agent-workflow/shared'
import { sourceUnit } from './architecture/census'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import { captureTaskFrames, testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { createWorkgroupAssignmentRequeueParticipantInTx } from '@/modules/task-execution/composition'
import type { WorkgroupAssignmentRequeueParticipantInTx } from '@/modules/task-execution/public/participants'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { composeTaskExecutionParticipantBindings } from '@/bootstrap/crossContextClosure'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { mintNodeRun } from '@/modules/task-execution/infrastructure/legacyNodeRunMint'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
// RFC-684: the dismissal moved to collaboration's application (`CONSUMER`), its statements to the round store (`STORE`).
const CONSUMER = 'collaboration/application/clarify/workgroupClarify.ts'
const STORE = 'collaboration/infrastructure/clarify/roundStore.ts'
const FACTORY = 'createWorkgroupAssignmentRequeueParticipantInTx'
const T = 1_788_200_000_000

const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')
const parse = (path: string, text: string) => sourceUnit(path, text).source
const calleeName = (node: ts.CallExpression): string =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ''
function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => each(child, visit))
}

/**
 * The dismissal's per-round steps (RFC-684: the session members the use case calls in the runner's callback), in source
 * order, each with the receiver it is called on, plus where the clock is read and whether the frames are broadcast inside
 * the transaction callback. `null` when the shape is not found.
 */
export function dismissalShape(path: string, text: string) {
  const source = parse(path, text)
  let fn: ts.FunctionDeclaration | undefined
  each(source, (node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'dismissOpenClarifyParksForAutonomous'
    )
      fn = node
  })
  if (fn?.body === undefined) return null
  let callback: ts.ArrowFunction | ts.FunctionExpression | undefined
  each(fn.body, (node) => {
    if (
      callback === undefined &&
      ts.isCallExpression(node) &&
      calleeName(node) === 'dismissal' &&
      node.arguments[0] !== undefined &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    )
      callback = node.arguments[0]
  })
  const handle = callback?.parameters[0]?.name.getText()
  let loop: ts.ForOfStatement | undefined
  if (callback !== undefined)
    each(callback, (node) => {
      if (loop === undefined && ts.isForOfStatement(node)) loop = node
    })
  if (callback === undefined || handle === undefined || loop === undefined) return null
  const receiver = (call: ts.CallExpression): string =>
    ts.isPropertyAccessExpression(call.expression) ? call.expression.expression.getText() : ''
  const steps: string[] = []
  let clock = ''
  each(loop.statement, (node) => {
    if (!ts.isCallExpression(node)) return
    const method = calleeName(node)
    if (method === 'setNodeRunStatus') steps.push(`node-run-cancel:${receiver(node)}`)
    if (method === 'cancelRound') steps.push(`round-cancel:${receiver(node)}`)
    if (method === 'requeueAssignments') {
      steps.push(`requeue:${receiver(node)}`)
      const argument = node.arguments[0]
      if (argument !== undefined && ts.isObjectLiteralExpression(argument))
        for (const property of argument.properties)
          if (ts.isPropertyAssignment(property) && property.name.getText() === 'updatedAt')
            clock = property.initializer.getText()
    }
  })
  let publishesInside = 0
  let publishesAfter = 0
  const inCallback = (node: ts.Node) => node.pos >= callback!.pos && node.end <= callback!.end
  each(fn.body, (node) => {
    if (ts.isCallExpression(node) && calleeName(node) === 'broadcast') {
      if (inCallback(node)) publishesInside++
      else if (node.pos > callback!.end) publishesAfter++
    }
  })
  return { handle, steps, clock, publishesInside, publishesAfter }
}

/**
 * RFC-684: the handle each dismissal session member gives task-execution's participant (or the answer write port's
 * transition), and the handle the runner opens the session on. `null` when the session factory is not found.
 */
export function dismissalSessionHandles(path: string, text: string) {
  const source = parse(path, text)
  let factory: ts.FunctionDeclaration | undefined
  let runner = null as string | null
  each(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'createAutonomousDismissalSession')
      factory = node
    if (
      ts.isCallExpression(node) &&
      calleeName(node) === 'createAutonomousDismissalSession' &&
      node.arguments[1] !== undefined
    )
      runner = node.arguments[1].getText()
  })
  if (factory?.body === undefined) return null
  const members: Record<string, string> = {}
  each(factory.body, (node) => {
    if (!ts.isMethodDeclaration(node) || node.body === undefined) return
    const member = node.name.getText()
    each(node.body, (inner) => {
      if (!ts.isCallExpression(inner)) return
      const name = calleeName(inner)
      if (
        name === 'createHumanGateNodeRunStateParticipantInTx' ||
        name === FACTORY ||
        name === 'createNodeRunQueries'
      )
        members[member] = inner.arguments[0]?.getText() ?? ''
      if (name === 'transition') members[member] = inner.arguments.at(-1)?.getText() ?? ''
    })
  })
  return { members, runner }
}

// Compile time (effective under `bun run typecheck`): the owner's factory is the binding member, bootstrap's composer
// returns the full bindings, and the member takes a transaction and gives the branded participant.
const factoryIsTheBinding =
  createWorkgroupAssignmentRequeueParticipantInTx satisfies TaskExecutionParticipantBindings['createWorkgroupAssignmentRequeueParticipantInTx']
const bootstrapBindsIt = (bindings: ReturnType<typeof composeTaskExecutionParticipantBindings>) =>
  bindings satisfies TaskExecutionParticipantBindings
const memberShape = (
  member: TaskExecutionParticipantBindings['createWorkgroupAssignmentRequeueParticipantInTx'],
  tx: PersistenceTx,
): WorkgroupAssignmentRequeueParticipantInTx => member(tx)

describe('RFC-677 — wiring', () => {
  test('compile-time anchors hold', () => {
    expect(typeof factoryIsTheBinding).toBe('function')
    expect(typeof bootstrapBindsIt).toBe('function')
    expect(typeof memberShape).toBe('function')
  })
})

describe('RFC-677 — per-round order, one handle, the clock at the call, frames after commit', () => {
  test('node-run cancel → round cancel → requeue, on the transaction callback handle', () => {
    expect(dismissalShape(CONSUMER, read(`modules/${CONSUMER}`))).toEqual({
      handle: 'session',
      steps: ['node-run-cancel:session', 'round-cancel:session', 'requeue:session'],
      clock: 'Date.now()',
      publishesInside: 0,
      publishesAfter: 2,
    })
    // RFC-684: each member builds its participant (or runs the transition) on the transaction the runner opened.
    expect(dismissalSessionHandles(STORE, read(`modules/${STORE}`))).toEqual({
      members: {
        parkRunStatus: 'tx',
        setNodeRunStatus: 'tx',
        cancelRound: 'tx',
        requeueAssignments: 'tx',
      },
      runner: 'tx',
    })
  })

  test('negative controls: requeue moved first, the root handle, a stale clock, a frame inside the transaction', () => {
    const useCase = `
      export async function dismissOpenClarifyParksForAutonomous(input, dependencies) {
        await dependencies.rounds.dismissal(async (session) => {
          for (const round of rounds) {
            await dependencies.rounds.setNodeRunStatus(round.runId)
            await session.requeueAssignments({ ids, updatedAt: input.startedAt })
            await session.cancelRound(round.id)
            dependencies.broadcast(input.taskId, frame)
          }
        })
      }`
    expect(dismissalShape('made-up.ts', useCase)).toEqual({
      handle: 'session',
      steps: ['node-run-cancel:dependencies.rounds', 'requeue:session', 'round-cancel:session'],
      clock: 'input.startedAt',
      publishesInside: 1,
      publishesAfter: 0,
    })
    const store = `
      function createAutonomousDismissalSession(db, tx, bindings) {
        return {
          async requeueAssignments(input) {
            return bindings.createWorkgroupAssignmentRequeueParticipantInTx(db).requeue(input)
          },
          async cancelRound(id) {
            await answers.transition(id, 'canceled', db)
          },
        }
      }
      const dismissal = (body) => transactions.run((tx) => body(createAutonomousDismissalSession(db, db, bindings)))`
    expect(dismissalSessionHandles('made-up.ts', store)).toEqual({
      members: { requeueAssignments: 'db', cancelRound: 'db' },
      runner: 'db',
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Behaviour on both providers
// ---------------------------------------------------------------------------------------------------------------------

/** The removed statement, frozen at dfcc4d73 (`collaborationWorkgroupClarify.ts:173-188`), with its inputs as parameters. */
async function headRequeue(
  tx: PersistenceTx,
  input: {
    readonly taskId: string
    readonly assignmentIds: string[]
    readonly to: WorkgroupAssignmentStatus
    readonly resolvedMode: string
    readonly now: number
  },
) {
  const { workgroupAssignments } = tablesOf(tx)
  return tx
    .update(workgroupAssignments)
    .set({
      status: input.to,
      nodeRunId: null,
      ...(input.resolvedMode === 'free_collab' ? { assigneeMemberId: null } : {}),
      updatedAt: input.now,
    })
    .where(
      and(
        inArray(workgroupAssignments.id, input.assignmentIds),
        eq(workgroupAssignments.taskId, input.taskId),
        eq(workgroupAssignments.status, 'awaiting_human'),
      ),
    )
    .returning({ id: workgroupAssignments.id })
}

async function seedTask(db: PersistenceDb, id: string, config: unknown): Promise<void> {
  await workflowFixture(db, { id: `wf-${id}`, name: `wf-${id}`, definition: '{}', builtin: true })
  await taskFixture(db, {
    id,
    name: id,
    workflowId: `wf-${id}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read-wt',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: T,
    workgroupId: 'wg-rfc677',
    workgroupConfigJson: JSON.stringify(config),
  })
}

async function seedAssignment(
  db: PersistenceDb,
  taskId: string,
  id: string,
  status: WorkgroupAssignmentStatus,
  assignee: string | null,
  nodeRunId: string | null = null,
): Promise<void> {
  const { workgroupAssignments } = tablesOf(db)
  await insertOne(db, workgroupAssignments, {
    id,
    taskId,
    round: 1,
    source: 'leader',
    assigneeMemberId: assignee,
    title: `card-${id}`,
    briefMd: 'ask first',
    status,
    nodeRunId,
    createdAt: T,
    updatedAt: T,
  })
}

/** A parked `__wg_clarify__` run with its open self round (the RFC-181 / RFC-669 fixture shape). */
async function seedPark(
  db: PersistenceDb,
  taskId: string,
  roundId: string,
  shard: string | null,
  runStatus: 'awaiting_human' | 'running' = 'awaiting_human',
): Promise<string> {
  const runId = await mintNodeRun(
    db,
    withTargetMintIdentity({
      role: 'synthetic',
      syntheticKind: 'workgroup-host',
      taskId,
      nodeId: '__wg_clarify__',
      status: runStatus,
      cause: 'clarify-park',
      overrides: { identity: { shardKey: shard, startedAt: T } },
    }),
  )
  await insertClarifyRoundRaw(db, {
    id: roundId,
    taskId,
    kind: 'self',
    askingNodeId: '__wg_member__',
    askingNodeRunId: runId,
    askingShardKey: shard,
    intermediaryNodeId: '__wg_clarify__',
    intermediaryNodeRunId: runId,
    loopIter: 0,
    iteration: 0,
    questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
    status: 'awaiting_human',
    createdAt: T,
  })
  return runId
}

async function assignments(db: PersistenceDb, taskIds: readonly string[]) {
  const { workgroupAssignments } = tablesOf(db)
  const rows = await db
    .select()
    .from(workgroupAssignments)
    .where(inArray(workgroupAssignments.taskId, [...taskIds]))
  return rows
    .map((row) => ({ ...row, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function mechanics(
  db: PersistenceDb,
  topic = testTaskRealtimeTopic(),
  participants: TaskExecutionParticipantBindings = taskExecutionParticipants,
) {
  return createCollaborationRuntimeMechanics(db, {
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    taskExecutionParticipants: participants,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    ...epoch2RuntimeTestPorts(db),
    taskLock: o2Ports(db).taskLock,
    upstreamAgents: o2Ports(db).upstreamAgents,
    realtime: topic,
  })
}

/** Every statement one run dispatched on a database (SQL text and bound values, in order). */
async function dispatchedDuring(harness: ProviderDatabaseHarness, run: () => Promise<unknown>) {
  const recording = harness.recordStatements()
  try {
    await run()
  } finally {
    recording.stop()
  }
  return recording.dispatched
}

describeEachProvider(
  'RFC-677 — the participant runs the frozen statement',
  (harness) => {
    async function seedOracle(db: PersistenceDb) {
      await seedTask(db, 'oracle', { mode: 'free_collab', members: [] })
      await seedTask(db, 'oracle-other', { mode: 'free_collab', members: [] })
      await seedAssignment(db, 'oracle', 'a', 'awaiting_human', 'm-a', 'run-a')
      await seedAssignment(db, 'oracle', 'b', 'awaiting_human', 'm-b')
      await seedAssignment(db, 'oracle', 'c', 'running', 'm-c', 'run-c')
      await seedAssignment(db, 'oracle-other', 'd', 'awaiting_human', 'm-d')
    }
    for (const [label, to, mode, ids] of [
      ['leader_worker', 'dispatched', 'leader_worker', ['a']],
      ['free_collab, mixed ids', 'open', 'free_collab', ['b', 'a', 'c', 'd', 'missing']],
      ['no ids', 'dispatched', 'leader_worker', []],
    ] as const) {
      test(`same SQL and values, same RETURNING, same rows: ${label}`, async () => {
        const mine = harness.database(0)
        const head = harness.database(1)
        await seedOracle(mine.db)
        await seedOracle(head.db)
        let returned: readonly string[] = []
        let expected: readonly string[] = []
        const minePlan = await dispatchedDuring(mine, () =>
          databaseSessionFor(mine.db).transaction(async (tx) => {
            returned = await createWorkgroupAssignmentRequeueParticipantInTx(
              tx,
            ).requeueAwaitingHuman({
              taskId: 'oracle',
              assignmentIds: ids,
              to,
              clearAssignee: mode === 'free_collab',
              updatedAt: T + 7,
            })
          }),
        )
        const headPlan = await dispatchedDuring(head, () =>
          databaseSessionFor(head.db).transaction(async (tx) => {
            expected = (
              await headRequeue(tx, {
                taskId: 'oracle',
                assignmentIds: [...ids],
                to,
                resolvedMode: mode,
                now: T + 7,
              })
            ).map((row) => row.id)
          }),
        )
        expect(minePlan).toEqual(headPlan)
        expect(returned).toEqual(expected)
        expect(await assignments(mine.db, ['oracle', 'oracle-other'])).toEqual(
          await assignments(head.db, ['oracle', 'oracle-other']),
        )
      })
    }
  },
  { databaseCount: 2 },
)

describeEachProvider('RFC-677 — the autonomous dismissal', (harness) => {
  test('lw: card dispatched with its assignee, the clock of the call; frames after commit, HEAD-identical', async () => {
    const db = harness.db
    await seedTask(db, 'lw', { members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'lw', 'asg-lw', 'awaiting_human', 'm-coder', 'run-old')
    await seedAssignment(db, 'lw', 'asg-done', 'done', 'm-coder')
    const run = await seedPark(db, 'lw', 'round-lw', 'asg-lw')
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'lw')
    const before = Date.now()
    let result: unknown
    const plan = await dispatchedDuring(harness, async () => {
      result = await mechanics(db, topic).dismissOpenClarifyParksForAutonomous({
        taskId: 'lw',
        mode: 'leader_worker',
      })
    })
    const after = Date.now()
    frames.stop()
    expect(result).toEqual({
      dismissedSessions: 1,
      canceledParkRuns: [{ nodeRunId: run, nodeId: '__wg_clarify__' }],
      requeuedAssignments: [{ id: 'asg-lw', to: 'dispatched' }],
    })
    expect(frames.messages.map((m: TaskWsMessage) => JSON.stringify(m))).toEqual([
      `{"id":-1,"type":"node.status","nodeRunId":"${run}","nodeId":"__wg_clarify__","status":"canceled"}`,
      '{"id":-1,"type":"wg.assignment.updated","assignmentId":"asg-lw","status":"dispatched"}',
    ])
    const rows = await assignments(db, ['lw'])
    expect(
      rows.map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'asg-done', status: 'done', assigneeMemberId: 'm-coder', nodeRunId: null },
      { id: 'asg-lw', status: 'dispatched', assigneeMemberId: 'm-coder', nodeRunId: null },
    ])
    expect(rows[0]!.updatedAt).toBe(T)
    expect(rows[1]!.updatedAt).toBeGreaterThanOrEqual(before)
    expect(rows[1]!.updatedAt).toBeLessThanOrEqual(after)
    // One transaction; per round node run → round → assignments.
    const order = plan
      .map((statement) => statement.sql.toLowerCase())
      .filter((sql) => /^(begin|commit|rollback|update)/.test(sql))
      .map((sql) =>
        sql.startsWith('update')
          ? /update\s+(?:"\w+"\.)?"(\w+)"/.exec(sql)![1]!
          : sql.split(' ')[0]!,
      )
    expect(order).toEqual([
      'begin',
      'node_runs',
      'clarify_rounds',
      'workgroup_assignments',
      'commit',
    ])
  })

  test('an open round whose park run already left awaiting_human: the round is canceled, the card still requeued (bootstrap bindings)', async () => {
    // Implementation gate: the node run is canceled only while it is still parked; the round cancel and the requeue run
    // either way. A dismissal that skipped the requeue here (the card stuck in awaiting_human, no frame) stayed green in
    // every test. This case also runs through the bindings bootstrap composes (`composeTaskExecutionParticipantBindings`
    // via `o2Ports`), so a production composer that binds something else is caught at run time, not only by text.
    const db = harness.db
    await seedTask(db, 'np', { members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'np', 'asg-np', 'awaiting_human', 'm-coder', 'run-old')
    // The run already left the park: it resumed (minted running through the fixture adapter, so no direct write — RFC-395
    // II-a A1 boundary); the dismissal leaves it alone, cancels the round and still requeues the card.
    const run = await seedPark(db, 'np', 'round-np', 'asg-np', 'running')
    const { nodeRuns, clarifyRounds } = tablesOf(db)
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'np')
    const result = await mechanics(
      db,
      topic,
      o2Ports(db).taskExecutionParticipants,
    ).dismissOpenClarifyParksForAutonomous({ taskId: 'np', mode: 'leader_worker' })
    frames.stop()
    expect(result).toEqual({
      dismissedSessions: 1,
      canceledParkRuns: [],
      requeuedAssignments: [{ id: 'asg-np', to: 'dispatched' }],
    })
    expect(frames.messages.map((m: TaskWsMessage) => JSON.stringify(m))).toEqual([
      '{"id":-1,"type":"wg.assignment.updated","assignmentId":"asg-np","status":"dispatched"}',
    ])
    expect(
      (await assignments(db, ['np'])).map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'asg-np', status: 'dispatched', assigneeMemberId: 'm-coder', nodeRunId: null },
    ])
    expect(
      await db
        .select({ status: clarifyRounds.status })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.id, 'round-np')),
    ).toEqual([{ status: 'canceled' }])
    expect(
      await db.select({ status: nodeRuns.status }).from(nodeRuns).where(eq(nodeRuns.id, run)),
    ).toEqual([{ status: 'running' }])
  })

  test('fc from the task config: a batch park opens every card and releases the assignee; msg / null shards none', async () => {
    const db = harness.db
    await seedTask(db, 'fc', { mode: 'free_collab', members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'fc', 'card-a', 'awaiting_human', 'm-coder', 'run-a')
    await seedAssignment(db, 'fc', 'card-b', 'awaiting_human', 'm-coder')
    await seedAssignment(db, 'fc', 'card-c', 'running', 'm-coder', 'run-c')
    await seedPark(
      db,
      'fc',
      'round-batch',
      buildBatchShardKey('m-coder', ['card-a', 'card-b', 'card-c']),
    )
    await seedPark(db, 'fc', 'round-msg', 'msg:m-coder:01AAA')
    await seedPark(db, 'fc', 'round-null', null)
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'fc')
    const result = await mechanics(db, topic).dismissOpenClarifyParksForAutonomous({ taskId: 'fc' })
    frames.stop()
    expect(result.dismissedSessions).toBe(3)
    expect(result.canceledParkRuns).toHaveLength(3)
    expect([...result.requeuedAssignments].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'card-a', to: 'open' },
      { id: 'card-b', to: 'open' },
    ])
    const types = frames.messages.map((m) => m.type)
    expect(types).toEqual([
      'node.status',
      'node.status',
      'node.status',
      'wg.assignment.updated',
      'wg.assignment.updated',
    ])
    const rows = await assignments(db, ['fc'])
    expect(
      rows.map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'card-a', status: 'open', assigneeMemberId: null, nodeRunId: null },
      { id: 'card-b', status: 'open', assigneeMemberId: null, nodeRunId: null },
      { id: 'card-c', status: 'running', assigneeMemberId: 'm-coder', nodeRunId: 'run-c' },
    ])
    // One statement updated both cards: one clock value.
    expect(rows[0]!.updatedAt).toBe(rows[1]!.updatedAt)
    expect(rows[2]!.updatedAt).toBe(T)
  })

  test('an enclosing transaction that rolls back takes the requeue with it (the participant used the caller’s handle)', async () => {
    const db = harness.db
    await seedTask(db, 'nested', { mode: 'leader_worker', members: [] })
    await seedAssignment(db, 'nested', 'asg-n', 'awaiting_human', 'm-coder')
    await seedPark(db, 'nested', 'round-n', 'asg-n')
    const before = await assignments(db, ['nested'])
    const dismissal = mechanics(db)
    await expect(
      databaseSessionFor(db).transaction(async () => {
        const result = await dismissal.dismissOpenClarifyParksForAutonomous({ taskId: 'nested' })
        expect(result.requeuedAssignments).toEqual([{ id: 'asg-n', to: 'dispatched' }])
        throw new Error('rfc677-rollback-probe')
      }),
    ).rejects.toThrow('rfc677-rollback-probe')
    expect(await assignments(db, ['nested'])).toEqual(before)
    const { clarifyRounds } = tablesOf(db)
    const round = await db
      .select({ status: clarifyRounds.status })
      .from(clarifyRounds)
      .where(eq(clarifyRounds.id, 'round-n'))
    expect(round).toEqual([{ status: 'awaiting_human' }])
  })
})
