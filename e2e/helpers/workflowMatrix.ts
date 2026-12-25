// Shared harness, fixture seeding, and polling helpers for workflow-matrix E2E specs.
import { expect } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { initGitRepo, repoRemoteUrl } from '../command'
import { startDaemon, type DaemonHandle } from '../harness'
import { loadWorkflowFixture } from '../workflow-fixtures'

const HERE = dirname(fileURLToPath(import.meta.url))
export const WORKFLOW_MATRIX_CATALOG_DIR = join(HERE, '..', '..', 'examples', 'workflows', 'e2e')

export const WORKFLOW_MATRIX_CATALOG_FILES = [
  'prompt-input-kinds.yaml',
  'upload-input-roundtrip.yaml',
  'upload-input-overwrite.yaml',
  'output-kinds-roundtrip.yaml',
  'linear-fan-in.yaml',
  'wrapper-git-change-set.yaml',
  'wrapper-git-noop.yaml',
  'wrapper-loop-port-empty.yaml',
  'wrapper-loop-port-equals.yaml',
  'wrapper-loop-port-count-lt.yaml',
  'wrapper-fanout-aggregate.yaml',
  'wrapper-git-around-fanout.yaml',
  'wrapper-loop-around-fanout.yaml',
  'wrapper-loop-around-git.yaml',
  'wrapper-git-around-loop.yaml',
  'wrapper-git-around-git.yaml',
  'mixed-wrapper-human-roundtrip.yaml',
  'wrapper-loop-review.yaml',
  'clarify-self-roundtrip.yaml',
  'clarify-cross-agent-roundtrip.yaml',
  'wrapper-loop-exhausted.yaml',
  'wrapper-fanout-unsupported-inner.yaml',
  'wrapper-loop-nested.yaml',
  'wrapper-nested-depth3.yaml',
  'runtime-lifecycle.yaml',
] as const

export type CatalogFile = (typeof WORKFLOW_MATRIX_CATALOG_FILES)[number]

export interface WorkflowRow {
  id: string
  name: string
  version: number
  snapshotHash: string
}

export interface TaskRow {
  id: string
  status: string
  errorMessage?: string | null
}

export interface NodeRunRow {
  id: string
  nodeId: string
  parentNodeRunId: string | null
  iteration: number
  shardKey: string | null
  retryIndex: number
  status: string
  pid: number | null
  errorMessage: string | null
  failureCode?: string | null
  promptText: string | null
  /**
   * RFC-354 — the execution FRAME as the daemon projects it on the wire:
   * `containerRunId` is the wrapper GENERATION row this run hangs off and
   * `iteration` the round inside that frame, `scopePath` the derived
   * root→here breadcrumb (`outer_loop:1/inner_loop:0`).
   */
  containerRunId: string | null
  scopePath: string
}

export interface NodeRunsResponse {
  runs: NodeRunRow[]
  outputs: Array<{
    nodeRunId: string
    port: string
    value: string
    kind: string | null
  }>
}

export interface ValidationIssue {
  code: string
  severity?: 'error' | 'warning'
}

export interface ValidationReceipt {
  ok: boolean
  issues: ValidationIssue[]
}

export interface ReviewSummaryRow {
  nodeRunId: string
  taskId: string
  reviewIteration: number
  awaitingReview: boolean
}

export interface ClarifySummaryRow {
  kind: 'self' | 'cross'
  taskId: string
  askingNodeId: string
  targetConsumerNodeId: string | null
  intermediaryNodeRunId: string
  iteration: number
  questionCount: number
}

interface RuntimeCancelReady {
  taskId: string
  pid: number
}

const POLL_INTERVAL_MS = 75

