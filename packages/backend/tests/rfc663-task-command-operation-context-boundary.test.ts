// RFC-663 (RFC-294 W9-C exit gate 4) — task commands carry the operation context their inbound adapter created.
//
// Why this file exists: before RFC-663 no task command took an operation context. The committed events that launch,
// cancel, resume, node retry and workflow sync write in their own transactions had null `correlationRef` /
// `causationRef`, node retry named its generation after a local ULID, and no log line tied a request to a task.
//
// Over the composed daemon (HTTP with the daemon token; MCP through the bound invoker and the real tools) it locks:
//   · each command writes its events with correlationRef = the context's correlation id and causationRef = its
//     operation id — the cascaded child of a cancel and the resume a retry / sync hands over to included — and logs
//     one `task command` line with taskId / operationId / correlationId / causationId / transport;
//   · node retry names its generation row and its event group `task-retry:<taskId>:<operationId>`;
//   · a daemon-internal cancel (no inbound request) keeps both refs null and logs nothing;
// and, at source level, that the route creates one context per command and the five operations declare it (the
// declaration detector has negative fixtures).
//
// RFC-722 (W9-C2 step 2) extends the source level: `delete` and `applyRepair` declare the context too (required and
// non-null: only the routes call them; the automatic repair loop runs through the repair operations' private input),
// the task routes create eight, the seven workgroup task room commands declare a non-null one and the
// room routes create seven; the drive and the engine name no command context (W9-C2 item 1: the events a driver writes
// after the command returned keep both ids null). Its runtime half is `rfc722-task-command-context-remainders.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { asc, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import { actorOfDirectAuthority } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
// RFC-672: the tools and kinds moved to their owners; the test surface is the composition root's assembly.
import { ALL_TOOLS } from './helpers/mcpToolSurface'
import { createBoundOperationInvoker } from '@/platform/operations/boundOperationInvoker'
import { useScopedLogger } from './helpers/scopedLogger'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RequestAuthority } from '@/modules/identity-access/public/participants'
import {
  loggedTaskCommand,
  taskCommandEventIdentity,
  taskCommandLogFields,
} from '@/modules/task-execution/application/taskCommandContext'
import { Hono } from 'hono'
import {
  mountTaskRoutes,
  type TaskRouteDependencies,
} from '@/modules/task-execution/inbound/http/taskRoutes'
import { describeEachProvider } from './helpers/eachProvider'
import { createProviderHttpApplication } from './helpers/providerHttpApplication'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { operationHandlesForInvoker } from './helpers/mcpOperationRecording'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchWorkflowFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { createEachProviderTaskExecution } from './helpers/eachProviderTaskExecution'
import { ownershipTokenKey } from '@/modules/task-execution/domain/ownership'

const SRC = join(import.meta.dir, '..', 'src')
const ROUTES = 'modules/task-execution/inbound/http/taskRoutes.ts'
const COMMANDS = 'modules/task-execution/public/commands.ts'
const ROOM_ROUTES = 'modules/task-execution/inbound/http/workgroupTaskRoutes.ts'
const ROOM_CONTRACTS = 'modules/task-execution/application/workgroup/taskRoomContracts.ts'
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8')

// ---------------------------------------------------------------------------------------------------------------
// Source level: the five operations declare the context; the route creates it once per command.
// ---------------------------------------------------------------------------------------------------------------

type Expected = ReadonlyArray<readonly [member: string, where: 'parameter' | 'input', type: string]>

/**
 * Required context per member: `cancel` / `resume` also serve daemon-internal callers, which pass `null`. RFC-722:
 * `delete` and `applyRepair` take a non-null one (design §0 item 2: their only callers are the routes).
 */
const EXPECTED: Expected = [
  ['launchWorkflow', 'parameter', 'TaskCommandContext'],
  ['launchMultipart', 'parameter', 'TaskCommandContext'],
  ['cancel', 'parameter', 'TaskCommandContext | null'],
  ['delete', 'parameter', 'TaskCommandContext'],
  ['resume', 'input', 'TaskCommandContext | null'],
  ['retry', 'input', 'TaskCommandContext'],
  ['syncWorkflow', 'input', 'TaskCommandContext'],
  ['applyRepair', 'input', 'TaskCommandContext'],
]

/** RFC-722: the room's seven commands — only routes call them, so the context is never `null`. */
const ROOM_EXPECTED: Expected = [
  'postMessage',
  'deliverAssignment',
  'confirmGate',
  'confirmDynamicWorkflow',
  'saveDynamicWorkflow',
  'updateConfig',
  'cancelAssignment',
].map((member) => [member, 'parameter', 'TaskCommandContext'] as const)

function memberSignature(
  file: string,
  text: string,
  member: string,
  contract = 'TaskRouteOperations',
): ts.MethodSignature | null {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== contract) continue
    for (const item of statement.members)
      if (ts.isMethodSignature(item) && item.name.getText(source) === member) return item
  }
  return null
}

