// RFC-585: these handles come straight from createNodeIso (no Source Control scope); the helper binds the native discard.
import { nativeIsolationCleanup } from './helpers/nativeIsolationCleanup'
import { engineIsoHandle } from './helpers/workspaceRefs'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { o2Ports } from './helpers/o2Closure'
// RFC-144 T4 — stale replay 回归（先红后绿）+ merge-failed 行为缺口补齐。
//
// 为什么这条测试存在（锁 design/RFC-144-merge-state-machine/design.md §7）：
// runTask 入口的 replayPendingMerges / replayConflictHumanResolutions 只按
// (taskId, merge_state) 捞行，而 retry/review 取代路径从不清理旧行的
// merge_state——被取代的 pending-merge 旧行会在下一次任务入口被重放，把
// **过期 delta 物化进主树**（RFC-144 落地前本文件的场景 A / mint 收口 /
// D19 用例为红）。修复 = mint 收口点（mintNodeRun 单事务 abandon+insert，
// D12）把前代行及其子行打到 'abandoned'，replay 天然不捞。
//
//   A. e2e：done+pending-merge 崩溃窗口行被 retryNode 取代 → 旧 delta 不得
//      物化进 canonical、旧行落 abandoned、新一代正常跑完（修复前：旧行被
//      replay 成 merged、produced.txt 幽灵出现在主树）。
//   B/C. mint 收口：mintNodeRun 铸后代行原子废弃同代前代 top-level 行 +
//      前代父行的子行闭包（(b) 支，fanout shard resume 双重应用的根）。
//   D19. abandon 是纯列写入：clarify 保留的 iso worktree 目录不得被删
//      （答后内联续跑复用它）。
//   MF. merge-failed 行为补齐（RFC-130 测试缺口 + isolating→merge-failed
//      新边）：agent 成功但 snapshot-pin/merge-back 抛错 → 行 merge-failed、
//      任务 fail-loud（而非 done+isolating 卡 blocked 桶）。
//   源码锁：mintNodeRun 必须在 dbTxSync 内先 abandon 再 insert（P1-1）；
//      taskQuestionDispatch 的同步 mint 同样接线。
//
// RFC-369：「作废」不再由铸造事务写出（那次同帧范围读在 PostgreSQL SERIALIZABLE 下让同任务的并发
// 铸造互相中止），改由读侧推导——入口重放排除已被取代的行并收成 abandoned，迁移 CAS 把已被取代的行
// 拦成非法迁移并收成 abandoned。场景 A 的端到端断言一字未改；B/C / D19 的判据集合不变，改断言
// 「铸造不写旧代 + 推导集合 + 迁移被拦落 abandoned」；源码锁改为锁铸造里**没有**旧代读写（AC-1）。

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import type { PersistenceTables } from '@/platform/persistence/sessionTables'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { derivedSupersededIds, expectFencedToAbandoned } from './helpers/nodeRunSupersession'
import { createRetryEngine } from './helpers/retryEngine'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import {
  createNodeIso,
  snapshotNodeIsoFinal,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import type { NativeCanonRepo as CanonRepo } from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'
import { mintNodeRun } from '../src/modules/task-execution/infrastructure/legacyNodeRunMint'
// RFC-413: the wrapper iso helper moved into engine/kernel/wrapperIsolation.ts on the isolation mechanics ports;
// the cases drive it through the real binding over the fake execution state.
import { createOrRebuildWrapperIso } from '../src/modules/task-execution/engine/kernel/wrapperIsolation'
import { createIsolationMechanicsPorts } from '../src/modules/task-execution/composition/isolationMechanicsBinding'
import { selectIsolationWorkspaceFactory } from '../src/modules/source-control/public/participants'
import { deriveFrontier } from './helpers/frontierSelection'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { createLogger } from '../src/platform/logging/logger'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { Semaphore } from '../src/platform/contracts/semaphore'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology as runTask,
} from './helpers/taskExecutionTestTopology'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { createLocalIsolationWorkspaceFactory } from '@/modules/source-control/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')

/** 定长补零 id：字典序 = 数值序（早于任何真 ulid），控制「谁是前代」。 */
const mkId = (n: number): string => String(n).padStart(26, '0')

interface Harness {
  db: DbClient
  appHome: string
  worktreePath: string
  cleanup: () => void
}

