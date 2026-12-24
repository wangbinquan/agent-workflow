// RFC-722 (RFC-294 W9-C2 step 2) — the remaining task commands carry the operation context their inbound adapter
// created (RFC-663's convention: the committed events a command writes in its own call carry correlationRef = the
// context's correlation id and causationRef = its operation id; one `task command` log line per call).
//
// Why this file exists: before RFC-722 the two failure-path writes of node retry / workflow sync (the unsafe-continuation
// escalation and the child-cancel failure close) wrote their `failed` event without ids, `delete` and `applyRepair` took
// no context (the repair's events had null ids, neither command logged), and the workgroup task room's seven commands
// created no context (their events' correlation ref was the call's fresh event group id). It locks, on both engines:
//   · over the composed daemon (HTTP with the daemon token; MCP through the bound invoker and the real tools): retry and
//     sync failing on a lost rollback baseline, delete (ok and refused), repair (a demotion and the resume it hands over
//     to — whose intent is named after the request —, a cancel over MCP, a stale preflight), and the room commands
//     (continuations by a message and by deliveries, a failure close, a log-only card cancel, a kept generated workflow,
//     the late kick after a dismissal, a refused message) — every committed event appended by the command carries the
//     request's two ids and the command writes exactly one log line, `failed` with the error code when it throws;
//   · with three distinct ids (a correlation / causation swap shows): the retry's child-cancel failure close and its
//     pre-check, the repair's two task writes (a status transition and a resurrect), and both escalation helpers. The
//     helpers take the command's context and derive the ids themselves, so a call site (the retry's, the sync's two) has
//     only its one context to hand over and cannot swap them; the sync's post-admission rollback reaches the helpers only
//     through a live child or a vanished baseline, so they are driven with a store seam;
//   · the automatic repair runs without a request: both ids stay null and it logs nothing.
// The source half (declarations, route counts, the drive / engine never seeing a context) is in
// `rfc663-task-command-operation-context-boundary.test.ts`; the room's goldens (`rfc678`) pin that only the two ids moved.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asc, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import type { TaskLifecycleAlertNotices } from '@/modules/task-execution/public/types'
import type { RequestAuthority } from '@/modules/identity-access/public/participants'
import { actorOfDirectAuthority } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import {
  assertRollbackBaselinesPresent,
  rollbackRunsForContinuation,
} from '@/modules/task-execution/application/taskRoutes/retryNode'
import { ALL_TOOLS } from './helpers/mcpToolSurface'
import { createBoundOperationInvoker } from '@/platform/operations/boundOperationInvoker'
import { useScopedLogger } from './helpers/scopedLogger'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createProviderHttpApplication } from './helpers/providerHttpApplication'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { operationHandlesForInvoker } from './helpers/mcpOperationRecording'
import {
  nodeRunFixture,
  patchAgentFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  patchWorkflowFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { createAgent } from './helpers/model/resourceWrites'
import { casGateStatus, setDwStateTx } from './helpers/legacyWorkgroupState'
import { createRetryEngine } from './helpers/retryEngine'
import { createRepairEngine } from './helpers/repairEngine'
import answersGolden from './fixtures/rfc722-command-answers.json'

const TOKEN = 'rfc722-daemon-token'
const GONE_SHA = '0123456789abcdef0123456789abcdef01234567'
const RETRYABLE = {
  $schema_version: 5,
  inputs: [],
  nodes: [{ id: 'worker', kind: 'agent-single', agentName: 'writer', promptTemplate: '' }],
  edges: [],
}
const ROOM_SNAPSHOT = { $schema_version: 1, inputs: [], nodes: [], edges: [] }
/** The S3 resurrect's workflow: one review node, whose interrupted run is the candidate. */
const REVIEWED = {
  $schema_version: 4,
  inputs: [],
  nodes: [{ id: 'rev_1', kind: 'review', inputSource: { nodeId: 'doc', portName: 'docpath' } }],
  edges: [],
}
const SILENT: TaskLifecycleAlertNotices = Object.freeze({ alert() {}, resolved() {} })

/** A context with three distinct ids, so a correlation / causation swap shows. */
function distinctContext(tag: string) {
  return Object.freeze({
    operation: Object.freeze({
      authority: Object.freeze({}) as RequestAuthority,
      operationId: `operation-${tag}-${ulid()}`,
      correlationId: `correlation-${tag}`,
      causationId: `cause-${tag}`,
      now: 0,
    }),
    transport: 'http' as const,
  })
}

/**
 * An answer with every id replaced by its label (longest first), any remaining ULID by `<ulid>`, ISO times by `<iso>`
 * and epoch-millisecond numbers by `<time>` — what stays is what a client reads, byte for byte.
 */
function normalizeAnswer(value: unknown, labels: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    let text = value
    for (const [id, name] of [...labels].sort(([a], [b]) => b.length - a.length))
      text = text.split(id).join(name)
    return text
      .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '<ulid>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<iso>')
  }
  if (typeof value === 'number') return value > 1_000_000_000_000 ? '<time>' : value
  if (Array.isArray(value)) return value.map((item) => normalizeAnswer(item, labels))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeAnswer(item, labels)]),
    )
  return value
}

interface CommandLog {
  readonly command: string
  readonly taskId: string | null
  readonly operationId: string
  readonly correlationId: string
  readonly causationId: string | null
  readonly transport: string
  readonly outcome: string
  readonly errorCode?: string
}

const scratch: string[] = []
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc722-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scopedLogger = useScopedLogger()
let logLines: string[] = []
function captureLogs(): void {
  logLines = []
  scopedLogger.configure({ jsonMode: true })
  scopedLogger.setStdoutWriter((line) => {
    logLines.push(line)
  })
}
afterEach(() => scopedLogger.restore())

