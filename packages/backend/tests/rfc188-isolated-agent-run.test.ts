import {
  FANOUT_AGGREGATOR_SOURCE,
  FANOUT_SHARD_SOURCE,
  AGENT_NODE_SOURCE,
  LEAF_NODE_SOURCES,
} from './helpers/executionMechanismSources'
import { Paths } from '@/platform/configuration/installationPaths'
import { createTestIsolationBinding } from './helpers/executionKernel'
// RFC-585: these handles come straight from createNodeIso (no Source Control scope); the helper binds the native discard.
import { nativeIsolationCleanup } from './helpers/nativeIsolationCleanup'
import { engineIsoHandle, repoRef, wsRef } from './helpers/workspaceRefs'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-374 AC-7 also exercises this real continuation after legacy sequence catch-up.
import {
  nodeRunFixture,
  patchNodeRunFixture,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { catchUpLegacySequenceTask } from './helpers/rfc374Fixtures'
// RFC-188 — isolatedAgentRun 原语单测 + 装配单源锁。
//
// 背景：「一次隔离 agent 执行」的装配序列曾在 scheduler.ts 手抄五处
// （runOneNode §段③ / fanout shard / aggregator / workgroup runHostNode /
// replayPendingMerges），RFC-184/186/187 历次 bug 均系该层漂移。本文件锁：
//   A. mergeBackAndSettle 行为：live 干净合并（快照+persist+merged 转移）/
//      冲突走注入 resolver（解=merged；不解=park conflict-human）/ replay
//      传持久树跳过快照 / git 错误裸抛（merge-failed 停留在站点）。
//   B. createIsoUnderLock：writeSem 窗口内建 iso（互斥断言）。
//   C. markMergeFailed：try-variant 不吞原始错误、CAS 失败仅告警。
//   D. 装配单源（表级 allowlist）：scheduler.ts 里裸 createNodeIso/
//      mergeBackNodeIso/snapshotNodeIsoFinal 只允许 wrapper 路径的 1 处；
//      五个 agent 站点必须走 createIsoUnderLock/mergeBackAndSettle。
//
// 端到端 golden 由既有套件承担：rfc130-crash-replay（replay 站点）、
// rfc185-leader-fanout / rfc187-fanout-salvage-e2e（hook+并发 merge）、
// scheduler.test 等（主线）。

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createIsoUnderLock,
  persistIsoBase,
} from '@/modules/task-execution/engine/kernel/isolation'
import { markMergeFailed, mergeBackAndSettle } from '@/modules/task-execution/engine/kernel/merge'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import type {
  CanonRepo,
  IsoHandle,
} from '@/modules/task-execution/application/ports/isolationHandle'
import { snapshotFullState } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import type { IsolatedAgentRunBinding } from '@/modules/task-execution/application/ports/executionKernel'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

async function initRepo(seed: Record<string, string>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc188-'))
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@e.com'])
  await runGit(dir, ['config', 'user.name', 'T'])
  for (const [p, c] of Object.entries(seed)) writeFileSync(join(dir, p), c)
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

/** Serial write-sem stub that also records depth so tests can assert the
 *  iso/merge work actually ran INSIDE the lock window. */
function stubWriteSem(): { run<T>(fn: () => Promise<T>): Promise<T>; maxDepth: () => number } {
  let depth = 0
  let max = 0
  let chain: Promise<unknown> = Promise.resolve()
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(async () => {
        depth++
        max = Math.max(max, depth)
        try {
          return await fn()
        } finally {
          depth--
        }
      })
      chain = next.catch(() => undefined)
      return next as Promise<T>
    },
    maxDepth: () => max,
  }
}

async function seedTaskRow(db: PersistenceDb, worktreePath: string): Promise<string> {
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    id: taskId,
    name: 'fixture',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: worktreePath,
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

function canonRepos(worktreePath: string): CanonRepo[] {
  return [
    {
      repoPath: repoRef(worktreePath),
      worktreePath: wsRef(worktreePath),
      mountPath: '',
      baseBranch: 'main',
    },
  ]
}

function isolatedRunBinding(
  db: PersistenceDb,
  appHome: string = Paths.root,
): IsolatedAgentRunBinding {
  return Object.freeze(
    createTestIsolationBinding({
      appHome,
      persistence: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }),
    }),
  )
}

