import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import type { projectNodeRunReadFacts } from '@/modules/task-execution/infrastructure/nodeRunSnapshot'
import { taskAggregateWrite } from '@/modules/task-execution/infrastructure/taskDefinitionWriteParticipant'
// Target fixture mint order; missing seq is covered only by conversion/rejection tests.
let fixtureRunSequence = 0
import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { o2Ports } from './helpers/o2Closure'
// RFC-172 route 2 — the (home, shardKey) dispatch/mint re-keying that lets a workgroup MEMBER's
// human clarify answer round-trip to the correct member assignment (all members share the one
// __wg_member__ host node, separated only by node_runs.shard_key). design §6 (S0–S6).
//
// Locks the golden-lock invariant throughout: every non-workgroup path derives shardKey === null,
// so a `(home, null)` composite key collapses byte-for-byte to today's home-only behavior.

import {
  clarifyRoundFixture,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { resolve } from 'node:path'
import { monotonicFactory } from 'ulid'
import { readFileSync } from 'node:fs'
import type { WorkflowDefinition, WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { derivedSupersededIds, expectFencedToAbandoned } from './helpers/nodeRunSupersession'
// RFC-395 II-a: exercise the surviving production builders and constant leaf.
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import { WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID } from '@agent-workflow/shared'
import { IN_FLIGHT, lineage, sendQuestions } from './helpers/questionTurns'
import {
  buildFrontierMintPlan,
  createManualTaskQuestion,
  dispatchTaskQuestions,
  reassignTaskQuestion,
  resolveEntryShardKeys,
} from './helpers/questionUseCases'
import { rejectionOf } from './helpers/rejectionOf'
import { hasOpenDispatchedEntryOnHome } from '@/modules/collaboration/application/clarify/rerunLedger'
import { createNodeRunMintParticipantInTx } from '../src/modules/task-execution/infrastructure/nodeRunMintParticipant'
import { withTaskExecutionWrite } from '../src/modules/task-execution/infrastructure/ownedTaskExecution'
// Monotonic so seed ORDER == id ORDER — several shard tests depend on "the run seeded last is the
// freshest" (the shard-blind lineage window picks by ULID id; a same-ms random ULID would break it).
const ulid = monotonicFactory()

const MIN_DEF = {
  $schema_version: 1,
  inputs: [],
  nodes: [],
  edges: [],
} as unknown as WorkflowDefinition

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  await workflowFixture(db, { id: `wf_${taskId}`, name: 'stub', definition: '{}' })
  await taskFixture(db, {
    id: taskId,
    name: 'fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/aw-rfc172',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
}

async function seedNodeRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  over: { retryIndex?: number; shardKey?: string; status?: string; mergeState?: string } = {},
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: (over.status ?? 'done') as 'done',
    retryIndex: over.retryIndex ?? 0,
    iteration: 0,
    ...(over.shardKey !== undefined ? { shardKey: over.shardKey } : {}),
    ...(over.mergeState !== undefined ? { mergeState: over.mergeState as 'isolating' } : {}),
  })
  return id
}

/** Insert a clarify round (+ its FK-referenced node_runs) keyed by intermediaryNodeRunId. */
async function seedRound(
  db: PersistenceDb,
  taskId: string,
  intermediaryNodeRunId: string,
  askingShardKey: string | null,
): Promise<void> {
  const askingRunId = await seedNodeRun(db, taskId, '__wg_member__')
  await clarifyRoundFixture(db, {
    id: ulid(),
    taskId,
    kind: 'self',
    askingNodeId: '__wg_member__',
    askingNodeRunId: askingRunId,
    intermediaryNodeId: '__wg_clarify__',
    intermediaryNodeRunId,
    iteration: 0,
    questions: '[]',
    answers: '[]',
    directive: 'continue',
    status: 'answered',
    answeredAt: Date.now(),
    ...(askingShardKey !== null ? { askingShardKey } : {}),
  })
}