async function buildGitHarness(): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc144-stale-'))
  const worktreePath = join(appHome, 'wt')
  mkdirSync(worktreePath, { recursive: true })
  await runGit(worktreePath, ['init', '-q', '-b', 'main'])
  await runGit(worktreePath, ['config', 'user.email', 't@e.com'])
  await runGit(worktreePath, ['config', 'user.name', 'T'])
  writeFileSync(join(worktreePath, 'base.txt'), 'base\n')
  await runGit(worktreePath, ['add', '.'])
  await runGit(worktreePath, ['commit', '-q', '-m', 'init'])
  return {
    db: createInMemoryDb(),
    appHome,
    worktreePath,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

async function seedAgentWorkflowTask(
  h: Harness,
  status: 'pending' | 'interrupted',
): Promise<{ taskId: string }> {
  const agentId = ulid()
  await agentFixture(h.db, {
    id: agentId,
    name: 'a',
    description: '',
    outputs: JSON.stringify(['summary']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const def: WorkflowDefinition = {
    $schema_version: 1,
    inputs: [],
    nodes: [{ id: 'A', kind: 'agent-single', agentId, agentName: 'a' }],
    edges: [],
  }
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(h.db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify(def),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(h.db, {
    id: taskId,
    name: 'fixture',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: h.worktreePath,
    worktreePath: h.worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status,
    inputs: '{}',
    startedAt: Date.now(),
  })
  return { taskId }
}

/** 伪造崩溃窗口：真 iso + 写入产物 + pin node_tree + 丢弃 iso —— 行上只剩 pin。 */
async function fabricateCrashWindowRow(h: Harness, taskId: string, runId: string): Promise<void> {
  const canonRepos: CanonRepo[] = [
    {
      repoPath: h.worktreePath,
      worktreePath: h.worktreePath,
      mountPath: '',
      baseBranch: 'main',
    },
  ]
  const handle = await createNodeIso({ appHome: h.appHome, taskId, nodeRunId: runId, canonRepos })
  writeFileSync(join(handle.repos[0]!.isoWorktreePath, 'produced.txt'), 'stale generation\n')
  const nodeTrees = await snapshotNodeIsoFinal(handle)
  await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))
  await nodeRunFixture(h.db, {
    id: runId,
    taskId,
    nodeId: 'A',
    status: 'done', // runner 写了 done…
    startedAt: Date.now() - 1000,
    mergeState: 'pending-merge', // …但 merge-back 没跑（daemon 崩溃）
    checkpoints: [
      { mountPath: '', isolationBase: handle.repos[0]!.baseSnapshot, nodeTree: nodeTrees[''] },
    ],
  })
  await nodeRunOutputFixture(h.db, { nodeRunId: runId, portName: 'summary', content: 'ok' })
}

function writeMockAgent(h: Harness, body: string): string {
  const mockPath = join(h.appHome, 'mock-opencode.ts')
  writeFileSync(
    mockPath,
    `// generated by rfc144-stale-replay-regression.test.ts
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function emit(text: string): void {
  process.stdout.write(
    JSON.stringify({ type: 'text', timestamp: Date.now(), part: { type: 'text', text } }) + '\\n',
  )
}
const __awArgv = process.argv.slice(2)
const prompt = __awArgv.includes('--') ? __awArgv.slice(__awArgv.indexOf('--') + 1).join(' ') : (__awArgv[1] ?? '')
const nonce = /\\bnonce="([^"]+)"/.exec(prompt)?.[1]
const outputOpen =
  nonce === undefined ? '<workflow-output>' : '<workflow-output nonce="' + nonce + '">'
const envelope =
  outputOpen + '\\n  <port name="summary">fresh ok</port>\\n</workflow-output>'
${body}
process.exit(0)
`,
  )
  return mockPath
}

async function waitForTerminalTask(
  db: DbClient,
  taskId: string,
): Promise<PersistenceTables['tasks']['$inferSelect']> {
  for (let i = 0; i < 400; i++) {
    const t = (await readTaskFixtures(db, { id: taskId }))[0]
    if (t !== undefined && t.status !== 'pending' && t.status !== 'running') return t
    await Bun.sleep(25)
  }
  throw new Error(`task ${taskId} did not reach a terminal status within budget`)
}

describe('RFC-144 场景 A — retryNode 取代崩溃窗口行后，旧 delta 不得重放进主树', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildGitHarness()
  })
  afterEach(() => h.cleanup())

  test('旧 pending-merge 行 → abandoned；produced.txt 不出现在 canonical；新一代正常跑完', async () => {
    const { taskId } = await seedAgentWorkflowTask(h, 'interrupted')
    const staleId = mkId(1)
    await fabricateCrashWindowRow(h, taskId, staleId)
    expect(existsSync(join(h.worktreePath, 'produced.txt'))).toBe(false)

    // 用户对该节点 retryNode（interrupted 任务允许）——mint 新占位行 + 踢 runTask。
    const mockPath = writeMockAgent(
      h,
      `writeFileSync(join(process.cwd(), 'fresh.txt'), 'fresh generation\\n')
emit(envelope)`,
    )
    await createRetryEngine(h.db, {
      appHome: h.appHome,
      resumeWith: {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        taskRecoveryOperations: taskRecoveryOperations(h.db),
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', mockPath],
      },
    }).retry({
      taskId,
      nodeRunId: staleId,
      cascade: true,
    })
    const final = await waitForTerminalTask(h.db, taskId)
    expect(`${final.status}:${final.errorSummary ?? ''}`).toBe('done:')

    // 核心断言（修复前红）：被取代行的过期 delta 没有被入口 replay 物化。
    expect(existsSync(join(h.worktreePath, 'produced.txt'))).toBe(false)
    const stale = (await readNodeRunFixtures(h.db, { id: staleId }))[0]!
    expect(stale.mergeState).toBe('abandoned') // 修复前：replay 把它推成 'merged'
    expect(stale.status).toBe('done') // abandon 只动 merge_state，不碰 status

    // 新一代正常隔离 + 合并：fresh.txt 落入 canonical。
    expect(readFileSync(join(h.worktreePath, 'fresh.txt'), 'utf-8')).toBe('fresh generation\n')
    const rows = await readNodeRunFixtures(h.db, { taskId })
    const freshDone = rows.filter(
      (r) => r.nodeId === 'A' && r.status === 'done' && r.id !== staleId,
    )
    expect(freshDone).toHaveLength(1)
    expect(freshDone[0]!.mergeState).toBe('merged')
  }, 30000)
})

