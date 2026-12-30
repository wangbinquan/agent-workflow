import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-056 PR-B T7 — integration tests for the cross-clarify side of /api/clarify.
//
// Mixed routes (existing /api/clarify endpoints, augmented):
//   GET    /api/clarify                    list mixes self + cross with kind chip.
//   GET    /api/clarify/:nodeRunId         branches by node kind; returns
//                                          { kind: 'cross', session: {...} } for
//                                          cross-clarify node_runs.
//   POST   /api/clarify/:nodeRunId/answers branches: accepts directive 'continue'
//                                          or 'stop' for cross-clarify nodes.
//
// LOCKS:
//   1. List returns both self + cross summaries with `kind` chip.
//   2. Detail returns cross-clarify session shape when nodeRunId belongs to a
//      cross-clarify node.
//   3. POST + directive='continue' answers a cross-clarify session.
//   4. POST + directive='stop' marks the session 'answered'+'stop' and the
//      response surfaces 'questioner-stop-triggered'.
//   5. If-Match mismatch returns 409 cross-clarify-iteration-mismatch.
//   6. POST fails for cross-clarify with non-admin / non-target actor (auth gate).

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'

import { createClarifyRound } from './helpers/clarifyUseCases'
import { describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { ulid } from 'ulid'

import { eq } from 'drizzle-orm'
import type { ClarifyQuestion, WorkflowDefinition } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'

const TOKEN = 'a'.repeat(64)

const Q1: ClarifyQuestion = {
  id: 'q1',
  title: 'Why Redis?',
  kind: 'single',
  recommended: false,
  options: [
    { label: 'Cluster reuse', description: '', recommended: false, recommendationReason: '' },
    { label: 'Simplicity', description: '', recommended: false, recommendationReason: '' },
  ],
}

async function req(app: Hono, path: string, init?: RequestInit): Promise<Response> {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(init?.headers ?? {}) },
  })
}

function defaultDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'questioner', kind: 'agent-single', agentName: 'questioner' },
      { id: 'cross1', kind: 'clarify-cross-agent' },
    ],
    edges: [
      {
        id: 'e_q_cc',
        source: { nodeId: 'questioner', portName: '__clarify__' },
        target: { nodeId: 'cross1', portName: 'questions' },
      },
      {
        id: 'e_cc_d',
        source: { nodeId: 'cross1', portName: 'to_designer' },
        target: { nodeId: 'designer', portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  }
}

async function seedTask(
  db: PersistenceDb,
  opts: { taskId?: string } = {},
  lineage?: typeof providerTaskLineage,
): Promise<{ taskId: string }> {
  const taskId = opts.taskId ?? `task_${ulid()}`
  const def = defaultDef()
  const workflowId = `wf_${taskId}`
  await workflowFixture(
    db,
    {
      id: workflowId,
      name: 'wf',
      description: '',
      definition: JSON.stringify(def),
      version: 1,
      schemaVersion: 4,
    },
    { onConflict: 'ignore' },
  )
  await taskFixture(
    db,
    {
      id: taskId,
      name: 'fixture-task',
      workflowId,
      workflowSnapshot: JSON.stringify(def),
      repoPath: '/tmp/aw-rfc056-routes-test',
      worktreePath: '',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'awaiting_human',
      inputs: '{}',
      startedAt: Date.now(),

      ...(lineage?.(taskId) ?? {}),
    },
    { onConflict: 'ignore' },
  )
  return { taskId }
}

async function seedCrossClarifySession(
  db: PersistenceDb,
  opts: { taskId?: string } = {},
  lineage?: typeof providerTaskLineage,
): Promise<{ taskId: string; intermediaryNodeRunId: string; sessionId: string }> {
  const { taskId } = await seedTask(db, opts.taskId ? { taskId: opts.taskId } : {}, lineage)
  const questionerRunId = ulid()
  // Seed prior designer + questioner node_runs so the answer's auto-dispatch has
  // runs to inherit when the test submits with directive='continue'.
  await nodeRunFixture(db, {
    id: questionerRunId,
    taskId,
    nodeId: 'questioner',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })
  await nodeRunFixture(db, {
    id: ulid(),
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })
  const { round: session, intermediaryNodeRunId: crossClarifyNodeRunId } = await createClarifyRound(
    withO2Closure({
      kind: 'cross',
      db,
      taskId,
      intermediaryNodeId: 'cross1',
      askingNodeId: 'questioner',
      askingNodeRunId: questionerRunId,
      targetConsumerNodeId: 'designer',
      loopIter: 0,
      questions: [Q1],
    }),
  )
  return { taskId, intermediaryNodeRunId: crossClarifyNodeRunId, sessionId: session.id }
}

describe('GET /api/clarify — mixed self + cross with kind chip', () => {
  registerProviderApplication((buildApp, seedTask, seedCrossClarifySession) => {
    test('list mixes self-clarify and cross-clarify sessions and tags each with kind', async () => {
      const { db, app } = await buildApp()
      // Self-clarify session
      const taskA = `task_${ulid()}`
      const def: WorkflowDefinition = {
        $schema_version: 3,
        inputs: [],
        nodes: [
          { id: 'designer', kind: 'agent-single', agentName: 'designer' },
          { id: 'c1', kind: 'clarify', title: 'self-clarify' },
        ],
        edges: [],
        outputs: [],
      }
      await workflowFixture(db, {
        id: `wf_${taskA}`,
        name: 'wf',
        description: '',
        definition: JSON.stringify(def),
        version: 1,
        schemaVersion: 3,
      })
      await taskFixture(db, {
        id: taskA,
        name: 't',
        workflowId: `wf_${taskA}`,
        workflowSnapshot: JSON.stringify(def),
        repoPath: '/tmp',
        worktreePath: '',
        baseBranch: 'main',
        branch: `agent-workflow/${taskA}`,
        status: 'awaiting_human',
        inputs: '{}',
        startedAt: Date.now() - 100, // earlier
      })
      const sourceRunId = ulid()
      await nodeRunFixture(db, {
        id: sourceRunId,
        taskId: taskA,
        nodeId: 'designer',
        status: 'done',
        retryIndex: 0,
        iteration: 0,
      })
      await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId: taskA,
          askingNodeId: 'designer',
          askingNodeRunId: sourceRunId,
          askingShardKey: null,
          intermediaryNodeId: 'c1',
          iteration: 0,
          questions: [Q1],
        }),
      )

      await seedCrossClarifySession(db)

      const res = await req(app, '/api/clarify')
      expect(res.status).toBe(200)
      const body = (await res.json()) as Array<{ kind: 'self' | 'cross' }>
      const kinds = new Set(body.map((b) => b.kind))
      expect(kinds.has('self')).toBe(true)
      expect(kinds.has('cross')).toBe(true)
    })
  })
})

