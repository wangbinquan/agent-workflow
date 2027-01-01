// RFC-395 II-a A3 sites fix round: B1/B5/B10/SA7 must observe migrated sites and exact bytes,
// not merely repeat reader calls. Private site bodies are evaluated with external effects bound.
import {
  createRunSelectionReader,
  createNodeRunQueries,
} from '@/modules/task-execution/composition'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  REPO_PREP_NODE_ID,
  isTaskWorkspaceUnbound,
  type CommitPushMeta,
} from '@agent-workflow/shared'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  taskReadColumns,
  taskRequestedSourceColumns,
} from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { decodeRequestedSource } from '@/modules/task-execution/domain/storedTaskRepositorySurface'
import { createRunHistorySnapshot } from '@/modules/task-execution/public/queries'
import { createTaskPreparationQueries } from '@/modules/task-execution/infrastructure/taskPreparationQueries'
import type { EarlierCommits } from '@/modules/task-execution/application/ports/commitPush'
import { prepareConsumedInputs } from '@/modules/task-execution/public/participants'
import {
  PersistedRepositoryPreparationStep,
  type RepositoryPreparationDescriptorReader,
  type RepositoryPreparationMechanicsPort,
} from '@/modules/task-execution/application/drive/repositoryPreparationStep'
import type { TaskDriveContext } from '@/modules/task-execution/application/drive/taskDriveCoordinator'
import { storedCommitPush } from '@/modules/task-execution/domain/commitPushOutcome'
import { leavesHalfAChange } from '@/modules/task-execution/engine/scope/frontierRules'
import { ConflictError, DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { describeEachProvider } from './helpers/eachProvider'
import {
  taskFixture,
  workflowFixture,
  nodeRunFixture,
  patchTaskFixture,
  type NodeRunFixtureSpec,
} from './helpers/model'
import { wakeSnapshotOf } from './helpers/workgroupWake'
import { rfc395SourceFunction } from './helpers/rfc395SourceFunction'
import { parseConsumedJson as headParseConsumedJson } from './helpers/rfc395HeadConsumed'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createRepositoryPreparationRetryReads } from '@/modules/task-execution/infrastructure/taskContinuationStore'

// RFC-478: the deferred repository preparation left services/task.ts; its one step factory became a reader and a
// mechanics port implementation (composition assembles the step), so the site below evaluates both.
const taskPath = 'modules/task-execution/infrastructure/deferredRepositoryPreparation.ts'
// RFC-694: the retry's snapshot step moved to application (its reads are the continuation store's, on the handle).
const retryPath = 'modules/task-execution/application/repositoryPreparationRetry.ts'
const siteBindings = {
  tablesOf,
  eq,
  REPO_PREP_NODE_ID,
  isTaskWorkspaceUnbound,
  taskReadColumns,
  taskRequestedSourceColumns,
  decodeRequestedSource,
  createNodeRunQueries,
  createRunSelectionReader,
  // RFC-395 II-a A7: B1 now reads the preparation port.
  createTaskPreparationQueries,
  ConflictError,
  DomainError,
  NotFoundError,
}