describe('RFC-369 §4.5 / AC-7 情形 1 —— 同帧已被取代的较老 pending 行：不采纳、终结、新铸并跑通', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildGitHarness()
  })
  afterEach(() => h.cleanup())

  test('retryNode 之后调度器跳过较老 pending 行（canceled），新一代正常隔离 + 合并，任务 done', async () => {
    const { taskId } = await seedAgentWorkflowTask(h, 'interrupted')
    // 较老的一代停在 pending（崩在开跑之前），其后又有一代跑失败了。
    const stalePending = mkId(1)
    const failed = mkId(2)
    for (const [id, status] of [
      [stalePending, 'pending'],
      [failed, 'failed'],
    ] as const) {
      await nodeRunFixture(h.db, {
        id,
        taskId,
        nodeId: 'A',
        status,
        startedAt: Date.now() - 1000,
      })
    }
    const mockPath = writeMockAgent(
      h,
      `writeFileSync(join(process.cwd(), 'fresh.txt'), 'fresh generation\\n')
emit(envelope)`,
    )
    await createRetryEngine(h.db, {
      appHome: h.appHome,
      resumeWith: {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        taskRecoveryOperations: taskRecoveryOperations(h.db),
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', mockPath],
      },
    }).retry({ taskId, nodeRunId: failed, cascade: true })
    const final = await waitForTerminalTask(h.db, taskId)
    expect(`${final.status}:${final.errorSummary ?? ''}`).toBe('done:')

    const rows = await readNodeRunFixtures(h.db, { taskId })
    const byId = new Map(rows.map((row) => [row.id, row]))
    // 采纳它会在 mark-pending-merge 处被拦、节点失败；改为不采纳、就地终结。
    expect(byId.get(stalePending)?.status).toBe('canceled')
    const fresh = rows.filter((row) => row.status === 'done' && row.id > failed)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.mergeState).toBe('merged')
    expect(readFileSync(join(h.worktreePath, 'fresh.txt'), 'utf-8')).toBe('fresh generation\n')
  }, 30000)
})