async function mintedRow(db: PersistenceDb, taskId: string): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: 'A',
    status: 'running',
    startedAt: Date.now(),
  })
  return id
}

describeEachProvider(
  'RFC-188 A/B — createIsoUnderLock + mergeBackAndSettle（live 干净合并）',
  (harness) => {
    test('iso 在锁窗口内创建；产物经 settle 落 canonical、merge_state=merged', async () => {
      const repo = await initRepo({ 'seed.txt': 's\n' })
      const db = harness.db
      const taskId = await seedTaskRow(db, repo)
      const runId = await mintedRow(db, taskId)
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc188-home-'))
      const writeSem = stubWriteSem()
      const binding = isolatedRunBinding(db, appHome)

      const iso: IsoHandle = await createIsoUnderLock({
        writeSem,
        taskId,
        binding,
        isoKeyRunId: runId,
        canonRepos: canonRepos(repo),
      })
      expect(writeSem.maxDepth()).toBeGreaterThanOrEqual(1)
      await persistIsoBase(binding, runId, iso)
      writeFileSync(join(iso.repos[0]!.isoWorktreePath, 'out.txt'), 'from-agent\n')

      const settle = await mergeBackAndSettle({
        binding,
        writeSem,
        handle: iso,
        nodeRunId: runId,
        via: 'live',
        conflictResolver: () => {
          throw new Error('clean merge must not consult the resolver')
        },
      })
      expect(settle.kind).toBe('merged')
      expect(readFileSync(join(repo, 'out.txt'), 'utf8')).toBe('from-agent\n')
      const row = (await readNodeRunFixtures(db, { id: runId }))[0]
      expect(row?.mergeState).toBe('merged')
      // node tree 已持久化（isolating→pending-merge→merged 全链 CAS 走通）。
      expect(
        row?.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.nodeTree ?? null,
      ).toBeTruthy()
      await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(iso))
      rmSync(repo, { recursive: true, force: true })
      rmSync(appHome, { recursive: true, force: true })
    })

    test('冲突：resolver 判不解 → park conflict-human + detail 透传；判解 → merged', async () => {
      const repo = await initRepo({ 'f.txt': 'base\n' })
      const db = harness.db
      const taskId = await seedTaskRow(db, repo)
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc188-home2-'))
      const writeSem = stubWriteSem()
      const binding = isolatedRunBinding(db, appHome)

      for (const resolved of [false, true]) {
        const runId = await mintedRow(db, taskId)
        const iso = await createIsoUnderLock({
          writeSem,
          taskId,
          binding,
          isoKeyRunId: runId,
          canonRepos: canonRepos(repo),
        })
        await persistIsoBase(binding, runId, iso)
        // iso 与 canonical 同文件分叉 → 真冲突。
        writeFileSync(join(iso.repos[0]!.isoWorktreePath, 'f.txt'), `iso-${resolved}\n`)
        writeFileSync(join(repo, 'f.txt'), `canon-${resolved}\n`)

        let sawConflicts = 0
        const settle = await mergeBackAndSettle({
          binding,
          writeSem,
          handle: iso,
          nodeRunId: runId,
          via: 'live',
          conflictResolver: async (conflicts) => {
            sawConflicts = conflicts.length
            return { allResolved: resolved, detail: resolved ? '' : 'f.txt unresolved' }
          },
        })
        expect(sawConflicts).toBe(1)
        const row = (await readNodeRunFixtures(db, { id: runId }))[0]
        if (resolved) {
          expect(settle.kind).toBe('merged')
          expect(row?.mergeState).toBe('merged')
        } else {
          expect(settle.kind).toBe('conflict-human')
          expect(settle.detail).toContain('f.txt')
          expect(row?.mergeState).toBe('conflict-human')
        }
        await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(iso))
        // 复原 canonical，供下一轮。
        await runGit(repo, ['checkout', '--', '.'])
      }
      rmSync(repo, { recursive: true, force: true })
      rmSync(appHome, { recursive: true, force: true })
    })

    test('replay：传持久 nodeTrees 跳过快照（iso 工作树可以已消失），merged via=replay', async () => {
      const repo = await initRepo({ 'seed.txt': 's\n' })
      const db = harness.db
      const taskId = await seedTaskRow(db, repo)
      const runId = await mintedRow(db, taskId)
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc188-home3-'))
      const writeSem = stubWriteSem()
      const binding = isolatedRunBinding(db, appHome)

      const iso = await createIsoUnderLock({
        writeSem,
        taskId,
        binding,
        isoKeyRunId: runId,
        canonRepos: canonRepos(repo),
      })
      await persistIsoBase(binding, runId, iso)
      writeFileSync(join(iso.repos[0]!.isoWorktreePath, 'crash.txt'), 'survived\n')
      // 模拟 runner 成功后崩溃：pin 树、置 pending-merge、丢 iso 工作树。
      const nodeTree = await snapshotFullState(iso.repos[0]!.isoWorktreePath)
      await patchNodeRunFixture(
        db,
        { id: runId },
        { mergeState: 'pending-merge', checkpoints: [{ mountPath: '', nodeTree }] },
      )
      await catchUpLegacySequenceTask(db, taskId)
      await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(iso))

      const settle = await mergeBackAndSettle({
        binding,
        writeSem,
        handle: iso, // rebuildIsoHandle 等价物：repos 元数据仍在
        nodeRunId: runId,
        nodeTrees: { '': nodeTree },
        via: 'replay',
        conflictResolver: () => {
          throw new Error('clean replay must not consult the resolver')
        },
      })
      expect(settle.kind).toBe('merged')
      expect(readFileSync(join(repo, 'crash.txt'), 'utf8')).toBe('survived\n')
      rmSync(repo, { recursive: true, force: true })
      rmSync(appHome, { recursive: true, force: true })
    })
  },
)

