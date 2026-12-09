import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { memoryRealtimeOf } from './helpers/realtimeTopics'
import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
// RFC-050 — locks enqueueDistillJob's output-language plumbing.
//
//   - explicit `outputLang` wins over the ambient provider
//   - the ambient provider (registered by cli/start.ts) is consulted when the
//     call site omits outputLang — this is the production path for review.ts /
//     clarify.ts / taskFeedback.ts which never pass it explicitly.
//     RFC-366 T6/T8 folded the former standalone language provider into the
//     distill POLICY provider, so the language now arrives as
//     `DistillPolicy.outputLang`. The assertions below are unchanged: what is
//     locked is still "explicit wins / ambient fills in / neither ⇒ NULL", only
//     the seam that carries it is now the one the admission gate already reads.
//   - no provider + no explicit → DB row keeps NULL (RFC-041 baseline)
//   - merged-sibling reruns sharing one debounce_key all carry the
//     same outputLang because each enqueue snapshots independently
//     and distillTick passes the head row's MemoryDistillJob.outputLang
//     into runDistill; we lock the per-row capture invariant here.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  enqueueDistillJob,
  type MemoryDistillPolicySource,
} from '../src/modules/memory/application/distill/schedule'
import { DEFAULT_DISTILL_POLICY, type Language } from '@agent-workflow/shared'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import { DrizzleMemoryDistillWorkStore } from '../src/modules/memory/infrastructure/memoryDistillWorkStore'
import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
} from '@/modules/collaboration/composition'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'

/**
 * RFC-366: `enqueueDistillJob` now returns null when the admission gate declines
 * the event. Every case in this file uses a manual-origin (or task-less) fixture,
 * so a null here means the gate regressed — fail loudly rather than `!`-away.
 */
function admitted<T>(result: T | null): T {
  if (result === null) throw new Error('distill enqueue was unexpectedly rejected')
  return result
}

// RFC-534: the policy is an explicit input of every enqueue; the live source re-reads `current` on each call (as the
// daemon's re-reads the configuration), so setting it stands where the process registration was.
let current: MemoryDistillPolicySource = () => DEFAULT_DISTILL_POLICY
const livePolicy: MemoryDistillPolicySource = () => current()

/**
 * Register only the language half of the policy and leave every admission knob
 * at its default. These cases are about `outputLang`, not about the gate, and a
 * hand-rolled policy literal here would start silently rejecting if the defaults
 * ever moved.
 */
function setAmbientLang(read: () => Language | null): void {
  current = () => ({ ...DEFAULT_DISTILL_POLICY, outputLang: read() })
}

describeEachProvider('RFC-050 enqueueDistillJob — output language snapshot', (harness) => {
  let db: PersistenceDb
  let memory: { store: DrizzleMemoryDistillWorkStore }

  beforeEach(() => {
    resetBroadcastersForTests()
    current = () => DEFAULT_DISTILL_POLICY
    db = harness.db
    memory = {
      store: new DrizzleMemoryDistillWorkStore(
        db,
        createClarifyAnswerQueries(db, taskExecutionParticipants),
        createReviewFeedbackSourceQueries(db),
        createNodeRunQueries(db),
        createNodeOutputQueries(db),
        taskKnowledgeQueriesFor(db),
        memoryRealtimeOf(),
      ),
    }
  })

  afterEach(() => {
    current = () => DEFAULT_DISTILL_POLICY
  })

  test('explicit outputLang wins over the ambient provider', async () => {
    setAmbientLang(() => 'en-US')
    const { jobId } = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'evt-1',
        taskId: null,
        outputLang: 'zh-CN',
      }),
    )
    const { memoryDistillJobs } = tablesOf(db)
    const row = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId)),
    )
    expect(row?.outputLang).toBe('zh-CN')
  })

  test('ambient provider used when explicit outputLang omitted (production path)', async () => {
    setAmbientLang(() => 'zh-CN')
    const { jobId } = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'evt-2',
        taskId: null,
      }),
    )
    const { memoryDistillJobs } = tablesOf(db)
    const row = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId)),
    )
    expect(row?.outputLang).toBe('zh-CN')
  })

  test('no provider + no explicit → DB row carries NULL (RFC-041 baseline)', async () => {
    const { jobId } = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'evt-3',
        taskId: null,
      }),
    )
    const { memoryDistillJobs } = tablesOf(db)
    const row = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId)),
    )
    expect(row?.outputLang).toBeNull()
  })

  test('explicit null overrides a provider-set language → DB row NULL', async () => {
    setAmbientLang(() => 'zh-CN')
    const { jobId } = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'evt-4',
        taskId: null,
        outputLang: null,
      }),
    )
    const { memoryDistillJobs } = tablesOf(db)
    const row = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId)),
    )
    expect(row?.outputLang).toBeNull()
  })

  test('two enqueues sharing one debounce_key each snapshot independently', async () => {
    // The scheduler will later merge siblings sharing the same debounce_key
    // into one distill batch and pass the HEAD row to runDistill. We lock
    // that each row independently captures whatever the provider returns
    // at the moment of its own enqueue — so even if admin flips the config
    // between the two enqueues, the HEAD row's language is well-defined
    // and stable through retry.
    let current: 'zh-CN' | 'en-US' = 'zh-CN'
    setAmbientLang(() => current)
    const a = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'sibling-a',
        taskId: 't-shared',
      }),
    )
    current = 'en-US'
    const b = admitted(
      await enqueueDistillJob(memory.store, livePolicy, {
        sourceKind: 'feedback',
        sourceEventId: 'sibling-b',
        taskId: 't-shared',
      }),
    )
    // (Same debounceKey because (taskId, sourceKind) identical for feedback.)
    expect(a.debounceKey).toBe(b.debounceKey)
    const { memoryDistillJobs } = tablesOf(db)
    const rowA = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, a.jobId)),
    )
    const rowB = await first(
      db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, b.jobId)),
    )
    expect(rowA?.outputLang).toBe('zh-CN')
    expect(rowB?.outputLang).toBe('en-US')
  })
})