describeEachProvider('RFC-395 A3 migrated synthetic sites', (harness) => {
  async function seed() {
    const definition = { $schema_version: 2, inputs: [], nodes: [], edges: [] }
    await workflowFixture(harness.db, { id: 'site-workflow', name: 'site-workflow', definition })
    await taskFixture(harness.db, {
      id: 'site-task',
      workflowId: 'site-workflow',
      workflowSnapshot: definition,
      repoPath: '',
      worktreePath: '',
      baseBranch: 'main',
      branch: 'main',
      repoGroupId: 'group',
      status: 'running',
      inputs: {},
      startedAt: 0,
    })
  }
  function prepStep(effects: string[]) {
    const bindings = {
      ...siteBindings,
      getTask: async () => ({ id: 'site-task' }),
      hasDurableRepositoryPreparation: async () => {
        effects.push('prior-check')
        return false
      },
      withTaskExecutionWrite: async (_db: unknown, body: (tx: unknown) => Promise<void>) => {
        effects.push('owner-write')
        await body({})
      },
      fenceTaskWrite: async () => {
        effects.push('fence')
      },
      // RFC-725: the mechanics hand the module's logger to the binding's reclaim.
      log: createLogger('rfc395-a3'),
      runDeferredRepoPreparation: async () => {
        effects.push('prepare')
        return { ok: true }
      },
    }
    const reader = rfc395SourceFunction<
      (input: { deps: { db: PersistenceDb } }) => RepositoryPreparationDescriptorReader
    >(taskPath, 'createDeferredRepositoryPreparationReader', bindings)
    const mechanics = rfc395SourceFunction<
      (input: {
        deps: {
          db: PersistenceDb
          repositoryPreparation: { reclaimStalePreparation: () => Promise<void> }
        }
      }) => RepositoryPreparationMechanicsPort
    >(taskPath, 'createDeferredRepositoryPreparationMechanics', bindings)
    // RFC-725: the stale-preparation reclaim is source-control's, through the preparation binding.
    const deps = {
      db: harness.db,
      repositoryPreparation: {
        reclaimStalePreparation: async () => {
          effects.push('cleanup')
        },
      },
    }
    return new PersistedRepositoryPreparationStep(reader({ deps }), mechanics({ deps }))
  }
  test('B1 first preparation reaches prepare without retry-only work; a prior attempt takes that path', async () => {
    await seed()
    const effects: string[] = []
    const context = { taskId: 'site-task', execution: {} } as TaskDriveContext
    expect(await prepStep(effects).run(context)).toEqual({ kind: 'ready' })
    expect(effects).toEqual(['prepare'])
    await nodeRunFixture(harness.db, {
      id: 'prior-prep',
      taskId: 'site-task',
      nodeId: REPO_PREP_NODE_ID,
      status: 'failed',
      retryIndex: 8,
    })
    effects.length = 0
    expect(await prepStep(effects).run(context)).toEqual({ kind: 'ready' })
    expect(effects).toEqual(['prior-check', 'owner-write', 'fence', 'cleanup', 'prepare'])
  })
  test('B10 G6 retry site picks retryIndex before seq and reports a missing attempt', async () => {
    await seed()
    await patchTaskFixture(harness.db, { id: 'site-task' }, { status: 'failed' })
    type Snapshot = { prep: { id: string; retryIndex: number } }
    const load = rfc395SourceFunction<(dependencies: object, taskId: string) => Promise<Snapshot>>(
      retryPath,
      'loadRetrySnapshot',
      {
        ...siteBindings,
        REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES: ['failed', 'interrupted'],
        REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES: ['failed', 'interrupted'],
        retryPreparationInput: () => ({}),
        retryGitIdentity: () => null,
      },
    )
    const deps = {
      store: { reads: createRepositoryPreparationRetryReads(harness.db) },
      awaitTaskSettled: async () => {},
      isTaskActive: () => false,
    }
    await expect(load(deps, 'site-task')).rejects.toMatchObject({ code: 'repo-prep-run-missing' })
    await nodeRunFixture(harness.db, {
      id: 'prep-high',
      taskId: 'site-task',
      nodeId: REPO_PREP_NODE_ID,
      status: 'failed',
      retryIndex: 8,
    })
    await nodeRunFixture(harness.db, {
      id: 'prep-late',
      taskId: 'site-task',
      nodeId: REPO_PREP_NODE_ID,
      status: 'failed',
      retryIndex: 1,
    })
    expect((await load(deps, 'site-task')).prep).toMatchObject({ id: 'prep-high', retryIndex: 8 })
  })
  test('B10 G6 commit recovery is task-wide: a newer failed sibling suppresses the older interrupted commit', async () => {
    await seed()
    const rows = [
      { id: 'parent', nodeId: 'agent', seq: 1, status: 'done' },
      {
        id: 'old-commit',
        nodeId: '__commit_push__',
        seq: 2,
        status: 'interrupted',
        parentNodeRunId: 'parent',
        rerunCause: 'commit-push',
      },
      {
        id: 'late-commit',
        nodeId: '__commit_push__:next',
        seq: 3,
        status: 'failed',
        parentNodeRunId: 'other-parent',
        rerunCause: 'commit-push',
      },
    ] as const
    for (const row of rows) await nodeRunFixture(harness.db, { ...row, taskId: 'site-task' })
    const started: string[] = []
    // RFC-409: the scope loop moved to engine/scope/runScope.ts and reads its facts through the scope ports.
    const resume = rfc395SourceFunction<(rows: unknown) => Promise<void>>(
      'modules/task-execution/engine/scope/runScope.ts',
      'resumeInterruptedCommitPush',
      {
        args: {},
        commitPushResumePending: true,
        leavesHalfAChange,
        storedCommitPush,
        holdsUnendedWork: () => false, // RFC-751: no wrapper in these cases has stood aside.
        scopeNodeById: new Map([['agent', { id: 'agent' }]]),
        ports: {
          task: { rowId: 'site-task', topLevelIds: new Set(['agent']) },
          execution: undefined,
          persistence: {
            selection: createRunSelectionReader(harness.db),
            nodeRuns: {
              transition: async () => {
                throw new Error('unexpected cancellation')
              },
            },
          },
        },
        log: { info() {} },
        startCommitPush: (node: { id: string }) => {
          started.push(node.id)
        },
      },
    )
    const facts = await createNodeRunQueries(harness.db).list({ taskId: 'site-task' })
    await resume(facts)
    expect(started).toEqual([])
    await harness.db
      .delete(tablesOf(harness.db).nodeRuns)
      .where(eq(tablesOf(harness.db).nodeRuns.id, 'late-commit'))
    await resume(facts.filter((row) => row.id !== 'late-commit'))
    expect(started).toEqual(['agent'])
  })
  // 2026-12: the drive before this one may have left changes unpublished. Which runs are looked at again, and which of
  // their repositories not: a commit that has ended, well or not, is never repeated.
  const second = { id: 'second', startedAt: 30, finishedAt: 40 }
  const first = { id: 'first', startedAt: 10, finishedAt: 20 }
  const beside = { id: 'first', startedAt: 10, finishedAt: 35 }
  const later = { id: 'third', startedAt: 50, finishedAt: 60 }
  const wrapper = { id: 'wrapper', startedAt: 45, status: 'running', mergeState: null } as const
  type CommitStatus = 'done' | 'failed' | 'interrupted' | 'canceled' | 'running'
  const committed = (id: string, status: CommitStatus, repository = '') => ({
    id: `commit-${id}${repository}`,
    nodeId: `__commit_push__:${id}${repository}`,
    parentNodeRunId: id,
    rerunCause: 'commit-push' as const,
    status,
    mergeState: null,
  })
  const outcome = (commitSha: string | null): CommitPushMeta => ({
    repoPath: '/worktree',
    repoBranch: 'task',
    pushTarget: 'origin/task',
    baseRef: 'main',
    commitSha,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    messageSource: 'fallback',
    repairAttempts: 0,
    pushOutcome: commitSha === null ? 'skipped-empty' : 'commit-local-failed',
    pushError: null,
  })
  const cases: readonly {
    readonly what: string
    readonly rows: readonly (Partial<NodeRunFixtureSpec> & { readonly id: string })[]
    readonly landed?: readonly string[]
    /** Each run with its commits that have ended, and with those that were cut short. */
    readonly looksAt: readonly (readonly [string, readonly string[], (readonly string[])?])[]
  }[] = [
    { what: 'nothing was committed yet', rows: [first, second], looksAt: [['second', []]] },
    {
      what: 'a conflict waits for a person',
      rows: [first, second, { ...later, mergeState: 'conflict-human' }],
      looksAt: [],
    },
    {
      what: 'a person repeats the node in conflict',
      rows: [
        first,
        second,
        { ...later, mergeState: 'abandoned' },
        { id: 'again', nodeId: 'third', startedAt: 70, status: 'running', mergeState: null },
      ],
      looksAt: [],
    },
    {
      what: 'a conflict inside a wrapper waits for a person',
      rows: [first, wrapper, { ...later, mergeState: 'conflict-human', containerRunId: 'wrapper' }],
      looksAt: [['first', []]],
    },
    {
      what: 'a run was merged into the worktree of a wrapper',
      rows: [first, wrapper, { ...later, containerRunId: 'wrapper' }],
      looksAt: [['first', []]],
    },
    {
      what: 'the last run was committed',
      rows: [first, second, committed('second', 'done', ':a')],
      looksAt: [['second', ['__commit_push__:second:a']]],
    },
    {
      what: 'another run ended while the committed one was at work',
      rows: [beside, second, committed('second', 'done')],
      looksAt: [
        ['second', ['__commit_push__:second']],
        ['first', []],
      ],
    },
    {
      what: 'the last commit failed',
      rows: [
        beside,
        second,
        { ...committed('first', 'done'), startedAt: 5, commitPush: outcome(null) },
        { ...committed('second', 'failed'), commitPush: outcome('beef') },
      ],
      looksAt: [['second', ['__commit_push__:second']]],
    },
    {
      what: 'a run ended after the one whose commit failed',
      rows: [second, later, committed('second', 'failed')],
      looksAt: [
        ['second', ['__commit_push__:second']],
        ['third', []],
      ],
    },
    {
      what: 'this start has finished the merge of an older run',
      rows: [first, second, committed('second', 'done')],
      landed: ['first'],
      looksAt: [
        ['first', []],
        ['second', ['__commit_push__:second']],
      ],
    },
    {
      what: 'the commit of the second repository was cut short',
      rows: [
        first,
        second,
        committed('second', 'done', ':a'),
        committed('second', 'interrupted', ':b'),
      ],
      looksAt: [['second', ['__commit_push__:second:a'], ['__commit_push__:second:b']]],
    },
    {
      what: 'a person had canceled the task before the commit was sent, and has repeated an earlier node',
      rows: [first, second, committed('second', 'canceled'), { ...later, nodeId: 'first' }],
      looksAt: [
        ['second', [], ['__commit_push__:second']],
        ['first', []],
      ],
    },
    {
      what: 'nobody has written down that the commit was cut short',
      rows: [first, second, committed('second', 'running')],
      looksAt: [['second', [], ['__commit_push__:second']]],
    },
  ]
  for (const { what, rows, landed, looksAt } of cases)
    test(`RFC-370 what a start looks for to publish: ${what}`, async () => {
      await seed()
      for (const row of rows)
        await nodeRunFixture(harness.db, {
          taskId: 'site-task',
          nodeId: row.id,
          status: 'done',
          mergeState: 'merged',
          ...row,
        })
      const started: [string, string[], string[]][] = []
      const named: string[][] = []
      const nodes = ['first', 'second', 'third']
      const resume = rfc395SourceFunction<(rows: unknown) => Promise<void>>(
        'modules/task-execution/engine/scope/runScope.ts',
        'resumeInterruptedCommitPush',
        {
          args: { recovered: landed === undefined ? undefined : { landed: new Set(landed) } },
          commitPushResumePending: true,
          leavesHalfAChange,
          storedCommitPush,
          holdsUnendedWork: () => false,
          scopeNodeById: new Map(nodes.map((id) => [id, { id }])),
          ports: {
            task: { rowId: 'site-task', topLevelIds: new Set(nodes) },
            execution: undefined,
            persistence: { selection: createRunSelectionReader(harness.db), nodeRuns: {} },
          },
          log: { info() {} },
          startCommitPush: (node: { id: string }, commits: EarlierCommits) => {
            started.push([node.id, [...commits.ended], [...commits.cutShort]])
            named.push([...commits.named])
          },
        },
      )
      await resume(await createNodeRunQueries(harness.db).list({ taskId: 'site-task' }))
      expect(started).toEqual(
        looksAt.map(([id, ended, cutShort = []]) => [id, [...ended], [...cutShort]]),
      )
      // Each of them is told of every commit that the task has made, whichever run it belongs to.
      expect(named).toEqual(looksAt.map(() => (what === 'the last commit failed' ? ['beef'] : [])))
    })
})