/** Insert a task_question and return the full row (what dispatchTaskQuestions passes around). */
async function seedEntry(
  db: PersistenceDb,
  taskId: string,
  e: {
    originNodeRunId: string
    sourceKind: 'self' | 'manual'
    /** 'designer': the handler that the question was given to. */
    roleKind?: 'designer'
    sealed?: boolean
    /** in-flight seed: an already-dispatched entry (dispatched_at + trigger_run_id → its rerun). */
    dispatchedAt?: number
    /** the node it is for, when that is not a member. */
    target?: string
    triggerRunId?: string
  },
) {
  const id = ulid()
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id,
    taskId,
    originNodeRunId: e.originNodeRunId,
    questionId: 'q',
    questionTitle: 'q',
    sourceKind: e.sourceKind,
    roleKind: e.roleKind ?? 'self',
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: e.target ?? WG_MEMBER_NODE_ID,
    // dispatch readiness gate (§5.2.11): a clarify-derived entry must be sealed before dispatch.
    sealedAt: e.sealed ? Date.now() : null,
    ...(e.dispatchedAt !== undefined ? { dispatchedAt: e.dispatchedAt, dispatchedBy: 'u1' } : {}),
    ...(e.triggerRunId !== undefined ? { triggerRunId: e.triggerRunId } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return (await db.select().from(taskQuestions).where(eq(taskQuestions.id, id)))[0]!
}

/** A minimal 2-agent workgroup config; buildWorkgroupHostSnapshot turns it into the 3-node host
 *  snapshot (__wg_leader__ / __wg_member__ / __wg_clarify__) all members share. */
const WG_CONFIG: WorkgroupRuntimeConfig = {
  workgroupId: 'wg1',
  workgroupName: 'squad',
  mode: 'leader_worker',
  leaderMemberId: 'm-lead',
  switches: { shareOutputs: true, directMessages: false, blackboard: false },
  maxRounds: 10,
  completionGate: false,
  instructions: '',
  goal: 'g',
  members: [
    {
      id: 'm-lead',
      memberType: 'agent',
      agentName: 'wg-lead',
      userId: null,
      displayName: 'lead',
      roleDesc: '',
    },
    {
      id: 'm-coder',
      memberType: 'agent',
      agentName: 'wg-coder',
      userId: null,
      displayName: 'coder',
      roleDesc: '',
    },
  ],
}

/** Seed a task whose workflow snapshot IS the workgroup host snapshot, so __wg_member__ is a real
 *  (clarify-channel-only → upstream-free) frontier node dispatchTaskQuestions can mint against.
 *  workgroupId + config are set so `isTurnEngineWorkgroupTask` is true — the R2-T5 ban is gated on
 *  it (an ordinary workflow with a coincidentally-named node must NOT trip the ban). */
async function seedWorkgroupTask(
  db: PersistenceDb,
  taskId: string,
  more: Partial<Parameters<typeof taskFixture>[1]> = {},
): Promise<void> {
  await workflowFixture(db, { id: `wf_${taskId}`, name: 'stub', definition: '{}' })
  await taskFixture(db, {
    id: taskId,
    name: 'wg-fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: JSON.stringify(buildWorkgroupHostSnapshot(WG_CONFIG)),
    repoPath: '/tmp/aw-rfc172-wg',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    workgroupId: WG_CONFIG.workgroupId,
    workgroupConfigJson: JSON.stringify(WG_CONFIG),
    ...more,
  })
}

/** Seed an ORDINARY (non-workgroup) task whose snapshot has an agent node literally named
 *  '__wg_member__' — the P2 case: the R2-T5 ban must NOT fire here (no shard ambiguity). */
async function seedOrdinaryTaskWithMemberNamedNode(
  db: PersistenceDb,
  taskId: string,
): Promise<void> {
  const def = {
    $schema_version: 1,
    inputs: [],
    nodes: [{ id: '__wg_member__', kind: 'agent-single', agentName: 'a' }],
    edges: [],
  }
  await workflowFixture(db, { id: `wf_${taskId}`, name: 'stub', definition: '{}' })
  await taskFixture(db, {
    id: taskId,
    name: 'ordinary-fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc172-ord',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    // NO workgroupId → isTurnEngineWorkgroupTask=false → ban skipped.
  })
}

describeEachProvider('RFC-172 S0 — resolveEntryShardKeys', (harness) => {
  test('clarify entries resolve to their round asking_shard_key; manual → null', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const originA = await seedNodeRun(db, taskId, '__wg_clarify__')
    const originB = await seedNodeRun(db, taskId, '__wg_clarify__')
    await seedRound(db, taskId, originA, 'assign-A')
    await seedRound(db, taskId, originB, 'assign-B')
    const entryA = await seedEntry(db, taskId, { originNodeRunId: originA, sourceKind: 'self' })
    const entryB = await seedEntry(db, taskId, { originNodeRunId: originB, sourceKind: 'self' })
    // manual §15: synthetic origin (a real node_run to satisfy FK), NO clarify round → null
    const manualOrigin = await seedNodeRun(db, taskId, '__wg_member__')
    const entryM = await seedEntry(db, taskId, {
      originNodeRunId: manualOrigin,
      sourceKind: 'manual',
    })

    const byId = await resolveEntryShardKeys(db, [entryA, entryB, entryM])
    expect(byId.get(entryA.id)).toBe('assign-A')
    expect(byId.get(entryB.id)).toBe('assign-B')
    expect(byId.get(entryM.id)).toBeNull()
  })

  test('golden-lock: a self entry whose round has NULL asking_shard_key resolves to null', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedNodeRun(db, taskId, '__wg_clarify__')
    await seedRound(db, taskId, origin, null) // 普通 agent-single self round
    const entry = await seedEntry(db, taskId, { originNodeRunId: origin, sourceKind: 'self' })
    const byId = await resolveEntryShardKeys(db, [entry])
    expect(byId.get(entry.id)).toBeNull()
  })

  // The shard of a round is the asker's. The leader, which a member's question was given to, never ran on it: looking
  // for such a run refused every dispatch of the question.
  test("the handler that a member's question was given to is not on the asker's shard", async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedNodeRun(db, taskId, '__wg_clarify__')
    await seedRound(db, taskId, origin, 'assign-A')
    const asker = await seedEntry(db, taskId, { originNodeRunId: origin, sourceKind: 'self' })
    const handler = await seedEntry(db, taskId, {
      originNodeRunId: origin,
      sourceKind: 'self',
      roleKind: 'designer',
    })
    const byId = await resolveEntryShardKeys(db, [asker, handler])
    expect([byId.get(asker.id), byId.get(handler.id)]).toEqual(['assign-A', null])
  })

  test('empty input → empty map (no query)', async () => {
    const db = harness.db
    expect((await resolveEntryShardKeys(db, [])).size).toBe(0)
  })
})

