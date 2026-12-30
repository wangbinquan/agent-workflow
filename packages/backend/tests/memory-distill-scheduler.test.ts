import { uncheckedOutcomes } from './helpers/jobOutcomes'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { captureTopic, memoryRealtimeOf } from './helpers/realtimeTopics'
import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
// RFC-041 — distill scheduler tests (PR2 scope).
//
// Drives `distillTick` synchronously (no setInterval) with a deterministic
// `now` and a fake `runFn` (RFC-367 seam; was `spawnFn`). Locks: debounce_key construction, sibling
// merge, exp-backoff retry math, max-attempts flip to `failed`, recovery
// of leftover `running` rows.

import {
  decodeTaskWorkgroupConfig,
  DEFAULT_SOURCE_CONTEXT_BUDGET,
  QUARANTINED_SNAPSHOT_AGENT_ID,
  type ResolvedDistillScope,
} from '@agent-workflow/shared'
import {
  agentFixture,
  clarifyRoundFixture,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createPollingDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
// RFC-487: the distiller's runtime resolution is runtime-management's, bound as bootstrap binds it.
import {
  defaultDistillPolicy,
  distillTick,
  memoryDistillQueriesFor,
  runtimeManagementDistillRuntimes,
  type RunDistillOptions,
} from './helpers/memoryDistill'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createFileReviewArtifactContent } from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  buildDebounceKey,
  cancelPendingJob,
  DISTILL_BACKOFF_BASE_MS,
  DISTILL_MAX_ATTEMPTS,
  enqueueDistillJob,
  extractAgentIdsFromSnapshot,
  extractAgentIdsFromWorkgroupConfig,
  recoverRunning,
  retryFailedJob,
} from '../src/modules/memory/application/distill/schedule'

import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { DatabaseCommittedReviewArtifactReader } from '../src/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { DrizzleMemoryDistillWorkStore } from '../src/modules/memory/infrastructure/memoryDistillWorkStore'
import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
} from '@/modules/collaboration/composition'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

/**
 * RFC-366: `enqueueDistillJob` now returns null when the admission gate declines
 * the event. Every case in this file uses a manual-origin (or task-less) fixture,
 * so a null here means the gate regressed — fail loudly rather than `!`-away.
 */
function admitted<T>(result: T | null): T {
  if (result === null) throw new Error('distill enqueue was unexpectedly rejected')
  return result
}