function commandLogs(): CommandLog[] {
  return logLines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.message === 'task command')
    .map((line) => ({
      command: String(line.command),
      taskId: line.taskId === null ? null : String(line.taskId),
      operationId: String(line.operationId),
      correlationId: String(line.correlationId),
      causationId: line.causationId === null ? null : String(line.causationId),
      transport: String(line.transport),
      outcome: String(line.outcome),
      ...(line.errorCode === undefined ? {} : { errorCode: String(line.errorCode) }),
    }))
}

/** The one log line of a command on a task (a direct context: the request is its own correlation, without a cause). */
function logOf(
  command: string,
  taskId: string,
  outcome: 'ok' | 'failed' = 'ok',
  errorCode?: string,
): CommandLog {
  const found = commandLogs().filter((line) => line.command === command && line.taskId === taskId)
  expect(found).toHaveLength(1)
  const line = found[0]!
  expect([line.outcome, line.errorCode]).toEqual([outcome, errorCode])
  expect(line.operationId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  expect(line.correlationId).toBe(line.operationId)
  expect(line.causationId).toBeNull()
  return line
}

async function eventsOf(db: PersistenceDb, taskId: string) {
  const { committedEvents } = tablesOf(db)
  const rows = await db
    .select()
    .from(committedEvents)
    .where(eq(committedEvents.aggregateId, taskId))
    .orderBy(asc(committedEvents.aggregateSeq))
  return rows.map((row) => {
    const envelope = JSON.parse(row.payloadJson) as {
      correlationRef: string | null
      causationRef: string | null
      payload: { status?: string }
    }
    // The row and the envelope its digest covers say the same thing.
    expect([envelope.correlationRef, envelope.causationRef]).toEqual([
      row.correlationRef,
      row.causationRef,
    ])
    return {
      id: row.id,
      type: row.eventType,
      status: envelope.payload.status ?? null,
      operationRef: row.operationRef,
      eventGroupId: row.eventGroupId,
      correlationRef: row.correlationRef,
      causationRef: row.causationRef,
    }
  })
}

const identityOf = (line: CommandLog) => ({
  correlationRef: line.correlationId,
  causationRef: line.operationId,
})

describeEachProvider('RFC-722 — the remaining task commands carry their context', (h) => {
  function noopScheduler(): SchedulerDriverPort {
    return {
      async drive() {},
      async cancelChild() {},
      async resumeChild() {},
      isTaskActive: () => false,
    }
  }

  async function open() {
    const app = await createProviderHttpApplication(h, {
      token: TOKEN,
      dbVersion: 1,
      schedulerDriver: noopScheduler(),
    })
    const identity = await admitTestDirectAuthority(app.identityAccess.directAuthority, {
      source: 'daemon',
    })
    if (identity === null) throw new Error('daemon identity not admitted')
    const actor = actorOfDirectAuthority(identity)
    const invoker = createBoundOperationInvoker(app.app, actor)
    /** A tool call's outcome: its result, or the business refusal it carried back. */
    async function tool(name: string, args: Record<string, unknown>) {
      const found = ALL_TOOLS.find((candidate) => candidate.name === name)
      if (found === undefined) throw new Error(`missing tool ${name}`)
      try {
        return {
          ok: await found.handler(args, {
            actor,
            operations: operationHandlesForInvoker(name, invoker),
            progress: async () => {},
            signal: new AbortController().signal,
          }),
        }
      } catch (error) {
        // R4 reads the refusal whole (message and details too); the other cases match status and code.
        const refused = error as {
          status?: number
          code?: string
          message?: string
          details?: unknown
        }
        return {
          status: refused.status,
          code: refused.code,
          message: refused.message,
          ...(refused.details === undefined ? {} : { details: refused.details }),
        }
      }
    }
    async function http(method: string, path: string, body?: unknown) {
      const response = await app.app.request(path, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await response.text()
      return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) }
    }
    return { app, tool, http }
  }

  type Opened = Awaited<ReturnType<typeof open>>

  function worktreeOf(opened: Opened): string {
    const dir = mkdtempSync(join(opened.app.appHome, 'wt-'))
    mkdirSync(dir, { recursive: true })
    return dir
  }

  async function seedWorkflow(definition: unknown): Promise<string> {
    const id = ulid()
    await workflowFixture(h.db, {
      id,
      name: `rfc722-${id}`,
      definition: JSON.stringify(definition),
      version: 1,
      visibility: 'public',
    })
    return id
  }

  async function seedTask(
    worktree: string,
    status: string,
    options: {
      readonly definition?: unknown
      readonly workflowId?: string
      readonly workgroupConfig?: unknown
      readonly name?: string
      readonly spaceKind?: 'internal' | 'local'
    } = {},
  ): Promise<string> {
    const definition = options.definition ?? RETRYABLE
    const workflowId = options.workflowId ?? (await seedWorkflow(definition))
    const id = ulid()
    await taskFixture(h.db, {
      id,
      name: options.name ?? `rfc722-${id}`,
      workflowId,
      workflowSnapshot: JSON.stringify(definition),
      workflowVersion: 1,
      repoPath: worktree,
      worktreePath: worktree,
      baseBranch: 'main',
      branch: id,
      spaceKind: options.spaceKind ?? 'internal',
      status: status as 'running',
      inputs: '{}',
      startedAt: Date.now() - 600_000,
      finishedAt: ['running', 'pending', 'awaiting_human', 'awaiting_review'].includes(status)
        ? null
        : Date.now(),
      errorSummary: ['failed', 'interrupted'].includes(status) ? 'daemon-restart' : null,
      ownerUserId: SYSTEM_USER_ID,
      executionLineageId: id,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: 1 },
      ]),
      ...(options.workgroupConfig === undefined
        ? {}
        : {
            workgroupId: 'wg-rfc722',
            workgroupConfigJson: JSON.stringify(options.workgroupConfig),
          }),
    })
    return id
  }

  // ── retry and sync: the escalation on a lost rollback baseline ──────────────────────────────────────────────────
  test('retry over HTTP and MCP: the snapshot-lost escalation carries the request, one failed line', async () => {
    const opened = await open()
    try {
      captureLogs()
      for (const transport of ['http', 'mcp'] as const) {
        const taskId = await seedTask(worktreeOf(opened), 'failed')
        const runId = ulid()
        await nodeRunFixture(h.db, {
          id: runId,
          taskId,
          nodeId: 'worker',
          status: 'failed',
          checkpoints: [{ mountPath: '', preSnapshot: GONE_SHA }],
        })
        const before = (await eventsOf(h.db, taskId)).length
        const outcome =
          transport === 'http'
            ? await opened.http('POST', `/api/tasks/${taskId}/nodes/${runId}/retry?cascade=false`)
            : await opened.tool('retry_node', { id: taskId, nodeRunId: runId })
        expect(outcome).toMatchObject(
          transport === 'http'
            ? { status: 409, body: { code: 'snapshot-lost' } }
            : { status: 409, code: 'snapshot-lost' },
        )
        const line = logOf('task.retry-node', taskId, 'failed', 'snapshot-lost')
        expect(line.transport).toBe(transport)
        const appended = (await eventsOf(h.db, taskId)).slice(before)
        expect(appended).toMatchObject([
          {
            type: 'task.lifecycle-transitioned.v1',
            status: 'failed',
            // The lifecycle defaults stay: only the two ids moved.
            operationRef: expect.stringMatching(/^task-lifecycle:/),
            ...identityOf(line),
          },
        ])
      }
    } finally {
      await opened.app.dispose()
    }
  }, 60_000)

  /** A node of a public agent: a workflow that references it passes the reference checks. */
  async function publicAgentNode() {
    const agentId = `ag-rfc722-${ulid()}`
    const agentName = `writer-${agentId.slice(-6).toLowerCase()}`
    await createAgent(
      h.db,
      {
        name: agentName,
        description: '',
        outputs: ['result'],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'rfc722 writer',
      },
      { id: agentId, ownerUserId: SYSTEM_USER_ID },
    )
    await patchAgentFixture(h.db, { id: agentId }, { visibility: 'public' })
    return { id: 'worker', kind: 'agent-single', agentName, agentId, promptTemplate: 'x' }
  }

  /** A canceled task whose workflow moved on (version 2) and whose node run's rollback baseline is gone. */
  async function staleSyncTask(opened: Opened): Promise<string> {
    const node = await publicAgentNode()
    const v1 = { $schema_version: 5, inputs: [], nodes: [node], edges: [] }
    const workflowId = await seedWorkflow(v1)
    const taskId = await seedTask(worktreeOf(opened), 'canceled', { definition: v1, workflowId })
    await patchWorkflowFixture(
      h.db,
      { id: workflowId },
      {
        definition: JSON.stringify({ ...v1, nodes: [{ ...node, promptTemplate: 'y' }] }),
        version: 2,
      },
    )
    await nodeRunFixture(h.db, {
      id: ulid(),
      taskId,
      nodeId: 'worker',
      status: 'canceled',
      checkpoints: [{ mountPath: '', preSnapshot: GONE_SHA }],
    })
    return taskId
  }

  test('sync over HTTP: the snapshot-lost pre-check escalation carries the request', async () => {
    const opened = await open()
    try {
      const taskId = await staleSyncTask(opened)
      const before = (await eventsOf(h.db, taskId)).length
      captureLogs()
      const outcome = await opened.http('POST', `/api/tasks/${taskId}/sync-workflow`, {
        expectedVersion: 2,
      })
      expect(outcome).toMatchObject({ status: 409, body: { code: 'snapshot-lost' } })
      const line = logOf('task.sync-workflow', taskId, 'failed', 'snapshot-lost')
      expect((await eventsOf(h.db, taskId)).slice(before)).toMatchObject([
        { status: 'failed', ...identityOf(line) },
      ])
    } finally {
      await opened.app.dispose()
    }
  }, 60_000)

  // ── delete ──────────────────────────────────────────────────────────────────────────────────────────────────────
  test('delete over HTTP and MCP: one task.delete line, no event; a refused delete logs failed', async () => {
    const opened = await open()
    try {
      captureLogs()
      for (const transport of ['http', 'mcp'] as const) {
        const name = `rfc722-delete-${transport}`
        const taskId = await seedTask(worktreeOf(opened), 'pending', { name, spaceKind: 'local' })
        // Implementation gate N6: a lifecycle fact for the deletion to leave alone (a fixture task has none) — the task
        // is canceled first.
        expect(await opened.http('POST', `/api/tasks/${taskId}/cancel`)).toMatchObject({
          status: 200,
        })
        const before = await eventsOf(h.db, taskId)
        expect(before).toMatchObject([{ status: 'canceled' }])
        const outcome =
          transport === 'http'
            ? await opened.http('DELETE', `/api/tasks/${taskId}`, { confirm: name })
            : await opened.tool('delete_task', { id: taskId, confirm: name })
        expect(outcome).toMatchObject(
          transport === 'http' ? { status: 200, body: { taskId } } : { ok: { taskId } },
        )
        expect(logOf('task.delete', taskId).transport).toBe(transport)
        // The deletion writes no committed event; the lifecycle facts already written survive it (Event Center records).
        expect(await eventsOf(h.db, taskId)).toEqual(before)
      }
      const running = await seedTask(worktreeOf(opened), 'running', {
        name: 'rfc722-delete-running',
        spaceKind: 'local',
      })
      expect(
        await opened.http('DELETE', `/api/tasks/${running}`, { confirm: 'rfc722-delete-running' }),
      ).toMatchObject({ status: 409, body: { code: 'task-not-terminal' } })
      logOf('task.delete', running, 'failed', 'task-not-terminal')
      // A refused confirmation never reaches the command: no line.
      const confirm = await seedTask(worktreeOf(opened), 'done', {
        name: 'rfc722-delete-x',
        spaceKind: 'local',
      })
      expect(await opened.http('DELETE', `/api/tasks/${confirm}`, { confirm: 'no' })).toMatchObject(
        {
          status: 422,
        },
      )
      expect(commandLogs().filter((line) => line.taskId === confirm)).toEqual([])
    } finally {
      await opened.app.dispose()
    }
  }, 60_000)

  // ── repair ──────────────────────────────────────────────────────────────────────────────────────────────────────
  async function seedAlert(taskId: string, rule: string, detail: unknown): Promise<string> {
    const { lifecycleAlerts } = tablesOf(h.db)
    const id = `alert-${ulid()}`
    await insertOne(h.db, lifecycleAlerts, {
      id,
      taskId,
      rule,
      severity: 'warning',
      detail: JSON.stringify(detail),
      detectedAt: Date.now() - 60_000,
      resolvedAt: null,
    })
    return id
  }

  test('repair over HTTP and MCP: its transition and the resume it hands over to carry the request', async () => {
    const opened = await open()
    try {
      captureLogs()
      const kicked = await seedTask(worktreeOf(opened), 'pending')
      const kickAlert = await seedAlert(kicked, 'S4', { pendingMs: 600_000 })
      const before = (await eventsOf(h.db, kicked)).length
      expect(
        await opened.http('POST', `/api/tasks/${kicked}/alerts/${kickAlert}/repair`, {
          optionId: 'S4.kick-task',
          confirm: true,
        }),
      ).toMatchObject({ status: 200, body: { ok: true, outcome: 'success' } })
      const http = logOf('task.repair', kicked)
      expect(http.transport).toBe('http')
      expect((await eventsOf(h.db, kicked)).slice(before)).toMatchObject([
        {
          status: 'interrupted',
          operationRef: expect.stringMatching(/^task-lifecycle:/),
          ...identityOf(http),
        },
        { status: 'pending', ...identityOf(http) },
      ])
      // Implementation gate SF2: the repair hands its context to the resume, which (RFC-663's convention) names its
      // intent — and the resume generation's operation ref — after the request's operation id, not a fresh one.
      const { taskExecutionIntents } = tablesOf(h.db)
      expect(
        await h.db
          .select({ id: taskExecutionIntents.id, kind: taskExecutionIntents.kind })
          .from(taskExecutionIntents)
          .where(eq(taskExecutionIntents.taskId, kicked)),
      ).toContainEqual({ id: http.operationId, kind: 'resume' })

      const canceled = await seedTask(worktreeOf(opened), 'pending')
      const cancelAlert = await seedAlert(canceled, 'S4', { pendingMs: 600_000 })
      expect(
        await opened.tool('repair_alert', {
          id: canceled,
          alertId: cancelAlert,
          optionId: 'S4.cancel-task',
          confirm: true,
        }),
      ).toMatchObject({ ok: { ok: true, outcome: 'success' } })
      const mcp = logOf('task.repair', canceled)
      expect(mcp.transport).toBe('mcp')
      expect((await eventsOf(h.db, canceled)).at(-1)).toMatchObject({
        status: 'canceled',
        ...identityOf(mcp),
      })

      const stale = await seedTask(worktreeOf(opened), 'running')
      const staleAlert = await seedAlert(stale, 'S4', { pendingMs: 600_000 })
      const staleBefore = await eventsOf(h.db, stale)
      expect(
        await opened.http('POST', `/api/tasks/${stale}/alerts/${staleAlert}/repair`, {
          optionId: 'S4.kick-task',
          confirm: true,
        }),
      ).toMatchObject({ status: 409, body: { code: 'repair-preflight-stale' } })
      logOf('task.repair', stale, 'failed', 'repair-preflight-stale')
      expect(await eventsOf(h.db, stale)).toEqual(staleBefore)
    } finally {
      await opened.app.dispose()
    }
  }, 60_000)

  // ── R4: the answers are exactly today's ─────────────────────────────────────────────────────────────────────────
  // Design gate S6: the cases above match their answers partially (`toMatchObject`), so a body that gained or lost a field
  // would pass. This walk records every answer whole — HTTP status and body, the MCP result or the full refusal — with
  // ids, ULIDs and times normalized, and compares it to the transcript recorded on HEAD 227e4e0fd before the change
  // (`fixtures/rfc722-command-answers.json`; `RFC722_RECORD_ANSWERS=<file>` re-records it).
  test('R4: retry, sync, delete and repair answer exactly as before the change (HTTP and MCP)', async () => {
    const opened = await open()
    const labels = new Map<string, string>()
    const label = (id: string, name: string): string => {
      labels.set(id, `<${name}>`)
      return id
    }
    const steps: Array<{ readonly step: string; readonly answer: unknown }> = []
    const raw: unknown[] = []
    const record = (step: string, answer: unknown) => {
      raw.push(answer)
      steps.push({ step, answer: normalizeAnswer(answer, labels) })
    }
    /** The MCP answer whole: the tool's result, or the refusal's status, code, message and details. */
    const toolAnswer = async (name: string, args: Record<string, unknown>) =>
      await opened.tool(name, args)
    try {
      captureLogs()
      for (const transport of ['http', 'mcp'] as const) {
        const taskId = label(
          await seedTask(worktreeOf(opened), 'failed'),
          `retry-task-${transport}`,
        )
        const runId = label(ulid(), `retry-run-${transport}`)
        await nodeRunFixture(h.db, {
          id: runId,
          taskId,
          nodeId: 'worker',
          status: 'failed',
          checkpoints: [{ mountPath: '', preSnapshot: GONE_SHA }],
        })
        record(
          `retry snapshot-lost over ${transport}`,
          transport === 'http'
            ? await opened.http('POST', `/api/tasks/${taskId}/nodes/${runId}/retry?cascade=false`)
            : await toolAnswer('retry_node', { id: taskId, nodeRunId: runId }),
        )
      }
      const syncTask = label(await staleSyncTask(opened), 'sync-task')
      record(
        'sync snapshot-lost over http',
        await opened.http('POST', `/api/tasks/${syncTask}/sync-workflow`, { expectedVersion: 2 }),
      )
      for (const transport of ['http', 'mcp'] as const) {
        const name = `rfc722-answers-delete-${transport}`
        const taskId = label(
          await seedTask(worktreeOf(opened), 'done', { name, spaceKind: 'local' }),
          `delete-task-${transport}`,
        )
        record(
          `delete over ${transport}`,
          transport === 'http'
            ? await opened.http('DELETE', `/api/tasks/${taskId}`, { confirm: name })
            : await toolAnswer('delete_task', { id: taskId, confirm: name }),
        )
      }
      const running = label(
        await seedTask(worktreeOf(opened), 'running', {
          name: 'rfc722-answers-running',
          spaceKind: 'local',
        }),
        'delete-running',
      )
      record(
        'delete refused (running) over http',
        await opened.http('DELETE', `/api/tasks/${running}`, { confirm: 'rfc722-answers-running' }),
      )
      const mismatch = label(
        await seedTask(worktreeOf(opened), 'done', {
          name: 'rfc722-answers-mismatch',
          spaceKind: 'local',
        }),
        'delete-mismatch',
      )
      record(
        'delete confirmation mismatch over http',
        await opened.http('DELETE', `/api/tasks/${mismatch}`, { confirm: 'no' }),
      )
      const kicked = label(await seedTask(worktreeOf(opened), 'pending'), 'repair-kicked')
      const kickAlert = label(
        await seedAlert(kicked, 'S4', { pendingMs: 600_000 }),
        'repair-kick-alert',
      )
      record(
        'repair S4.kick-task over http',
        await opened.http('POST', `/api/tasks/${kicked}/alerts/${kickAlert}/repair`, {
          optionId: 'S4.kick-task',
          confirm: true,
        }),
      )
      const canceled = label(await seedTask(worktreeOf(opened), 'pending'), 'repair-canceled')
      const cancelAlert = label(
        await seedAlert(canceled, 'S4', { pendingMs: 600_000 }),
        'repair-cancel-alert',
      )
      record(
        'repair S4.cancel-task over mcp',
        await toolAnswer('repair_alert', {
          id: canceled,
          alertId: cancelAlert,
          optionId: 'S4.cancel-task',
          confirm: true,
        }),
      )
      const stale = label(await seedTask(worktreeOf(opened), 'running'), 'repair-stale')
      const staleAlert = label(
        await seedAlert(stale, 'S4', { pendingMs: 600_000 }),
        'repair-stale-alert',
      )
      record(
        'repair preflight stale over http',
        await opened.http('POST', `/api/tasks/${stale}/alerts/${staleAlert}/repair`, {
          optionId: 'S4.kick-task',
          confirm: true,
        }),
      )
      const recordTo = process.env.RFC722_RECORD_ANSWERS
      if (recordTo !== undefined && recordTo !== '') {
        writeFileSync(recordTo, `${JSON.stringify(steps, null, 2)}\n`)
        return
      }
      expect(steps).toEqual(answersGolden)
      // Key order too: the bodies are compared as the bytes a client reads.
      expect(JSON.stringify(steps)).toBe(JSON.stringify(answersGolden))
      // Implementation gate N1: the normalization turns every ULID into `<ulid>`, so an answer that began to echo the
      // request's operation id (as the repair's audit id, say) would still match the transcript. No answer names one.
      const operationIds = commandLogs().map((line) => line.operationId)
      expect(operationIds.length).toBeGreaterThan(0)
      const answers = JSON.stringify(raw)
      expect(operationIds.filter((id) => answers.includes(id))).toEqual([])
    } finally {
      await opened.app.dispose()
    }
  }, 120_000)

  // ── the workgroup task room ─────────────────────────────────────────────────────────────────────────────────────
  const member = (id: string, type: 'agent' | 'human', displayName: string, ref: string) => ({
    id,
    memberType: type,
    agentName: type === 'agent' ? displayName : null,
    agentId: type === 'agent' ? ref : null,
    userId: type === 'human' ? ref : null,
    displayName,
    roleDesc: '',
  })
  const LEADER_WORKER = {
    workgroupId: 'wg-rfc722',
    workgroupName: 'squad',
    mode: 'leader_worker',
    leaderMemberId: 'm-lead',
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 10,
    completionGate: true,
    instructions: '',
    goal: 'g',
    members: [
      member('m-lead', 'agent', 'lead', 'ag-lead'),
      member('m-coder', 'agent', 'coder', 'ag-coder'),
      member('m-h1', 'human', 'alice', SYSTEM_USER_ID),
    ],
  }
  const DYNAMIC = {
    ...LEADER_WORKER,
    mode: 'dynamic_workflow',
    leaderMemberId: null,
    completionGate: false,
    members: [member('m-p1', 'agent', 'planner', 'ag-lead')],
  }

  async function roomTask(opened: Opened, config: unknown, status: string): Promise<string> {
    return await seedTask(worktreeOf(opened), status, {
      definition: ROOM_SNAPSHOT,
      workgroupConfig: config,
    })
  }

  async function card(taskId: string, assignee: string, status: string): Promise<string> {
    const { workgroupAssignments } = tablesOf(h.db)
    const id = ulid()
    await insertOne(h.db, workgroupAssignments, {
      id,
      taskId,
      round: 1,
      source: 'leader',
      assigneeMemberId: assignee,
      title: `card ${id}`,
      briefMd: `brief ${id}`,
      status: status as 'open',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    return id
  }

  test('room commands over HTTP and MCP: each event carries the request, one line per call', async () => {
    const opened = await open()
    try {
      captureLogs()
      // A message to a parked task: its continuation event, over both transports.
      for (const transport of ['http', 'mcp'] as const) {
        const parked = await roomTask(opened, LEADER_WORKER, 'awaiting_human')
        const outcome =
          transport === 'http'
            ? await opened.http('POST', `/api/workgroup-tasks/${parked}/messages`, {
                body: 'go @coder',
              })
            : await opened.tool('post_workgroup_message', { id: parked, body: 'go @coder' })
        expect(outcome).toMatchObject(transport === 'http' ? { status: 201 } : { ok: {} })
        const line = logOf('workgroup.message', parked)
        expect(line.transport).toBe(transport)
        const [event] = await eventsOf(h.db, parked)
        expect(event).toMatchObject({
          type: 'task.lifecycle-transitioned.v1',
          status: 'pending',
          // The room's operation ref and its per-call event group stay; only the two ids moved.
          operationRef: 'workgroup-task-room.post-message.v1',
          ...identityOf(line),
        })
        expect(event?.eventGroupId).not.toBe(line.correlationId)
      }

      // The completion gate approved over HTTP.
      const gate = await roomTask(opened, LEADER_WORKER, 'awaiting_review')
      await nodeRunFixture(h.db, {
        id: ulid(),
        taskId: gate,
        nodeId: '__wg_leader__',
        status: 'awaiting_review',
        rerunCause: 'wg-gate',
      })
      await casGateStatus(h.db, gate, { from: ['idle'], to: 'declared', summary: 'done' })
      await casGateStatus(h.db, gate, { from: ['declared'], to: 'awaiting_confirmation' })
      expect(
        await opened.http('POST', `/api/workgroup-tasks/${gate}/confirm`, { decision: 'approve' }),
      ).toMatchObject({ status: 200, body: { decision: 'approve' } })
      const confirm = logOf('workgroup.confirm', gate)
      expect((await eventsOf(h.db, gate)).at(-1)).toMatchObject({
        operationRef: 'workgroup-task-room.confirm-gate.v1',
        ...identityOf(confirm),
      })

      // The dynamic workflow rejected for the tenth time over MCP: the failure close.
      const exhausted = await roomTask(opened, DYNAMIC, 'awaiting_review')
      await nodeRunFixture(h.db, {
        id: ulid(),
        taskId: exhausted,
        nodeId: '__dw_orchestrator__',
        status: 'awaiting_review',
        rerunCause: 'dw-gate',
      })
      await setDwStateTx(h.db, exhausted, {
        phase: 'awaiting_confirm',
        generateAttempts: 1,
        rejectRounds: 9,
        generatedDef: ROOM_SNAPSHOT,
      } as never)
      expect(
        await opened.tool('confirm_workgroup_dynamic_workflow', {
          id: exhausted,
          decision: 'reject',
          comment: 'again',
        }),
      ).toMatchObject({ ok: { decision: 'reject', exhausted: true } })
      const reject = logOf('workgroup.plan-confirm', exhausted)
      expect(reject.transport).toBe('mcp')
      expect((await eventsOf(h.db, exhausted)).at(-1)).toMatchObject({
        status: 'failed',
        operationRef: 'workgroup-task-room.reject-dynamic-workflow.v1',
        ...identityOf(reject),
      })

      // A configuration update to a parked task (HTTP only): its continuation.
      const configured = await roomTask(opened, LEADER_WORKER, 'awaiting_human')
      expect(
        await opened.http('PUT', `/api/workgroup-tasks/${configured}/config`, { maxRounds: 7 }),
      ).toMatchObject({ status: 200 })
      const config = logOf('workgroup.config', configured)
      expect((await eventsOf(h.db, configured)).at(-1)).toMatchObject({
        operationRef: 'workgroup-task-room.update-config.v1',
        ...identityOf(config),
      })

      // Implementation gate SF1: a delivery to a parked task — its continuation, over both transports.
      for (const transport of ['http', 'mcp'] as const) {
        const parked = await roomTask(opened, LEADER_WORKER, 'awaiting_human')
        const cardId = await card(parked, 'm-h1', 'dispatched')
        const outcome =
          transport === 'http'
            ? await opened.http(
                'POST',
                `/api/workgroup-tasks/${parked}/assignments/${cardId}/deliver`,
                { body: 'here it is' },
              )
            : await opened.tool('deliver_workgroup_assignment', {
                id: parked,
                assignmentId: cardId,
                body: 'here it is',
              })
        expect(outcome).toMatchObject(transport === 'http' ? { status: 201 } : { ok: {} })
        const line = logOf('workgroup.deliver', parked)
        expect(line.transport).toBe(transport)
        expect(await eventsOf(h.db, parked)).toMatchObject([
          {
            status: 'pending',
            operationRef: 'workgroup-task-room.deliver-assignment.v1',
            ...identityOf(line),
          },
        ])
      }

      // Implementation gate SF1: the generated workflow kept as a workflow, over both transports — no event, the line.
      const generated = {
        $schema_version: 5,
        inputs: [],
        nodes: [await publicAgentNode()],
        edges: [],
      }
      for (const transport of ['http', 'mcp'] as const) {
        const planned = await roomTask(opened, DYNAMIC, 'awaiting_review')
        await setDwStateTx(h.db, planned, {
          phase: 'awaiting_confirm',
          generateAttempts: 1,
          rejectRounds: 0,
          generatedDef: generated,
        } as never)
        const name = `rfc722-kept-${transport}`
        const outcome =
          transport === 'http'
            ? await opened.http('POST', `/api/workgroup-tasks/${planned}/dw-save-as-workflow`, {
                name,
              })
            : await opened.tool('save_workgroup_dynamic_workflow', { id: planned, name })
        expect(outcome).toMatchObject(
          transport === 'http' ? { status: 201, body: { name } } : { ok: { name } },
        )
        expect(logOf('workgroup.save-as-workflow', planned).transport).toBe(transport)
        expect(await eventsOf(h.db, planned)).toEqual([])
      }

      // Implementation gate N5: a configuration update dismisses the last human of a running task and the park lands
      // after it, so the late kick (2.5 s later) continues the task — with the update's ids (design §0.3).
      const late = await roomTask(opened, LEADER_WORKER, 'running')
      expect(
        await opened.http('PUT', `/api/workgroup-tasks/${late}/config`, {
          removeMemberIds: ['m-h1'],
        }),
      ).toMatchObject({ status: 200 })
      const dismissal = logOf('workgroup.config', late)
      expect(await eventsOf(h.db, late)).toEqual([])
      await patchTaskFixture(h.db, { id: late }, { status: 'awaiting_human' })
      const deadline = Date.now() + 15_000
      let kicked = (await eventsOf(h.db, late))[0]
      while (kicked === undefined && Date.now() < deadline) {
        await Bun.sleep(100)
        kicked = (await eventsOf(h.db, late))[0]
      }
      expect(kicked).toMatchObject({
        status: 'pending',
        operationRef: 'workgroup-task-room.dismissed-humans-kick.v1',
        ...identityOf(dismissal),
      })

      // A card canceled over MCP writes no event, only the line; a refused message logs failed.
      const running = await roomTask(opened, LEADER_WORKER, 'running')
      const cardId = await card(running, 'm-coder', 'open')
      expect(
        await opened.tool('cancel_workgroup_assignment', { id: running, assignmentId: cardId }),
      ).toMatchObject({ ok: null })
      expect(logOf('workgroup.cancel-assignment', running).transport).toBe('mcp')
      expect(await eventsOf(h.db, running)).toEqual([])
      const done = await roomTask(opened, LEADER_WORKER, 'done')
      expect(
        await opened.http('POST', `/api/workgroup-tasks/${done}/messages`, { body: 'late' }),
      ).toMatchObject({ status: 409, body: { code: 'workgroup-task-terminal' } })
      logOf('workgroup.message', done, 'failed', 'workgroup-task-terminal')
    } finally {
      await opened.app.dispose()
    }
  }, 120_000)

  // ── three distinct ids ──────────────────────────────────────────────────────────────────────────────────────────
  test('retry: the child-cancel failure close carries the retry identity', async () => {
    const appHome = scratchDir()
    const parent = await seedTask(appHome, 'failed', {
      definition: {
        $schema_version: 5,
        inputs: [],
        nodes: [{ id: 'call', kind: 'call-workflow', workflowName: 'child-wf' }],
        edges: [],
      },
    })
    const runId = ulid()
    await nodeRunFixture(h.db, { id: runId, taskId: parent, nodeId: 'call', status: 'failed' })
    const child = await seedTask(appHome, 'running')
    await patchNodeRunFixture(h.db, { id: runId }, { childTaskId: child })
    const engine = createRetryEngine(h.db, {
      appHome,
      isActive: () => false,
      cancelChildTaskForCascade: async () => {
        throw new Error('child cancel refused by the test')
      },
    })
    const context = distinctContext('child-cancel')
    let code = 'no-throw'
    try {
      await engine.retry({ taskId: parent, nodeRunId: runId, cascade: false, context })
    } catch (error) {
      code = String((error as { code?: unknown }).code)
    }
    expect(code).toBe('retry-child-cancel-failed')
    expect((await eventsOf(h.db, parent)).slice(-2)).toMatchObject([
      { status: 'interrupted', correlationRef: 'correlation-child-cancel' },
      {
        status: 'failed',
        operationRef: expect.stringMatching(/^task-lifecycle:/),
        correlationRef: 'correlation-child-cancel',
        causationRef: context.operation.operationId,
      },
    ])
  }, 60_000)

  // Design gate N5: the retry's own call site of the pre-check (the HTTP case above uses a direct context, whose
  // correlation id is its operation id, so a swap at that call site would not show there).
  test('retry: the pre-check escalation carries the retry identity at its call site (three distinct ids)', async () => {
    const appHome = scratchDir()
    const taskId = await seedTask(appHome, 'failed')
    const runId = ulid()
    await nodeRunFixture(h.db, {
      id: runId,
      taskId,
      nodeId: 'worker',
      status: 'failed',
      checkpoints: [{ mountPath: '', preSnapshot: GONE_SHA }],
    })
    const engine = createRetryEngine(h.db, { appHome, isActive: () => false })
    const context = distinctContext('escalation')
    let code = 'no-throw'
    try {
      await engine.retry({ taskId, nodeRunId: runId, cascade: false, context })
    } catch (error) {
      code = String((error as { code?: unknown }).code)
    }
    expect(code).toBe('snapshot-lost')
    expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
      status: 'failed',
      correlationRef: 'correlation-escalation',
      causationRef: context.operation.operationId,
    })
  }, 60_000)

  test('repair: its own transition carries the correlation and, as its cause, the command', async () => {
    const taskId = await seedTask(scratchDir(), 'pending')
    const alertId = await seedAlert(taskId, 'S4', { pendingMs: 600_000 })
    const engine = createRepairEngine(h.db, { appHome: scratchDir() })
    const context = distinctContext('repair')
    await engine.applyRepairOption({ taskId, alertId, optionId: 'S4.kick-task', context })
    expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
      status: 'interrupted',
      correlationRef: 'correlation-repair',
      causationRef: context.operation.operationId,
    })
  }, 60_000)

  // Implementation gate SF1: the repair's other task write — a resurrect demotes the task together with a node run.
  test('repair: a resurrect carries the correlation and, as its cause, the command', async () => {
    const taskId = await seedTask(scratchDir(), 'running', { definition: REVIEWED })
    await nodeRunFixture(h.db, {
      id: ulid(),
      taskId,
      nodeId: 'rev_1',
      status: 'interrupted',
      finishedAt: Date.now(),
    })
    const alertId = await seedAlert(taskId, 'S3', {
      rule: 'S3',
      message: 'all runs terminal',
      totalRuns: 1,
      terminalRuns: 1,
    })
    const engine = createRepairEngine(h.db, { appHome: scratchDir() })
    const context = distinctContext('resurrect')
    const result = await engine.applyRepairOption({
      taskId,
      alertId,
      optionId: 'S3.resurrect-review-run',
      context,
    })
    expect(result.outcome).toBe('success')
    expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
      status: 'interrupted',
      correlationRef: 'correlation-resurrect',
      causationRef: context.operation.operationId,
    })
  }, 60_000)

  test('the automatic repair has no request: both ids stay null and it logs nothing', async () => {
    const taskId = await seedTask(scratchDir(), 'pending')
    const alertId = await seedAlert(taskId, 'S4', { pendingMs: 600_000 })
    const engine = createRepairEngine(h.db, { appHome: scratchDir() })
    captureLogs()
    const binding = engine.repairs.automaticRepair({
      resume: { resume: async () => {} },
      notices: SILENT,
    })
    const result = await binding.applyOption(
      { id: alertId, taskId, rule: 'S4', detectedAt: Date.now() } as never,
      'S4.kick-task',
    )
    expect(result.outcome).toBe('success')
    expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
      status: 'interrupted',
      correlationRef: null,
      causationRef: null,
    })
    expect(commandLogs()).toEqual([])
  }, 60_000)
})