describeEachProvider('RFC-172 S3 — buildFrontierMintPlan shard scoping', (harness) => {
  test('shardKey scopes the inheritance source + retry lineage AND overwrites the rerun shard_key', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    // Member A ran once (retry 0); member B ran 6 times (retry 5) and is the GLOBAL freshest run.
    await seedNodeRun(db, taskId, '__wg_member__', { shardKey: 'shard-A', retryIndex: 0 })
    await seedNodeRun(db, taskId, '__wg_member__', { shardKey: 'shard-B', retryIndex: 5 })

    // Scoped to shard-A: inherit ONLY shard-A's lineage → retry_index = A's max(0)+1 = 1 (NOT the
    // global max 5+1=6), and the rerun's shard_key is OVERWRITTEN to shard-A (P1-1: A never
    // inherits B's shard).
    const planA = await buildFrontierMintPlan(
      db,
      taskExecutionParticipants,
      taskId,
      '__wg_member__',
      null,
      'clarify-answer',
      MIN_DEF,
      'shard-A',
    )
    expect(planA.shardKey).toBe('shard-A')
    expect(planA.input.overrides?.identity?.shardKey).toBe('shard-A')
    expect(planA.input.retryIndex).toBe(1)

    // Golden-lock: undefined = shard-blind → inherit the GLOBAL freshest across ALL shards, retry =
    // max(0,5)+1 = 6 (both are top-level, deterministic), shard_key INHERITED (never overwritten),
    // plan.shardKey collapses to null. Which run is "freshest" is the existing pickFreshestRun
    // tiebreak (id order — non-deterministic for same-ms ULIDs), so assert only that the shard was
    // inherited from a real run, not overwritten/nulled.
    const planGlobal = await buildFrontierMintPlan(
      db,
      taskExecutionParticipants,
      taskId,
      '__wg_member__',
      null,
      'clarify-answer',
      MIN_DEF,
      undefined,
    )
    expect(planGlobal.shardKey).toBeNull()
    // inherited from a real run, not overwritten/nulled (the inherited row stays on the input,
    // so a boolean === check keeps this type-safe under tsc — no toContain(string|null) overload).
    const inheritedShard = planGlobal.input.inheritFrom?.shardKey
    expect(inheritedShard === 'shard-A' || inheritedShard === 'shard-B').toBe(true)
    expect(planGlobal.input.retryIndex).toBe(6)
  })
})

// S2a wires the shard split into dispatchTaskQuestions' mint loop + reruns mapping. The full
// two-shards → two-reruns integration (workgroup host snapshot end-to-end) lands in S5; this
// source-lock guards the wiring from a silent refactor drop in the meantime.
describe('RFC-172 S2a — dispatch mint-loop shard wiring (source lock)', () => {
  const SRC = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      // RFC-689: the question dispatch moved to collaboration's application layer (reads through its read port).
      'application',
      'questions',
      'questionDispatch.ts',
    ),
    'utf8',
  )
  test('mint loop resolves + splits by shard; reruns map filters entryIds by shard', () => {
    // each frontier node fans out one mint per distinct dispatched-entry shard …
    expect(SRC).toContain('const entryShardById = await resolveEntryShardKeys(reads, batchEntries)')
    expect(SRC).toContain('[...frontier].flatMap((nodeId) => {')
    // … null shard passed as undefined (never null — else manual-to-member regresses) …
    expect(SRC).toContain('sk === null ? undefined : sk')
    // … and each entry maps to ITS shard's rerun.
    expect(SRC).toContain('shardOf(entry) === plan.shardKey')
  })
})

// S5 — the end-to-end proof S2a's source-lock stands in for: drive TWO member self-clarify answers
// (asking_shard_key A / B on the ONE __wg_member__ host node) through the real dispatchTaskQuestions
// pipeline and assert each answer round-trips to ITS OWN member assignment — the bug this whole RFC
// exists to kill (member B's answer must NOT ride member A's rerun). The null-shard golden lock (a
// non-workgroup self dispatch still mints exactly one rerun) is covered by the entire rfc128-p5-bc
// suite — every one of its self dispatches carries shardOf → null and still expects one rerun.
describeEachProvider(
  'RFC-172 S5 — two member shards dispatch to two shard-correct reruns (end-to-end)',
  (harness) => {
    const actor = { userId: 'u1', role: 'owner' as const }

    test('each member self-answer mints a rerun on ITS OWN shard; entryIds never cross members', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // Two assignments share __wg_member__, separated only by shard_key. Each has a PRIOR run
      // (assertSafeFrontierTarget's runnable proof + the scoped inheritance source) …
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-A' })
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B' })
      // … and a sealed, answered self clarify round whose intermediary clarify run is the entry origin
      // resolveEntryShardKeys joins back to (→ asking_shard_key).
      const originA = await seedNodeRun(db, taskId, '__wg_clarify__')
      const originB = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, originA, 'assign-A')
      await seedRound(db, taskId, originB, 'assign-B')
      const entryA = await seedEntry(db, taskId, {
        originNodeRunId: originA,
        sourceKind: 'self',
        sealed: true,
      })
      const entryB = await seedEntry(db, taskId, {
        originNodeRunId: originB,
        sourceKind: 'self',
        sealed: true,
      })

      const res = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [entryA.id, entryB.id],
        actor,
      )

      // TWO reruns minted — one per shard, NOT one collapsed rerun for the shared node.
      expect(res.reruns.length).toBe(2)
      const byShard = new Map<string | null, { entryIds: string[]; nodeId: string }>()
      for (const r of res.reruns) {
        const { nodeRuns } = tablesOf(db)
        const run = (await db.select().from(nodeRuns).where(eq(nodeRuns.id, r.nodeRunId)))[0]
        byShard.set(run?.shardKey ?? null, { entryIds: r.entryIds, nodeId: r.targetNodeId })
      }
      // Each assignment got its OWN rerun on __wg_member__ …
      expect(byShard.get('assign-A')?.nodeId).toBe(WG_MEMBER_NODE_ID)
      expect(byShard.get('assign-B')?.nodeId).toBe(WG_MEMBER_NODE_ID)
      // … carrying ONLY its own member's entry (the core anti-crosstalk invariant).
      expect(byShard.get('assign-A')?.entryIds).toEqual([entryA.id])
      expect(byShard.get('assign-B')?.entryIds).toEqual([entryB.id])
      // Both entries stamped dispatched, neither deferred.
      expect([...res.dispatchedEntryIds].sort()).toEqual([entryA.id, entryB.id].sort())
      expect(res.deferred).toEqual([])
    })
  },
)