function createMemoryDistillTestContext(db: PersistenceDb) {
  const previousHome = process.env.AGENT_WORKFLOW_HOME
  const root = mkdtempSync(join(tmpdir(), 'memory-distill-provider-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', root)
  const realtime = memoryRealtimeOf()
  return {
    realtime,
    store: new DrizzleMemoryDistillWorkStore(
      db,
      createClarifyAnswerQueries(db, taskExecutionParticipants),
      createReviewFeedbackSourceQueries(db),
      createNodeRunQueries(db),
      createNodeOutputQueries(db),
      taskKnowledgeQueriesFor(db),
      realtime,
    ),
    runtimeResolver: runtimeManagementDistillRuntimes(db),
    nodeRunPrompts: composeNodeRunPromptOperations(
      createFileNodeRunPromptContent(join(root, 'runs')),
    ),
    reviewedArtifacts: new DatabaseCommittedReviewArtifactReader(
      db,
      createFileReviewArtifactContent(root),
    ),
    cleanup() {
      if (previousHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
      else scopedEnv.set('AGENT_WORKFLOW_HOME', previousHome)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

type MemoryTestContext = ReturnType<typeof createMemoryDistillTestContext>

function workerDeps(memory: MemoryTestContext) {
  return {
    store: memory.store,
    nodeRunPrompts: memory.nodeRunPrompts,
    reviewedArtifacts: memory.reviewedArtifacts,
    runtimeResolver: memory.runtimeResolver,
  }
}

/** RFC-367: the distiller consumes `runSystemAgent`'s normalized assistant text,
 *  so a fake returns `eventText` rather than raw stdout. The nonce comes back
 *  out of the prompt — the same place the real agent reads it from. */
function emptyDistillerEnvelope(
  opts: SystemAgentRunOptions,
  candidatesJson = '{"candidates":[]}',
): string {
  const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
  return `<workflow-output nonce="${nonce}"><port name="candidates">${candidatesJson}</port></workflow-output>`
}

function okRun(opts: SystemAgentRunOptions, eventText?: string): SystemAgentRunResult {
  return {
    status: 'ok',
    exitCode: 0,
    eventText: eventText ?? emptyDistillerEnvelope(opts),
    stderrTail: '',
    durationMs: 1,
    scratchDir: `${opts.scratchParent}/${opts.scratchName ?? 'unnamed'}`,
    scratchRetained: true,
    outputEvidence: emptySystemAgentOutputEvidence(),
    capturedSessionId: 'ses_scheduler_probe',
  }
}

const EMPTY_ENVELOPE_RUN: RunDistillOptions['runFn'] = async (opts) => okRun(opts)

async function seedTask(
  db: PersistenceDb,
  opts: {
    repoUrl?: string | null
    cachedRepoId?: string | null
    snapshotAgents?: Array<{ id?: string; name: string }>
    workgroupAgentIds?: string[]
  } = {},
): Promise<{ taskId: string; workflowId: string }> {
  const wfId = ulid()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: JSON.stringify({ schemaVersion: 1, name: 'wf', nodes: [], edges: [] }),
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const snapshot = {
    nodes: (opts.snapshotAgents ?? []).map((agent) => ({
      id: `n-${agent.name}`,
      kind: 'agent-single',
      agentName: agent.name,
      ...(agent.id !== undefined ? { agentId: agent.id } : {}),
    })),
  }
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 'fixture-task',
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(snapshot),
    repoPath: '/tmp/wt',
    repoUrl: opts.repoUrl ?? null,
    cachedRepoId: opts.cachedRepoId ?? null,
    workgroupConfigJson:
      opts.workgroupAgentIds === undefined
        ? null
        : JSON.stringify({
            workgroupId: 'workgroup-fixture',
            workgroupName: 'fixture',
            mode: 'leader_worker',
            leaderMemberId: 'member-0',
            switches: {
              shareOutputs: true,
              directMessages: false,
              blackboard: false,
            },
            maxRounds: 3,
            completionGate: false,
            instructions: '',
            goal: 'test',
            members: opts.workgroupAgentIds.map((agentId, index) => ({
              id: `member-${index}`,
              memberType: 'agent',
              agentId,
              agentName: `display-${index}`,
              userId: null,
              displayName: `member-${index}`,
              roleDesc: '',
            })),
          }),
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    baseCommit: null,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return { taskId, workflowId: wfId }
}

describe('buildDebounceKey', () => {
  test('task-scoped events collapse by (task, kind)', () => {
    expect(buildDebounceKey({ sourceKind: 'clarify', sourceEventId: 'e1', taskId: 't1' })).toBe(
      't1:clarify',
    )
    expect(buildDebounceKey({ sourceKind: 'review', sourceEventId: 'e2', taskId: 't1' })).toBe(
      't1:review',
    )
  })
  test('task-less events become unique per source event', () => {
    expect(buildDebounceKey({ sourceKind: 'feedback', sourceEventId: 'e1', taskId: null })).toBe(
      'noTask:feedback:e1',
    )
  })
})

describe('extractAgentIdsFromSnapshot', () => {
  test('returns unique canonical ids and ignores name-only nodes', () => {
    const snap = JSON.stringify({
      nodes: [
        { id: 'a', kind: 'agent-single', agentId: 'ag-codegen', agentName: 'codegen' },
        { id: 'b', kind: 'agent-single', agentId: 'ag-auditor', agentName: 'auditor' },
        { id: 'c', kind: 'wrapper-git' },
        { id: 'd', kind: 'agent-single', agentId: 'ag-codegen', agentName: 'codegen' },
        { id: 'e', kind: 'agent-single', agentName: 'legacy-name-only' },
      ],
    })
    expect(extractAgentIdsFromSnapshot(snap).sort()).toEqual(['ag-auditor', 'ag-codegen'])
  })
  test('malformed JSON → []', () => {
    expect(extractAgentIdsFromSnapshot('{not-json')).toEqual([])
  })
  test('empty nodes → []', () => {
    expect(extractAgentIdsFromSnapshot(JSON.stringify({ nodes: [] }))).toEqual([])
  })
})

describe('extractAgentIdsFromWorkgroupConfig', () => {
  test('returns unique frozen member ids and ignores malformed or quarantined entries', () => {
    expect(
      extractAgentIdsFromWorkgroupConfig(
        decodeTaskWorkgroupConfig(
          JSON.stringify({
            workgroupId: 'workgroup-fixture',
            workgroupName: 'fixture',
            mode: 'leader_worker',
            leaderMemberId: 'member-0',
            switches: {
              shareOutputs: true,
              directMessages: false,
              blackboard: false,
            },
            maxRounds: 3,
            completionGate: false,
            instructions: '',
            goal: 'test',
            members: [
              {
                id: 'member-0',
                memberType: 'agent',
                agentId: 'agent-lead',
                agentName: 'lead',
                userId: null,
                displayName: 'lead',
                roleDesc: '',
              },
              {
                id: 'member-1',
                memberType: 'agent',
                agentId: 'agent-lead',
                agentName: 'lead-again',
                userId: null,
                displayName: 'lead-again',
                roleDesc: '',
              },
              {
                id: 'member-2',
                memberType: 'agent',
                agentId: QUARANTINED_SNAPSHOT_AGENT_ID,
                agentName: 'quarantined',
                userId: null,
                displayName: 'quarantined',
                roleDesc: '',
              },
            ],
          }),
        ).runtime.config,
      ),
    ).toEqual(['agent-lead'])
    expect(
      extractAgentIdsFromWorkgroupConfig(decodeTaskWorkgroupConfig('{not-json').runtime.config),
    ).toEqual([])
    expect(
      extractAgentIdsFromWorkgroupConfig(
        decodeTaskWorkgroupConfig(
          JSON.stringify({
            members: [{ memberType: 'agent', agentName: 'legacy-name-only' }],
          }),
        ).runtime.config,
      ),
    ).toEqual([])
  })
})

describeEachProvider('the scope a distill job is created with', (harness) => {
  let db: PersistenceDb
  let memory: MemoryTestContext
  beforeEach(() => {
    db = harness.db
    memory = createMemoryDistillTestContext(db)
  })
  afterEach(() => memory.cleanup())
  /** What the distiller may attach the job's memories to, as the enqueue stored it. */
  async function enqueuedScope(taskId: string | null) {
    const { jobId } = admitted(
      await enqueueDistillJob(memory.store, defaultDistillPolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'f1',
        taskId,
      }),
    )
    const { memoryDistillJobs } = tablesOf(db)
    const rows = await db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId))
    return JSON.parse(rows[0]!.scopeResolvedJson) as ResolvedDistillScope
  }
  test('null taskId → empty agentIds + workflowId=null + includeGlobal=true', async () => {
    const r = await enqueuedScope(null)
    expect(r).toEqual({ agentIds: [], workflowId: null, repoId: null, includeGlobal: true })
  })
  test('resolves workflowId + agentIds from frozen ids only', async () => {
    await agentFixture(db, {
      id: 'agent-codegen',
      name: 'codegen',
      description: '',
      outputs: '[]',
      permission: '{}',
      skills: '[]',
      dependsOn: '[]',
      mcp: '[]',
      plugins: '[]',
      frontmatterExtra: '{}',
    })
    const { taskId, workflowId } = await seedTask(db, {
      snapshotAgents: [
        { id: 'agent-codegen', name: 'codegen' },
        { name: 'codegen' },
        { name: 'no-such-agent' },
      ],
    })
    const r = await enqueuedScope(taskId)
    expect(r.workflowId).toBe(workflowId)
    expect(r.agentIds).toEqual(['agent-codegen']) // unknown agent silently dropped
    expect(r.includeGlobal).toBe(true)
  })
  test('includes frozen workgroup member ids when host snapshot nodes are display-only', async () => {
    const { taskId } = await seedTask(db, {
      snapshotAgents: [{ name: 'workgroup-member' }],
      workgroupAgentIds: ['agent-lead', 'agent-worker', 'agent-lead'],
    })
    const r = await enqueuedScope(taskId)
    expect(r.agentIds).toEqual(['agent-lead', 'agent-worker'])
  })
  // RFC-204: resolves through tasks.cached_repo_id. The previous URL join
  // compared a redacted tasks.repo_url against the plaintext cached_repos.url,
  // so private repos never matched (and once the credential column is blanked it
  // would have matched arbitrary rows on '').
  test('resolves repoId via tasks.cached_repo_id', async () => {
    const { cachedRepos } = tablesOf(db)
    await insertOne(db, cachedRepos, {
      id: 'cr-1',
      urlHash: 'aabbccdd',
      urlRedacted: 'https://github.com/acme/web.git',
      localPath: '/tmp/r',
      lastFetchedAt: Date.now(),
      createdAt: Date.now(),
    })
    const { taskId } = await seedTask(db, {
      repoUrl: 'https://github.com/acme/web.git',
      cachedRepoId: 'cr-1',
    })
    const r = await enqueuedScope(taskId)
    expect(r.repoId).toBe('cr-1')
  })

  test('a task with no cached mirror resolves to no repo scope', async () => {
    const { taskId } = await seedTask(db, { repoUrl: 'https://github.com/acme/web.git' })
    const r = await enqueuedScope(taskId)
    expect(r.repoId).toBeNull()
  })
})

describeEachProvider('enqueueDistillJob', (harness) => {
  let db: PersistenceDb
  let memory: MemoryTestContext
  beforeEach(() => {
    db = harness.db
    memory = createMemoryDistillTestContext(db)
  })
  afterEach(() => memory.cleanup())
  test('writes a pending row with next_run_at = now + 5s + correct debounce key', async () => {
    const { taskId } = await seedTask(db)
    const before = Date.now()
    const r = admitted(
      await enqueueDistillJob(memory.store, defaultDistillPolicy, {
        sourceKind: 'clarify',
        sourceEventId: 'c1',
        taskId,
      }),
    )
    expect(r.debounceKey).toBe(`${taskId}:clarify`)
    expect(r.nextRunAt).toBeGreaterThanOrEqual(before + 5_000 - 50)
    const { memoryDistillJobs } = tablesOf(db)
    const rows = await db.select().from(memoryDistillJobs)
    expect(rows.length).toBe(1)
    expect(rows[0]!.status).toBe('pending')
    expect(rows[0]!.attempts).toBe(0)
  })
  test('respects debounceMs override (used by tests + manual control)', async () => {
    const before = Date.now()
    const r = admitted(
      await enqueueDistillJob(memory.store, defaultDistillPolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'f1',
        taskId: null,
        debounceMs: 0,
      }),
    )
    expect(r.nextRunAt).toBeLessThanOrEqual(before + 50)
  })
})

describeEachProvider('distillTick', (harness) => {
  let db: PersistenceDb
  let memory: MemoryTestContext
  beforeEach(() => {
    db = harness.db
    memory = createMemoryDistillTestContext(db)
  })
  afterEach(() => memory.cleanup())

  test('idle: no pending due rows → no-op', async () => {
    const r = await distillTick({ ...workerDeps(memory), runFn: EMPTY_ENVELOPE_RUN })
    expect(r).toEqual({ picked: 0, succeeded: 0, failed: 0, candidatesCreated: 0 })
  })

  test('happy path: one row due → status flips to done', async () => {
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId,
      debounceMs: 0,
    })
    const r = await distillTick({ ...workerDeps(memory), runFn: EMPTY_ENVELOPE_RUN })
    expect(r.succeeded).toBe(1)
    expect(r.failed).toBe(0)
    expect(r.candidatesCreated).toBe(0)
    const { memoryDistillJobs } = tablesOf(db)
    const row = (await db.select().from(memoryDistillJobs))[0]!
    expect(row.status).toBe('done')
    expect(row.finishedAt).not.toBeNull()
  })

  // The comparison with v0.20.1 at the close of RFC-294 found that no case watched `distill.done` leave the backend.
  test('a page that listens is told when a batch starts and how it ends', async () => {
    const heard = captureTopic(memory.realtime.distillJobs)
    const enqueue = async (sourceEventId: string) =>
      admitted(
        await enqueueDistillJob(memory.store, defaultDistillPolicy, {
          sourceKind: 'feedback',
          sourceEventId,
          taskId: null,
          debounceMs: 0,
        }),
      )
    const oneCandidate =
      '{"candidates":[{"scopeType":"global","scopeId":null,"title":"t","bodyMd":"b","knownTags":[],"newTags":[],"action":"new","referenceMemoryId":null,"sourceRefs":[]}]}'

    const good = await enqueue('f1')
    const r = await distillTick({
      ...workerDeps(memory),
      runFn: async (opts) => okRun(opts, emptyDistillerEnvelope(opts, oneCandidate)),
    })
    const bad = await enqueue('f2')
    await distillTick({
      ...workerDeps(memory),
      runFn: async () => {
        throw new Error('boom')
      },
    })
    heard.stop()

    expect(r.candidatesCreated).toBe(1)
    expect(heard.messages).toEqual([
      { type: 'distill.queued', jobId: good.jobId, debounceKey: good.debounceKey },
      { type: 'distill.started', jobId: good.jobId },
      { type: 'distill.done', jobId: good.jobId, candidatesCreated: 1 },
      { type: 'distill.queued', jobId: bad.jobId, debounceKey: bad.debounceKey },
      { type: 'distill.started', jobId: bad.jobId },
      { type: 'distill.failed', jobId: bad.jobId, error: 'boom' },
    ])
  })

  test('debounce: 3 pending rows on same key → one merged distill run', async () => {
    const { taskId } = await seedTask(db)
    for (const e of ['c1', 'c2', 'c3']) {
      await enqueueDistillJob(memory.store, defaultDistillPolicy, {
        sourceKind: 'clarify',
        sourceEventId: e,
        taskId,
        debounceMs: 0,
      })
    }
    let runCalls = 0
    const runFn: RunDistillOptions['runFn'] = async (opts) => {
      runCalls += 1
      return okRun(opts)
    }
    const r = await distillTick({ ...workerDeps(memory), runFn })
    expect(runCalls).toBe(1)
    expect(r.succeeded).toBe(1)
    const { memoryDistillJobs } = tablesOf(db)
    const rows = await db.select().from(memoryDistillJobs)
    for (const row of rows) expect(row.status).toBe('done')
  })

  test('failure: attempt 1 / 2 → pending with exp backoff, attempt 3 → failed', async () => {
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId,
      debounceMs: 0,
    })
    const explodeRun: RunDistillOptions['runFn'] = async () => {
      throw new Error('boom')
    }

    // Tick clock starts just after enqueue's stored next_run_at so the row
    // is immediately due. Each subsequent attempt jumps to the new
    // backoff-shifted next_run_at.
    let now = Date.now() + 1
    await distillTick({ ...workerDeps(memory), runFn: explodeRun, now: () => now })
    const { memoryDistillJobs } = tablesOf(db)
    let row = (await db.select().from(memoryDistillJobs))[0]!
    expect(row.attempts).toBe(1)
    expect(row.status).toBe('pending')
    expect(row.nextRunAt).toBeGreaterThanOrEqual(now + DISTILL_BACKOFF_BASE_MS - 50)

    // Attempt 2 — pump time past backoff.
    now = row.nextRunAt + 1
    await distillTick({ ...workerDeps(memory), runFn: explodeRun, now: () => now })
    row = (await db.select().from(memoryDistillJobs))[0]!
    expect(row.attempts).toBe(2)
    expect(row.status).toBe('pending')

    // Attempt 3 = max — flip to failed.
    now = row.nextRunAt + 1
    await distillTick({ ...workerDeps(memory), runFn: explodeRun, now: () => now })
    row = (await db.select().from(memoryDistillJobs))[0]!
    expect(row.attempts).toBe(DISTILL_MAX_ATTEMPTS)
    expect(row.status).toBe('failed')
    expect(row.lastError).toContain('boom')
  })

  test('ordinary runtime failure follows the normal retry budget', async () => {
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'runtime-failure',
      taskId,
      debounceMs: 0,
    })
    const failure = new Error('runtime launch failed')

    const result = await distillTick({
      ...workerDeps(memory),
      runFn: async () => {
        throw failure
      },
      now: () => Date.now() + 1,
    })
    const { memoryDistillJobs } = tablesOf(db)
    const row = (await db.select().from(memoryDistillJobs))[0]!
    expect(result.failed).toBe(1)
    expect(row.status).toBe('pending')
    expect(row.attempts).toBe(1)
    expect(row.lastError).toBe('runtime launch failed')
    expect(row.finishedAt).toBeNull()
  })

  test('honors DISTILL_BATCH_LIMIT (≤ 5 distinct debounce keys per tick)', async () => {
    // 6 distinct tasks → 6 distinct keys; only 5 should execute.
    for (let i = 0; i < 6; i++) {
      const { taskId } = await seedTask(db)
      await enqueueDistillJob(memory.store, defaultDistillPolicy, {
        sourceKind: 'clarify',
        sourceEventId: 'c' + i,
        taskId,
        debounceMs: 0,
      })
    }
    let calls = 0
    const r = await distillTick({
      ...workerDeps(memory),
      runFn: async (opts) => {
        calls += 1
        return okRun(opts)
      },
    })
    expect(calls).toBe(5)
    expect(r.picked).toBeLessThanOrEqual(5)
  })

  test('not yet due: tick at t < next_run_at → no pick', async () => {
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId,
      debounceMs: 60_000, // due 1 min in the future
    })
    const r = await distillTick({
      ...workerDeps(memory),
      runFn: EMPTY_ENVELOPE_RUN,
      now: () => Date.now(),
    })
    expect(r.picked).toBe(0)
  })

  test('RFC-044: sourceContextBudget = {0,0} is plumbed through to user prompt', async () => {
    // End-to-end check: scheduler → runDistill → buildDistillerUserPrompt.
    // When the scheduler hands sourceContextBudget = {0, 0} down the stack,
    // the resulting user prompt must NOT contain the new block headers.
    // This locks the wiring so a missed argument silently disabling the
    // feature does not slip past tests.
    const { taskId } = await seedTask(db)
    // Seed an actual clarify_session with a source-agent node_run + events so
    // the loader path runs end-to-end (rather than the empty-clarify branch).
    const sourceRunId = ulid()
    const { nodeRunEvents, memoryDistillJobs } = tablesOf(db)
    await nodeRunFixture(db, {
      id: sourceRunId,
      taskId,
      nodeId: 'agent-1',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'awaiting_human',
      promptText: 'hi',
      startedAt: Date.now(),
      opencodeSessionId: 'sess-1',
    })
    const clarifyRunId = ulid()
    await nodeRunFixture(db, {
      id: clarifyRunId,
      taskId,
      nodeId: 'clarify-1',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'awaiting_human',
    })
    const clarifyId = ulid()
    await clarifyRoundFixture(db, {
      kind: 'self' as const,
      id: clarifyId,
      taskId,
      askingNodeId: 'agent-1',
      askingNodeRunId: sourceRunId,
      askingShardKey: null,
      intermediaryNodeId: 'clarify-1',
      intermediaryNodeRunId: clarifyRunId,
      iteration: 0,
      questions: '[]',
      answers: '[]',
      status: 'answered',
      createdAt: Date.now(),
    })
    await insertOne(db, nodeRunEvents, {
      nodeRunId: sourceRunId,
      ts: 1,
      kind: 'text',
      payload: JSON.stringify({
        type: 'text',
        sessionID: 'sess-1',
        messageID: 'm1',
        part: { type: 'text', text: 'PLUMBING-MARKER' },
      }),
      sessionId: 'sess-1',
      parentSessionId: null,
    })

    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: clarifyId,
      taskId,
      debounceMs: 0,
    })

    let capturedPrompt: string | null = null
    const capturePromptRun: RunDistillOptions['runFn'] = async (opts) => {
      capturedPrompt = opts.prompt
      return okRun(opts)
    }
    await distillTick({
      ...workerDeps(memory),
      runFn: capturePromptRun,
      // RFC-366 扩了预算对象；本用例关心的仍是 clarify/review 两项归零。
      sourceContextBudget: {
        ...DEFAULT_SOURCE_CONTEXT_BUDGET,
        clarifyTranscriptMaxBytes: 0,
        reviewBodyMaxBytes: 0,
      },
    })
    expect(capturedPrompt).not.toBeNull()
    expect(capturedPrompt!).not.toContain('Source agent transcript:')
    expect(capturedPrompt!).not.toContain('PLUMBING-MARKER')

    // Counter-check: with default budget the marker IS visible. Resetting
    // the job state to pending re-runs the same source event.
    await db
      .update(memoryDistillJobs)
      .set({ status: 'pending', attempts: 0, nextRunAt: Date.now() - 1 })
    capturedPrompt = null
    await distillTick({ ...workerDeps(memory), runFn: capturePromptRun })
    expect(capturedPrompt!).toContain('Source agent transcript:')
    expect(capturedPrompt!).toContain('PLUMBING-MARKER')
  })
})

