// RFC-359 W1-T3（F-H2-2）—— 数字员工 agent / script 动作执行器一份实现，两个引擎各跑一遍。
//
// dual-provider-parity-audit-2026-09-04 F-H2-2：PostgreSQL daemon 没接 agentLauncher / scriptLauncher，
// development mission 的每个动作都被 `*-launcher-not-wired` 挡下。执行器现在只有一份
// （`application/actionExecutionRunners.ts`，RFC-415 自 composition 迁入：校验 → 宿主快照合成 → launchHostTask → 终态观察），
// provider 只提供「在借用工作区上启动 / 取消宿主任务」两件私有能力（`actionExecutionEnvironment.ts`）。
// 这里用一个可观测的假环境把执行器在两个引擎上各跑一遍（宿主工作流播种、脚本定义读取走真库），
// 再用源码锁钉住 PG daemon 的接线与两个 composer 的「薄」形态。

import { openApplicationWork } from './helpers/applicationWorkFixture'
import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import {
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { requirementBundlePath } from '@agent-workflow/shared'
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { actorOfDirectAuthority } from '@/modules/identity-access/composition/authentication'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { borrowedPostgresqlWorkspace } from '@/modules/task-execution/infrastructure/hostTaskLaunch'
// RFC-415: the runners are task-execution application; the environment gains the task status read and the workspace
// entry check the runners used to reach directly (the fake wires the same infrastructure the environment binding uses).
import {
  createAgentActionExecutionRunner,
  createScriptActionExecutionRunner,
} from '@/modules/task-execution/application/actionExecutionRunners'
import type {
  ActionExecutionEnvironment,
  ActionHostTaskLaunch,
} from '@/modules/task-execution/application/ports/actionExecution'
import { localActionWorkspaceEntries } from '@/modules/task-execution/infrastructure/local/localActionWorkspaceEntries'
import { readTaskStatus } from '@/modules/task-execution/infrastructure/taskExecutionTaskReads'
import { createTaskTerminalWatch } from '@/modules/task-execution/infrastructure/executionWatch'
import { getExecutionOutcome } from '@/modules/task-execution/infrastructure/executionOutcome'
import {
  DIGITAL_EMPLOYEE_PROMPT_KEY,
  DIGITAL_EMPLOYEE_RESULT_PORT,
} from '@/modules/task-execution/domain/digitalEmployeeHost'
import { sha256Hex } from '@/platform/contracts/hash'
import { DrizzleTaskArtifactPathQueries } from '@/modules/task-execution/infrastructure/taskArtifactPathQueries'
import { describeEachProvider } from './helpers/eachProvider'
import { wsRef } from './helpers/workspaceRefs'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const BASELINE = 'a'.repeat(40)

interface FakeEnvironment {
  readonly env: ActionExecutionEnvironment
  readonly launches: ActionHostTaskLaunch[]
  readonly cancels: string[]
}

function fakeEnvironment(
  db: PersistenceDb,
  over: {
    readonly agent?: { id: string; name: string; outputs: readonly string[] } | null
    readonly launch?: (input: ActionHostTaskLaunch) => Promise<string>
    readonly cancelThrows?: boolean
    readonly onTerminal?: (executionRef: string) => void
  } = {},
): FakeEnvironment {
  const launches: ActionHostTaskLaunch[] = []
  const cancels: string[] = []
  // RFC-535: the session's terminal watch (no committed-event pump here; the runners poll it).
  const terminalWatch = createTaskTerminalWatch()
  const env: ActionExecutionEnvironment = {
    db,
    // RFC-714: the terminal watch runs as admitted application work.
    work: openApplicationWork(),
    // RFC-568: the environment binding's read, built on this db with Resource Catalog's workflow read factory.
    catalogWorkflowDefinition: async (workflowId) =>
      (await createWorkflowExecutionQueries(db).documents([workflowId], true))[0]?.definition ??
      null,
    agents: { get: async () => over.agent ?? null },
    outcomes: {
      // 终态任务的结果读模型：只给最小的空产出，让 fetchOutcome 走到 exited 分支。
      find: async (taskId) => {
        const row = (
          await readTaskFixtures(db, { id: taskId }).then((rows) =>
            rows.map((row) => ({ status: row.status })),
          )
        )[0]
        if (row === undefined) return null
        return {
          task: {
            id: taskId,
            subjectKind: 'digital-employee',
            workflowId: TASK_DEFINITION_HOSTS['digital-employee'].id,
            status: row.status,
            errorSummary: null,
            errorMessage: null,
            failedNodeId: null,
            workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
            workgroupId: null,
            workgroupConfig: null,
            sourceAgentName: null,
            codeRoundId: null,
          },
          runs: [],
          outputs: [],
          workgroup: null,
        }
      },
    },
    statusProjection: {
      find: async (taskId) => {
        const row = (
          await readTaskFixtures(db, { id: taskId }).then((rows) =>
            rows.map((row) => ({ status: row.status })),
          )
        )[0]
        return row === undefined ? null : { taskId, status: row.status, errorSummary: null }
      },
    },
    async launchHostTask(input) {
      launches.push(input)
      if (over.launch !== undefined) return await over.launch(input)
      return input.taskId
    },
    async cancelHostTask(executionRef) {
      cancels.push(executionRef)
      if (over.cancelThrows === true) throw new Error('already terminal')
    },
    ...(over.onTerminal === undefined ? {} : { onTerminal: over.onTerminal }),
    terminalPollMs: 5,
    workspaceEntries: localActionWorkspaceEntries,
    taskStatus: (executionRef) => readTaskStatus(db, executionRef),
    // The environment binding projects the outcome and polls for the terminal status over these two read models.
    executionOutcome: (executionRef) => getExecutionOutcome(env.outcomes, executionRef),
    awaitTerminal: (executionRef, pollMs) =>
      terminalWatch.watch(env.statusProjection, executionRef, { pollMs }),
  }
  return { env, launches, cancels }
}

/** RFC-729: the borrowed scene, as development automation hands it over (a workspace reference). */
function workspaceDir(): WorkspaceRef {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc359-t3-'))
  mkdirSync(join(dir, '.git'), { recursive: true })
  return wsRef(dir)
}

describeEachProvider('RFC-359 T3 —— 借用工作区的平台输入', (harness) => {
  test('真实借用租约的任务分类可供原 artifact query 读取非空清单，提交和回滚保留调用方目录', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    const identityAccess = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    try {
      const userId = ulid()
      const { users } = tablesOf(db)
      await insertOne(db, users, {
        id: userId,
        username: `borrowed-${userId}`,
        displayName: 'Borrowed Workspace Fixture',
        email: 'borrowed-workspace@example.test',
        role: 'admin',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      const admitted = await admitTestDirectAuthority(identityAccess.directAuthority, {
        source: 'session',
        userId,
      })
      if (admitted === null) throw new Error('borrowed workspace fixture identity unavailable')
      const { workflowId } = await seedScriptWorkflow(db, 1)
      const mountPath = requirementBundlePath('borrowed-requirement')
      mkdirSync(join(workspace, mountPath), { recursive: true })
      const inputFile = join(workspace, mountPath, 'requirement.md')
      writeFileSync(inputFile, 'Caller-owned requirement input.\n')
      const participant = borrowedPostgresqlWorkspace({
        workspacePath: workspace,
        baselineSha: BASELINE,
      })
      const request = {
        taskId: ulid(),
        actor: actorOfDirectAuthority(admitted),
        authority: admitted.authority,
        task: { workflowId, name: 'borrowed action host', inputs: {} },
        gitCommitIdentity: {
          name: 'Borrowed Workspace Fixture',
          email: 'borrowed-workspace@example.test',
        },
      }
      const prepared = await participant.prepare(request)
      // Persist the real lease metadata consumed by the PG root insert. This
      // local diagnostic does not replace the hosted real-root execution cases.
      await taskFixture(db, {
        id: prepared.taskId,
        name: request.task.name,
        workflowId,
        workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
        repoPath: prepared.repoPath,
        worktreePath: prepared.worktreePath,
        baseBranch: prepared.baseBranch,
        branch: prepared.branch,
        baseCommit: prepared.baseCommit,
        spaceKind: prepared.spaceKind,
        platformInputPathsJson: JSON.stringify([mountPath]),
        status: 'pending',
        inputs: '{}',
        startedAt: 1,
      })
      // The old 'local' lease fails here with the scheduler's exact error:
      // "non-internal task carries a platform input path roster".
      expect(await new DrizzleTaskArtifactPathQueries(db).forcedPaths(prepared.taskId)).toEqual([
        mountPath,
      ])
      expect(prepared).toMatchObject({
        spaceKind: 'internal',
        repoPath: workspace,
        worktreePath: workspace,
        baseCommit: BASELINE,
      })
      prepared.commit()
      expect(readFileSync(inputFile, 'utf8')).toBe('Caller-owned requirement input.\n')
      const rollbackLease = await participant.prepare({ ...request, taskId: ulid() })
      expect(await rollbackLease.rollback()).toEqual({
        taskId: rollbackLease.taskId,
        complete: true,
        failures: [],
      })
      expect(existsSync(workspace)).toBe(true)
      expect(readFileSync(inputFile, 'utf8')).toBe('Caller-owned requirement input.\n')
    } finally {
      await identityAccess.shutdown()
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

const RESULT_AGENT = { id: 'agent-de', name: 'de-impl', outputs: [DIGITAL_EMPLOYEE_RESULT_PORT] }

async function seedTask(db: PersistenceDb, status: 'running' | 'done'): Promise<string> {
  const id = `t3_${ulid()}`
  await taskFixture(db, {
    id,
    name: id,
    workflowId: TASK_DEFINITION_HOSTS['digital-employee'].id,
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status,
    inputs: '{}',
    startedAt: 1,
    ...(status === 'done' ? { finishedAt: 2 } : {}),
  })
  return id
}

describeEachProvider('RFC-359 T3 —— agent 动作执行器（F-H2-2）', (harness) => {
  test('agent 缺失 / 缺结果端口 / baseline 非法 / 工作区不存在：四条配置失败路径同一份判定', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    try {
      const base = {
        actionRunId: 'run-1',
        capabilityId: 'cap-1',
        agentId: 'agent-de',
        prompt: 'do it',
        workspacePath: workspace,
        baselineSha: BASELINE,
        platformInputPaths: [],
        wallTimeMs: null,
      }
      const missing = createAgentActionExecutionRunner(fakeEnvironment(db, { agent: null }).env)
      expect(await missing.launch(base)).toMatchObject({
        ok: false,
        failure: { code: 'de-agent-unavailable', category: 'configuration' },
      })
      const noPort = createAgentActionExecutionRunner(
        fakeEnvironment(db, { agent: { ...RESULT_AGENT, outputs: [] } }).env,
      )
      expect(await noPort.launch(base)).toMatchObject({
        ok: false,
        failure: { code: 'de-agent-result-port-missing', retryability: 'after-configuration' },
      })
      const runner = createAgentActionExecutionRunner(
        fakeEnvironment(db, { agent: RESULT_AGENT }).env,
      )
      expect(await runner.launch({ ...base, baselineSha: 'not-a-sha' })).toMatchObject({
        ok: false,
        failure: { code: 'de-baseline-invalid' },
      })
      expect(
        await runner.launch({ ...base, workspacePath: wsRef(join(workspace, 'nope')) }),
      ).toMatchObject({ ok: false, failure: { code: 'de-workspace-unavailable' } })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('正向：宿主工作流在本引擎播种，宿主任务按合成快照启动，终态观察者在任务终态后被叫到', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    try {
      const terminal: string[] = []
      let launchedTaskId = ''
      const fake = fakeEnvironment(db, {
        agent: RESULT_AGENT,
        onTerminal: (ref) => {
          terminal.push(ref)
        },
        launch: async (input) => {
          launchedTaskId = input.taskId
          // 模拟宿主任务立刻跑完：状态投影读到终态，观察者随之被叫到。
          await seedTaskWithId(db, input.taskId, 'done')
          return input.taskId
        },
      })
      const runner = createAgentActionExecutionRunner(fake.env)
      const result = await runner.launch({
        actionRunId: 'run-2',
        capabilityId: 'cap-2',
        agentId: RESULT_AGENT.id,
        prompt: 'implement the thing',
        workspacePath: workspace,
        baselineSha: BASELINE,
        platformInputPaths: [],
        wallTimeMs: 60_000,
      })
      expect(result).toEqual({ ok: true, executionRef: launchedTaskId })
      expect(fake.launches).toHaveLength(1)
      const launch = fake.launches[0]!
      expect(launch.name).toBe('de:cap-2:run-2')
      expect(launch.inputs).toEqual({ [DIGITAL_EMPLOYEE_PROMPT_KEY]: 'implement the thing' })
      expect(launch.wallTimeMs).toBe(60_000)
      expect(launch.workspacePath).toBe(workspace)
      expect(launch.baselineSha).toBe(BASELINE)
      expect(JSON.stringify(launch.snapshot)).toContain(RESULT_AGENT.id)
      // RFC-395 II-a A2：两引擎启动均不播种宿主行。
      const host = (
        await readWorkflowFixtures(db, { id: TASK_DEFINITION_HOSTS['digital-employee'].id }).then(
          (rows) => rows.map((row) => ({ id: row.id })),
        )
      )[0]
      expect(host).toBeUndefined()
      // 终态观察者：状态投影轮询到终态后通知一次。
      await waitFor(() => terminal.length === 1)
      expect(terminal).toEqual([launchedTaskId])
      // fetchOutcome：终态 + 无输出 → exited 且 resultText 为 null。
      expect(await runner.fetchOutcome(launchedTaskId)).toMatchObject({
        kind: 'exited',
        taskStatus: 'done',
        resultText: null,
      })
      expect(await runner.fetchOutcome('missing-ref')).toEqual({
        kind: 'not-found',
        executionRef: 'missing-ref',
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('启动抛错 → transient de-launch-failed（同一输入可重试）', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    try {
      const runner = createAgentActionExecutionRunner(
        fakeEnvironment(db, {
          agent: RESULT_AGENT,
          launch: async () => {
            throw new Error('kernel refused')
          },
        }).env,
      )
      expect(
        await runner.launch({
          actionRunId: 'run-3',
          capabilityId: 'cap-3',
          agentId: RESULT_AGENT.id,
          prompt: 'p',
          workspacePath: workspace,
          baselineSha: BASELINE,
          platformInputPaths: [],
          wallTimeMs: null,
        }),
      ).toMatchObject({
        ok: false,
        failure: {
          code: 'de-launch-failed',
          category: 'transient',
          retryability: 'same-input',
          remediation: 'kernel refused',
        },
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('cancel：运行中 → 调用 provider 的取消并记 canceled；已终态 → already-terminal；不存在 → not-found', async () => {
    const db = harness.db
    const fake = fakeEnvironment(db, { agent: RESULT_AGENT })
    const runner = createAgentActionExecutionRunner(fake.env)
    const running = await seedTask(db, 'running')
    const done = await seedTask(db, 'done')
    expect(await runner.cancel(running)).toEqual({ settled: 'canceled' })
    expect(fake.cancels).toEqual([running])
    expect(await runner.cancel(done)).toEqual({ settled: 'already-terminal' })
    expect(await runner.cancel('nope')).toEqual({ settled: 'not-found' })
    // 取消与并发结算竞争的输家也按 already-terminal 收。
    const losing = fakeEnvironment(db, { agent: RESULT_AGENT, cancelThrows: true })
    const other = await seedTask(db, 'running')
    expect(await createAgentActionExecutionRunner(losing.env).cancel(other)).toEqual({
      settled: 'already-terminal',
    })
  })
})

describeEachProvider('RFC-359 T3 —— script 动作执行器（F-H2-2）', (harness) => {
  test('scriptRef 非法 / 工作流缺失 / 摘要不匹配 / Script 节点数不为一：同一份判定', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    try {
      const runner = createScriptActionExecutionRunner(fakeEnvironment(db).env)
      const base = {
        actionRunId: 'run-s1',
        capabilityId: 'cap-s1',
        scriptRef: `wf_missing@${'0'.repeat(64)}`,
        prompt: 'p',
        workspacePath: workspace,
        baselineSha: BASELINE,
        platformInputPaths: [],
        wallTimeMs: null,
      }
      expect(await runner.launch({ ...base, scriptRef: 'no-at-sign' })).toMatchObject({
        ok: false,
        failure: { code: 'de-script-ref-invalid' },
      })
      expect(await runner.launch(base)).toMatchObject({
        ok: false,
        failure: { code: 'de-script-revision-unavailable' },
      })
      const twoScripts = await seedScriptWorkflow(db, 2)
      expect(await runner.launch({ ...base, scriptRef: twoScripts.ref })).toMatchObject({
        ok: false,
        failure: { code: 'de-script-node-count-invalid' },
      })
      expect(
        await runner.launch({ ...base, scriptRef: `${twoScripts.workflowId}@${'0'.repeat(64)}` }),
      ).toMatchObject({ ok: false, failure: { code: 'de-script-revision-unavailable' } })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('正向：exact 脚本引用命中 → 宿主任务按脚本快照启动', async () => {
    const db = harness.db
    const workspace = workspaceDir()
    try {
      const fake = fakeEnvironment(db)
      const runner = createScriptActionExecutionRunner(fake.env)
      const seeded = await seedScriptWorkflow(db, 1)
      const result = await runner.launch({
        actionRunId: 'run-s2',
        capabilityId: 'cap-s2',
        scriptRef: seeded.ref,
        prompt: 'run me',
        workspacePath: workspace,
        baselineSha: BASELINE,
        platformInputPaths: [],
        wallTimeMs: null,
      })
      expect(result).toMatchObject({ ok: true })
      expect(fake.launches).toHaveLength(1)
      const launch = fake.launches[0]!
      expect(launch.name).toBe('de-script:cap-s2:run-s2')
      expect(launch.inputs).toEqual({ [DIGITAL_EMPLOYEE_PROMPT_KEY]: 'run me' })
      expect(JSON.stringify(launch.snapshot)).toContain('echo hi')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

async function seedTaskWithId(
  db: PersistenceDb,
  id: string,
  status: 'running' | 'done',
): Promise<void> {
  await taskFixture(db, {
    id,
    name: id,
    workflowId: TASK_DEFINITION_HOSTS['digital-employee'].id,
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status,
    inputs: '{}',
    startedAt: 1,
    ...(status === 'done' ? { finishedAt: 2 } : {}),
  })
}

async function seedScriptWorkflow(
  db: PersistenceDb,
  scriptNodes: number,
): Promise<{ workflowId: string; ref: string }> {
  const workflowId = `wf_${ulid()}`
  const nodes = Array.from({ length: scriptNodes }, (_, index) => ({
    id: `script-${index}`,
    kind: 'script',
    name: `script ${index}`,
    language: 'bash',
    script: 'echo hi',
    position: { x: 0, y: 0 },
  }))
  const definition = JSON.stringify({
    $schema_version: 2,
    inputs: [],
    nodes,
    edges: [],
  })
  await workflowFixture(db, {
    id: workflowId,
    name: workflowId,
    description: '',
    definition,
    version: 1,
    schemaVersion: 2,
  })
  return { workflowId, ref: `${workflowId}@${sha256Hex(definition)}` }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('源码锁：三个组合根接上同一对 launcher 与终态观察者；两个 composer 是薄壳，执行器只有一份', () => {
  const root = resolve(import.meta.dir, '..', 'src')
  // RFC-383: one session bundle owns both launchers and the lexical terminal cycle.
  const bundle = readFileSync(
    join(root, 'bootstrap/daemonModules/developmentAutomation.ts'),
    'utf8',
  )
  expect(bundle).toContain('agentLauncher: composeAgentActionExecution({')
  expect(bundle).toContain('scriptLauncher: composeScriptActionExecution({')
  expect(bundle).toContain('createDevelopmentMissionExecutionTerminalObserver({')
  // RFC-714: the observation's drive carries the admitted work's signal.
  expect(bundle).toContain('await automation.drive(missionId, options)')
  const observerAt = bundle.indexOf('createDevelopmentMissionExecutionTerminalObserver({')
  const automationAt = bundle.indexOf('const automation =')
  expect(observerAt).toBeGreaterThan(0)
  expect(automationAt).toBeGreaterThan(observerAt)
  expect(bundle.slice(automationAt)).toContain('composeDevelopmentAutomation({')
  expect(bundle.match(/\.\.\.hostTasks,/g)).toHaveLength(2)
  const tasks = readFileSync(join(root, 'bootstrap/daemonModules/taskExecution.ts'), 'utf8')
  expect(tasks).toContain('launch: provider.routeLaunch.workflow')
  for (const file of ['bootstrap/daemonApplication.ts']) {
    const source = readFileSync(join(root, file), 'utf8')
    expect(source).toContain('composeDaemonDevelopmentAutomationModules({')
    expect(source).toContain('hostTasks: taskExecutionModules.hostTasks')
    expect(source).not.toContain('composePostgresqlAgentActionExecution')
    expect(source).not.toContain('composeAgentActionExecution(')
  }
  for (const file of ['agentActionExecution.ts', 'scriptActionExecution.ts']) {
    const source = readFileSync(
      join(root, 'modules', 'task-execution', 'composition', file),
      'utf8',
    )
    expect(source).toContain("from '../application/actionExecutionRunners'")
    expect(source).toContain("from './actionExecutionEnvironment'")
    // 薄壳：不再各自持有 startTask / cancelTask / 校验 / 快照合成——那些只在 actionExecutionRunners.ts。
    expect(source).not.toContain('startTask(')
    expect(source).not.toContain('cancelTask(')
    expect(source).not.toContain('provider === ')
    expect(source).not.toContain('watchTaskTerminal(')
  }
  const environment = readFileSync(
    join(root, 'modules', 'task-execution', 'composition', 'actionExecutionEnvironment.ts'),
    'utf8',
  )
  expect(environment).not.toContain('resource-catalog/infrastructure')
})