describe('RFC-395 A3 source lookup and designer anchors', () => {
  test('SA7 encoder preserves computed own keys and the review site retains HEAD lookup semantics', async () => {
    for (const sourceNodeId of [
      'source',
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
    ]) {
      const record = { [sourceNodeId]: 'source-run' }
      expect(prepareConsumedInputs({ record }).consumedUpstreamRunsJson).toBe(
        JSON.stringify(record),
      )
      for (const json of [
        null,
        '{}',
        'invalid',
        JSON.stringify(record),
        JSON.stringify({ [sourceNodeId]: 'old' }),
      ]) {
        // RFC-687: the dispatch is application's; the review site reads the consumed edges through its read port.
        const covers = rfc395SourceFunction<(row: { id: string }) => Promise<boolean>>(
          'modules/collaboration/application/review/reviewDispatch.ts',
          'coversSource',
          {
            sourceNodeId,
            sourceRun: { id: 'source-run' },
            dependencies: {
              reads: {
                consumed: async () =>
                  Object.entries(headParseConsumedJson(json)).map(
                    ([producerNodeId, producerRunId]) => ({ producerNodeId, producerRunId }),
                  ),
              },
            },
          },
        )
        const prior = headParseConsumedJson(json)[sourceNodeId]
        expect(await covers({ id: 'review' })).toBe(prior === undefined || prior === 'source-run')
      }
    }
  })
  test('B5 a consumed designer trigger cannot coalesce the still-open ledger with a different chain', async () => {
    type Ledger = { open: boolean; borrowAgentName: string | null; anchorRunIds: Set<string> }
    const entries = [
      { id: 'a', triggerRunId: 'consumed-anchor' },
      { id: 'b', triggerRunId: 'open-anchor' },
    ]
    // RFC-689: the borrow resolution moved to collaboration's application layer; its statements arrive through the
    // question dispatch's read port (one member per HEAD statement), so the site body takes a fake read port.
    const reads = {
      dispatchedDesignerEntries: () => entries,
      listDispatchFacts: async () => [],
      runIdsWithOutput: async () => new Set(),
    }
    const resolveDesigner = rfc395SourceFunction<
      (
        reads: unknown,
        task: string,
        node: string,
        iteration: number,
        definition: unknown,
      ) => Promise<Ledger>
    >(
      'modules/collaboration/application/questions/questionDispatch.ts',
      'resolveDesignerBorrowForNode',
      {
        CLOSED_LEDGER: { open: false, borrowAgentName: null, anchorRunIds: new Set() },
        effectiveTarget: () => 'designer',
        isDispatchedEntryConsumed: async (entry: { id: string }) => entry.id === 'a',
        isBorrowHomeFor: () => false,
      },
    )
    const designer = await resolveDesigner(reads, 'task', 'designer', 0, {})
    expect([...designer.anchorRunIds]).toEqual(['open-anchor'])
    const resolveBorrow = rfc395SourceFunction<
      (
        reads: unknown,
        task: string,
        node: string,
        iteration: number,
        definition: unknown,
      ) => Promise<unknown>
    >('modules/collaboration/application/questions/questionDispatch.ts', 'resolveBorrowForNode', {
      ConflictError,
      resolveDesignerBorrowForNode: async () => designer,
      resolveDeferredSelfQuestionerBorrowForNode: async () => ({
        open: true,
        borrowAgentName: null,
        anchorRunIds: new Set(['consumed-anchor']),
      }),
      ledgerDesc: () => 'open',
      TASK_QUESTION_CONFLICT: { borrowLedgerConflict: 'borrow-ledger-conflict' },
    })
    const dispatchedReads = { hasDispatchedEntry: () => [{ id: 'dispatched' }] }
    await expect(resolveBorrow(dispatchedReads, 'task', 'designer', 0, {})).rejects.toMatchObject({
      code: 'borrow-ledger-conflict',
    })
  })
})