// R2-T5 — a manual question (§15) has no clarify round, so resolveEntryShardKeys maps it to null;
// dispatched at __wg_member__ it would inherit the global-freshest member's shard and hijack that
// assignment. The ban is enforced at EVERY point a manual target is set/moved/used: create +
// reassign (application/questions/taskQuestionBoard.ts) + dispatch backstop (application/questions/questionDispatch.ts, for
// pre-upgrade rows).
// It is GATED on the task actually being a turn-engine workgroup — an ordinary workflow with a node
// coincidentally named __wg_member__ has no shard ambiguity and stays allowed (Codex impl-gate P2).
describeEachProvider(
  'RFC-172 R2-T5 — manual question cannot target the shared __wg_member__ host node',
  (harness) => {
    const actor = { userId: 'u1', role: 'owner' as const }

    test('create(target=__wg_member__) on a workgroup task → rejected, nothing inserted', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // __wg_member__ HAS a prior run, so this is NOT the never-run rejection — it is the R2-T5 guard.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-A' })
      let threw: unknown = null
      try {
        await createManualTaskQuestion(
          db,
          taskExecutionParticipants,
          taskId,
          { title: 't', body: 'b', targetNodeId: WG_MEMBER_NODE_ID },
          actor,
          o2Ports(db).taskLock,
          epoch2RuntimeTestPorts(db).historyRestrictions,
          composeCollaborationTaskRolePolicy(),
        )
      } catch (e) {
        threw = e
      }
      expect((threw as { code?: string }).code).toBe('manual-question-workgroup-member-target')
      const { taskQuestions } = tablesOf(db)
      const rows = await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId))
      expect(rows.length).toBe(0)
    })

    test('P2: create(target=__wg_member__) on an ORDINARY workflow → ALLOWED (no shard ambiguity)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedOrdinaryTaskWithMemberNamedNode(db, taskId)
      // The node has a prior run (manual reruns its handler); NOT a workgroup task → ban skipped.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const { id } = await createManualTaskQuestion(
        db,
        taskExecutionParticipants,
        taskId,
        { title: 't', body: 'b', targetNodeId: WG_MEMBER_NODE_ID },
        actor,
        o2Ports(db).taskLock,
        epoch2RuntimeTestPorts(db).historyRestrictions,
        composeCollaborationTaskRolePolicy(),
      )
      const { taskQuestions } = tablesOf(db)
      const row = (await db.select().from(taskQuestions).where(eq(taskQuestions.id, id)))[0]
      expect(row?.overrideTargetNodeId).toBe(WG_MEMBER_NODE_ID) // created, not rejected
    })

    test('P1: reassign a leader-targeted manual onto __wg_member__ → rejected (bypass closed)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // Both host nodes have prior runs so neither hits the never-run gate.
      await seedNodeRun(db, taskId, '__wg_leader__')
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-A' })
      // Manual created for the leader (singleton, shard null) — allowed.
      const { id } = await createManualTaskQuestion(
        db,
        taskExecutionParticipants,
        taskId,
        { title: 't', body: 'b', targetNodeId: '__wg_leader__' },
        actor,
        o2Ports(db).taskLock,
        epoch2RuntimeTestPorts(db).historyRestrictions,
        composeCollaborationTaskRolePolicy(),
      )
      // …then MOVED onto the shared member node → the R2-T5 reassign guard rejects.
      let threw: unknown = null
      try {
        await reassignTaskQuestion(db, taskExecutionParticipants, id, WG_MEMBER_NODE_ID, actor)
      } catch (e) {
        threw = e
      }
      expect((threw as { code?: string }).code).toBe('manual-question-workgroup-member-target')
      const { taskQuestions } = tablesOf(db)
      // target unchanged (reassign failed before the update tx).
      const row = (await db.select().from(taskQuestions).where(eq(taskQuestions.id, id)))[0]
      expect(row?.overrideTargetNodeId).toBe('__wg_leader__')
    })

    test('P1: dispatch backstop — a pre-upgrade manual@__wg_member__ row is refused, not hijacked', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // Two member runs (a global-freshest exists to be hijacked); a manual row already targeting the
      // shared node — hand-seeded to simulate a row created BEFORE the create/reassign guards existed.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-A' })
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B', retryIndex: 3 })
      const origin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const manual = await seedEntry(db, taskId, {
        originNodeRunId: origin,
        sourceKind: 'manual',
        sealed: true,
      })
      let threw: unknown = null
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [manual.id], actor)
      } catch (e) {
        threw = e
      }
      // the backstop rejects ANY shard-less entry at __wg_member__ (manual is always null-shard).
      expect((threw as { code?: string }).code).toBe('workgroup-member-shardless-dispatch')
      const { taskQuestions } = tablesOf(db)
      // NOT dispatched — no rerun minted (would-be hijack prevented).
      const row = (await db.select().from(taskQuestions).where(eq(taskQuestions.id, manual.id)))[0]
      expect(row?.dispatchedAt).toBeNull()
    })

    test('source lock: guards gate on task subject and launch mode + literal matches WG_MEMBER_NODE_ID', () => {
      // WG_MEMBER_NODE_ID is the source of truth; the guards hard-code its value to dodge the import
      // cycle (workgroupLaunch pulls in heavy services). If the constant is renamed, this catches it.
      expect(WG_MEMBER_NODE_ID).toBe('__wg_member__')
      const SVC = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'collaboration',
          // RFC-688: the board's create / reassign guards moved to collaboration's application.
          'application',
          'questions',
          'taskQuestionBoard.ts',
        ),
        'utf8',
      )
      expect(SVC).toContain("if (target !== '__wg_member__') return")
      expect(SVC.replace(/\s+/g, ' ')).toContain(
        'isTurnEngineTaskSubject(taskSubjectFromDefinition(task), task.workgroupConfig?.launch.mode)',
      ) // P2 gating
      expect(SVC).toContain('manual-question-workgroup-member-target')
      const DISP = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'collaboration',
          // RFC-689: the dispatch backstop moved with the question dispatch to collaboration's application.
          'application',
          'questions',
          'questionDispatch.ts',
        ),
        'utf8',
      )
      // dispatch backstop: any shard-less entry at __wg_member__ on a turn-engine workgroup → reject.
      expect(DISP).toContain("effectiveTarget(e) === '__wg_member__'")
      expect(DISP).toContain('workgroup-member-shardless-dispatch')
      expect(DISP.replace(/\s+/g, ' ')).toContain(
        'isTurnEngineTaskSubject( taskSubjectFromDefinition(taskRow), taskRow.workgroupConfig?.launch.mode, )',
      )
    })
  },
)