describe('GET /api/clarify/:nodeRunId — branches by node kind', () => {
  registerProviderApplication((buildApp, seedTask, seedCrossClarifySession) => {
    // RFC-372: both failure paths must use the original ACL and transport errors.
    test('follow-up refuses malformed requests and ordinary rounds without changing the round', async () => {
      const { db, app } = await buildApp()
      const { intermediaryNodeRunId } = await seedCrossClarifySession(db)
      const path = `/api/clarify/${intermediaryNodeRunId}`
      const before = await (await req(app, path)).json()
      for (const [body, code, status] of [
        [{}, 'clarify-followup-invalid', 422],
        [
          {
            requestId: '84f7d478-e89b-4b55-95df-a43e3687fa23',
            parentQuestionId: 'q1',
            basis: 'v1:basis',
          },
          'clarify-followup-mode',
          409,
        ],
        // RFC-746: the parent's id and the category were written by an agent and are sent back as they are, so a NUL
        // character in them is not what this request is refused for; in what the person adds, it is.
        [
          {
            requestId: '84f7d478-e89b-4b55-95df-a43e3687fa23',
            parentQuestionId: 'q\u0000',
            basis: 'v1:basis',
          },
          'clarify-followup-mode',
          409,
        ],
        [
          {
            requestId: '84f7d478-e89b-4b55-95df-a43e3687fa23',
            categoryPath: ['c\u0000'],
            basis: 'v1:basis',
          },
          'clarify-followup-mode',
          409,
        ],
        [
          {
            requestId: '84f7d478-e89b-4b55-95df-a43e3687fa23',
            parentQuestionId: 'q1',
            instruction: 'more\u0000',
            basis: 'v1:basis',
          },
          'text-nul-character',
          422,
        ],
      ] as const) {
        const response = await req(app, path + '/followup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(response.status).toBe(status)
        expect(await response.json()).toMatchObject({ code })
      }
      expect(await (await req(app, path)).json()).toEqual(before)
    })

    test('returns ClarifyRound (with kind="cross" + intermediaryNodeId) for cross-clarify node_run', async () => {
      // RFC-058 T14: detail endpoint now emits a single ClarifyRound shape;
      // cross-clarify rows surface as `kind: 'cross'` + `intermediaryNodeId`
      // (formerly `crossClarifyNodeId`).
      const { db, app } = await buildApp()
      const { intermediaryNodeRunId: crossClarifyNodeRunId } = await seedCrossClarifySession(db)

      const res = await req(app, `/api/clarify/${crossClarifyNodeRunId}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        kind: 'self' | 'cross'
        status: string
        questions: unknown[]
        intermediaryNodeId: string
      }
      expect(body.kind).toBe('cross')
      expect(body.status).toBe('awaiting_human')
      expect(body.questions.length).toBe(1)
      expect(body.intermediaryNodeId).toBe('cross1')
    })
  })
})

describe('POST /api/clarify/:nodeRunId/answers — cross-clarify directive branch', () => {
  // RFC-132 PR-B (universal deferred model): the quick channel AUTO-DISPATCHES for EVERY task via
  // autoDispatchClarifyRound. RFC-162 (designer-by-default deleted): a cross round produces ONE
  // questioner entry, and the quick channel auto-dispatches self/questioner ONLY (designers are
  // never auto-dispatched). So a 'continue' answer reruns the QUESTIONER
  // (cross-clarify-questioner-rerun) and mints NO designer — "let the upstream revise" is now an
  // explicit board reassign, not an implicit designer-scope. The response is the autodispatch shape.
  registerProviderApplication((buildApp, seedTask, seedCrossClarifySession) => {
    test('directive=continue auto-dispatches the questioner rerun (no designer)', async () => {
      const { db, app } = await buildApp()
      const { taskId, intermediaryNodeRunId: crossClarifyNodeRunId } =
        await seedCrossClarifySession(db)
      const res = await req(app, `/api/clarify/${crossClarifyNodeRunId}/answers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          directive: 'continue',
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { ok: boolean; kind: string; roundKind: string }
      expect(body.kind).toBe('autodispatch')
      expect(body.roundKind).toBe('cross')
      const { nodeRuns } = tablesOf(db)
      const runs = await db
        .select(nodeRunFixtureColumns(db))
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId))
      // The asker (questioner) re-runs; RFC-162 creates no designer entry → no designer rerun.
      expect(
        runs.some(
          (r) => r.nodeId === 'questioner' && r.rerunCause === 'cross-clarify-questioner-rerun',
        ),
      ).toBe(true)
      expect(
        runs.some((r) => r.nodeId === 'designer' && r.rerunCause === 'cross-clarify-answer'),
      ).toBe(false)
    })
  })

  registerProviderApplication((buildApp, seedTask, seedCrossClarifySession) => {
    test('directive=stop auto-dispatches the questioner stop rerun (no designer)', async () => {
      const { db, app } = await buildApp()
      const { taskId, intermediaryNodeRunId: crossClarifyNodeRunId } =
        await seedCrossClarifySession(db)
      const res = await req(app, `/api/clarify/${crossClarifyNodeRunId}/answers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          directive: 'stop',
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { kind: string; roundKind: string }
      expect(body.kind).toBe('autodispatch')
      expect(body.roundKind).toBe('cross')
      const { nodeRuns, clarifyRounds } = tablesOf(db)
      const runs = await db
        .select(nodeRunFixtureColumns(db))
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId))
      // stop → the questioner re-runs (with the STOP anchor); NO designer rerun.
      expect(
        runs.some(
          (r) => r.nodeId === 'questioner' && r.rerunCause === 'cross-clarify-questioner-rerun',
        ),
      ).toBe(true)
      expect(
        runs.some((r) => r.nodeId === 'designer' && r.rerunCause === 'cross-clarify-answer'),
      ).toBe(false)
      // 'stop' persists onto the round.
      const round = (
        await db
          .select()
          .from(clarifyRounds)
          .where(eq(clarifyRounds.intermediaryNodeRunId, crossClarifyNodeRunId))
          .limit(1)
      )[0]
      expect(round?.directive).toBe('stop')
    })
  })

  // RFC-132 PR-B: the unified quick channel honors If-Match via autoDispatchClarifyRound, which throws
  // the shared 'clarify-iteration-mismatch' (not the cross-specific code) — the single path.
  registerProviderApplication((buildApp, seedTask, seedCrossClarifySession) => {
    test('If-Match header mismatch → 409 clarify-iteration-mismatch', async () => {
      const { db, app } = await buildApp()
      const { intermediaryNodeRunId: crossClarifyNodeRunId } = await seedCrossClarifySession(db)
      const res = await req(app, `/api/clarify/${crossClarifyNodeRunId}/answers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'If-Match': '99' },
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          directive: 'continue',
        }),
      })
      expect(res.status).toBe(409)
      const body = (await res.json()) as { code: string }
      expect(body.code).toBe('clarify-iteration-mismatch')
    })
  })
})