test('B10 wake fixtures use production selection for twelve NULL-seq host rows', async () => {
  const { snapshot } = await wakeSnapshotOf({
    config: {
      workgroupId: 'wg',
      workgroupName: 'wg',
      mode: 'free_collab',
      leaderMemberId: null,
      switches: { shareOutputs: true, directMessages: false, blackboard: false },
      maxRounds: 20,
      completionGate: false,
      instructions: '',
      goal: '',
      members: [],
    },
    assignments: [],
    messages: [],
    cursors: new Map(),
    budgetUsed: 12,
    inFlight: {
      leaderRunning: false,
      runningAssignmentIds: new Set(),
      messageTurnMemberIds: new Set(),
    },
    gate: { declaredDone: false, awaitingConfirmation: false, rejected: false },
  })
  // HEAD's NULL-seq fallback compares IDs lexically: "9" follows "11".
  expect(snapshot.hostRuns.filter((row) => row.selection.current).map((row) => row.id)).toEqual([
    'wake-budget-member-9',
  ])
  expect(
    snapshot.hostRuns.find((row) => row.id === 'wake-budget-member-9')?.selection.sequence,
  ).toBe(11)
  expect(
    snapshot.hostRuns.find((row) => row.id === 'wake-budget-member-11')?.selection.current,
  ).toBe(false)
})