// T5 — the in-flight dispatch gate (findWhatWasSentBefore / findOpenDispatchTarget) keys on the
// (target, SHARD) a batch mints, not the target node alone. Two workgroup members share the ONE
// __wg_member__ host node; member A's in-flight clarify rerun (shard A) must NOT block member B's
// clarify-answer dispatch (shard B). Same shard still serializes. Golden-lock: non-workgroup batches
// resolve every shard to null → {target → {null}} → the gate is byte-identical to today.
describeEachProvider(
  'RFC-172b T5 — in-flight gate is per-(target, shard); sibling members do not block',
  (harness) => {
    const actor = { userId: 'u1', role: 'owner' as const }

    /** member `shard` DISPATCHED with an in-flight (pending) rerun — the obligation the gate reads. */
    async function seedInFlight(db: PersistenceDb, taskId: string, shard: string): Promise<void> {
      const clarify = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarify, shard)
      const rerun = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, {
        shardKey: shard,
        status: 'pending',
      })
      await seedEntry(db, taskId, {
        originNodeRunId: clarify,
        sourceKind: 'self',
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: rerun,
      })
    }

    /** a fresh, sealed, UNDISPATCHED member answer on `shard`. */
    async function seedFresh(db: PersistenceDb, taskId: string, shard: string) {
      const clarify = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarify, shard)
      return seedEntry(db, taskId, { originNodeRunId: clarify, sourceKind: 'self', sealed: true })
    }

    test('member A in-flight (shard A) does NOT block member B dispatch (shard B) → mints B rerun', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // member B's prior run first (lower id → clean shard-B inheritance), then member A in-flight.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B' })
      await seedInFlight(db, taskId, 'assign-A')
      const entryB = await seedFresh(db, taskId, 'assign-B')

      // the (target, shard) SKIP excludes member A (shard A ∉ mint {B}) — deterministic, independent
      // of run topology — so B dispatches through the sibling's in-flight rerun.
      const res = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [entryB.id],
        actor,
      )
      expect(res.reruns.length).toBe(1)
      const { nodeRuns } = tablesOf(db)
      const run = (
        await db.select().from(nodeRuns).where(eq(nodeRuns.id, res.reruns[0]!.nodeRunId))
      )[0]
      expect(run?.shardKey).toBe('assign-B')
    })

    test('SAME shard still serializes — member A in-flight (shard A) blocks another shard-A dispatch', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // in-flight rerun (shard A) is ALSO the frontier-safe prior run; NO extra shard-A done run
      // (a higher-id shard-A done would mask the anchor and wrongly release the block).
      await seedInFlight(db, taskId, 'assign-A')
      const entryA2 = await seedFresh(db, taskId, 'assign-A')

      let threw: unknown = null
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [entryA2.id], actor)
      } catch (e) {
        threw = e
      }
      expect((threw as { code?: string }).code).toBe('task-question-node-dispatch-in-flight')
    })

    // In a workflow that member's part would be held back, and sent on by itself after the rerun (2026-12-31). Nobody does
    // that in a workgroup whose members take turns: held back, it would lie there for good.
    test('a person sends everything that is staged while member A still owes a run: all of it or nothing', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId, { status: 'awaiting_human', ...lineage(taskId) })
      await seedNodeRun(db, taskId, '__wg_leader__')
      await seedInFlight(db, taskId, 'assign-A')
      const forTheMember = await seedFresh(db, taskId, 'assign-A')
      const forTheLeader = await seedEntry(db, taskId, {
        originNodeRunId: await seedNodeRun(db, taskId, '__wg_clarify__'),
        sourceKind: 'manual',
        sealed: true,
        target: '__wg_leader__',
      })
      expect(
        await rejectionOf(sendQuestions(db, taskId, [forTheMember.id, forTheLeader.id])),
      ).toMatchObject({ ...IN_FLIGHT, details: { nodeId: WG_MEMBER_NODE_ID } })
      const { taskQuestions } = tablesOf(db)
      const left = await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId))
      for (const { id } of [forTheMember, forTheLeader])
        expect(left.find((row) => row.id === id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: null,
        })
      expect((await sendQuestions(db, taskId, [forTheLeader.id])).reruns).toHaveLength(1)
    })
  },
)