/** Every way the context can go missing from a member: absent, optional, or of another type. */
export function contextDeclarationIssues(
  file: string,
  text: string,
  expected: Expected = EXPECTED,
  contract = 'TaskRouteOperations',
): string[] {
  const issues: string[] = []
  for (const [member, where, type] of expected) {
    const signature = memberSignature(file, text, member, contract)
    if (signature === null) {
      issues.push(`${member}: not declared`)
      continue
    }
    let declared: ts.ParameterDeclaration | ts.PropertySignature | undefined
    if (where === 'parameter') {
      declared = signature.parameters.find((parameter) => parameter.name.getText() === 'context')
    } else {
      const input = signature.parameters[0]?.type
      if (input !== undefined && ts.isTypeLiteralNode(input))
        declared = input.members.find(
          (item): item is ts.PropertySignature =>
            ts.isPropertySignature(item) && item.name.getText() === 'context',
        )
    }
    if (declared === undefined) issues.push(`${member}: no context`)
    else if (declared.questionToken !== undefined) issues.push(`${member}: optional context`)
    else if (declared.type?.getText() !== type)
      issues.push(`${member}: context is ${declared.type?.getText() ?? 'untyped'}`)
  }
  return issues
}

describe('RFC-663 — the declarations', () => {
  test('the task operations declare a required context (nullable only for cancel and resume)', () => {
    expect(contextDeclarationIssues(COMMANDS, read(COMMANDS))).toEqual([])
  })

  test('negative fixture: an absent, optional, nullable or untyped context is reported', () => {
    const fixture =
      'export interface TaskRouteOperations {\n' +
      '  launchWorkflow(actor: A, task: StartTask): Promise<Task>\n' +
      '  launchMultipart(request: Request, actor: A, context?: TaskCommandContext): Promise<Task>\n' +
      '  cancel(taskId: string, context: TaskCommandContext): Promise<Task>\n' +
      '  delete(taskId: string, context: TaskCommandContext | null): Promise<TaskRouteDeleteResult>\n' +
      '  resume(input: { readonly actor: A; readonly taskId: string }): Promise<Task>\n' +
      '  retry(input: { readonly taskId: string; readonly context?: TaskCommandContext }): Promise<Task>\n' +
      '  syncWorkflow(input: { readonly context: TaskCommandContext | null }): Promise<Task>\n' +
      '  applyRepair(input: { readonly taskId: string; readonly context?: TaskCommandContext | null }): Promise<R>\n' +
      '}\n'
    expect(contextDeclarationIssues('probe.ts', fixture)).toEqual([
      'launchWorkflow: no context',
      'launchMultipart: optional context',
      'cancel: context is TaskCommandContext',
      'delete: context is TaskCommandContext | null',
      'resume: no context',
      'retry: optional context',
      'syncWorkflow: context is TaskCommandContext | null',
      'applyRepair: optional context',
    ])
  })

  // RFC-722: the room's command contract (application, not public: the room left `public/` with its HTTP binding).
  test('the seven workgroup task room commands declare a required, non-null context', () => {
    expect(
      contextDeclarationIssues(
        ROOM_CONTRACTS,
        read(ROOM_CONTRACTS),
        ROOM_EXPECTED,
        'WorkgroupTaskRoomCommands',
      ),
    ).toEqual([])
  })

  test('negative fixture: a room command without, with an optional or with a nullable context is reported', () => {
    const fixture =
      'export interface WorkgroupTaskRoomCommands {\n' +
      '  postMessage(authority: A, input: I): Promise<R>\n' +
      '  deliverAssignment(authority: A, input: I, context?: TaskCommandContext): Promise<R>\n' +
      '  confirmGate(authority: A, input: I, context: TaskCommandContext | null): Promise<R>\n' +
      '  confirmDynamicWorkflow(authority: A, input: I, context: TaskCommandContext): Promise<R>\n' +
      '  saveDynamicWorkflow(authority: A, input: I, context: TaskCommandContext): Promise<R>\n' +
      '  updateConfig(authority: A, input: I, context: CommandContext): Promise<R>\n' +
      '}\n'
    expect(
      contextDeclarationIssues('probe.ts', fixture, ROOM_EXPECTED, 'WorkgroupTaskRoomCommands'),
    ).toEqual([
      'postMessage: no context',
      'deliverAssignment: optional context',
      'confirmGate: context is TaskCommandContext | null',
      'updateConfig: context is CommandContext',
      'cancelAssignment: not declared',
    ])
  })

  test('the route creates one context per command, from the request principal and the transport marker', () => {
    const route = read(ROUTES)
    // RFC-722: launch (JSON, multipart), cancel, resume, retry, sync — and delete and repair.
    expect(route.split('commandContextOf(c)').length - 1).toBe(8)
    expect(route).toContain(
      'commandContexts.forRequest(requestPrincipalOf<Actor>(c), requestTransportOf(c))',
    )
    // The one reader of the bound invoker's transport marker (the route registry uses it too).
    expect(read('platform/http/requestPrincipal.ts')).toContain(
      "return c.get('operationTransport') === 'mcp' ? 'mcp' : 'http'",
    )
    expect(route).toContain('readonly commandContexts: TaskCommandContextFactory')
    expect(route).toContain(
      "if (deps.commandContexts === undefined) throw new Error('task-command-contexts-not-composed')",
    )
    // The route never hands a command `null`: only daemon-internal callers do.
    expect(route).not.toMatch(
      /context:\s*null|operations\.(?:cancel|delete)\((?:[^()]|\([^()]*\))*,\s*null\)/,
    )
    // RFC-722: the negative control — the regex sees a `null` delete.
    expect('const result = await operations.delete(id, null)\n').toMatch(
      /context:\s*null|operations\.(?:cancel|delete)\((?:[^()]|\([^()]*\))*,\s*null\)/,
    )
  })

  // RFC-722: the room's seven command routes create one context each the same way (the room route binding has no other
  // way to reach the factory; the queries create none).
  test('the room routes create one context per command, from the request principal and the transport marker', () => {
    const route = read(ROOM_ROUTES)
    expect(route.split('commandContextOf(c)').length - 1).toBe(7)
    expect(route).toContain(
      'dependencies.commandContexts.forRequest(requestPrincipalOf<Actor>(c), requestTransportOf(c))',
    )
    expect(route).toContain('readonly commandContexts: TaskCommandContextFactory')
    expect(route).not.toMatch(/,\s*null,?\s*\)/)
    // RFC-722 implementation gate N8: the negative control — the regex sees a room command handed `null` for its context.
    expect("          { taskId: c.req.param('taskId') },\n          null,\n        ),\n").toMatch(
      /,\s*null,?\s*\)/,
    )
  })

  // RFC-722 R6 (W9-C2 item 1, "do not do"): the events a driver writes after the command returned carry no ids. The
  // drive and the engine never see a command context, so no event they write can carry one.
  test('the drive and the engine name no command context or command identity', () => {
    const names = /\bTaskCommandContext\b|\btaskCommandEventIdentity\b|\bcommittedEventIdentity\b/
    const files = [
      ...walkTs(join(SRC, 'modules/task-execution/engine')),
      ...walkTs(join(SRC, 'modules/task-execution/application/drive')),
    ]
    expect(files.length).toBeGreaterThan(40)
    expect(files.filter((file) => names.test(readFileSync(file, 'utf8')))).toEqual([])
    // Negative control: a drive file that took the context is reported.
    expect(
      names.test("import type { TaskCommandContext } from '../ports/taskCommandContext'"),
    ).toBe(true)
  })
})