test('A3 item 9 repair sites keep HEAD task-wide seq ordering, hinted review precedence and active-status filters', async () => {
  const rows = [
    {
      id: 'z-old',
      nodeId: 'review',
      seq: 1,
      status: 'awaiting_review',
      iteration: 1,
      containerRunId: 'old-frame',
    },
    {
      id: 'a-new',
      nodeId: 'review',
      seq: 2,
      status: 'awaiting_review',
      iteration: 2,
      containerRunId: 'new-frame',
    },
    { id: 'later-failed', nodeId: 'review', seq: 3, status: 'failed', iteration: 3 },
  ]
  // RFC-675: the use case moved to application; its node-run reads come through the repair store.
  const path = 'modules/task-execution/application/taskRepair.ts'
  const preflight = rfc395SourceFunction<
    (deps: object, option: string, ctx: object) => Promise<{ action: Record<string, unknown> }>
  >(path, 'preflight', {
    ACTIVITY_GATED_OPTIONS: new Set(),
    createRunHistorySnapshot,
    detailStrings: (detail: Record<string, unknown>, key: string) => detail[key],
    repairHintNodeRunId: (detail: { hint?: string }) => detail.hint ?? null,
    isReviewNode: () => true,
    deriveScopeRoot: async () => null,
    available: (action: object) => ({ action }),
    unavailable: (reason: string) => {
      throw new Error(reason)
    },
  })
  const deps = {
    store: {
      listNodeRunStates: async () => rows,
      listNodeRuns: async () => rows,
      findNodeRun: async (_task: string, id: string) => rows.find((row) => row.id === id) ?? null,
    },
    clarify: { latestClosedForNodeRun: async () => ({ roundId: 'round', status: 'answered' }) },
  }
  const ctx = {
    task: { id: 'task', status: 'awaiting_review' },
    definition: { nodes: [{ id: 'review' }] },
    alert: { detail: { nodeRunIds: rows.map((row) => row.id) } },
  }
  expect((await preflight(deps, 'U1.cancel-older-keep-newest', ctx)).action).toMatchObject({
    keep: 'a-new',
    cancel: ['z-old'],
  })
  expect((await preflight(deps, 'U1.cancel-newer-keep-oldest', ctx)).action).toMatchObject({
    keep: 'z-old',
    cancel: ['a-new'],
  })
  expect((await preflight(deps, 'S1.recreate-doc-version', ctx)).action.iteration).toBe(2)
  expect(
    (
      await preflight(deps, 'S1.recreate-doc-version', {
        ...ctx,
        alert: { detail: { hint: 'z-old' } },
      })
    ).action.iteration,
  ).toBe(1)
  rows[0]!.status = 'awaiting_human'
  rows[1]!.status = 'awaiting_human'
  expect(
    (
      await preflight(deps, 'S2.reopen-session', {
        ...ctx,
        task: { id: 'task', status: 'awaiting_human' },
      })
    ).action.nodeRunId,
  ).toBe('a-new')
})