describe('RFC-144 mint 收口 — mintNodeRun 铸出后代，前代行及其子行按推导被取代（RFC-369）', () => {
  let db: DbClient
  let taskId: string
  beforeEach(async () => {
    db = createInMemoryDb()
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'w',
      definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
    })
    taskId = ulid()
    await taskFixture(db, {
      name: 't',
      id: taskId,
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/nonexistent/rfc144/repo',
      worktreePath: '/nonexistent/rfc144/wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
    })
  })

  async function seedRow(opts: {
    id: string
    nodeId?: string
    mergeState?: string | null
    parentNodeRunId?: string | null
  }): Promise<void> {
    await nodeRunFixture(db, {
      id: opts.id,
      taskId,
      nodeId: opts.nodeId ?? 'W',
      iteration: 0,
      retryIndex: 0,
      status: 'done',
      mergeState: opts.mergeState ?? null,
      parentNodeRunId: opts.parentNodeRunId ?? null,
      startedAt: Date.now() - 10,
    })
  }

  test('场景 B/C：前代 top-level（conflict-human）+ 其 shard 子行（pending-merge）随 mint 被取代；他节点崩溃窗口行不动', async () => {
    await seedRow({ id: mkId(1), mergeState: 'conflict-human' }) // 前代 wrapper/agent 行
    await seedRow({ id: mkId(2), mergeState: 'pending-merge', parentNodeRunId: mkId(1) }) // 其 shard 子行
    await seedRow({ id: mkId(3), nodeId: 'other', mergeState: 'pending-merge' }) // 他节点合法崩溃窗口行

    await mintNodeRun(
      db,
      withTargetMintIdentity({
        role: 'node-attempt',
        syntheticKind: null,
        taskId,
        nodeId: 'W',
        status: 'pending',
        cause: 'retry-node',
      }),
    )

    const stateOf = async (id: string): Promise<string | null> => {
      return (await readNodeRunFixtures(db, { id }))[0]!.mergeState
    }
    // 铸造不写旧代（AC-1）；前代与其子行由推导判为已取代，他节点行不在内。
    expect(await stateOf(mkId(1))).toBe('conflict-human')
    expect(await derivedSupersededIds(db, taskId)).toEqual([mkId(1), mkId(2)])
    await expectFencedToAbandoned(db, mkId(2)) // (b) 支：随父被取代
    await expectFencedToAbandoned(db, mkId(1))
    expect(await stateOf(mkId(3))).toBe('pending-merge') // freshest 他节点行是合法 replay 对象
  })

  test('D19：abandon 是纯列写入——clarify 保留的 iso 目录不被删', async () => {
    const isoDir = mkdtempSync(join(tmpdir(), 'aw-rfc144-d19-'))
    try {
      await nodeRunFixture(db, {
        id: mkId(1),
        taskId,
        nodeId: 'W',
        iteration: 0,
        retryIndex: 0,
        status: 'done', // D19：<workflow-clarify> 回复行 done+isolating、iso 保留
        mergeState: 'isolating',
        isoWorktreePath: isoDir,
        parentNodeRunId: null,
        startedAt: Date.now() - 10,
      })
      await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId,
          nodeId: 'W',
          status: 'pending',
          cause: 'clarify-answer',
        }),
      )
      const row = (await readNodeRunFixtures(db, { id: mkId(1) }))[0]!
      expect(row.mergeState).toBe('isolating') // 铸造不写旧代（RFC-369）
      expect(await derivedSupersededIds(db, taskId)).toEqual([mkId(1)])
      await expectFencedToAbandoned(db, mkId(1))
      expect(existsSync(isoDir)).toBe(true) // 目录原封不动（答后续跑还要用）
    } finally {
      rmSync(isoDir, { recursive: true, force: true })
    }
  })
})