function walkTs(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTs(path))
    else if (entry.name.endsWith('.ts')) out.push(path)
  }
  return out
}

describe('RFC-663 — composition', () => {
  test('task route composition requires the command context factory before registering handlers', () => {
    const unexpected = () => {
      throw new Error('route composition must not call unrelated dependencies')
    }
    const dependencies: Omit<TaskRouteDependencies, 'commandContexts'> = {
      workspaceQueries: new Proxy(
        {},
        { get: unexpected },
      ) as TaskRouteDependencies['workspaceQueries'],
      operations: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['operations'],
      diagnostics: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['diagnostics'],
      children: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['children'],
      lifecycleAlerts: new Proxy(
        {},
        { get: unexpected },
      ) as TaskRouteDependencies['lifecycleAlerts'],
    }
    let thrown: unknown
    try {
      // @ts-expect-error Deliberately exercise a missing required composition dependency.
      mountTaskRoutes(new Hono(), dependencies)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    if (!(thrown instanceof Error)) throw new Error('expected task route composition to fail')
    expect(thrown.message).toBe('task-command-contexts-not-composed')
  })
})

// The repo-prep branch of node retry (`__repo_prep__`) runs a separate command; staging a task stuck in repository
// preparation is pinned twice: here at the source, and at run time in the provider block at the end of this file.
describe('RFC-663 — the repo-prep branch of node retry', () => {
  test('the retry is named after the command and its lifecycle event carries the ids', () => {
    // RFC-694: the retry is task-execution's application use case (the infrastructure command file is deleted).
    const command = read('modules/task-execution/application/repositoryPreparationRetry.ts')
    expect(command).toContain(
      '`repo-prep-retry:${snapshot.task.id}:${authorization?.context.operation.operationId ?? nextId()}`',
    )
    expect(command).toMatch(
      /eventGroupOrdinal: 0,\s*\.\.\.taskCommandEventIdentity\(authorization\?\.context\),/,
    )
    // RFC-681: the node retry use case moved to task-execution's application.
    expect(read('modules/task-execution/application/taskRoutes/retryNode.ts')).toMatch(
      /repositoryPreparationRetry\.retry\(input\.taskId, \{\s*actorUserId: input\.actor\.user\.id,\s*context: input\.context,/,
    )
  })
})

// A direct context's correlation id IS its operation id, so the daemon-level cases below cannot tell the two refs
// apart; this case pins which id goes where with three distinct ids.
describe('RFC-663 — the convention', () => {
  test('an event records the correlation and, as its cause, the command; the log carries all four ids', () => {
    const context = Object.freeze({
      operation: Object.freeze({
        authority: Object.freeze({}) as RequestAuthority,
        operationId: 'operation',
        correlationId: 'correlation',
        causationId: 'cause',
        now: 0,
      }),
      transport: 'mcp' as const,
    })
    expect(taskCommandEventIdentity(context)).toEqual({
      correlationRef: 'correlation',
      causationRef: 'operation',
    })
    expect(taskCommandEventIdentity(null)).toBeUndefined()
    expect(taskCommandEventIdentity(undefined)).toBeUndefined()
    expect(taskCommandLogFields(context, 'task')).toEqual({
      taskId: 'task',
      operationId: 'operation',
      correlationId: 'correlation',
      causationId: 'cause',
      transport: 'mcp',
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Behaviour: the composed daemon, HTTP and MCP.
// ---------------------------------------------------------------------------------------------------------------

const TOKEN = 'rfc663-daemon-token'
const EMPTY = { $schema_version: 5, inputs: [], nodes: [], edges: [] }
const RETRYABLE = {
  $schema_version: 5,
  inputs: [],
  nodes: [{ id: 'worker', kind: 'agent-single', agentName: 'writer', promptTemplate: '' }],
  edges: [],
}
const inputsOf = (keys: readonly string[]) => ({
  $schema_version: 4,
  inputs: keys.map((key) => ({ kind: 'text', key, label: key })),
  nodes: keys.map((key) => ({ id: key, kind: 'input', inputKey: key })),
  edges: [],
})

interface CommandLog {
  readonly command: string
  readonly taskId: string
  readonly operationId: string
  readonly correlationId: string
  readonly causationId: string | null
  readonly transport: string
  readonly outcome: string
  readonly errorCode?: string
}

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
      taskId: String(line.taskId),
      operationId: String(line.operationId),
      correlationId: String(line.correlationId),
      causationId: line.causationId === null ? null : String(line.causationId),
      transport: String(line.transport),
      outcome: String(line.outcome),
      ...(line.errorCode === undefined ? {} : { errorCode: String(line.errorCode) }),
    }))
}

/** The one log line of a command on a task, with every field present. */
function logOf(command: string, taskId: string, outcome: 'ok' | 'failed' = 'ok'): CommandLog {
  const found = commandLogs().filter((line) => line.command === command && line.taskId === taskId)
  expect(found).toHaveLength(1)
  const line = found[0]!
  expect(line.outcome).toBe(outcome)
  expect(Object.keys(line).sort()).toEqual(
    [
      'causationId',
      'command',
      'correlationId',
      'operationId',
      'outcome',
      'taskId',
      'transport',
      ...(outcome === 'failed' ? ['errorCode'] : []),
    ].sort(),
  )
  expect(line.operationId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  // A direct context: the request is its own correlation, and it has no cause.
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
      type: row.eventType,
      status: envelope.payload.status ?? null,
      operationRef: row.operationRef,
      eventGroupId: row.eventGroupId,
      correlationRef: row.correlationRef,
      causationRef: row.causationRef,
    }
  })
}

function identityOf(line: CommandLog) {
  return { correlationRef: line.correlationId, causationRef: line.operationId }
}

describeEachProvider('RFC-663 — task commands carry their operation context', (h) => {
  function recordingScheduler(): SchedulerDriverPort {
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
      schedulerDriver: recordingScheduler(),
    })
    const identity = await admitTestDirectAuthority(app.identityAccess.directAuthority, {
      source: 'daemon',
    })
    if (identity === null) throw new Error('daemon identity not admitted')
    const actor = actorOfDirectAuthority(identity)
    const invoker = createBoundOperationInvoker(app.app, actor)
    async function tool(name: string, args: Record<string, unknown>) {
      const found = ALL_TOOLS.find((candidate) => candidate.name === name)
      if (found === undefined) throw new Error(`missing tool ${name}`)
      return (await found.handler(args, {
        actor,
        operations: operationHandlesForInvoker(name, invoker),
        progress: async () => {},
        signal: new AbortController().signal,
      })) as { id: string }
    }
    async function post(path: string, body?: unknown) {
      const response = await app.app.request(path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined
          ? {}
          : { body: body instanceof FormData ? body : JSON.stringify(body) }),
      })
      expect([path, response.status, response.status < 300 ? '' : await response.text()]).toEqual([
        path,
        path === '/api/tasks' ? 201 : 200,
        '',
      ])
      return (await response.json()) as { id: string }
    }
    return { app, tool, post }
  }

  async function seedWorkflow(definition: unknown = EMPTY): Promise<string> {
    const id = ulid()
    await workflowFixture(h.db, {
      id,
      name: `rfc663-${id}`,
      definition: JSON.stringify(definition),
      version: 1,
      visibility: 'public',
    })
    return id
  }

  async function seedTask(
    home: string,
    status: 'running' | 'interrupted' | 'failed',
    options: { readonly definition?: unknown; readonly parentTaskId?: string } = {},
  ): Promise<string> {
    return (await seedTaskOf(home, status, options)).taskId
  }

  async function seedTaskOf(
    home: string,
    status: 'running' | 'interrupted' | 'failed',
    options: { readonly definition?: unknown; readonly parentTaskId?: string } = {},
  ): Promise<{ taskId: string; workflowId: string }> {
    const definition = options.definition ?? EMPTY
    const workflowId = await seedWorkflow(definition)
    const id = ulid()
    await taskFixture(h.db, {
      id,
      name: id,
      workflowId,
      workflowSnapshot: JSON.stringify(definition),
      workflowVersion: 1,
      repoPath: home,
      worktreePath: home,
      baseBranch: 'main',
      branch: id,
      spaceKind: 'internal',
      status,
      inputs: '{}',
      startedAt: Date.now() - 60_000,
      finishedAt: status === 'running' ? null : Date.now(),
      errorSummary: status === 'running' ? null : 'daemon-restart',
      ownerUserId: SYSTEM_USER_ID,
      executionLineageId: id,
      ...(options.parentTaskId === undefined
        ? {
            lineageSlotPathJson: JSON.stringify([
              { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: 1 },
            ]),
          }
        : { parentTaskId: options.parentTaskId, invocationDepth: 1 }),
    })
    return { taskId: id, workflowId }
  }

  test('launch: JSON and multipart over HTTP, launch_task over MCP', async () => {
    const { app, tool, post } = await open()
    try {
      const workflowId = await seedWorkflow()
      captureLogs()
      const launch = { workflowId, name: 'rfc663', scratch: true, inputs: {} }
      const json = await post('/api/tasks', launch)
      const form = new FormData()
      form.append('payload', JSON.stringify(launch))
      const multipart = await post('/api/tasks', form)
      const mcp = await tool('launch_task', launch)
      for (const [taskId, transport] of [
        [json.id, 'http'],
        [multipart.id, 'http'],
        [mcp.id, 'mcp'],
      ] as const) {
        const line = logOf('task.launch', taskId)
        expect(line.transport).toBe(transport)
        const [created] = await eventsOf(h.db, taskId)
        expect(created).toMatchObject({
          type: 'task.created.v1',
          // The defaults stay: one event per task, keyed by the task's own lifecycle revision.
          operationRef: `task-lifecycle:${taskId}:1`,
          ...identityOf(line),
        })
      }
      // Three requests, three contexts.
      expect(new Set(commandLogs().map((line) => line.operationId)).size).toBe(3)
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('cancel: the task and its cascaded child carry the request; MCP cancel_task too', async () => {
    const { app, tool, post } = await open()
    try {
      const parent = await seedTask(app.appHome, 'running')
      const child = await seedTask(app.appHome, 'running', { parentTaskId: parent })
      const other = await seedTask(app.appHome, 'running')
      captureLogs()
      await post(`/api/tasks/${parent}/cancel`)
      await tool('cancel_task', { id: other })
      const http = logOf('task.cancel', parent)
      expect(http.transport).toBe('http')
      for (const taskId of [parent, child]) {
        const events = await eventsOf(h.db, taskId)
        expect(events.at(-1)).toMatchObject({
          type: 'task.lifecycle-transitioned.v1',
          status: 'canceled',
          ...identityOf(http),
        })
        // Each task keeps its own event group: a cascade shares the request, not the group.
        expect(events.at(-1)?.operationRef.startsWith(`task-lifecycle:${taskId}:`)).toBe(true)
      }
      const mcp = logOf('task.cancel', other)
      expect(mcp.transport).toBe('mcp')
      expect((await eventsOf(h.db, other)).at(-1)).toMatchObject({
        status: 'canceled',
        ...identityOf(mcp),
      })
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('resume over HTTP and MCP: the admission event carries the request', async () => {
    const { app, tool, post } = await open()
    try {
      const viaHttp = await seedTask(app.appHome, 'interrupted')
      const viaMcp = await seedTask(app.appHome, 'interrupted')
      captureLogs()
      await post(`/api/tasks/${viaHttp}/resume`)
      await tool('resume_task', { id: viaMcp })
      for (const [taskId, transport] of [
        [viaHttp, 'http'],
        [viaMcp, 'mcp'],
      ] as const) {
        const line = logOf('task.resume', taskId)
        expect(line.transport).toBe(transport)
        expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
          type: 'task.lifecycle-transitioned.v1',
          status: 'pending',
          ...identityOf(line),
        })
        // The resume generation is named after the command, so the node runs it re-executes link to the request.
        const { taskExecutionGenerations } = tablesOf(h.db)
        const generations = await h.db
          .select({ operationRef: taskExecutionGenerations.operationRef })
          .from(taskExecutionGenerations)
          .where(eq(taskExecutionGenerations.taskId, taskId))
        expect(generations.map((row) => row.operationRef)).toContain(line.operationId)
      }
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('node retry over HTTP and MCP: generation, both retry events and the handed-over resume', async () => {
    const { app, tool, post } = await open()
    try {
      const seeded = await Promise.all(
        [0, 1].map(async () => {
          const taskId = await seedTask(app.appHome, 'failed', { definition: RETRYABLE })
          const runId = ulid()
          await nodeRunFixture(h.db, { id: runId, taskId, nodeId: 'worker', status: 'failed' })
          return { taskId, runId }
        }),
      )
      const [viaHttp, viaMcp] = seeded as [(typeof seeded)[0], (typeof seeded)[0]]
      captureLogs()
      await post(`/api/tasks/${viaHttp.taskId}/nodes/${viaHttp.runId}/retry?cascade=false`)
      await tool('retry_node', { id: viaMcp.taskId, nodeRunId: viaMcp.runId })
      for (const [{ taskId }, transport] of [
        [viaHttp, 'http'],
        [viaMcp, 'mcp'],
      ] as const) {
        const line = logOf('task.retry-node', taskId)
        expect(line.transport).toBe(transport)
        const operationRef = `task-retry:${taskId}:${line.operationId}`
        const { taskExecutionGenerations } = tablesOf(h.db)
        const generations = await h.db
          .select({
            cause: taskExecutionGenerations.cause,
            ref: taskExecutionGenerations.operationRef,
          })
          .from(taskExecutionGenerations)
          .where(eq(taskExecutionGenerations.taskId, taskId))
        expect(generations.filter((row) => row.cause === 'retry')).toEqual([
          { cause: 'retry', ref: operationRef },
        ])
        const events = await eventsOf(h.db, taskId)
        expect(events.slice(-3)).toMatchObject([
          {
            type: 'task.lifecycle-transitioned.v1',
            status: 'interrupted',
            operationRef,
            eventGroupId: operationRef,
            ...identityOf(line),
          },
          {
            type: 'task.node-statuses-transitioned.v1',
            operationRef: `${operationRef}:nodes`,
            eventGroupId: operationRef,
            ...identityOf(line),
          },
          { type: 'task.lifecycle-transitioned.v1', status: 'pending', ...identityOf(line) },
        ])
      }
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('workflow sync over HTTP: the hand-over event and the resume carry the request', async () => {
    const { app, post } = await open()
    try {
      const v1 = inputsOf(['a'])
      const { taskId, workflowId } = await seedTaskOf(app.appHome, 'failed', { definition: v1 })
      await patchWorkflowFixture(
        h.db,
        { id: workflowId },
        { definition: JSON.stringify(inputsOf(['a', 'b'])), version: 2 },
      )
      captureLogs()
      await post(`/api/tasks/${taskId}/sync-workflow`, { expectedVersion: 2 })
      const line = logOf('task.sync-workflow', taskId)
      expect(line.transport).toBe('http')
      expect((await eventsOf(h.db, taskId)).slice(-2)).toMatchObject([
        {
          status: 'interrupted',
          operationRef: expect.stringMatching(/^task-lifecycle:/),
          ...identityOf(line),
        },
        { status: 'pending', ...identityOf(line) },
      ])
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('a daemon-internal cancel has no inbound request: null refs, no log line', async () => {
    const { app } = await open()
    try {
      const taskId = await seedTask(app.appHome, 'running')
      captureLogs()
      await app.runtime.taskExecution.routes.tasks.cancel(taskId, null)
      expect((await eventsOf(h.db, taskId)).at(-1)).toMatchObject({
        status: 'canceled',
        correlationRef: null,
        causationRef: null,
      })
      expect(commandLogs()).toEqual([])
    } finally {
      await app.dispose()
    }
  }, 60_000)

  // Implementation gate: a node retry that cancels the child task it supersedes passes the retry's context on.
  test('node retry cancels the superseded child with the retry identity', async () => {
    const { app, post } = await open()
    try {
      const parent = await seedTask(app.appHome, 'failed', { definition: RETRYABLE })
      const runId = ulid()
      await nodeRunFixture(h.db, { id: runId, taskId: parent, nodeId: 'worker', status: 'failed' })
      const child = await seedTask(app.appHome, 'running', { parentTaskId: parent })
      await patchNodeRunFixture(h.db, { id: runId }, { childTaskId: child })
      captureLogs()
      await post(`/api/tasks/${parent}/nodes/${runId}/retry?cascade=false`)
      const line = logOf('task.retry-node', parent)
      const childEvents = await eventsOf(h.db, child)
      expect(childEvents.at(-1)).toMatchObject({
        type: 'task.lifecycle-transitioned.v1',
        status: 'canceled',
        ...identityOf(line),
      })
      expect(childEvents.at(-1)?.operationRef.startsWith(`task-lifecycle:${child}:`)).toBe(true)
    } finally {
      await app.dispose()
    }
  }, 60_000)

  async function raw(app: Awaited<ReturnType<typeof open>>['app'], path: string, body?: unknown) {
    const response = await app.app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  // Implementation gate: a failing command logs exactly one failed line and answers as before.
  test('failures log exactly one failed line and keep the error response', async () => {
    const { app, tool } = await open()
    try {
      const terminal = await seedTask(app.appHome, 'failed')
      const running = await seedTask(app.appHome, 'running')
      const before = (await eventsOf(h.db, terminal)).length
      captureLogs()
      const cancel = await raw(app, `/api/tasks/${terminal}/cancel`)
      expect(cancel.status).toBe(409)
      expect(cancel.body.code).toBe('task-not-cancelable')
      expect((await eventsOf(h.db, terminal)).length).toBe(before)
      await expect(tool('resume_task', { id: running })).rejects.toBeDefined()
      const missing = await raw(app, '/api/tasks', {
        workflowId: 'wf-does-not-exist',
        name: 'x',
        scratch: true,
        inputs: {},
      })
      expect(missing.status).toBeGreaterThanOrEqual(400)
      const lines = logLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.message === 'task command')
      expect(lines.filter((l) => l.command === 'task.cancel')).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          errorCode: 'task-not-cancelable',
          taskId: terminal,
          transport: 'http',
        }),
      ])
      expect(lines.filter((l) => l.command === 'task.resume')).toEqual([
        expect.objectContaining({ outcome: 'failed', taskId: running, transport: 'mcp' }),
      ])
      expect(lines.filter((l) => l.command === 'task.launch')).toEqual([
        expect.objectContaining({ outcome: 'failed', taskId: null, transport: 'http' }),
      ])
    } finally {
      await app.dispose()
    }
  }, 60_000)
})

describe('RFC-663 — the command log line', () => {
  const context = Object.freeze({
    operation: Object.freeze({
      authority: Object.freeze({}) as RequestAuthority,
      operationId: 'operation',
      correlationId: 'correlation',
      now: 0,
    }),
    transport: 'http' as const,
  })
  function recorder() {
    const lines: Array<{ level: string; fields: Readonly<Record<string, unknown>> }> = []
    return {
      lines,
      log: {
        info: (_: string, fields: Readonly<Record<string, unknown>>) => {
          lines.push({ level: 'info', fields })
        },
        warn: (_: string, fields: Readonly<Record<string, unknown>>) => {
          lines.push({ level: 'warn', fields })
        },
      },
    }
  }

  test('a failed command still logs its ids, with the error code, and rethrows', async () => {
    const { lines, log } = recorder()
    const failure = Object.assign(new Error('refused'), { code: 'task-not-resumable' })
    await expect(
      loggedTaskCommand(log, 'task.resume', context, 'task', () => Promise.reject(failure)),
    ).rejects.toBe(failure)
    expect(lines).toEqual([
      {
        level: 'warn',
        fields: {
          command: 'task.resume',
          outcome: 'failed',
          errorCode: 'task-not-resumable',
          taskId: 'task',
          operationId: 'operation',
          correlationId: 'correlation',
          causationId: null,
          transport: 'http',
        },
      },
    ])
  })

  test('a launch logs the task it minted; an internal call (no context) logs nothing', async () => {
    const { lines, log } = recorder()
    await loggedTaskCommand(
      log,
      'task.launch-agent',
      context,
      null,
      async () => ({ id: 'minted' }),
      (task) => task.id,
    )
    expect(lines.map((line) => [line.level, line.fields.outcome, line.fields.taskId])).toEqual([
      ['info', 'ok', 'minted'],
    ])
    expect(await loggedTaskCommand(log, 'task.cancel', null, 'task', async () => 'done')).toBe(
      'done',
    )
    expect(lines).toHaveLength(1)
  })

  test('agent and workgroup launches run through the same command log with the route context', () => {
    const launch = read('modules/task-execution/application/launch/taskRouteLaunchOperations.ts')
    for (const command of ['task.launch-agent', 'task.launch-workgroup'])
      expect(launch).toMatch(
        new RegExp(
          `loggedTaskCommand\\(\\s*taskCommandLog,\\s*'${command.replace('.', '\\.')}',\\s*context,`,
        ),
      )
    for (const route of ['agentTaskLaunchRoutes.ts', 'workgroupTaskLaunchRoutes.ts'])
      expect(read(`modules/task-execution/inbound/http/${route}`)).toContain(
        'module.commandContexts.forRequest(actor, requestTransportOf(c))',
      )
  })
})

// Implementation gate: the `__repo_prep__` branch of node retry, at run time through the production retry command.
const REPO_PREP_USER = 'u_rfc663_repo_prep'
const REPO_PREP_DEFINITION = {
  $schema_version: 5,
  inputs: [],
  nodes: [{ id: 'doc', kind: 'agent-single', agentName: 'a', promptTemplate: '' }],
  edges: [],
}
describeEachProvider('RFC-663 — the repo-prep branch of node retry at run time', (harness) => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups) cleanup()
    cleanups.length = 0
  })

  test('the retry is named after the command; the event and the log carry the three ids', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc663-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const appHome = join(tmp, 'appHome')
    mkdirSync(appHome, { recursive: true })
    const db = harness.db
    const { users } = tablesOf(db)
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, REPO_PREP_USER))
    if (existing.length === 0)
      await insertOne(db, users, {
        id: REPO_PREP_USER,
        username: REPO_PREP_USER,
        displayName: REPO_PREP_USER,
        role: 'admin',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'rfc663-prep',
      definition: JSON.stringify(REPO_PREP_DEFINITION),
    })
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: 'rfc663-prep',
      workflowId,
      workflowSnapshot: JSON.stringify(REPO_PREP_DEFINITION),
      cachedRepoId: 'repo-rfc663-missing',
      repoPath: '',
      worktreePath: '',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'failed' as 'canceled',
      inputs: '{}',
      startedAt: Date.now() - 1000,
      finishedAt: Date.now() - 500,
      ownerUserId: REPO_PREP_USER,
      executionLineageId: taskId,
    })
    const prepRunId = ulid()
    await nodeRunFixture(db, {
      id: prepRunId,
      taskId,
      nodeId: '__repo_prep__',
      status: 'failed',
      retryIndex: 0,
      iteration: 0,
      startedAt: Date.now() - 900,
      finishedAt: Date.now() - 600,
      errorMessage: 'boom',
    })
    const execution = await createEachProviderTaskExecution(
      harness,
      { appHome, defaultNodeRetries: 0 },
      REPO_PREP_USER,
    )
    captureLogs()
    // Three distinct ids, so a correlation / causation swap would show.
    const context = Object.freeze({
      operation: Object.freeze({
        authority: Object.freeze({}) as RequestAuthority,
        operationId: ulid(),
        correlationId: 'correlation-rfc663',
        causationId: 'cause-rfc663',
        now: 0,
      }),
      transport: 'http' as const,
    })
    await execution.provider.routes.tasks.retry({
      context,
      actor: execution.actor,
      taskId,
      nodeRunId: prepRunId,
      cascade: false,
    })
    const operationRef = `repo-prep-retry:${taskId}:${context.operation.operationId}`
    const { committedEvents, taskExecutionGenerations } = tablesOf(db)
    const events = await db
      .select()
      .from(committedEvents)
      .where(eq(committedEvents.aggregateId, taskId))
      .orderBy(asc(committedEvents.aggregateSeq))
    const prepEvent = events.find((row) => row.operationRef === operationRef)
    expect(prepEvent?.eventGroupId).toBe(operationRef)
    expect(prepEvent?.correlationRef).toBe('correlation-rfc663')
    expect(prepEvent?.causationRef).toBe(context.operation.operationId)
    const generations = await db
      .select({ cause: taskExecutionGenerations.cause, ref: taskExecutionGenerations.operationRef })
      .from(taskExecutionGenerations)
      .where(eq(taskExecutionGenerations.taskId, taskId))
    expect(generations.filter((row) => row.cause === 'retry')).toEqual([
      { cause: 'retry', ref: operationRef },
    ])
    const lines = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.message === 'task command')
    expect(lines).toEqual([
      expect.objectContaining({
        command: 'task.retry-node',
        outcome: 'ok',
        taskId,
        operationId: context.operation.operationId,
        correlationId: 'correlation-rfc663',
        causationId: 'cause-rfc663',
        transport: 'http',
      }),
    ])
    // Let the background preparation settle before the harness tears down. Its driver may still be running here, and
    // `awaitReleasedSettled` returns at once for a running one: wait for the driver's stop itself.
    const registry = execution.provider.executionModule.runtimeRegistry
    const driver = registry.tokenForTask(taskId)
    if (driver !== null)
      await registry.awaitStopped({ token: driver, tokenKey: ownershipTokenKey(driver) })
    expect(registry.tokenForTask(taskId)).toBeNull()
  }, 60_000)
})