describeEachProvider('recoverRunning + manual control', (harness) => {
  let db: PersistenceDb
  let memory: MemoryTestContext
  beforeEach(() => {
    db = harness.db
    memory = createMemoryDistillTestContext(db)
  })
  afterEach(() => memory.cleanup())

  test('recoverRunning flips leftover running rows back to pending', async () => {
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId,
      debounceMs: 0,
    })
    const { memoryDistillJobs } = tablesOf(db)
    await db.update(memoryDistillJobs).set({ status: 'running' })
    const r = await recoverRunning(memory.store)
    expect(r.recovered).toBe(1)
    const row = (await db.select().from(memoryDistillJobs))[0]!
    expect(row.status).toBe('pending')
  })

  test('retryFailedJob: failed → pending with attempts reset to 0', async () => {
    const id = ulid()
    const { memoryDistillJobs } = tablesOf(db)
    await insertOne(db, memoryDistillJobs, {
      id,
      debounceKey: 'k',
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId: null,
      scopeResolvedJson: '{}',
      status: 'failed',
      attempts: 3,
      nextRunAt: Date.now(),
      lastError: 'old',
      createdAt: Date.now(),
    })
    const heard = captureTopic(memory.realtime.distillJobs)
    expect(await retryFailedJob(memory.store, id)).toBe(true)
    heard.stop()
    // A page that shows the job is told that it waits again.
    expect(heard.messages).toEqual([{ type: 'distill.queued', jobId: id, debounceKey: 'k' }])
    const row = (await db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, id)))[0]!
    expect(row.status).toBe('pending')
    expect(row.attempts).toBe(0)
    expect(row.lastError).toBeNull()
  })

  test('retryFailedJob rejects non-failed rows', async () => {
    const id = ulid()
    const { memoryDistillJobs } = tablesOf(db)
    await insertOne(db, memoryDistillJobs, {
      id,
      debounceKey: 'k',
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId: null,
      scopeResolvedJson: '{}',
      status: 'pending',
      attempts: 0,
      nextRunAt: Date.now(),
      createdAt: Date.now(),
    })
    const heard = captureTopic(memory.realtime.distillJobs)
    expect(await retryFailedJob(memory.store, id)).toBe(false)
    heard.stop()
    expect(heard.messages).toEqual([])
  })

  test('cancelPendingJob: pending → canceled', async () => {
    const id = ulid()
    const { memoryDistillJobs } = tablesOf(db)
    await insertOne(db, memoryDistillJobs, {
      id,
      debounceKey: 'k',
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId: null,
      scopeResolvedJson: '{}',
      status: 'pending',
      attempts: 0,
      nextRunAt: Date.now(),
      createdAt: Date.now(),
    })
    expect(await cancelPendingJob(memory.store, id)).toBe(true)
    const row = (await db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, id)))[0]!
    expect(row.status).toBe('canceled')
  })

  test('the job list filters by status', async () => {
    const { memoryDistillJobs } = tablesOf(db)
    await insertOne(db, memoryDistillJobs, {
      id: 'a',
      debounceKey: 'k',
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId: null,
      scopeResolvedJson: '{}',
      status: 'pending',
      attempts: 0,
      nextRunAt: Date.now(),
      createdAt: Date.now(),
    })
    await insertOne(db, memoryDistillJobs, {
      id: 'b',
      debounceKey: 'k',
      sourceKind: 'review',
      sourceEventId: 'r1',
      taskId: null,
      scopeResolvedJson: '{}',
      status: 'failed',
      attempts: 3,
      nextRunAt: Date.now(),
      createdAt: Date.now(),
    })
    const { listJobs } = memoryDistillQueriesFor(db)
    expect((await listJobs({ status: 'failed' })).map((job) => job.id)).toEqual(['b'])
    expect((await listJobs({})).length).toBe(2)
  })
})