describe('RFC-144 wrapper 同行复活的 iso 基（实现门 P2 第二半）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildGitHarness()
  })
  afterEach(() => h.cleanup())

  type FakeState = Parameters<typeof createIsolationMechanicsPorts>[0]
  const rebuild = (
    state: FakeState,
    ...rest: Parameters<typeof createOrRebuildWrapperIso> extends [unknown, ...infer R] ? R : never
  ) => createOrRebuildWrapperIso(createIsolationMechanicsPorts(state), ...rest)

  function fakeSchedulerState(taskId: string): FakeState {
    return {
      db: h.db,
      taskId,
      task: { repoCount: 1 },
      repos: [
        {
          repoPath: h.worktreePath,
          worktreePath: h.worktreePath,
          mountPath: '',
          baseBranch: 'main',
        },
      ],
      opts: {
        appHome: h.appHome,
        isolationWorkspaces: selectIsolationWorkspaceFactory(
          createLocalIsolationWorkspaceFactory({ appHome: h.appHome }),
        ),
        persistence: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }),
      },
      log: createLogger('rfc144-test'),
      writeSem: new Semaphore(1),
    } as unknown as FakeState
  }

  async function seedWrapperTaskRow(): Promise<{ taskId: string; runId: string }> {
    const { taskId } = await seedAgentWorkflowTask(h, 'pending')
    const runId = mkId(1)
    await nodeRunFixture(h.db, {
      id: runId,
      taskId,
      nodeId: 'lw',
      iteration: 0,
      retryIndex: 0,
      status: 'running',
      startedAt: Date.now(),
    })
    return { taskId, runId }
  }

  test('fresh wrapper 创建等待 task write semaphore，避免与 sibling worktree 注册竞争', async () => {
    const { taskId, runId } = await seedWrapperTaskRow()
    const state = fakeSchedulerState(taskId)
    // 先占住任务写锁，再启动 wrapper 创建。正确接线会在
    // createIsoUnderLock 排队；修复前的裸 createNodeIso 会绕过锁并完成。
    const release = await state.writeSem.acquire()
    const creation = rebuild(state, runId, null)
    for (let i = 0; i < 100 && state.writeSem.queueLength === 0; i += 1) {
      await Bun.sleep(5)
    }
    const queuedWhileHeld = state.writeSem.queueLength
    release()
    const handle = await creation
    expect(queuedWhileHeld).toBe(1)
    expect(handle.passthrough).toBe(false)
  }, 30000)

  test('merged 再入：弃旧 iso、从当前 canonical 重建全新 base（旧 base 合并会复活被删文件）', async () => {
    const { taskId, runId } = await seedWrapperTaskRow()
    const state = fakeSchedulerState(taskId)
    // gen-1：创建 iso（NULL→isolating + 盖 base 列），随后走完整代到 merged。
    await rebuild(state, runId, null)
    const gen1 = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    expect(gen1.mergeState).toBe('isolating')
    const gen1Base = (gen1.checkpoints.find((checkpoint) => checkpoint.mountPath === '')
      ?.isolationBase ?? null)!
    const mergeStates = createTaskExecutionPersistence(h.db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
      collaborationReads: o2Ports(h.db).collaborationReads,
      activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(h.db).recoveryEvents,
    }).mergeStates
    await mergeStates.transition({ nodeRunId: runId, event: { kind: 'mark-pending-merge' } })
    await mergeStates.transition({ nodeRunId: runId, event: { kind: 'mark-merged' } })
    // 旧代 git progress（PR-5 复核：必须随 reenter 原子清空，防崩溃窗口漏检）。
    await patchNodeRunFixture(
      h.db,
      { id: runId },
      {
        wrapperProgressJson: JSON.stringify({
          kind: 'git',
          baseline: gen1Base,
          preDirty: {},
          phase: 'inner-running',
        }),
      },
    )
    // canonical 前进（gen-1 的 delta 已并入 canon 的等价物）。
    writeFileSync(join(h.worktreePath, 'gen1-output.txt'), 'merged into canon\n')
    await runGit(h.worktreePath, ['add', '.'])
    await runGit(h.worktreePath, ['commit', '-q', '-m', 'gen1 merged'])
    // 同行复活：merged 再入必须换新 base。
    const handle = await rebuild(state, runId, {
      checkpoints: [{ mountPath: '', isolationBase: gen1Base }],
    })
    const after = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    expect(after.mergeState).toBe('isolating') // reenter-isolation 生效
    expect(
      after.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.isolationBase ?? null,
    ).not.toBe(gen1Base) // base 列已重盖为新一代
    expect(after.wrapperProgressJson).toBeNull() // 旧代 baseline 随 reenter 原子清空
    expect(handle.passthrough).toBe(false)
    expect(handle.repos[0]!.baseSnapshot).toBe(
      (after.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.isolationBase ?? null)!,
    ) // handle 与列同源
    // 新 base 含 canon 现态（gen-1 输出在新 iso 里可见 = 三路合并不会再把它当 ours 新增）。
    expect(existsSync(join(handle.repos[0]!.isoWorktreePath, 'gen1-output.txt'))).toBe(true)
  }, 30000)

  test('崩溃窗口恢复：reenter 清列后崩溃（旧 iso 目录残留）→ 容忍清理 + 全新重建，不 wedge', async () => {
    const { taskId, runId } = await seedWrapperTaskRow()
    const state = fakeSchedulerState(taskId)
    // gen-1 建 iso（目录真实落盘）。
    const gen1Handle = await rebuild(state, runId, null)
    expect(existsSync(gen1Handle.repos[0]!.isoWorktreePath)).toBe(true)
    // 伪造「reenter CAS 已提交（列/progress 原子清空）、清理/重建前崩溃」的现场：
    // 行 isolating + 基列空 + 旧 iso 目录仍在派生路径上。
    await patchNodeRunFixture(
      h.db,
      { id: runId },
      {
        isoWorktreePath: null,
        checkpoints: [{ mountPath: '', isolationBase: undefined }],
        wrapperProgressJson: null,
      },
    )
    const crashed = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    expect(crashed.mergeState).toBe('isolating')
    // 下次 resume：`git worktree add` 对既存目录硬失败——helper 必须先按派生
    // 路径容忍清理再重建（修复前：iso-worktree-add-failed → 任务每次 resume 都 wedge）。
    const handle = await rebuild(state, runId, crashed)
    expect(handle.passthrough).toBe(false)
    expect(existsSync(handle.repos[0]!.isoWorktreePath)).toBe(true)
    const after = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    expect(after.mergeState).toBe('isolating') // begin-isolation 自环重盖章
    expect(
      after.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.isolationBase ?? null,
    ).not.toBeNull() // 基列已重新就位
    expect(handle.repos[0]!.baseSnapshot).toBe(
      (after.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.isolationBase ?? null)!,
    )
  }, 30000)

  test('源码顺序锁：merged 再入的 reenter CAS（夺权）先于任何销毁性清理', () => {
    const src = readFileSync(
      join(BACKEND_SRC, 'modules', 'task-execution', 'engine', 'kernel', 'wrapperIsolation.ts'),
      'utf-8',
    )
    const fnStart = src.indexOf('export async function createOrRebuildWrapperIso(')
    const fnEnd = src.indexOf('export async function mergeBackWrapperIso(', fnStart)
    const body = src.slice(fnStart, fnEnd)
    const casAt = body.indexOf("event: { kind: 'reenter-isolation' }")
    const discardAt = body.indexOf('discardNodeIso(')
    expect(casAt).toBeGreaterThan(-1)
    expect(discardAt).toBeGreaterThan(-1)
    // 并发败者必须在 CAS 处输掉并抛出、在任何 discard 之前——防止删掉赢家的新 iso。
    expect(casAt).toBeLessThan(discardAt)
  })

  test('conflict-human 再入：delta 未进 canon，保持旧 base rebuild（列不动）', async () => {
    const { taskId, runId } = await seedWrapperTaskRow()
    const state = fakeSchedulerState(taskId)
    await rebuild(state, runId, null)
    const gen1 = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    const gen1Base = (gen1.checkpoints.find((checkpoint) => checkpoint.mountPath === '')
      ?.isolationBase ?? null)!
    const mergeStates = createTaskExecutionPersistence(h.db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
      collaborationReads: o2Ports(h.db).collaborationReads,
      activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(h.db).recoveryEvents,
    }).mergeStates
    await mergeStates.transition({ nodeRunId: runId, event: { kind: 'mark-pending-merge' } })
    await mergeStates.transition({ nodeRunId: runId, event: { kind: 'park-conflict-human' } })
    const handle = await rebuild(state, runId, {
      checkpoints: [{ mountPath: '', isolationBase: gen1Base }],
    })
    const after = (await readNodeRunFixtures(h.db, { id: runId }))[0]!
    expect(after.mergeState).toBe('isolating') // reenter-isolation 生效
    expect(
      after.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.isolationBase ?? null,
    ).toBe(gen1Base) // 旧 base 保持（rebuild 不写列）
    expect(handle.repos[0]!.baseSnapshot).toBe(gen1Base)
  }, 30000)
})