describeEachProvider('RFC-188 C — markMergeFailed try-variant', (harness) => {
  test('pending-merge → merge-failed 落地；非法起点仅告警不抛（原始错误不被掩盖）', async () => {
    const repo = await initRepo({ 'seed.txt': 's\n' })
    const db = harness.db
    const taskId = await seedTaskRow(db, repo)
    const runId = await mintedRow(db, taskId)
    const binding = isolatedRunBinding(db)
    await patchNodeRunFixture(db, { id: runId }, { mergeState: 'pending-merge' })
    await markMergeFailed(binding, runId, 'boom')
    const row = (await readNodeRunFixtures(db, { id: runId }))[0]
    expect(row?.mergeState).toBe('merge-failed')
    // 二次调用（已 merge-failed，非法转移）不得抛——RFC-144 §5。
    await markMergeFailed(binding, runId, 'boom-again')
    rmSync(repo, { recursive: true, force: true })
  })
})

describe('RFC-188 D — 装配单源锁（表级 allowlist）', () => {
  const src =
    readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'composition',
        'wrapperMechanics.ts',
      ),
      'utf8',
    ) +
    // RFC-413: the wrapper iso create / merge-back and the pre-drive merge recovery moved into engine/kernel/
    // (wrapperIsolation.ts, mergeRecovery.ts); the wrapper workspace port into engine/wrapper/wrapperWorkspace.ts.
    ['wrapperIsolation.ts', 'mergeRecovery.ts']
      .map((file) =>
        readFileSync(
          resolve(
            import.meta.dir,
            '..',
            'src',
            'modules',
            'task-execution',
            'engine',
            'kernel',
            file,
          ),
          'utf8',
        ),
      )
      .join('\n') +
    readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'engine',
        'wrapper',
        'wrapperWorkspace.ts',
      ),
      'utf8',
    ) +
    // RFC-406: nodeMechanics.ts is gone; the workgroup host body is counted via LEAF_NODE_SOURCES.
    // RFC-402: the script node calls the shared primitives through its workspace port; the
    // composition binding below is where each port method reaches the kernel primitive.
    readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'composition',
        'scriptNodeExecution.ts',
      ),
      'utf8',
    )
  const scriptBody = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'engine',
      'node',
      'script',
      'runScriptNode.ts',
    ),
    'utf8',
  )
  const count = (needle: string): number =>
    [src, ...LEAF_NODE_SOURCES].join('\n').split(needle).length - 1

  test('task execution mechanics 零裸 iso 创建；裸 merge 原语只剩 wrapper 路径各 1 处', () => {
    // wrapper 新建也必须经过 createIsoUnderLock，否则与顶层 sibling 并发
    // `git worktree add` 会竞争同一 `.git/worktrees` 注册表。wrapper merge
    // 生命周期仍在 RFC-188 agent-site 范围外；任何第 2 处裸 merge = 手抄装配。
    expect(count('createNodeIso(')).toBe(0)
    expect(count('mergeIsolatedWorkspace(')).toBe(1)
    expect(count('snapshotIsolatedWorkspace(')).toBe(1)
  })

  test('装配站点走共享锁：createIsoUnderLock×7 + mergeBackAndSettle×8 + markMergeFailed×7', () => {
    // 9 = workgroup hook / 主线首建 / 主线 fresh-session 重建 / shard /
    // aggregator / wrapper-private canonical / RFC-243 call 节点派生（D 步，
    // 子任务 canonical 的诞生点——与 agent 站点同一把 writeSem 短窗纪律）
    // + RFC-253 脚本节点的首建与 fresh-retry 重建两处（脚本改文件与 agent
    // 改文件在隔离/合回上没有任何理由不同档，故复用同一批原语）。
    // RFC-287 T5c：脚本线迁入骨架后，它的「首建 + fresh-retry 重建」两处收进了
    // 一个 `createScriptIso` 闭包（骨架的 iso.create 与 retryPolicy 的换树各调它
    // 一次），故计数 9→8。锁的不变量没变：每一处物化仍走同一把写锁短窗原语。
    // RFC-287 T7：agent 线同理再收一处 —— 迁移前「主线首建」与「fresh-session 重建」
    // 是两处各自手写的 `createIsoUnderLock(...)`，迁入骨架后只剩 `iso.create` 一个
    // 闭包（初次物化与 retryPolicy 换树都调它），故 8→7。**这不是覆盖变少**：物化
    // 站点本身合并了，两条调用路径仍都经过它（D17 的换树/留树判据在 keepIf 上）。
    expect(count('createIsoUnderLock(')).toBe(7)
    // 8 = hook / 主线 §段③ / shard / aggregator / replayPendingMerge /
    // RFC-243 call 节点 M 步（live 与 adoption-rebuild 共用同一调用点）
    // + RFC-253 脚本节点成功后的合回
    // + RFC-370 completeInterruptedRun（已 done、merge-back 停在快照前的行：从保留的 iso
    // 快照并合回，2026-10-17 托管交接实测）。
    expect(count('mergeBackAndSettle(')).toBe(8)
    // 7 = 主线（T7 后是 spec 的 markMergeFailed 钩子体内那一次调用）/ shard /
    // aggregator + RFC-243 call 的 adoption base 缺失与
    // merge 异常两处（hook 有意不打——留 pending-merge 走重放；wrapper 不在此列）
    // + **RFC-287 T5a 新增的脚本线**：漂移 A 修复前脚本线的 merge 是裸调用、没有
    // catch，所以压根没有这处标记；收敛到与其余四线同处置后才有（C1 的直接产物）
    // + RFC-370 completeInterruptedRun：保留的 iso 补不了快照 / 合不回时与 live 合回抛错同处置。
    expect(count('markMergeFailed(')).toBe(7)
    // RFC-402: the script body reaches each of its three bound primitives exactly once
    // (one `createScriptIso` closure, one merge-back, one merge-failure marker).
    for (const method of ['createIsoUnderLock(', 'mergeBackAndSettle(', 'markMergeFailed(']) {
      expect(scriptBody.split(`ports.workspace.${method}`).length - 1).toBe(1)
      // RFC-405: the agent body likewise reaches each primitive once through its workspace port.
      expect(AGENT_NODE_SOURCE.split(`workspace.${method}`).length - 1).toBe(1)
      // RFC-407: so do the fan-out shard / aggregator lines (counted above via LEAF_NODE_SOURCES).
      expect(FANOUT_SHARD_SOURCE.split(`workspace.${method}`).length - 1).toBe(1)
      expect(FANOUT_AGGREGATOR_SOURCE.split(`workspace.${method}`).length - 1).toBe(1)
    }
  })
})