// RFC-041 / design/test-guard-audit-2026-07-21 gap B6-data-4 (Top-16) — the
// 1Hz loop must not run two ticks concurrently. distillTick awaits a real LLM
// spawn mid-tick; without a reentrancy guard, tick N+1 fires while tick N is
// still awaiting and claims a row tick N has not yet flipped to `running`,
// distilling the same debounce_key twice. The retired timer wrapper had ZERO test
// coverage before this.
describeEachProvider('daemon lifecycle memory-distill polling reentrancy', (harness) => {
  let db: PersistenceDb
  let memory: MemoryTestContext
  beforeEach(() => {
    db = harness.db
    memory = createMemoryDistillTestContext(db)
  })
  afterEach(() => memory.cleanup())

  test('a slow tick is not overlapped by the next interval fire', async () => {
    // Two jobs, DIFFERENT debounce keys, both due now. One tick (batch limit 5)
    // picks both and processes them SEQUENTIALLY. The first spawn blocks on a
    // gate; while it is blocked the interval keeps firing. With the guard the
    // second head is not reached until the first spawn returns, so at most one
    // spawn is ever in-flight. Without the guard, a second tick fires, finds the
    // still-`pending` second head, claims it and spawns CONCURRENTLY → 2.
    const { taskId } = await seedTask(db)
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'clarify',
      sourceEventId: 'c1',
      taskId,
      debounceMs: 0,
    })
    await enqueueDistillJob(memory.store, defaultDistillPolicy, {
      sourceKind: 'review',
      sourceEventId: 'r1',
      taskId,
      debounceMs: 0,
    })

    let inFlight = 0
    let maxInFlight = 0
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const slowRun: RunDistillOptions['runFn'] = async (opts) => {
      calls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await gate
      inFlight -= 1
      return okRun(opts)
    }

    const loop = await createPollingDaemonRuntimeHandleFactory({
      id: 'memory-distill',
      intervalMs: 5,
      outcomes: uncheckedOutcomes(),
      run: async () => {
        await distillTick({ ...workerDeps(memory), runFn: slowRun })
      },
      onError: (error) => {
        throw error
      },
    }).start({
      operationId: 'test',
      provider: harness.applicationBinding.provider,
      generationId: 'test',
    })
    try {
      // Two waits, and they are NOT the same kind — conflating them is what made
      // this assertion flaky twice.
      //
      // (a) PRECONDITION, positive ⇒ poll. "The first spawn has started" is an
      //     observable event, so waiting a fixed 80ms for it is a bet on runner
      //     speed. CI run 31167085366 (macos shard 3/4) lost that bet and
      //     reported `maxInFlight` **0** — not 2. A guard failure would read 2;
      //     0 means the loop had not even reached its first spawn yet, i.e. the
      //     test never got to the thing it exists to check. Five local runs
      //     passed, including with six CPU burners pinned alongside.
      const startDeadline = Date.now() + 5_000
      while (calls === 0 && Date.now() < startDeadline) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(calls).toBe(1) // the loop is actually running now

      // (b) THE REAL ASSERTION, negative ⇒ wall clock. "No second spawn
      //     overlapped" cannot be polled for (you cannot poll for the absence of
      //     an event), so we hold the gate open across many interval fires
      //     (16 × 5ms) and then check. This wait now starts from a KNOWN state
      //     (first spawn in flight) instead of racing the loop's startup.
      await new Promise((r) => setTimeout(r, 80))
      // The guard serialises: exactly one spawn in-flight, only the first head
      // claimed so far.
      expect(maxInFlight).toBe(1)
      expect(calls).toBe(1)

      // Release; the tick finishes both heads sequentially, no duplicates.
      release()
      // POLL rather than sleeping a fixed 80ms: the negative assertion above
      // legitimately needs a wall-clock wait (you cannot poll for "nothing else
      // happened"), but this one is positive, and a fixed wait against a 5ms
      // interval loop is a bet a loaded runner loses — CI run 30886241395 saw
      // calls===1 here while five consecutive local runs passed.
      //
      // Poll the TERMINAL observable, both rows `done` — NOT the `calls`
      // counter. `calls` ticks when the second spawn STARTS, so waiting on it
      // races ahead of the status write and the final assertion below fails
      // instead (CI run 30888287151, the first version of this fix).
      const deadline = Date.now() + 5_000
      const doneCount = async (): Promise<number> => {
        const { memoryDistillJobs } = tablesOf(db)
        return (await db.select().from(memoryDistillJobs)).filter((r) => r.status === 'done').length
      }
      while ((await doneCount()) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(maxInFlight).toBe(1)
      expect(calls).toBe(2)
    } finally {
      await loop.stop()
      await loop.drain()
      release()
    }

    const { memoryDistillJobs } = tablesOf(db)
    // Both jobs ended `done` exactly once — no double-distill.
    const rows = await db.select().from(memoryDistillJobs)
    expect(rows.map((r) => r.status).sort()).toEqual(['done', 'done'])
  })
})