describe('RFC-144 git wrapper merged 再入的 baseline（PR-4 复核 P2）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildGitHarness()
  })
  afterEach(() => h.cleanup())

  test('再入代的 git_diff 不得把旧代已合并文件再报一遍（baseline 必须随新 iso 重捕）', async () => {
    // 旧代 baseline = gen1.txt 落 canon 之前的 HEAD。
    const oldBaseline = (await runGit(h.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
    // 旧代 delta 已合并进 canonical 的等价物。
    writeFileSync(join(h.worktreePath, 'gen1.txt'), 'merged by prior generation\n')
    await runGit(h.worktreePath, ['add', '.'])
    await runGit(h.worktreePath, ['commit', '-q', '-m', 'gen1 merged'])

    // 工作流：git wrapper 包一个 agent；伪造「崩溃于 merge-back 内、入口 replay 已
    // 推成 merged、行被收割成 interrupted」后的复活现场。
    const agentId = ulid()
    await agentFixture(h.db, {
      id: agentId,
      name: 'a',
      description: '',
      outputs: JSON.stringify(['summary']),
      permission: '{}',
      skills: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const def: WorkflowDefinition = {
      $schema_version: 3,
      inputs: [],
      nodes: [
        { id: 'gw', kind: 'wrapper-git', nodeIds: ['A'] },
        { id: 'A', kind: 'agent-single', agentId, agentName: 'a' },
      ],
      edges: [],
    } as unknown as WorkflowDefinition
    const workflowId = ulid()
    const taskId = ulid()
    await workflowFixture(h.db, {
      id: workflowId,
      name: 'wf',
      definition: JSON.stringify(def),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await taskFixture(h.db, {
      id: taskId,
      name: 'fixture',
      workflowId,
      workflowSnapshot: JSON.stringify(def),
      repoPath: h.worktreePath,
      worktreePath: h.worktreePath,
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'pending',
      inputs: '{}',
      startedAt: Date.now(),
    })
    await nodeRunFixture(h.db, {
      id: mkId(1),
      taskId,
      nodeId: 'gw',
      iteration: 0,
      retryIndex: 0,
      status: 'interrupted', // 收割后的可复活行（findResumableWrapperRun 同行续跑）
      mergeState: 'merged', // 入口 replay 已把旧代 pending-merge 推成 merged
      // 旧代 iso 基（merged 再入必须弃用）
      wrapperProgressJson: JSON.stringify({
        kind: 'git',
        baseline: oldBaseline, // 旧代 baseline —— 泄漏进新代即报旧文件
        preDirty: {},
        phase: 'inner-running',
      }),
      startedAt: Date.now() - 1000,
      checkpoints: [{ mountPath: '', isolationBase: oldBaseline }],
    })
    // PR-5 复核 P2：真实崩溃现场里旧代的 git_diff 输出行已落库（输出先写、
    // merge-back 后崩）——新代重写必须走 upsert，裸 insert 撞 (runId, port) 主键。
    await nodeRunOutputFixture(h.db, {
      nodeRunId: mkId(1),
      portName: 'git_diff',
      content: 'gen1.txt',
    })
    // inner agent 什么都不写——新代 git_diff 应为空。
    const mockPath = writeMockAgent(h, `emit(envelope)`)
    await runTask({
      taskId,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: ['bun', 'run', mockPath],
    })

    const t = (await readTaskFixtures(h.db, { id: taskId }))[0]!
    expect(t.status).toBe('done')
    const gwRow = (await readNodeRunFixtures(h.db, { id: mkId(1) }))[0]!
    expect(gwRow.mergeState).toBe('merged') // 新代走完整链回到 merged
    const outs = await readNodeRunOutputFixtures(h.db, { nodeRunId: mkId(1) })
    const gitDiff = outs.find((o) => o.portName === 'git_diff')
    expect(gitDiff).toBeDefined()
    // 核心断言（修复前红）：旧代已合并的 gen1.txt 不得出现在新代 git_diff 里——
    // 旧输出行被 upsert 覆写为本代内容（inner 零写入 → 空）。
    expect(gitDiff!.content).not.toContain('gen1.txt')
    expect(gitDiff!.content).toBe('')
  }, 30000)
})

describe('RFC-144 merge-failed 行为补齐（RFC-130 缺口 + isolating→merge-failed 新边）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildGitHarness()
  })
  afterEach(() => h.cleanup())

  test('agent 成功但 iso .git 被毁 → snapshot-pin 抛错 → 行 merge-failed、任务 fail-loud、canonical 零污染', async () => {
    const { taskId } = await seedAgentWorkflowTask(h, 'pending')
    // agent 在自己的 iso 里写产物、随后自毁 .git（模拟 iso 损坏），envelope 正常。
    const mockPath = writeMockAgent(
      h,
      `writeFileSync(join(process.cwd(), 'poison.txt'), 'never reaches canon\\n')
rmSync(join(process.cwd(), '.git'), { recursive: true, force: true })
emit(envelope)`,
    )
    await runTask({
      taskId,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: ['bun', 'run', mockPath],
    })

    const t = (await readTaskFixtures(h.db, { id: taskId }))[0]!
    expect(t.status).toBe('failed')
    const rows = await readNodeRunFixtures(h.db, { taskId })
    const runA = rows.find((r) => r.nodeId === 'A')!
    // snapshot-pin 阶段抛错：行还在 isolating —— isolating→merge-failed 边保住 fail-loud。
    expect(runA.mergeState).toBe('merge-failed')
    expect(existsSync(join(h.worktreePath, 'poison.txt'))).toBe(false)
  }, 30000)
})

describe('RFC-144 deriveFrontier — abandoned 分桶（穷举 switch 的新格）', () => {
  test('done+abandoned：不完成、不冒 awaitingHuman、不冒 failed——落 blocked（stale-done 桶）', async () => {
    const def: WorkflowDefinition = {
      $schema_version: 1,
      inputs: [],
      nodes: [
        { id: 'A', kind: 'agent-single', agentName: 'a' },
        { id: 'B', kind: 'agent-single', agentName: 'b' },
      ],
      edges: [
        {
          id: 'eAB',
          source: { nodeId: 'A', portName: 'summary' },
          target: { nodeId: 'B', portName: 'in' },
        },
      ],
    }
    const scopeNodes = def.nodes
    const scopeIds = new Set(['A', 'B'])
    const upstreamsOf = new Map([['B', ['A']]])
    const mkRow = (mergeState: string | null) =>
      ({
        seq: null,
        containerRunId: null,
        supersededByReview: null,
        wrapperProgressJson: null,

        id: 'r-A',
        taskId: 't',
        nodeId: 'A',
        status: 'done',
        cause: 'initial',
        retryIndex: 0,
        iteration: 0,
        shardKey: null,
        parentNodeRunId: null,
        reviewIteration: 0,
        consumedUpstreamRunsJson: null,
        mergeState,
      }) as unknown as Parameters<typeof deriveFrontier>[0][number]
    const empty = new Set<string>()
    const front = async (mergeState: string | null) =>
      await deriveFrontier(
        [mkRow(mergeState)],
        def,
        scopeNodes,
        scopeIds,
        { containerRunId: null, iteration: 0 },
        upstreamsOf,
        empty,
        empty,
        empty,
      )

    const f = await front('abandoned')
    expect(f.ready).not.toContain('B') // 被取代行不是 completion
    expect(f.awaitingHuman).not.toContain('A') // 不像 conflict-human 那样冒人工
    expect(f.failed).not.toContain('A') // 不像 merge-failed 那样冒失败
    expect(f.blocked.map((b) => b.nodeId)).toContain('A') // 与其他 stale-done 同桶
    // 对照组：settled 集两值照旧放行。
    expect((await front('merged')).ready).toContain('B')
    expect((await front(null)).ready).toContain('B')
  })
})

describe('RFC-144 源码锁 — mint 收口点的原子接线形态', () => {
  // RFC-369 AC-1：铸造事务里**没有**同帧旧代的范围读与 abandon 写——那次范围读在 PostgreSQL
  // SERIALIZABLE 下让同一任务的并发铸造互相中止（RFC-369 design §1）。「作废」改由读侧推导，
  // 行为锁见上面的 mint 收口两格与 rfc144-merge-state-cas。唯一允许的 node_runs 读是按主键点读容器行。
  test('node-run mint participant：铸造 program 只 insert，不读同帧旧代、不写 merge_state（RFC-369 AC-1）', () => {
    const src = readFileSync(
      join(BACKEND_SRC, 'modules', 'task-execution', 'infrastructure', 'nodeRunMintParticipant.ts'),
      'utf-8',
    )
    const participantAt = src.indexOf('function* nodeRunMintProgram(')
    const factoryAt = src.indexOf('export function createNodeRunMintParticipantInTx(')
    expect(participantAt).toBeGreaterThan(-1)
    expect(factoryAt).toBeGreaterThan(participantAt)
    const program = src
      .slice(participantAt, factoryAt)
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    expect(program).not.toContain('.update(nodeRuns)')
    expect(program).not.toContain('mergeState')
    expect(program).not.toContain("'abandoned'")
    expect(program).not.toMatch(/\blt\(nodeRuns\.id/)
    expect(program.match(/\.from\((?:tables\.)?nodeRuns\)/g) ?? []).toHaveLength(1)
    expect(program).toContain('.where(eq(tables.nodeRuns.id, record.containerRunId!))')
    expect(program.match(/insertOne\(tx, tables\.nodeRuns,/g) ?? []).toHaveLength(1)
    expect(program.match(/\.insert\(tables\.nodeRunSeqAllocations\)/g) ?? []).toHaveLength(1)
    // RFC-374: the allocation is the immediately preceding database statement.
    const allocationAt = program.indexOf('.insert(tables.nodeRunSeqAllocations)')
    const runAt = program.indexOf('insertOne(tx, tables.nodeRuns,')
    expect(allocationAt).toBeLessThan(runAt)
    expect(
      program.slice(allocationAt, runAt).match(/\.(?:insert|update|delete|select)\(/g),
    ).toEqual(['.insert('])
    // 事务内工厂驱动的必须是上面这同一个 program，而不是自己再抄一份写序列。
    expect(src.slice(factoryAt)).toContain('nodeRunMintProgram(tx, input)')
    expect(src.slice(factoryAt)).not.toMatch(
      /(?:\.insert\(nodeRuns\)|insertOne\([^,]+,\s*nodeRuns,)/,
    )
  })

  test('问题派发：同一笔事务内经中立铸造参与者铸行（RFC-120 原子 claim+mint 通道）', () => {
    // RFC-689：派发进 application——事务的回调在用例里（`store.transaction(async (session) => {`），铸造参与者由会话
    // 成员 `nodeRunMint()` 在事务句柄上建（每笔提交一次，HEAD 原样），运行器内联转交 `databaseSessionFor(db).transaction`。
    const useCase = readFileSync(
      join(
        BACKEND_SRC,
        'modules',
        'collaboration',
        'application',
        'questions',
        'questionDispatch.ts',
      ),
      'utf-8',
    )
    const store = readFileSync(
      join(
        BACKEND_SRC,
        'modules',
        'collaboration',
        'infrastructure',
        'questions',
        'questionDispatchStore.ts',
      ),
      'utf-8',
    )
    // RFC-359：派发事务跑在 DatabaseSession 上（两引擎一份），铸造参与者是中立的 createNodeRunMintParticipantInTx。
    const txAt = useCase.indexOf('await dependencies.store.transaction(async (session) => {')
    const participantAt = useCase.indexOf('const nodeRunMint = session.nodeRunMint()', txAt)
    const mintAt = useCase.indexOf('nodeRunMint.mint({', participantAt)
    expect(txAt).toBeGreaterThan(-1)
    expect(participantAt).toBeGreaterThan(txAt)
    expect(mintAt).toBeGreaterThan(participantAt)
    expect(store).toContain('databaseSessionFor(db).transaction(async (tx) =>')
    expect(store.slice(store.indexOf('nodeRunMint() {'))).toMatch(
      /^nodeRunMint\(\) \{\s*return taskExecutionParticipants\.createHumanGateNodeRunMintParticipantInTx\(tx\)\s*\}/,
    )
  })
})
