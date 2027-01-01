import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
// RFC-023 PR-B T10 — runner envelope-kind branching.
//
// Validates that runner.runNode pivots on detectEnvelopeKind:
//   - 'output'   → legacy happy path (already covered by runner.test.ts)
//   - 'clarify'  → result.clarify is populated; outputs is empty; status=done
//   - 'both'     → status=failed with 'clarify-and-output-both-present'
//   - 'none'     → status=failed with 'envelope' error message
//
// Also exercises the protocol-block wire-up: when opts.clarifyChannel is wired
// with directive:'mandatory' (RFC-148 ADT — the historical hasClarifyChannel
// true), the user prompt contains the buildClarifyProtocolBlock() text so the
// agent reads the rules; when absent, the standard output-only block is the
// only protocol block present.

import {
  nodeRunFixture,
  patchNodeRunFixture,
  readNodeRunFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { DAEMON_SHUTDOWN_ABORT_REASON, type Agent } from '@agent-workflow/shared'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { runNode, storesQuestions, type RunNodeOptions } from './helpers/runner'
import { withScopedEnv as withEnv } from './helpers/scopedEnv'

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')

interface Harness {
  db: PersistenceDb
  appHome: string
  worktreePath: string
  taskId: string
  cleanup: () => void
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: ulid(),
    name: 'asker',
    description: 'an agent that may clarify',
    outputs: ['summary'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: 'You may ask back.',
    schemaVersion: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }
}

async function buildHarness(__db: PersistenceDb): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-runner-clarify-'))
  const worktreePath = join(appHome, 'worktree-fake')
  mkdirSync(worktreePath, { recursive: true })
  const db = __db
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
  })
  await taskFixture(db, {
    name: 'fixture-task',

    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return {
    db,
    appHome,
    worktreePath,
    taskId,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

async function insertPendingNodeRun(db: PersistenceDb, taskId: string): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, { id, taskId, nodeId: 'asker', status: 'pending' })
  return id
}

describeEachProvider('runNode envelope branching (RFC-023)', (harness) => {
  let h: Harness
  beforeEach(async () => {
    h = await buildHarness(harness.db)
  })
  afterEach(() => h.cleanup())

  type StoreQuestion = NonNullable<RunNodeOptions['storeQuestion']>
  /** An agent asks one question. What becomes of it is up to the one who stores it, if there is anybody. */
  const askedQuestion = async (
    store?: (nodeRunId: string) => StoreQuestion,
    signal?: AbortSignal,
  ) => {
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const question = {
      id: 'q1',
      title: 'Pick a DB?',
      kind: 'single',
      recommended: true,
      options: ['Postgres', 'MySQL'],
    }
    const result = await withEnv(
      {
        MOCK_OPENCODE_CLARIFY_BODY: JSON.stringify({ questions: [question] }),
        MOCK_OPENCODE_EMIT_SESSION_ID: 'ses_of_the_asker',
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'asker',
          agent: makeAgent(),
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          clarifyChannel: { kind: 'self', directive: 'mandatory', injectStopNotice: false },
          ...(store === undefined ? {} : { storeQuestion: store(nodeRunId) }),
          ...(signal === undefined ? {} : { signal }),
        }),
    )
    return { result, run: (await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]! }
  }
  const stores = (nodeRunId: string): StoreQuestion =>
    storesQuestions(h.db, nodeRunId).storeQuestion
  const breaksOff = () => {
    throw new Error('the connection was reset')
  }

  test('clarify-only envelope: status=done, result.clarify populated, outputs empty', async () => {
    const handedOver: unknown[] = []
    const { result, run } = await askedQuestion((nodeRunId) => async (asked) => {
      const { runtimeSessionLeases } = tablesOf(h.db)
      handedOver.push(
        asked.questions.map(({ id }) => id),
        asked.sessionId,
        (await readNodeRunFixtures(h.db, { id: nodeRunId }))[0],
        await h.db.select({ held: runtimeSessionLeases.leaseNodeRunId }).from(runtimeSessionLeases),
      )
      return stores(nodeRunId)(asked)
    })

    expect(result.status).toBe('done')
    expect(result.outputs).toEqual({})
    expect(result.clarify).toBeDefined()
    expect(result.clarify?.questions).toHaveLength(1)
    expect(result.clarify?.questions[0]?.id).toBe('q1')
    // The run ends with the round that holds its question. When that is to be stored, what is known of its end is there, and
    // whoever hears the answer can go on in its session.
    expect(handedOver).toEqual([
      ['q1'],
      'ses_of_the_asker',
      expect.objectContaining({
        status: 'running',
        finishedAt: null,
        exitCode: 0,
        tokInput: result.tokenUsage.input,
        tokOutput: result.tokenUsage.output,
      }),
      [{ held: null }],
    ])
    expect(run.status).toBe('done')
    // RFC-100: the mandatory ask-back block must be in the prompt when the clarify channel directive is 'mandatory'
    expect(result.prompt).toContain('MANDATORY ASK-BACK')
  })

  test.each<[string, StoreQuestion | undefined, string, string | null]>([
    [
      'it is refused',
      async () => ({
        errorMessage: 'nobody is left to answer',
        failureCode: 'clarify-forbidden',
      }),
      'nobody is left to answer',
      'clarify-forbidden',
    ],
    [
      'storing it breaks off',
      breaksOff,
      'the question of this agent could not be stored: the connection was reset',
      null,
    ],
    [
      'there is nobody to store it',
      undefined,
      'the question of this agent could not be stored: there is nobody to put it to',
      null,
    ],
  ])(
    'a question is not stored, since %s: the run fails and says why',
    async (_, store, errorMessage, failureCode) => {
      const { result, run } = await askedQuestion(store === undefined ? undefined : () => store)
      expect(result).toMatchObject({ status: 'failed', outputs: {}, errorMessage })
      expect([result.clarify, result.failureCode ?? null]).toEqual([undefined, failureCode])
      expect(run).toMatchObject({
        status: 'failed',
        finishedAt: expect.any(Number),
        exitCode: 0,
        errorMessage,
        failureCode,
      })
    },
  )

  test('a question is stored, and only the answer to the request is lost: the run has asked', async () => {
    const { result, run } = await askedQuestion((nodeRunId) => async (asked) => {
      await stores(nodeRunId)(asked)
      return breaksOff()
    })
    expect([result.status, result.errorMessage]).toEqual(['done', undefined])
    expect(result.clarify?.questions).toHaveLength(1)
    expect(run).toMatchObject({ status: 'done', errorMessage: null })
  })

  test('a person cancels the task while a question is being stored: the run stays canceled', async () => {
    const canceled = { status: 'canceled' as const, finishedAt: 1, errorMessage: 'by a person' }
    const { result, run } = await askedQuestion((nodeRunId) => async () => {
      await patchNodeRunFixture(h.db, { id: nodeRunId }, canceled)
      return breaksOff()
    })
    expect([result.status, result.clarify]).toEqual(['canceled', undefined])
    expect(run).toMatchObject(canceled)
  })

  test('the service stops while a question is being stored: the run is interrupted', async () => {
    const service = new AbortController()
    const { result, run } = await askedQuestion(
      () => async () => {
        service.abort(DAEMON_SHUTDOWN_ABORT_REASON)
        return breaksOff()
      },
      service.signal,
    )
    expect([result.status, result.clarify]).toEqual(['canceled', undefined])
    expect(run.status).toBe('interrupted')
    expect(run.errorMessage).toStartWith(DAEMON_SHUTDOWN_ABORT_REASON)
  })

  // RFC-100: while a clarify channel is ACTIVE, `both` (output + clarify) is a
  // clarify-required violation (the agent must ask back, not finalize), so the
  // errorMessage is `clarify-required-both-present` rather than the generic
  // `clarify-and-output-both-present` (which now only fires when clarify is off
  // — see the RFC-100 runtime-guard test file).
  test('both envelopes while clarify-active: status=failed with clarify-required-both-present', async () => {
    const agent = makeAgent({ outputs: ['summary'] })
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const clarifyBody = JSON.stringify({
      questions: [
        {
          id: 'q1',
          title: 'Why?',
          kind: 'single',
          recommended: false,
          options: ['A', 'B'],
        },
      ],
    })
    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'hedged' }),
        MOCK_OPENCODE_CLARIFY_BODY: clarifyBody,
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'asker',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          clarifyChannel: { kind: 'self', directive: 'mandatory', injectStopNotice: false },
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('clarify-required-both-present')
    expect(result.clarify).toBeUndefined()
  })

  test('clarify envelope with body that parses but contains hard error → status=failed with code prefix', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    // options length 1 is below the MIN of 2 — parseClarifyEnvelopeBody rejects.
    const clarifyBody = JSON.stringify({
      questions: [
        {
          id: 'q1',
          title: 'Bad?',
          kind: 'single',
          recommended: false,
          options: ['only-one'],
        },
      ],
    })
    const result = await withEnv({ MOCK_OPENCODE_CLARIFY_BODY: clarifyBody }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'asker',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        db: h.db,
        clarifyChannel: { kind: 'self', directive: 'mandatory', injectStopNotice: false },
      }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('clarify-options-too-few')
  })

  test('protocol block omitted when no clarify channel is wired', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const result = await withEnv({ MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }) }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'asker',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        db: h.db,
        // clarifyChannel omitted (defaults to { kind: 'none' } semantics)
      }),
    )
    expect(result.status).toBe('done')
    expect(result.prompt).not.toContain('Clarify mode is enabled')
  })

  test('clarify envelope with too many options/questions: parsed body keeps the limits + warnings live in log only', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const clarifyBody = JSON.stringify({
      // 6 questions → truncated to 5; each with 5 options → truncated to 4.
      questions: [1, 2, 3, 4, 5, 6].map((i) => ({
        id: `q${i}`,
        title: `Question ${i}`,
        kind: 'single',
        recommended: false,
        options: ['A', 'B', 'C', 'D', 'E'],
      })),
    })
    const result = await withEnv({ MOCK_OPENCODE_CLARIFY_BODY: clarifyBody }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'asker',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        db: h.db,
        clarifyChannel: { kind: 'self', directive: 'mandatory', injectStopNotice: false },
        ...storesQuestions(h.db, nodeRunId),
      }),
    )
    expect(result.status).toBe('done')
    expect(result.clarify?.questions.length).toBe(5)
    expect(result.clarify?.questions.every((q) => q.options.length === 4)).toBe(true)
    expect(result.clarify?.truncationWarnings.length).toBeGreaterThan(0)
  })

  // RFC-100 runtime ask-back guard: while a clarify channel is ACTIVE
  // (opts.clarifyChannel.directive === 'mandatory' — the historical
  // effectiveHasClarifyChannel; the user has not clicked "Stop clarifying"),
  // the ONLY valid reply is <workflow-clarify>. An
  // agent that emits <workflow-output> instead is rejected with a
  // `clarify-required-*` error (→ same-session followup re-demands clarify; node
  // hard-fails after retries). There is no output escape hatch. Covers BOTH
  // self-clarify and the cross-clarify questioner (identical runner path).
  test('RFC-100: <workflow-output> while clarify-active → failed clarify-required-output-emitted', async () => {
    const agent = makeAgent({ outputs: ['summary'] })
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const result = await withEnv(
      { MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'guessed' }) },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'asker',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          clarifyChannel: { kind: 'self', directive: 'mandatory', injectStopNotice: false },
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('clarify-required-output-emitted')
    // The output was NOT persisted — no silent finalize-on-assumptions.
    expect(result.outputs).toEqual({})
  })

  test("RFC-100: cross-clarify questioner is guarded identically (kind:'cross')", async () => {
    const agent = makeAgent({ outputs: ['summary'] })
    const nodeRunId = await insertPendingNodeRun(h.db, h.taskId)
    const result = await withEnv(
      { MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'guessed' }) },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'asker',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          clarifyChannel: { kind: 'cross', directive: 'mandatory', injectStopNotice: false },
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('clarify-required-output-emitted')
  })
})