// T6 (S4) — the self-rollback open-ledger preflight (selfHomeHasOpenLedger → hasOpenDispatchedEntryOnHome)
// keys on the rolling-back member's shard: a SIBLING member's open ledger on the shared __wg_member__
// must NOT block this member's rollback. Golden-lock: shard-blind (undefined) blocks on any open
// ledger on the home, exactly as pre-172b.
describe('RFC-172b T6 — hasOpenDispatchedEntryOnHome shard scoping (S4)', () => {
  type Run = ReturnType<typeof projectNodeRunReadFacts>
  const mkRun = (over: Partial<Run>): Run =>
    ({
      containerRunId: null,
      consumedUpstreamRunsJson: null,
      supersededByReview: null,
      wrapperProgressJson: null,
      mergeState: null,

      seq: ++fixtureRunSequence,
      id: 'r',
      taskId: 't',
      nodeId: WG_MEMBER_NODE_ID,
      status: 'pending',
      retryIndex: 0,
      iteration: 0,
      parentNodeRunId: null,
      rerunCause: null,
      startedAt: null,
      shardKey: null,
      ...over,
    }) as Run
  // member B has an in-flight (pending) rerun on shard B — an OPEN ledger on the shared home.
  const memberBEntry = {
    originNodeRunId: 'oB',
    triggerRunId: 'rerunB',
    defaultTargetNodeId: WG_MEMBER_NODE_ID,
    overrideTargetNodeId: null,
    roleKind: 'self' as const,
    sourceKind: 'self' as const,
  }
  const runs = [mkRun({ id: 'rerunB', status: 'pending', shardKey: 'B' })]
  const shardOf = (e: { originNodeRunId: string }) => (e.originNodeRunId === 'oB' ? 'B' : null)

  test("member A (shard A) rollback is NOT blocked by member B's open ledger (shard B)", async () => {
    expect(
      await hasOpenDispatchedEntryOnHome(
        WG_MEMBER_NODE_ID,
        [memberBEntry],
        runs,
        new Set(),
        'clarify-answer',
        'assign-A', // member A's shard — B's ledger is a different shard → not MY open ledger
        shardOf,
      ),
    ).toBe(false)
  })

  test('golden-lock: shard-blind (undefined) IS blocked by any open ledger on the home (今日行为)', async () => {
    expect(
      await hasOpenDispatchedEntryOnHome(
        WG_MEMBER_NODE_ID,
        [memberBEntry],
        runs,
        new Set(),
        'clarify-answer',
      ),
    ).toBe(true)
  })

  test('same member (shard B) rollback IS blocked by its OWN open ledger', async () => {
    expect(
      await hasOpenDispatchedEntryOnHome(
        WG_MEMBER_NODE_ID,
        [memberBEntry],
        runs,
        new Set(),
        'clarify-answer',
        'B', // rolling back member B — its own in-flight rerun blocks (no self-clobber)
        shardOf,
      ),
    ).toBe(true)
  })
})

