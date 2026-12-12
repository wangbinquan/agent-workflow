// RFC-632 Track A3: shared deterministic runtime-scenario matrix harness for
// `e2e/runtime-scenario-matrix.spec.ts` (opencode) and
// `e2e/runtime-scenario-matrix-claude.spec.ts` (claude-code).
import { expect } from '@playwright/test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initGitRepo, repoRemoteUrl, runCommandResult } from '../command'
import { startDaemon, type DaemonHandle } from '../harness'
import { PREFETCH_TASK_WAIT_MS } from './workflowMatrix'

export type Protocol = 'opencode' | 'claude-code'

interface AgentRow {
  id: string
  name: string
}

interface WorkflowRow {
  id: string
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
  retryIndex: number
  status: string
  errorMessage: string | null
  failureCode: string | null
  opencodeSessionId: string | null
  pid?: number | null
  startedAt?: number | null
  finishedAt?: number | null
}

interface ProcessRow {
  pid: number
  ppid: number
  started: string
  command: string
}

export interface NodeRunsResponse {
  runs: NodeRunRow[]
  outputs: Array<{ nodeRunId: string; port: string; value: string }>
}

export interface ClarifyRow {
  kind: 'self' | 'cross'
  askingNodeId: string
  intermediaryNodeRunId: string
  iteration: number
}

export interface ScenarioTrace {
  protocol: Protocol
  agent: string
  task: string
  node: string
  callIndex: number
  resumeSessionId: string | null
  prompt: string
}

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted'])
const SCENARIO_AGENTS = {
  success: 'scenario-success',
  memory: 'scenario-memory-injection',
  retry: 'scenario-retry',
  envelope: 'scenario-envelope',
  clarify: 'scenario-clarify',
  sessionMissing: 'scenario-session-missing',
  timeout: 'scenario-timeout',
  cancel: 'scenario-cancel',
} as const
export type ScenarioKey = keyof typeof SCENARIO_AGENTS

const RUNTIME_SCENARIO_TIMEOUT_MS =
  process.platform === 'linux' ? 3_000 : process.platform === 'darwin' ? 4_000 : 6_500
const RUNTIME_TIMEOUT_DELAY_MS = RUNTIME_SCENARIO_TIMEOUT_MS + 3_000

export function scenarioAgent(protocol: Protocol, scenario: ScenarioKey): string {
  return `${protocol}-${SCENARIO_AGENTS[scenario]}`
}