// The sync's post-admission rollback reaches the escalation only on a surviving live child or a baseline that vanished
// between the pre-check and the reset; both helpers are driven here with a store seam and a context of three distinct
// ids. They derive the event's ids from the context themselves, so their call sites have nothing they could swap.
describe('RFC-722 — the escalation helpers write the command identity', () => {
  const context = distinctContext('helper')
  const identity = Object.freeze({
    correlationRef: 'correlation-helper',
    causationRef: context.operation.operationId,
  })
  const run = {
    id: 'run-x',
    nodeId: 'worker',
    pid: 4242,
    rollback: { checkpoints: [{ mountPath: '', preSnapshot: GONE_SHA }] },
  } as never

  function seam(outcomes: { kill?: string; rollback?: boolean; baseline?: boolean }) {
    const writes: unknown[] = []
    const missing = { attempted: false, failures: [{ code: 'snapshot-missing', message: 'gone' }] }
    const present = { attempted: true, failures: [] }
    const dependencies = {
      store: {
        continuation: {
          loadRollbackTarget: async () => ({ worktreePath: '/nowhere', repos: [] }),
          checkRollbackBaseline: async () => (outcomes.baseline === false ? missing : present),
          killRunProcessTree: async () => outcomes.kill ?? 'not-alive',
          rollbackRunWorktrees: async () => (outcomes.rollback === false ? missing : present),
        },
      },
      persistence: {
        runtimeLifecycle: {
          trySet: async (input: unknown) => {
            writes.push(input)
            return true
          },
        },
        recoveryAdministration: { recordEvent: async () => {} },
      },
      now: () => 1,
      id: () => 'recovery-x',
    } as never
    return { dependencies, writes }
  }

  async function codeOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise
      return 'no-throw'
    } catch (error) {
      return String((error as { code?: unknown }).code)
    }
  }

  test('a live child surviving the rollback', async () => {
    const { dependencies, writes } = seam({ kill: 'kill-failed' })
    expect(
      await codeOf(
        rollbackRunsForContinuation(dependencies, {
          taskId: 't',
          runs: [run],
          allowedFrom: ['interrupted'],
          reason: 'syncTaskWorkflow',
          context,
        }),
      ),
    ).toBe('live-child-survived')
    expect(writes).toMatchObject([{ to: 'failed', committedEventIdentity: identity }])
  })

  test('a baseline gone by the time the worktree is reset', async () => {
    const { dependencies, writes } = seam({ rollback: false })
    expect(
      await codeOf(
        rollbackRunsForContinuation(dependencies, {
          taskId: 't',
          runs: [run],
          allowedFrom: ['interrupted'],
          reason: 'syncTaskWorkflow',
          context,
        }),
      ),
    ).toBe('snapshot-lost')
    expect(writes).toMatchObject([{ to: 'failed', committedEventIdentity: identity }])
  })

  test('the pre-check', async () => {
    const { dependencies, writes } = seam({ baseline: false })
    expect(
      await codeOf(
        assertRollbackBaselinesPresent(dependencies, {
          taskId: 't',
          runs: [run],
          allowedFrom: ['failed'],
          reason: 'retryNode',
          context,
        }),
      ),
    ).toBe('snapshot-lost')
    expect(writes).toMatchObject([{ to: 'failed', committedEventIdentity: identity }])
  })
})