// Codex impl-gate P1 — the (target,shard) dispatch SKIP lets member B mint while member A runs, but
// the same-tx supersede retirement is node-wide → it would abandon member A's still-running
// merge_state. The fix shard-scopes the abandon so a sibling member's run survives. Golden-lock:
// a null shard = node-wide (today).
//
// RFC-359：判据原本打在 `abandonSupersededMergeStates` 上——那个 SQLite 孪生已随
// merge_state 孪生一并删除（零生产调用方）。生产的 supersede 闭包是铸行程序
// `nodeRunMintProgram` 的一步，provider 中立的一份，所以判据改打在铸行入口上，两个引擎各跑一遍。
// RFC-369：「作废」改由读侧推导（铸造不再写旧代），按 shard 收口的判据一字不变——推导集合与迁移围栏
// 两面各断言一次；兄弟 shard 仍可正常前进。
describeEachProvider('RFC-172b Codex P1 —— 铸行的 supersede 闭包按 shard 收口', (harness) => {
  async function seedRun(db: PersistenceDb, taskId: string, shard: string) {
    return seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, {
      shardKey: shard,
      status: 'running',
      mergeState: 'isolating',
    })
  }

  /**
   * 铸一行新的 __wg_member__ run（RFC-369 起只 insert，取代关系由读侧推导）。
   *
   * **id 必须显式给本文件的 monotonic `ulid()`**：取代的判据是「同帧存在 id 更大的行」，
   * 而铸行程序默认用 `ulid` 包的**随机** ulid——同毫秒内它可能排在前面几行**之下**，
   * 于是一条前代也不废、判据在快机器上随机变红（macOS 分片 4/6 实撞）。
   * 前面的 seed 行同样出自这个 monotonic 工厂，所以这里再取一个必然严格更大。
   */
  async function mintMemberRun(
    db: PersistenceDb,
    taskId: string,
    shardKey: string | null,
  ): Promise<string> {
    return await withTaskExecutionWrite(db, async (tx) => {
      await taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)
      return await createNodeRunMintParticipantInTx(tx).mint(
        withTargetMintIdentity({
          role: 'synthetic',
          syntheticKind: 'workgroup-host',
          id: ulid(),
          taskId,
          nodeId: WG_MEMBER_NODE_ID,
          iteration: 0,
          status: 'pending',
          cause: 'wg-assignment',
          overrides: { identity: { shardKey } },
        }),
      )
    })
  }

  test('shard=B 只废 shard-B 的前代；还在跑的兄弟成员（shard A）不受波及', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedWorkgroupTask(db, taskId)
    const runA = await seedRun(db, taskId, 'assign-A') // member A: running + isolating
    const runB = await seedRun(db, taskId, 'assign-B') // member B: prior generation
    await mintMemberRun(db, taskId, 'assign-B')
    expect(await derivedSupersededIds(db, taskId)).toEqual([runB])
    await expectFencedToAbandoned(db, runB)
    const rows = await readNodeRunFixtures(db, { taskId })
    const byId = new Map(rows.map((r) => [r.id, r.mergeState]))
    expect(byId.get(runA)).toBe('isolating') // sibling member A UNTOUCHED (the fix)
    expect(byId.get(runB)).toBe('abandoned')
  })

  test('golden-lock：null shard 的铸行仍然节点级全废前代（今日行为）', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedWorkgroupTask(db, taskId)
    const runA = await seedRun(db, taskId, 'assign-A')
    const runB = await seedRun(db, taskId, 'assign-B')
    await mintMemberRun(db, taskId, null)
    expect(await derivedSupersededIds(db, taskId)).toEqual([runA, runB].sort())
    await expectFencedToAbandoned(db, runA)
    await expectFencedToAbandoned(db, runB)
  })
})