export function createRuntimeScenarioMatrixHarness(protocol: Protocol) {
  let daemon: DaemonHandle
  let root: string
  let repoDir: string
  let stateDir: string
  const agents = new Map<string, AgentRow>()
  const workflows = new Map<string, WorkflowRow>()
  const launchedAt = new Map<string, number>()
  let taskSequence = 0

  function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${daemon.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...init.headers,
      },
    })
  }

  async function expectHttp(response: Response, status: number, what: string): Promise<void> {
    if (response.status === status) return
    throw new Error(
      `${what}: expected HTTP ${status}, got ${response.status}: ${await response.text()}`,
    )
  }

  async function createWorkflow(
    scenario: ScenarioKey,
    options: { clarify?: boolean } = {},
  ): Promise<WorkflowRow> {
    const agent = agents.get(scenarioAgent(protocol, scenario))
    if (agent === undefined) throw new Error(`missing scenario agent: ${protocol}/${scenario}`)
    const nodes: Array<Record<string, unknown>> = [
      { id: 'request_input', kind: 'input', inputKey: 'request', position: { x: 0, y: 0 } },
      {
        id: 'scenario_agent',
        kind: 'agent-single',
        agentId: agent.id,
        promptTemplate: [
          'AW_SCENARIO_TASK={{__task_id__}}',
          'AW_SCENARIO_NODE=scenario_agent',
          'request={{request}}',
        ].join('\n'),
        position: { x: 300, y: 0 },
      },
      {
        id: 'final_output',
        kind: 'output',
        ports: [{ name: 'answer', bind: { nodeId: 'scenario_agent', portName: 'answer' } }],
        position: { x: 720, y: 0 },
      },
    ]
    const edges: Array<Record<string, unknown>> = [
      {
        id: 'request_to_agent',
        source: { nodeId: 'request_input', portName: 'request' },
        target: { nodeId: 'scenario_agent', portName: 'request' },
      },
      {
        id: 'agent_to_output',
        source: { nodeId: 'scenario_agent', portName: 'answer' },
        target: { nodeId: 'final_output', portName: 'answer' },
      },
    ]
    if (options.clarify === true) {
      nodes.push({
        id: 'clarify_gate',
        kind: 'clarify',
        title: 'Runtime parity clarification',
        description: 'Resume the same native runtime session after a human answer.',
        sessionMode: 'inline',
        position: { x: 500, y: 220 },
      })
      edges.push(
        {
          id: 'agent_to_clarify',
          source: { nodeId: 'scenario_agent', portName: '__clarify__' },
          target: { nodeId: 'clarify_gate', portName: 'questions' },
        },
        {
          id: 'clarify_to_agent',
          source: { nodeId: 'clarify_gate', portName: 'answers' },
          target: { nodeId: 'scenario_agent', portName: '__clarify_response__' },
        },
      )
    }

    const response = await apiFetch('/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: `${protocol}-${scenario}-${crypto.randomUUID()}`,
        description: `Deterministic ${protocol} ${scenario} parity workflow`,
        definition: {
          $schema_version: 4,
          inputs: [{ kind: 'text', key: 'request', label: 'Request', required: true }],
          nodes,
          edges,
        },
      }),
    })
    await expectHttp(response, 201, `create ${protocol} ${scenario} workflow`)
    return (await response.json()) as WorkflowRow
  }

  async function launch(
    scenario: ScenarioKey,
    options: { clarify?: boolean; request?: string } = {},
  ): Promise<TaskRow> {
    const cacheKey = `${protocol}:${scenario}:${options.clarify === true ? 'clarify' : 'plain'}`
    let workflow = workflows.get(cacheKey)
    if (workflow === undefined) {
      workflow = await createWorkflow(scenario, { clarify: options.clarify })
      workflows.set(cacheKey, workflow)
    }
    taskSequence += 1
    const response = await apiFetch('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        workflowId: workflow.id,
        expectedWorkflowVersion: workflow.version,
        expectedWorkflowSnapshotHash: workflow.snapshotHash,
        name: `${protocol}-${scenario}-${taskSequence}`,
        repoUrl: repoRemoteUrl(repoDir),
        ref: 'main',
        inputs: { request: options.request ?? `${scenario}-request` },
      }),
    })
    await expectHttp(response, 201, `launch ${scenario} task`)
    const task = (await response.json()) as TaskRow
    launchedAt.set(task.id, Date.now())
    return task
  }

  async function waitForTask(
    taskId: string,
    predicate: (task: TaskRow) => boolean,
    timeoutMs = PREFETCH_TASK_WAIT_MS,
  ): Promise<TaskRow> {
    const deadline = Date.now() + timeoutMs
    let last: TaskRow = { id: taskId, status: 'pending' }
    let lastReadError: string | null = null
    while (Date.now() < deadline) {
      let response: Response
      try {
        response = await apiFetch(`/api/tasks/${taskId}`)
        lastReadError = null
      } catch (error) {
        lastReadError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        await new Promise((resolve) => setTimeout(resolve, 100))
        continue
      }
      if (response.ok) {
        last = (await response.json()) as TaskRow
        if (predicate(last)) return last
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(
      // The status first: the row carries the whole workflow snapshot, and a CI log line is cut
      // long before its end.
      `task ${taskId} timed out after ${timeoutMs}ms; last status=${last.status}; lastReadError=${lastReadError ?? 'none'}; last=${JSON.stringify(last)}; daemon=${JSON.stringify(daemon.diagnostics())}`,
    )
  }

  function waitForTerminal(taskId: string): Promise<TaskRow> {
    return waitForTask(taskId, (task) => TERMINAL.has(task.status))
  }

  async function nodeRuns(taskId: string): Promise<NodeRunsResponse> {
    const response = await apiFetch(`/api/tasks/${taskId}/node-runs`)
    await expectHttp(response, 200, `read node runs for ${taskId}`)
    return (await response.json()) as NodeRunsResponse
  }

  async function answerFirstClarification(taskId: string): Promise<ClarifyRow> {
    expect((await waitForTask(taskId, (row) => row.status === 'awaiting_human')).status).toBe(
      'awaiting_human',
    )
    const clarifyResponse = await apiFetch(
      `/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(taskId)}`,
    )
    await expectHttp(clarifyResponse, 200, 'list clarification')
    const clarification = ((await clarifyResponse.json()) as ClarifyRow[])[0]
    expect(clarification).toMatchObject({ kind: 'self', askingNodeId: 'scenario_agent' })

    const answerResponse = await apiFetch(
      `/api/clarify/${clarification!.intermediaryNodeRunId}/answers`,
      {
        method: 'POST',
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q-runtime',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          directive: 'stop',
          ifMatchIteration: clarification!.iteration,
        }),
      },
    )
    await expectHttp(answerResponse, 200, 'answer clarification')
    return clarification!
  }

  function agentRuns(data: NodeRunsResponse): NodeRunRow[] {
    return data.runs
      .filter((run) => run.nodeId === 'scenario_agent')
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  function output(data: NodeRunsResponse, run: NodeRunRow): string | undefined {
    return data.outputs.find(
      (candidate) => candidate.nodeRunId === run.id && candidate.port === 'answer',
    )?.value
  }

  async function expectDone(task: TaskRow, scenario: string): Promise<NodeRunsResponse> {
    const terminal = await waitForTerminal(task.id)
    const data = await nodeRuns(task.id)
    if (terminal.status !== 'done') {
      const events = await Promise.all(
        data.runs
          .filter((run) => run.nodeId === 'scenario_agent')
          .map(async (run) => {
            const response = await apiFetch(`/api/tasks/${task.id}/node-runs/${run.id}/events`)
            return {
              runId: run.id,
              body: response.ok ? await response.json() : await response.text(),
            }
          }),
      )
      const allTraces = readAllTraces()
      throw new Error(
        `${protocol} ${scenario} ended ${terminal.status}: ${JSON.stringify({
          taskError: terminal.errorMessage,
          runs: data.runs.map((run) => ({
            nodeId: run.nodeId,
            retryIndex: run.retryIndex,
            status: run.status,
            failureCode: run.failureCode,
            errorMessage: run.errorMessage,
          })),
          traces: allTraces.map((trace) => ({
            task: trace.task,
            node: trace.node,
            callIndex: trace.callIndex,
            agent: trace.agent,
            resumeSessionId: trace.resumeSessionId,
            prompt: trace.prompt,
          })),
          events,
        })}`,
      )
    }
    return data
  }

  function readAllTraces(): ScenarioTrace[] {
    let source = ''
    try {
      source = readFileSync(join(stateDir, 'trace.jsonl'), 'utf8')
    } catch {
      return []
    }
    return source.split('\n').flatMap((line) => {
      const trimmed = line.trim()
      if (!trimmed) return []
      try {
        return [JSON.parse(trimmed) as ScenarioTrace]
      } catch {
        // A sibling parallel matrix task may be mid-append on the shared JSONL trace.
        return []
      }
    })
  }

  function tracesFor(taskId: string): ScenarioTrace[] {
    return readAllTraces().filter((trace) => trace.task === taskId)
  }

  function clip(text: string, limit: number): string {
    return text.length <= limit ? text : `${text.slice(0, limit)}…(${text.length - limit} more)`
  }

  async function readBody(path: string): Promise<unknown> {
    try {
      const response = await apiFetch(path)
      return response.ok ? await response.json() : `${response.status}: ${await response.text()}`
    } catch (error) {
      return String(error)
    }
  }

  function stubProgress(taskId: string): Record<string, unknown> {
    let names: string[]
    try {
      names = readdirSync(stateDir)
    } catch (error) {
      return { error: String(error) }
    }
    const scopes = names
      .filter((name) => name.startsWith('scope-'))
      .flatMap((name) => {
        try {
          const scope = JSON.parse(readFileSync(join(stateDir, name), 'utf8')) as {
            key: string
            task: string
            node: string
          }
          return scope.task === taskId ? [scope] : []
        } catch {
          return []
        }
      })
    const lastTraces = readAllTraces()
      .slice(-4)
      .map((trace) => ({
        task: trace.task,
        node: trace.node,
        agent: trace.agent,
        call: trace.callIndex,
      }))
    return {
      files: names.length,
      scopes,
      calls: names.filter((name) => scopes.some((scope) => name.startsWith(`call-${scope.key}-`))),
      lastTraces,
    }
  }

  function daemonLog(): string[] {
    try {
      return readFileSync(join(daemon.home, 'logs', 'daemon.log'), 'utf8').split('\n')
    } catch (error) {
      return [String(error)]
    }
  }

  function spawnLoggedAt(nodeRunId: string | undefined): number | null {
    if (nodeRunId === undefined) return null
    const line = daemonLog().find(
      (candidate) =>
        candidate.includes('spawning agent runtime') &&
        candidate.includes(`nodeRunId=${nodeRunId}`),
    )
    const at = line === undefined ? NaN : Date.parse(/^\[([^\]]+)\]/.exec(line)?.[1] ?? '')
    return Number.isNaN(at) ? null : at
  }

  function daemonLogLines(needles: readonly string[]): string[] {
    return daemonLog()
      .filter(
        (line) => needles.some((needle) => line.includes(needle)) || /\b(WARN|ERROR)\b/.test(line),
      )
      .slice(-80)
      .map((line) => clip(line, 600))
  }

  function windowsProcesses(): ProcessRow[] | string {
    const listing = runCommandResult('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference = 'SilentlyContinue'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{n='Started';e={if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' }}} | ConvertTo-Json -Compress",
    ])
    const json = listing.output.split('\n').find((line) => /^\s*[[{]/.test(line))
    let parsed: unknown
    try {
      parsed = JSON.parse(json ?? '')
    } catch {
      return clip(`process listing failed (exit ${listing.status}): ${listing.output}`, 600)
    }
    const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{
      ProcessId: number
      ParentProcessId: number
      Name: string | null
      Started: string | null
    }>
    return list.map((row) => ({
      pid: row.ProcessId,
      ppid: row.ParentProcessId,
      started: row.Started ?? '',
      command: row.Name ?? '',
    }))
  }

  function posixProcesses(): ProcessRow[] | string {
    const listing = runCommandResult('ps', ['-eo', 'pid=,ppid=,etime=,args='])
    if (listing.status !== 0) {
      return clip(`process listing failed (exit ${listing.status}): ${listing.output}`, 600)
    }
    return listing.output.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
      return match === null
        ? []
        : [
            {
              pid: Number(match[1]),
              ppid: Number(match[2]),
              started: match[3]!,
              command: match[4]!,
            },
          ]
    })
  }

  function daemonProcesses(): unknown {
    const rows = process.platform === 'win32' ? windowsProcesses() : posixProcesses()
    if (typeof rows === 'string') return rows
    const children = new Map<number, ProcessRow[]>()
    for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row])
    const tree: ProcessRow[] = []
    const pending = [daemon.pid]
    while (pending.length > 0) {
      for (const child of children.get(pending.pop()!) ?? []) {
        tree.push({ ...child, command: clip(child.command, 300) })
        pending.push(child.pid)
      }
    }
    return tree
  }

  async function runDiagnostics(taskId: string): Promise<Record<string, unknown>> {
    const launched = launchedAt.get(taskId)
    const sinceLaunchMs = launched === undefined ? null : Date.now() - launched
    const task = (await readBody(`/api/tasks/${taskId}`)) as Partial<TaskRow> | string
    const runsBody = (await readBody(`/api/tasks/${taskId}/node-runs`)) as
      | Partial<NodeRunsResponse>
      | string
    const runs = typeof runsBody === 'string' ? [] : (runsBody.runs ?? [])
    const events = await Promise.all(
      runs.map(async (run) => ({
        runId: run.id,
        events: clip(
          JSON.stringify(await readBody(`/api/tasks/${taskId}/node-runs/${run.id}/events`)),
          4_000,
        ),
      })),
    )
    const diagnostics = daemon.diagnostics()
    return {
      sinceLaunchMs,
      task: typeof task === 'string' ? task : { status: task.status, error: task.errorMessage },
      runs: runs.map((run) => ({
        id: run.id,
        nodeId: run.nodeId,
        retryIndex: run.retryIndex,
        status: run.status,
        pid: run.pid,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        failureCode: run.failureCode,
        errorMessage: run.errorMessage,
      })),
      runsError: typeof runsBody === 'string' ? runsBody : undefined,
      events,
      stub: stubProgress(taskId),
      daemonLog: daemonLogLines([taskId, ...runs.map((run) => run.id)]),
      processes: daemonProcesses(),
      daemon: {
        exitCode: diagnostics.exitCode,
        signalCode: diagnostics.signalCode,
        stderrTail: clip(diagnostics.stderrTail.slice(-2_000), 2_000),
      },
    }
  }

  async function waitForTrace(
    taskId: string,
    count: number,
    timeoutMs = PREFETCH_TASK_WAIT_MS,
  ): Promise<ScenarioTrace[]> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const traces = tracesFor(taskId)
      if (traces.length >= count) return traces
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    let diagnostics: unknown
    try {
      diagnostics = await runDiagnostics(taskId)
    } catch (error) {
      diagnostics = `diagnostics failed: ${String(error)}`
    }
    throw new Error(
      `scenario trace ${taskId} did not reach ${count} entries in ${timeoutMs}ms: ${JSON.stringify(
        diagnostics,
      )}`,
    )
  }

  function reportTiming(scenario: string, details: Record<string, unknown>): void {
    process.stdout.write(
      `[runtime-scenario-timing] ${JSON.stringify({ protocol, scenario, ...details })}\n`,
    )
  }

  async function setup(): Promise<void> {
    root = mkdtempSync(join(tmpdir(), `aw-runtime-scenario-${protocol}-`))
    repoDir = join(root, 'repo')
    stateDir = join(root, 'state')
    mkdirSync(repoDir)
    writeFileSync(join(repoDir, 'README.md'), '# shared runtime scenario\n')
    initGitRepo(repoDir)
    const planFile = join(root, 'scenario-plan.json')
    const planAgents: Record<string, unknown[]> = {
      [scenarioAgent(protocol, 'success')]: [
        {
          requirePrompt: ['success-request'],
          output: { answer: 'success/{{protocol}}/{{task}}' },
          writeFiles: { 'runtime-proof.txt': 'proof from {{protocol}} for {{task}}\n' },
          sessionId: 'session-{{protocol}}-success',
          tokens: { input: 31, output: 9, cacheRead: 4, cacheCreate: 2 },
        },
      ],
      [scenarioAgent(protocol, 'memory')]: [
        {
          requireSystemPrompt: [
            '--- BEGIN INJECTED MEMORY ---',
            'Permanent runtime memory',
            'PERMANENT_MEMORY_PROOF',
            '--- END INJECTED MEMORY ---',
          ],
          output: { answer: 'memory-injected/{{protocol}}' },
        },
      ],
      [scenarioAgent(protocol, 'retry')]: [
        { exitCode: 19, stderr: 'first-attempt-crash/{{protocol}}' },
        { output: { answer: 'retry-recovered/{{protocol}}' } },
      ],
      [scenarioAgent(protocol, 'envelope')]: [
        {
          rawText: 'first attempt intentionally omitted its envelope',
          sessionId: 'session-{{protocol}}-envelope',
        },
        {
          output: { answer: 'envelope-recovered/{{protocol}}' },
          sessionId: 'session-{{protocol}}-envelope',
        },
      ],
      [scenarioAgent(protocol, 'clarify')]: [
        {
          clarify: {
            questions: [
              {
                id: 'q-runtime',
                title: 'Continue the runtime parity task?',
                kind: 'single',
                recommended: true,
                options: ['Continue', 'Stop'],
              },
            ],
          },
          sessionId: 'session-{{protocol}}-clarify',
        },
        {
          requirePrompt: ['## Clarify Q&A'],
          output: { answer: 'clarify-resumed/{{protocol}}' },
          sessionId: 'session-{{protocol}}-clarify',
        },
      ],
      [scenarioAgent(protocol, 'sessionMissing')]: [
        {
          clarify: {
            questions: [
              {
                id: 'q-runtime',
                title: 'Exercise a missing native session?',
                kind: 'single',
                recommended: true,
                options: ['Continue', 'Stop'],
              },
            ],
          },
          sessionId: 'session-{{protocol}}-missing',
        },
        {
          exitCode: 44,
          stderr: 'Error: session not found; No conversation found with session ID: missing',
        },
        {
          requirePrompt: ['## Clarify Q&A'],
          output: { answer: 'session-fallback/{{protocol}}' },
          sessionId: 'session-{{protocol}}-fresh',
        },
      ],
      [scenarioAgent(protocol, 'timeout')]: [
        { delayMs: RUNTIME_TIMEOUT_DELAY_MS, output: { answer: 'timeout-must-not-project' } },
      ],
      [scenarioAgent(protocol, 'cancel')]: [
        { delayMs: 10_000, output: { answer: 'cancel-must-not-project' } },
      ],
    }
    writeFileSync(planFile, JSON.stringify({ version: 1, agents: planAgents }))

    daemon = await startDaemon({
      stubMode: 'runtime-scenario',
      extraEnv: { SCENARIO_PLAN_FILE: planFile, SCENARIO_STATE_DIR: stateDir },
      configOverrides: {
        defaultNodeRetries: 1,
        sessionRestartBudget: 0,
        defaultPerNodeTimeoutMs: RUNTIME_SCENARIO_TIMEOUT_MS,
        maxConcurrentNodes: 8,
        multiProcessSubprocessConcurrency: 8,
      },
    })

    const scenarioKeys = Object.keys(SCENARIO_AGENTS) as ScenarioKey[]
    await Promise.all(
      scenarioKeys.map(async (scenario) => {
        const name = scenarioAgent(protocol, scenario)
        const response = await apiFetch('/api/agents', {
          method: 'POST',
          body: JSON.stringify({
            name,
            description: `${protocol} deterministic runtime scenario`,
            outputs: ['answer'],
            outputKinds: { answer: 'string' },
            readonly: scenario !== 'success',
            runtime: protocol,
            bodyMd: `[AW_SCENARIO_AGENT:${name}]\nFollow the workflow protocol exactly.`,
          }),
        })
        await expectHttp(response, 201, `create ${name}`)
        const row = (await response.json()) as AgentRow
        agents.set(name, row)
      }),
    )

    await Promise.all(
      scenarioKeys.map(async (scenario) => {
        const clarify = scenario === 'clarify' || scenario === 'sessionMissing'
        const workflow = await createWorkflow(scenario, { clarify })
        workflows.set(`${protocol}:${scenario}:${clarify ? 'clarify' : 'plain'}`, workflow)
      }),
    )
  }

  async function teardown(): Promise<void> {
    if (daemon !== undefined) await daemon.stop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
  }

  async function runSuccess(): Promise<void> {
    const task = await launch('success')
    const data = await expectDone(task, 'success')
    const runs = agentRuns(data)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.status).toBe('done')
    expect(runs[0]?.opencodeSessionId).toBe(`session-${protocol}-success`)
    expect(output(data, runs[0]!)).toBe(`success/${protocol}/${task.id}`)

    const fileResponse = await apiFetch(
      `/api/tasks/${task.id}/worktree-file?path=${encodeURIComponent('runtime-proof.txt')}`,
    )
    await expectHttp(fileResponse, 200, 'read runtime proof file')
    expect(((await fileResponse.json()) as { content: string }).content).toBe(
      `proof from ${protocol} for ${task.id}\n`,
    )

    expect(await waitForTrace(task.id, 1)).toMatchObject([
      {
        protocol,
        agent: scenarioAgent(protocol, 'success'),
        callIndex: 0,
        resumeSessionId: null,
      },
    ])
  }

  async function runMemoryInjection(): Promise<void> {
    const createResponse = await apiFetch('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        scopeType: 'global',
        scopeId: null,
        title: 'Permanent runtime memory',
        bodyMd: 'PERMANENT_MEMORY_PROOF must be present in the runtime prompt.',
        tags: ['runtime-injection', protocol],
      }),
    })
    await expectHttp(createResponse, 201, 'create candidate memory')
    const candidate = (await createResponse.json()) as {
      memory: { id: string; status: string }
    }
    expect(candidate.memory.status).toBe('candidate')

    try {
      const beforeApproval = await launch('memory')
      expect((await waitForTerminal(beforeApproval.id)).status).toBe('failed')
      const beforeRuns = agentRuns(await nodeRuns(beforeApproval.id))
      expect(beforeRuns).toHaveLength(2)
      expect(beforeRuns.map((run) => run.status)).toEqual(['failed', 'failed'])
      const beforeEventBodies = await Promise.all(
        beforeRuns.map(async (run) => {
          const response = await apiFetch(
            `/api/tasks/${beforeApproval.id}/node-runs/${run.id}/events`,
          )
          await expectHttp(response, 200, `read candidate-only memory events for ${run.id}`)
          return JSON.stringify(await response.json())
        }),
      )
      expect(beforeEventBodies.some((body) => body.includes('prompt is missing'))).toBe(true)

      const promoteResponse = await apiFetch(`/api/memories/${candidate.memory.id}/promote`, {
        method: 'POST',
        body: JSON.stringify({ action: 'approve' }),
      })
      await expectHttp(promoteResponse, 200, 'approve candidate memory')

      const afterApproval = await launch('memory')
      const afterData = await expectDone(afterApproval, 'approved memory injection')
      const afterRuns = agentRuns(afterData)
      expect(afterRuns).toHaveLength(1)
      expect(output(afterData, afterRuns[0]!)).toBe(`memory-injected/${protocol}`)
      expect(afterRuns[0]?.opencodeSessionId).toBeTruthy()
    } finally {
      const deleteResponse = await apiFetch(`/api/memories/${candidate.memory.id}?confirm=true`, {
        method: 'DELETE',
      })
      await expectHttp(deleteResponse, 200, 'cleanup approved memory between protocols')
    }
  }

  async function runRetry(): Promise<void> {
    const task = await launch('retry')
    const data = await expectDone(task, 'retry')
    const runs = agentRuns(data)
    expect(runs.map((run) => run.retryIndex)).toEqual([0, 1])
    expect(runs.map((run) => run.status)).toEqual(['failed', 'done'])
    expect(output(data, runs[1]!)).toBe(`retry-recovered/${protocol}`)
    expect((await waitForTrace(task.id, 2)).map((trace) => trace.callIndex)).toEqual([0, 1])
  }

  async function runEnvelope(): Promise<void> {
    const task = await launch('envelope')
    const data = await expectDone(task, 'envelope')
    const runs = agentRuns(data)
    expect(runs).toHaveLength(2)
    expect(runs[0]?.failureCode).toBe('envelope-missing')
    expect(runs[0]?.status).toBe('failed')
    expect(runs[1]?.status).toBe('done')
    expect(output(data, runs[1]!)).toBe(`envelope-recovered/${protocol}`)
    const traces = await waitForTrace(task.id, 2)
    expect(traces[1]?.prompt).toContain('Envelope missing — follow-up')
    expect(traces[1]?.resumeSessionId).toBe(`session-${protocol}-envelope`)
  }

  async function runClarify(): Promise<void> {
    const task = await launch('clarify', { clarify: true })
    await answerFirstClarification(task.id)
    expect((await waitForTerminal(task.id)).status).toBe('done')

    const data = await nodeRuns(task.id)
    const runs = agentRuns(data)
    expect(runs).toHaveLength(2)
    expect(output(data, runs[1]!)).toBe(`clarify-resumed/${protocol}`)
    expect(runs.every((run) => run.opencodeSessionId === `session-${protocol}-clarify`)).toBe(true)
    const traces = await waitForTrace(task.id, 2)
    expect(traces[0]?.resumeSessionId).toBeNull()
    expect(traces[1]?.resumeSessionId).toBe(`session-${protocol}-clarify`)
  }

  async function runSessionMissing(): Promise<void> {
    const task = await launch('sessionMissing', { clarify: true })
    await answerFirstClarification(task.id)
    const data = await expectDone(task, 'session missing fallback')
    const runs = agentRuns(data)
    expect(output(data, runs.at(-1)!)).toBe(`session-fallback/${protocol}`)

    const traces = await waitForTrace(task.id, 3)
    expect(traces.map((trace) => trace.resumeSessionId)).toEqual([
      null,
      `session-${protocol}-missing`,
      null,
    ])

    const eventBodies = await Promise.all(
      runs.map(async (run) => {
        const response = await apiFetch(`/api/tasks/${task.id}/node-runs/${run.id}/events`)
        await expectHttp(response, 200, `read session fallback events for ${run.id}`)
        return JSON.stringify(await response.json())
      }),
    )
    expect(eventBodies.some((body) => body.includes('session-not-found'))).toBe(true)
  }

  async function runTimeout(): Promise<void> {
    const task = await launch('timeout')
    expect((await waitForTerminal(task.id)).status).toBe('failed')
    const data = await nodeRuns(task.id)
    const runs = agentRuns(data)
    expect(runs).toHaveLength(2)
    expect(runs.every((run) => run.status === 'failed')).toBe(true)
    expect(runs.every((run) => run.errorMessage?.includes('node-timeout') === true)).toBe(true)
    expect(data.outputs.filter((candidate) => candidate.port === 'answer')).toEqual([])
    reportTiming('timeout', {
      terminalMs: Date.now() - launchedAt.get(task.id)!,
      attemptMs: runs.map((run) =>
        run.startedAt != null && run.finishedAt != null ? run.finishedAt - run.startedAt : null,
      ),
    })
    expect((await waitForTrace(task.id, 2)).map((trace) => trace.callIndex)).toEqual([0, 1])
  }

  async function runCancel(): Promise<void> {
    const task = await launch('cancel')
    await waitForTrace(task.id, 1)
    const tracedAt = Date.now()
    const cancelResponse = await apiFetch(`/api/tasks/${task.id}/cancel`, { method: 'POST' })
    await expectHttp(cancelResponse, 200, 'cancel task')
    expect((await waitForTask(task.id, (row) => row.status === 'canceled')).status).toBe('canceled')
    const canceledAt = Date.now()
    const data = await nodeRuns(task.id)
    const launched = launchedAt.get(task.id)!
    const prep = data.runs.find((run) => run.nodeId === '__repo_prep__')
    const spawnedAt = spawnLoggedAt(agentRuns(data)[0]?.id)
    reportTiming('cancel', {
      traceMs: tracedAt - launched,
      repoPrepMs:
        prep?.startedAt != null && prep.finishedAt != null
          ? prep.finishedAt - prep.startedAt
          : null,
      launchToSpawnMs: spawnedAt === null ? null : spawnedAt - launched,
      spawnToTraceMs: spawnedAt === null ? null : tracedAt - spawnedAt,
      canceledMs: canceledAt - tracedAt,
    })
    expect(agentRuns(data).map((run) => run.status)).toEqual(['canceled'])
    expect(data.outputs.filter((candidate) => candidate.port === 'answer')).toEqual([])
  }

  return {
    setup,
    teardown,
    runSuccess,
    runMemoryInjection,
    runRetry,
    runEnvelope,
    runClarify,
    runSessionMissing,
    runTimeout,
    runCancel,
  }
}