const AGENT_FIXTURES = [
  {
    name: 'matrix-source-a',
    outputs: ['part'],
    outputKinds: { part: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-source-b',
    outputs: ['part'],
    outputKinds: { part: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-merge',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-mutator',
    outputs: ['note'],
    outputKinds: { note: 'string' },
    readonly: false,
  },
  {
    name: 'matrix-summarizer',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-loop-worker',
    outputs: ['status', 'items'],
    outputKinds: { status: 'string', items: 'list<string>' },
    readonly: false,
  },
  {
    name: 'matrix-nested-worker',
    outputs: ['status', 'outer_status'],
    outputKinds: { status: 'string', outer_status: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-depth3-worker',
    outputs: ['status'],
    outputKinds: { status: 'string' },
    readonly: false,
  },
  {
    name: 'matrix-fanout-worker',
    outputs: ['finding'],
    outputKinds: { finding: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-fanout-aggregator',
    outputs: ['report'],
    outputKinds: { report: 'markdown' },
    outputWrapperPortNames: { report: 'final_report' },
    role: 'aggregator',
    readonly: true,
  },
  {
    name: 'matrix-review-writer',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-self-clarifier',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-cross-designer',
    outputs: ['design'],
    outputKinds: { design: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-cross-questioner',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-prompt-auditor',
    outputs: ['report'],
    outputKinds: { report: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-upload-reader',
    outputs: ['report'],
    outputKinds: { report: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-output-kinds',
    outputs: ['text', 'markdown', 'file', 'names', 'documents', 'files', 'done_signal'],
    outputKinds: {
      text: 'string',
      markdown: 'markdown',
      file: 'path<md>',
      names: 'list<string>',
      documents: 'list<markdown>',
      files: 'list<path<md>>',
      done_signal: 'signal',
    },
    readonly: false,
  },
  {
    name: 'matrix-noop',
    outputs: ['note'],
    outputKinds: { note: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-fanout-mutator',
    outputs: ['finding'],
    outputKinds: { finding: 'markdown' },
    readonly: false,
  },
  {
    name: 'matrix-loop-fanout-aggregator',
    outputs: ['status', 'report'],
    outputKinds: { status: 'string', report: 'markdown' },
    outputWrapperPortNames: { status: 'status', report: 'report' },
    role: 'aggregator',
    readonly: true,
  },
  {
    name: 'matrix-runtime',
    outputs: ['result'],
    outputKinds: { result: 'string' },
    readonly: true,
  },
  {
    name: 'matrix-mixed-writer',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: false,
  },
  {
    name: 'matrix-mixed-auditor',
    outputs: ['finding'],
    outputKinds: { finding: 'markdown' },
    readonly: true,
  },
  {
    name: 'matrix-mixed-summary',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    readonly: true,
  },
] as const

export async function expectHttp(res: Response, expected: number, what: string): Promise<void> {
  if (res.status === expected) return
  throw new Error(`${what}: expected HTTP ${expected}, got ${res.status}: ${await res.text()}`)
}

export function runsFor(data: NodeRunsResponse, nodeId: string): NodeRunRow[] {
  return data.runs.filter((run) => run.nodeId === nodeId)
}

export function onlyRun(data: NodeRunsResponse, nodeId: string): NodeRunRow {
  const rows = runsFor(data, nodeId)
  expect(rows, `expected exactly one run for ${nodeId}`).toHaveLength(1)
  return rows[0]!
}

export function outputValue(
  data: NodeRunsResponse,
  runId: string,
  port: string,
): string | undefined {
  return data.outputs.find((output) => output.nodeRunId === runId && output.port === port)?.value
}

/** A path-list port (`git_diff` and friends) as a sorted array. */
export function pathsOf(data: NodeRunsResponse, runId: string, port: string): string[] {
  return (outputValue(data, runId, port) ?? '')
    .split('\n')
    .filter((path) => path.length > 0)
    .sort()
}

/** RFC-354 — a run's frame: the generation row it hangs off plus its round. */
export function frameKey(run: NodeRunRow): string {
  return `${run.containerRunId ?? 'top'}#${run.iteration}`
}

export function sorted(values: readonly (string | null)[]): (string | null)[] {
  return [...values].sort()
}

/**
 * The longest one prefetched task may take to reach the state its scenario waits for. A ceiling,
 * not an expectation.
 *
 * The scenarios of a matrix run several at a time inside one `beforeAll` (`runWithConcurrency`),
 * and on a slow runner the heaviest of them passed the 45 seconds these helpers used to allow:
 * the workflow matrix on e2e-cross-os-nightly run 46901637514 and the runtime matrix on run
 * 46978226995 (both Windows, shard 3/4, 2026-12-02; the task was still `running`). A hook's work
 * is done again on a retry, on the same runner. In the first run the retry failed as well; in the
 * second it passed, which made the test a flaky pass and kept the nightly's timings from being
 * accepted. The matrix harnesses share this one figure.
 */
export const PREFETCH_TASK_WAIT_MS = 120_000

/**
 * The time limit of every node of the workflow matrix (`defaultPerNodeTimeoutMs`).
 *
 * It was two seconds, and starting the stand-in runtime took longer than that now and then on a
 * Windows runner with four tasks at a time: the attempt was stopped and the node ran once more, so
 * the cases that count runs saw one too many ("node-timeout: exceeded 2000ms" on
 * e2e-cross-os-nightly runs 50278255097, 2026-12-18, and 51779425620, 2026-12-25), and a node that
 * was unlucky twice failed its task.
 *
 * The scenario of the limit itself waits until it has passed for both attempts, and its stand-in
 * answers after ten seconds (`MATRIX_RUNTIME` `timeout`): the limit stays well below that, or now and
 * then the answer comes first. tests/e2e-runtime-scenario-stub.test.ts holds the two apart.
 */
export const MATRIX_NODE_TIMEOUT_MS = 6_000

/** Run async tasks with bounded concurrency, preserving input order and failing fast on errors. */
export async function runWithConcurrency<T>(
  limit: number,
  tasks: ReadonlyArray<() => Promise<T>>,
): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      while (true) {
        const index = nextIndex++
        if (index >= tasks.length) return
        results[index] = await tasks[index]!()
      }
    }),
  )
  return results
}

export function createWorkflowMatrixHarness(
  catalogFiles: readonly CatalogFile[] = WORKFLOW_MATRIX_CATALOG_FILES,
) {
  let daemon: DaemonHandle
  let repoDir: string
  let matrixStateDir: string
  let taskSequence = 0
  const workflows = new Map<CatalogFile, WorkflowRow>()

  function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData
    return fetch(`${daemon.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        ...(init.body === undefined || isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...init.headers,
      },
    })
  }

  async function setup(): Promise<void> {
    matrixStateDir = mkdtempSync(join(tmpdir(), 'aw-workflow-matrix-state-'))
    repoDir = mkdtempSync(join(tmpdir(), 'aw-workflow-matrix-repo-'))
    mkdirSync(join(repoDir, 'docs'), { recursive: true })
    writeFileSync(join(repoDir, 'README.md'), '# workflow matrix fixture\n')
    writeFileSync(join(repoDir, 'docs', 'a.md'), '# A\n')
    writeFileSync(join(repoDir, 'docs', 'b.md'), '# B\n')
    writeFileSync(join(repoDir, 'docs', 'c.md'), '# C\n')
    writeFileSync(join(repoDir, 'docs', 'fail.md'), '# intentional failure shard\n')
    initGitRepo(repoDir)

    daemon = await startDaemon({
      stubMode: 'workflow-matrix',
      extraEnv: { MATRIX_STATE_DIR: matrixStateDir, MATRIX_CANCEL_READY_DIR: matrixStateDir },
      configOverrides: {
        defaultNodeRetries: 1,
        // RFC-313: 本处钉住重试预算是为了断言 attempt 次数。attempt 上限现在是两个预算的
        // **乘积** (1+defaultNodeRetries)×(1+sessionRestartBudget)，重启预算默认 1 会让这些
        // 计数全部翻倍；置 0 即退化成 1+defaultNodeRetries，逐字等于 RFC-313 落地前。
        sessionRestartBudget: 0,
        defaultPerNodeTimeoutMs: MATRIX_NODE_TIMEOUT_MS,
        // RFC-634 / RFC-696 T3c: allow up to 6 concurrent matrix tasks (including multi-branch
        // fanout/DAG nodes) without queueing behind the default 4-node limit.
        maxConcurrentNodes: 12,
      },
    })

    await Promise.all(
      AGENT_FIXTURES.map(async (fixture) => {
        const res = await apiFetch('/api/agents', {
          method: 'POST',
          body: JSON.stringify({
            ...fixture,
            description: `workflow matrix fixture: ${fixture.name}`,
            bodyMd: 'Deterministic agent used by the workflow end-to-end catalog.',
          }),
        })
        await expectHttp(res, 201, `create agent ${fixture.name}`)
      }),
    )

    const loaded = await Promise.all(
      catalogFiles.map(
        async (file) =>
          [
            file,
            await loadWorkflowFixture<WorkflowRow>(
              apiFetch,
              join(WORKFLOW_MATRIX_CATALOG_DIR, file),
            ),
          ] as const,
      ),
    )
    for (const [file, row] of loaded) workflows.set(file, row)
  }

  async function teardown(): Promise<void> {
    try {
      rmSync(repoDir, { recursive: true, force: true })
    } catch {
      // best-effort fixture cleanup
    }
    try {
      rmSync(matrixStateDir, { recursive: true, force: true })
    } catch {
      // best-effort fixture cleanup
    }
    if (daemon !== undefined) await daemon.stop()
  }

  function workflow(file: CatalogFile): WorkflowRow {
    const row = workflows.get(file)
    if (row === undefined) throw new Error(`workflow fixture not imported: ${file}`)
    return row
  }

  async function validate(file: CatalogFile): Promise<ValidationReceipt> {
    const row = workflow(file)
    const res = await apiFetch(`/api/workflows/${row.id}/validate`, {
      method: 'POST',
      body: JSON.stringify({
        expectedVersion: row.version,
        expectedSnapshotHash: row.snapshotHash,
      }),
    })
    await expectHttp(res, 200, `validate ${file}`)
    return (await res.json()) as ValidationReceipt
  }

  async function launch(
    file: CatalogFile,
    inputs: Record<string, string> = {},
  ): Promise<{ response: Response; task?: TaskRow }> {
    taskSequence += 1
    const row = workflow(file)
    const response = await apiFetch('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        workflowId: row.id,
        expectedWorkflowVersion: row.version,
        name: `matrix-${taskSequence}-${row.name}`,
        repoUrl: repoRemoteUrl(repoDir),
        ref: 'main',
        inputs,
      }),
    })
    if (!response.ok) return { response }
    return { response, task: (await response.json()) as TaskRow }
  }

  async function launchOk(
    file: CatalogFile,
    inputs: Record<string, string> = {},
  ): Promise<TaskRow> {
    const result = await launch(file, inputs)
    await expectHttp(result.response, 201, `launch ${file}`)
    if (result.task === undefined) throw new Error(`launch ${file} returned no task`)
    return result.task
  }

  async function launchMultipart(
    file: CatalogFile,
    inputs: Record<string, string>,
    files: Array<{ inputKey: string; filename: string; content: string; type: string }>,
  ): Promise<{ response: Response; task?: TaskRow }> {
    taskSequence += 1
    const row = workflow(file)
    const form = new FormData()
    form.append(
      'payload',
      JSON.stringify({
        workflowId: row.id,
        expectedWorkflowVersion: row.version,
        name: `matrix-${taskSequence}-${row.name}`,
        repoUrl: repoRemoteUrl(repoDir),
        ref: 'main',
        inputs,
      }),
    )
    for (const filePart of files) {
      form.append(
        `files[${filePart.inputKey}][]`,
        new Blob([filePart.content], { type: filePart.type }),
        filePart.filename,
      )
    }
    const response = await apiFetch('/api/tasks', { method: 'POST', body: form })
    if (!response.ok) return { response }
    return { response, task: (await response.json()) as TaskRow }
  }

  async function waitForTask(
    taskId: string,
    predicate: (task: TaskRow) => boolean,
    timeoutMs = PREFETCH_TASK_WAIT_MS,
  ): Promise<TaskRow> {
    const deadline = Date.now() + timeoutMs
    let last: TaskRow = { id: taskId, status: 'pending' }
    while (Date.now() < deadline) {
      const res = await apiFetch(`/api/tasks/${taskId}`)
      if (res.ok) {
        last = (await res.json()) as TaskRow
        if (predicate(last)) return last
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    // The status comes first: the row carries the whole workflow snapshot, and a CI log cuts the
    // line long before the status that says where the task was.
    throw new Error(
      `task ${taskId} did not reach expected state in ${timeoutMs}ms; last status=${last.status}; last=${JSON.stringify(last)}`,
    )
  }

  async function waitForTerminal(
    taskId: string,
    timeoutMs = PREFETCH_TASK_WAIT_MS,
  ): Promise<TaskRow> {
    const terminal = new Set(['done', 'failed', 'canceled', 'interrupted', 'exhausted'])
    return waitForTask(taskId, (task) => terminal.has(task.status), timeoutMs)
  }

  function readRuntimeCancelReady(taskId: string): RuntimeCancelReady | null {
    const markerPath = join(matrixStateDir, `cancel-started-${taskId}.json`)
    if (!existsSync(markerPath)) return null
    const marker: unknown = JSON.parse(readFileSync(markerPath, 'utf8'))
    if (
      typeof marker === 'object' &&
      marker !== null &&
      'taskId' in marker &&
      marker.taskId === taskId &&
      'pid' in marker &&
      typeof marker.pid === 'number' &&
      Number.isInteger(marker.pid) &&
      marker.pid > 0
    ) {
      return { taskId, pid: marker.pid }
    }
    throw new Error(`invalid runtime cancel readiness marker for task ${taskId}`)
  }

  async function nodeRuns(taskId: string): Promise<NodeRunsResponse> {
    const res = await apiFetch(`/api/tasks/${taskId}/node-runs`)
    await expectHttp(res, 200, `node runs for ${taskId}`)
    return (await res.json()) as NodeRunsResponse
  }

  async function waitForRuntimeWorkerStarted(
    taskId: string,
    timeoutMs = PREFETCH_TASK_WAIT_MS,
  ): Promise<{ nodeRunId: string; targetPid: number }> {
    const deadline = Date.now() + timeoutMs
    let lastTaskStatus = 'pending'
    let lastRuns: NodeRunRow[] = []
    let lastReady: RuntimeCancelReady | null = null
    while (Date.now() < deadline) {
      const [taskResponse, data] = await Promise.all([
        apiFetch(`/api/tasks/${taskId}`),
        nodeRuns(taskId),
      ])
      if (taskResponse.ok) lastTaskStatus = ((await taskResponse.json()) as TaskRow).status
      lastRuns = runsFor(data, 'runtime_worker')
      lastReady = readRuntimeCancelReady(taskId)
      const run = lastRuns.length === 1 ? lastRuns[0] : undefined
      if (
        lastTaskStatus === 'running' &&
        run?.status === 'running' &&
        typeof run.pid === 'number' &&
        Number.isInteger(run.pid) &&
        run.pid > 0 &&
        lastReady !== null
      ) {
        return { nodeRunId: run.id, targetPid: lastReady.pid }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(
      `runtime_worker did not start for task ${taskId} in ${timeoutMs}ms; ` +
        `last=${JSON.stringify({
          taskStatus: lastTaskStatus,
          runs: lastRuns.map(({ id, status, pid }) => ({ id, status, pid })),
          target: lastReady,
        })}`,
    )
  }

  async function waitForClarify(
    taskId: string,
    kind: ClarifySummaryRow['kind'],
    timeoutMs = 15_000,
  ): Promise<ClarifySummaryRow> {
    const deadline = Date.now() + timeoutMs
    let last: ClarifySummaryRow[] = []
    while (Date.now() < deadline) {
      const res = await apiFetch(
        `/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(taskId)}`,
      )
      if (res.ok) {
        last = (await res.json()) as ClarifySummaryRow[]
        const row = last.find((candidate) => candidate.kind === kind)
        if (row !== undefined) return row
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(`no ${kind} clarify round for ${taskId}; last=${JSON.stringify(last)}`)
  }

  async function waitForReview(
    taskId: string,
    minimumIteration = 0,
    timeoutMs = 15_000,
  ): Promise<ReviewSummaryRow> {
    const deadline = Date.now() + timeoutMs
    let last: ReviewSummaryRow[] = []
    while (Date.now() < deadline) {
      const res = await apiFetch('/api/reviews?status=pending')
      if (res.ok) {
        last = (await res.json()) as ReviewSummaryRow[]
        const row = last.find(
          (candidate) =>
            candidate.taskId === taskId &&
            candidate.awaitingReview &&
            candidate.reviewIteration >= minimumIteration,
        )
        if (row !== undefined) return row
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(
      `no pending review at iteration >= ${minimumIteration} for ${taskId}; last=${JSON.stringify(last)}`,
    )
  }

  async function answerClarify(row: ClarifySummaryRow, questionId: string): Promise<void> {
    const res = await apiFetch(`/api/clarify/${row.intermediaryNodeRunId}/answers`, {
      method: 'POST',
      body: JSON.stringify({
        answers: [
          {
            questionId,
            selectedOptionIndices: [0],
            selectedOptionLabels: [],
            customText: '',
          },
        ],
        directive: 'stop',
        ifMatchIteration: row.iteration,
      }),
    })
    await expectHttp(res, 200, `answer ${row.kind} clarify`)
  }

  return {
    get daemonHome(): string {
      if (daemon === undefined) {
        throw new Error('workflowMatrix harness not set up')
      }
      return daemon.home
    },
    setup,
    teardown,
    apiFetch,
    validate,
    launch,
    launchOk,
    launchMultipart,
    waitForTask,
    waitForTerminal,
    waitForRuntimeWorkerStarted,
    nodeRuns,
    waitForClarify,
    waitForReview,
    answerClarify,
  }
}