// RFC-162: retired — per-question `questionScopes` deleted (cross unified with self). The clarify
// submit schema no longer accepts `questionScopes` (extra keys are stripped, not an error), the
// detail response no longer surfaces `questionScopes`, and there is no more
// `cross-clarify-question-scopes-malformed` 422. The surviving directive coverage (a 'continue'
// cross answer reruns the questioner, no designer) lives in the directive-branch block above.

// RFC-359 W50: keep native registrations while the selected calls use the complete provider application.
// RFC-359 AC-6：生命周期走共用的 `describeEachProviderHttpApplication`（`tests/helpers/`），
// 这里只剩「把本文件的 seed 夹具绑上去」这一点文件私有的东西。
function registerProviderApplication(
  register: (
    buildApp: () => Promise<{ db: PersistenceDb; app: Hono }>,
    seedTaskFixture: typeof seedTask,
    seedCrossClarifySessionFixture: typeof seedCrossClarifySession,
  ) => void,
): void {
  describeEachProviderHttpApplication(
    'provider',
    {
      token: TOKEN,
      opencodeVersion: '1.14.25',
      dbVersion: 1,
      tempPrefix: 'rfc359-w50-routes-cross-clarify-',
    },
    (scope) =>
      register(
        async () => ({ db: scope.harness.db, app: (await scope.open()).app }),
        (db, opts) => seedTask(db, opts, providerTaskLineage),
        (db, opts) => seedCrossClarifySession(db, opts, providerTaskLineage),
      ),
  )
}

function providerTaskLineage(id: string) {
  return {
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  }
}