// Codex impl-gate P2 — a pre-RFC-172 legacy DISPATCHED ledger on __wg_member__ resolves to a null
// shard; the (target,shard) SKIP must NOT skip it for a legitimate member batch (its trigger might
// be THIS member's), else same-shard serialization breaks. A null-shard in-flight ledger is a
// conservative node-wide blocker.
describeEachProvider(
  'RFC-172b Codex P2 — a shard-less legacy in-flight ledger blocks a member dispatch',
  (harness) => {
    const actor = { userId: 'u1', role: 'owner' as const }

    test('a dispatched manual (null shard) in-flight on __wg_member__ blocks member B dispatch', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // member B's fresh answer (shard B) + a prior shard-B run — seeded FIRST so its runs have lower
      // ids than the legacy rerun below (a real legacy in-flight ledger is the LATEST run on the node;
      // a higher-id sibling done run would otherwise mask it in the shard-blind lineage window).
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B' })
      const clarifyB = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarifyB, 'assign-B')
      const entryB = await seedEntry(db, taskId, {
        originNodeRunId: clarifyB,
        sourceKind: 'self',
        sealed: true,
      })
      // Legacy manual, dispatched, with an in-flight (pending) rerun → null shard (no clarify round).
      // Seeded LAST → highest id → the freshest run in its own lineage window → genuinely unconsumed.
      const legacyOrigin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const legacyRerun = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { status: 'pending' })
      await seedEntry(db, taskId, {
        originNodeRunId: legacyOrigin,
        sourceKind: 'manual', // → resolveEntryShardKeys returns null
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: legacyRerun,
      })

      let threw: unknown = null
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [entryB.id], actor)
      } catch (e) {
        threw = e
      }
      // the null-shard legacy ledger is NOT skipped → it blocks (conservative, no double-mint).
      expect((threw as { code?: string }).code).toBe('task-question-node-dispatch-in-flight')
    })

    test('a legacy broadcast ledger is NOT released by a newer sibling done run (conservative)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // A legacy manual whose round-derived shard is null; its trigger run lives on shard B (pending).
      // A shard-blind consumption check would let the newer sibling done run below mask it → falsely
      // consumed. The conservative block (a null-shard ledger on a multi-shard host is unconsumed across
      // ALL shards) prevents that WITHOUT narrowing to the trigger's shard (which is unstable — manual
      // rows are shard-exempt and their trigger_run_id is rebound per render, Codex round-3).
      const legacyOrigin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const legacyRerun = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, {
        shardKey: 'assign-B',
        status: 'pending',
      })
      await seedEntry(db, taskId, {
        originNodeRunId: legacyOrigin,
        sourceKind: 'manual', // resolveEntryShardKeys → null (round-derived shard is null)
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: legacyRerun,
      })
      // A NEWER sibling run on a DIFFERENT shard (A) reaches done — higher id, so shard-blind lineage
      // would pick IT as the freshest handler and falsely mark the pending shard-B ledger consumed.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-A', status: 'done' })
      // member A dispatches a fresh answer (shard A).
      const clarifyA = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarifyA, 'assign-A')
      const entryA = await seedEntry(db, taskId, {
        originNodeRunId: clarifyA,
        sourceKind: 'self',
        sealed: true,
      })

      let threw: unknown = null
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [entryA.id], actor)
      } catch (e) {
        threw = e
      }
      // the legacy rerun is PENDING (a run obligation remains) → the conservative block holds and the
      // sibling A done run does NOT release it → no duplicate same-shard rerun.
      expect((threw as { code?: string }).code).toBe('task-question-node-dispatch-in-flight')
    })

    test('round-4: a legacy ledger whose runs are ALL done RELEASES (no permanent deadlock)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // A legacy manual dispatched to __wg_member__, but its handler run is DONE — the host is idle
      // (no non-done run). The conservative block must NOT fire (else every later member answer on an
      // upgraded task deadlocks forever, Codex round-4).
      const legacyOrigin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const legacyDone = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { status: 'done' })
      await seedEntry(db, taskId, {
        originNodeRunId: legacyOrigin,
        sourceKind: 'manual',
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: legacyDone,
      })
      // member B's fresh answer (shard B) + a prior (done) shard-B run.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B' })
      const clarifyB = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarifyB, 'assign-B')
      const entryB = await seedEntry(db, taskId, {
        originNodeRunId: clarifyB,
        sourceKind: 'self',
        sealed: true,
      })

      // no run obligation on the host → the done legacy ledger is consumed → B dispatches (releases).
      const res = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [entryB.id],
        actor,
      )
      expect(res.reruns.length).toBe(1)
      const { nodeRuns } = tablesOf(db)
      const run = (
        await db.select().from(nodeRuns).where(eq(nodeRuns.id, res.reruns[0]!.nodeRunId))
      )[0]
      expect(run?.shardKey).toBe('assign-B')
    })

    test('round-5: a superseded failed attempt (done retry exists) does not keep the ledger blocked', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // Legacy manual dispatched to __wg_member__, its handler DONE.
      const legacyOrigin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const legacyDone = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { status: 'done' })
      await seedEntry(db, taskId, {
        originNodeRunId: legacyOrigin,
        sourceKind: 'manual',
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: legacyDone,
      })
      // member B had a process retry: a FAILED attempt superseded by a newer DONE run (same shard).
      // The stale `failed` row must NOT count as a live obligation (Codex round-5).
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B', status: 'failed' })
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B', status: 'done' })
      // member C's fresh answer (shard C) + a prior done shard-C run.
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-C' })
      const clarifyC = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarifyC, 'assign-C')
      const entryC = await seedEntry(db, taskId, {
        originNodeRunId: clarifyC,
        sourceKind: 'self',
        sealed: true,
      })

      // every shard's FRESHEST generation is done → no live obligation → the done legacy ledger is
      // consumed → member C dispatches (a superseded failed row cannot deadlock the upgraded task).
      const res = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [entryC.id],
        actor,
      )
      expect(res.reruns.length).toBe(1)
      const { nodeRuns } = tablesOf(db)
      const run = (
        await db.select().from(nodeRuns).where(eq(nodeRuns.id, res.reruns[0]!.nodeRunId))
      )[0]
      expect(run?.shardKey).toBe('assign-C')
    })

    test('round-6: an older ACTIVE (pending) run is still an obligation despite a newer done row', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedWorkgroupTask(db, taskId)
      // Legacy null-shard ledger dispatched to __wg_member__ — its trigger run is DONE (consumed), so
      // the ONLY possible blocker is the assign-B pending row below. (Codex round-6 test-quality fix: a
      // pending null-shard legacy run would independently satisfy openRun and mask whether the intended
      // assign-B pending row is preserved; a null-shard member run is also unroutable by driveAdoptedRun.)
      const legacyOrigin = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID)
      const legacyDone = await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { status: 'done' })
      await seedEntry(db, taskId, {
        originNodeRunId: legacyOrigin,
        sourceKind: 'manual',
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: legacyDone,
      })
      // A recovery/legacy state on shard B: an OLDER pending run + a NEWER done row (same shard). The
      // pending row is still executable (scheduler reuses pendingExisting / the engine adopts it), so a
      // max-id reducer that kept only the newer done would wrongly release the gate (Codex round-6).
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B', status: 'pending' })
      await seedNodeRun(db, taskId, WG_MEMBER_NODE_ID, { shardKey: 'assign-B', status: 'done' })
      // member C dispatch.
      const clarifyC = await seedNodeRun(db, taskId, '__wg_clarify__')
      await seedRound(db, taskId, clarifyC, 'assign-C')
      const entryC = await seedEntry(db, taskId, {
        originNodeRunId: clarifyC,
        sourceKind: 'self',
        sealed: true,
      })

      let threw: unknown = null
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [entryC.id], actor)
      } catch (e) {
        threw = e
      }
      // the older pending run is a live obligation → the conservative block holds (no duplicate mint).
      expect((threw as { code?: string }).code).toBe('task-question-node-dispatch-in-flight')
    })
  },
)
