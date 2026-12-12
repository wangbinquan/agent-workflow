// RFC-633 §2.3 / D7 / D8 (design/RFC-633-observability-complete-live-statistics/design.md) —
// the clarify answer port announces its event-less writes, after commit.
//
// Why this test exists: a clarify round's seal, abandon, reopen and cancel go through the answer
// port's `transition`, and the terminal sweep, the repair and the workgroup room call it without
// appending a committed event — so the statistics projection never heard that the round closed.
// Answer drafts and follow-up questions likewise only emitted an in-process frame. The port now
// tells collaboration's per-database sink (`infrastructure/collaborationFactChanges.ts`) about the
// round's task once the caller's transaction commits: a transition is a `transition`, a draft is
// `live`; a transition that changed nothing, or one that rolled back, is not announced.
// `tests/architecture/rfc633-gate-round-signal-guard.test.ts` keeps every gate-round write site
// on this path or on a committed event.
import { afterEach, expect, test } from 'bun:test'

import type {
  ProcessFactChange,
  ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import { createClarifyAnswerWritePort } from '@/modules/collaboration/infrastructure/clarifyAnswerWrite'
import { saveClarifyDraft } from '@/modules/collaboration/application/clarify/clarifyDraft'
import { createClarifyDraftDependencies } from '@/modules/collaboration/infrastructure/clarify/draftStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { clarifyRoundFixture, nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'

const TASK_ID = 'task_rfc633_gate'
const ROUND_ID = 'cr_rfc633_round'
const ASKING_RUN = 'nr_rfc633_asking'
const CLARIFY_RUN = 'nr_rfc633_clarify'
const NOW = 1_788_969_612_066
const DEFINITION = '{"$schema_version":4,"inputs":[],"nodes":[],"edges":[],"outputs":[]}'

function question(id: string) {
  return {
    id,
    title: `${id}-title`,
    kind: 'single' as const,
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

async function seedRound(db: PersistenceDb): Promise<void> {
  await workflowFixture(db, {
    id: 'wf_rfc633_gate',
    name: 'rfc633',
    description: '',
    definition: DEFINITION,
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id: TASK_ID,
    name: 'rfc633',
    workflowId: 'wf_rfc633_gate',
    workflowSnapshot: DEFINITION,
    repoPath: '/tmp/aw-rfc633',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${TASK_ID}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: NOW,
  })
  await nodeRunFixture(db, [
    { id: ASKING_RUN, taskId: TASK_ID, nodeId: 'designer', status: 'done', retryIndex: 0 },
    {
      id: CLARIFY_RUN,
      taskId: TASK_ID,
      nodeId: 'clarify',
      status: 'awaiting_human',
      retryIndex: 0,
    },
  ])
  await clarifyRoundFixture(db, {
    id: ROUND_ID,
    taskId: TASK_ID,
    kind: 'self',
    askingNodeId: 'designer',
    askingNodeRunId: ASKING_RUN,
    intermediaryNodeId: 'clarify',
    intermediaryNodeRunId: CLARIFY_RUN,
    iteration: 0,
    questions: JSON.stringify([question('q1'), question('q2')]),
    answers: '[]',
    directive: 'continue',
    status: 'awaiting_human',
    createdAt: NOW,
  })
}

function recordingSink(): ProcessFactChangeSink & { readonly changes: ProcessFactChange[] } {
  const changes: ProcessFactChange[] = []
  return { changes, changed: (change) => void changes.push(change) }
}

const detaches: Array<() => void> = []
afterEach(() => {
  for (const detach of detaches.splice(0)) detach()
})

function attach(db: PersistenceDb) {
  const sink = recordingSink()
  detaches.push(attachCollaborationFactChanges(db, sink))
  return sink
}

describeEachProvider('RFC-633 clarify answer port fact changes', (harness) => {
  test('a draft is announced live once its own transaction committed', async () => {
    await seedRound(harness.db)
    const sink = attach(harness.db)
    // RFC-693: the draft's transaction (hold, read, refusals) is the draft use case's; the write port's `saveDraft`
    // writes on it from the question-key lock on and still announces the draft.
    await saveClarifyDraft(
      createClarifyDraftDependencies({ db: harness.db, draftEvents: { publish: async () => {} } }),
      {
        intermediaryNodeRunId: CLARIFY_RUN,
        roundId: ROUND_ID,
        questionId: 'q1',
        value: { selectedOptionIndices: [0], customText: '' },
        editor: { userId: 'u_rfc633', displayName: 'u_rfc633', role: 'owner' },
      },
    )
    expect(sink.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'live' }])
  })

  test("a transition in the caller's transaction is announced after it commits, as a transition", async () => {
    await seedRound(harness.db)
    const sink = attach(harness.db)
    await harness.session.transaction(async (tx) => {
      const changed = await createClarifyAnswerWritePort(harness.db).transition(
        { roundId: ROUND_ID, kind: 'cancel', expectedStatus: 'awaiting_human', now: NOW + 1 },
        tx,
      )
      expect(changed).toBe(true)
      expect(sink.changes).toEqual([])
    })
    expect(sink.changes).toEqual([{ taskIds: [TASK_ID], urgency: 'transition' }])
  })

  test('a rolled-back transition is not announced; one that changed nothing is not either', async () => {
    await seedRound(harness.db)
    const sink = attach(harness.db)
    await expect(
      harness.session.transaction(async (tx) => {
        await createClarifyAnswerWritePort(harness.db).transition(
          { roundId: ROUND_ID, kind: 'cancel', expectedStatus: 'awaiting_human', now: NOW + 1 },
          tx,
        )
        throw new Error('roll the cancel back')
      }),
    ).rejects.toThrow('roll the cancel back')
    expect(sink.changes).toEqual([])
    // The round is no longer `answered`: the expected status misses, nothing is written.
    const changed = await createClarifyAnswerWritePort(harness.db).transition({
      roundId: ROUND_ID,
      kind: 'reopen',
      expectedStatus: 'answered',
      now: NOW + 2,
    })
    expect(changed).toBe(false)
    expect(sink.changes).toEqual([])
  })

  test('without an attached sink the port writes exactly as before and tells nobody', async () => {
    await seedRound(harness.db)
    const sink = recordingSink()
    attachCollaborationFactChanges(harness.db, sink)()
    const changed = await createClarifyAnswerWritePort(harness.db).transition({
      roundId: ROUND_ID,
      kind: 'cancel',
      expectedStatus: 'awaiting_human',
      now: NOW + 3,
    })
    expect(changed).toBe(true)
    expect(sink.changes).toEqual([])
  })
})
