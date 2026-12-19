// RFC-725 (RFC-294 W5 step two, upper half): the stale-preparation reclaim before a retried deferred preparation, moved
// from task-execution (`infrastructure/deferredRepositoryPreparation.ts`, RFC-287 four/five-round gates) with the
// `{appHome}/worktrees/{slug}/{taskId}` layout it scans. The body is unchanged except that the three steps task-execution
// reached through its preparation binding (group members, the registry-locked prune, the stale ref locks) and the mirror
// lookup are now this module's own calls; the caller's logger is used, so every log line is the same.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '@/platform/logging/logger'
import { runGit } from '@/platform/execution/local/gitProcess'
import { decodeRequestedSource } from '@/platform/persistence/taskRepositorySurface'
import type { TaskRepositorySourceColumns } from '@/platform/persistence/taskRepositorySurface'
import { removeDirectoryWithRetry } from '@/platform/workspace/local/fsReclaim'
import { resolveRepoGroupLayout } from '../../application/repositoryGroups'
import { createRepositoryPreparationLookup } from '../repositoryPreparationLookup'
import { composeRepositoryWorkspaceStore } from '../repositoryWorkspaceStore'
import { reclaimStaleRefLocks, withWorktreeRegistryLock } from './gitRepository'
import type { RepositoryPreparationInput } from './repositoryPreparation'

/** What the reclaim reads of the task: its id and its requested repository source. */
export type StalePreparationTask = TaskRepositorySourceColumns & { readonly id: string }

/**
 * RFC-287 四轮门(用户拍板)—— 重跑准备**之前**,把上一次准备留下的残骸定向清掉。
 *
 * 为什么需要:`materializeSpace` 建完工作树、回填事务提交**之前**进程被 SIGKILL /
 * OOM / 掉电时,磁盘上已经有 `{appHome}/worktrees/{slug}/{taskId}` 与镜像里注册的
 * `agent-workflow/{taskId}` 分支,而 DB 里 `worktree_path` 仍是 `''`。三处 GC 全都
 * 「恰好」跳过它(任务级 GC 判空路径、孤儿回收器按 taskId 判锚定见任务行还在、
 * taskDelete 读空路径),于是 AC-11 的重试每次都逐字撞
 * `fatal: a branch named 'agent-workflow/{taskId}' already exists` ——**永久修不好**,
 * 因为路径与分支名都由**不变的 taskId** 派生(四轮门实测)。
 *
 * 只在**重试**这条路径上做,不动全仓共用的 `createWorktree` 语义(用户在两个候选里
 * 选了这条)。全部失败都只记 warn:清理是尽力而为,真正的判据是紧随其后的建树本身。
 */
export async function reclaimStalePrepArtifacts(
  input: Pick<RepositoryPreparationInput, 'db' | 'taskPorts' | 'appHome'>,
  task: StalePreparationTask,
  log: Logger,
): Promise<void> {
  const appHome = input.appHome
  const lookup = createRepositoryPreparationLookup(input.db)
  const requestedSource = decodeRequestedSource(task)
  // ① 候选镜像:单仓来自 tasks.cached_repo_id;组来自成员的 cachedRepoId。
  const mirrorIds = new Set<string>()
  if (typeof requestedSource.cachedRepoId === 'string' && requestedSource.cachedRepoId.length > 0) {
    mirrorIds.add(requestedSource.cachedRepoId)
  }
  if (typeof requestedSource.repoGroupId === 'string' && requestedSource.repoGroupId.length > 0) {
    try {
      // RFC-478：组成员与绑定的 `groupName` 同源：同一个 `resolveRepoGroupLayout`、同一个仓库工作区存储（RFC-725：在本模块内解析）。
      const layout = await resolveRepoGroupLayout(
        composeRepositoryWorkspaceStore(input.db, input.taskPorts),
        requestedSource.repoGroupId,
      )
      for (const cachedRepoId of layout.repos.map((repository) => repository.cachedRepoId)) {
        if (cachedRepoId.length > 0) mirrorIds.add(cachedRepoId)
      }
    } catch {
      // 组定义已变/已删——建树那步会给出更准确的错误，这里不抢报。
    }
  }

  // ② 先删目录（git 还认着注册项，prune 才能收掉）。
  //
  // ⚠️ 整段包在 try 里（五轮门 Codex F5）：`readdirSync` 原来裸在任何 try 之外，而
  // 本函数跑在 **CAS 回 pending + attach 租约之后、后台补偿闭包建立之前**。把
  // `{appHome}/worktrees` 换成普通文件（或让 daemon 对它无读权限）就能让它抛
  // ENOTDIR/EACCES ⇒ 异常从 `retryRepoPreparation` 穿出、无人 release 租约 ⇒ 任务
  // 卡在 pending 且 `isTaskActive` 恒真，此后 retry 同时被 active 与 pending 两道门
  // 拒掉，只能修磁盘 + 重启 daemon。「全部失败只记 warn」这句承诺当时并不成立。
  try {
    const worktreesRoot = join(appHome, 'worktrees')
    if (existsSync(worktreesRoot)) {
      for (const slug of readdirSync(worktreesRoot, { withFileTypes: true })) {
        if (!slug.isDirectory()) continue
        const leaf = join(worktreesRoot, slug.name, task.id)
        if (!existsSync(leaf)) continue
        // `await` 而非同步删除（五轮门 Codex F4）：本函数在**请求路径上**
        // （retryRepoPreparation 的后台分叉之前），一个几十 GB / 百万文件的残留
        // worktree 会把 Bun 的单事件循环冻到遍历结束——HTTP 响应、取消请求、
        // deadline timer 全部排在它后面。
        // RFC-356 T4：改走全仓唯一的退避删除原语。这里拿不到该 slug 对应的镜像仓
        // （镜像集合要到下面步骤 ③ 才解析），所以用不上 `reclaimWorktreePath` 的
        // 阶梯第 2 档，只复用第 1 层。
        const reclaimed = await removeDirectoryWithRetry(leaf, { log })
        if (reclaimed.removed) {
          log.info('reclaimed a stale prep worktree before retry', { taskId: task.id, path: leaf })
        } else {
          log.warn('could not remove a stale prep worktree', {
            taskId: task.id,
            path: leaf,
            attempts: reclaimed.attempts,
            error: reclaimed.lastError ?? '',
          })
        }
      }
    }
  } catch (err) {
    log.warn('could not scan worktrees root while reclaiming stale prep state', {
      taskId: task.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // ③ 再在每个候选镜像里 prune 注册项 + 删掉按 taskId 派生的隔离分支。
  for (const id of mirrorIds) {
    const localPath = await lookup.findLocalPath(id)
    if (localPath === null || !existsSync(localPath)) continue
    try {
      // `prune` 与 `add` / `remove` 一样会改 common-dir registry，必须走同一把
      // registry 锁（五轮门 Codex F6）：不持锁时，另一个任务正在同一镜像上
      // `worktree add` 的半初始化注册项会被本次 prune 观察到并删掉，让对方的 add
      // 失败或留下不完整 registry——`gitRepository.ts` 的锁注释里记着这类真实事故。结果不检查，与原调用处相同。
      await withWorktreeRegistryLock(localPath, () => runGit(localPath, ['worktree', 'prune']))
      // 分支名不止 `agent-workflow/{taskId}`：同一镜像在仓库组里可被挂载多次，
      // 第 2 份起是 `agent-workflow/{taskId}-2`、`-3`…（repoGroupLayout 的去重后缀）。
      // 只删不带后缀那条，会让第二仓的建树永远撞 "branch already exists"、每次重试
      // 复现、无法自愈（五轮门 Codex F3）。按前缀枚举全删。
      // RFC-356 T4：先清陈旧的 ref lock。被 abort 掐掉的 `git worktree add` 会留下
      // `refs/heads/agent-workflow/{taskId}.lock`，而仓内此前**没有任何生产路径清它**
      // ——下一次在同一分支名上建树就永远撞 `cannot lock ref … File exists`，与 issue #13
      // 同形（残留物挡住重建、且无自愈路径）。锁挡住的 ref 未必存在，所以 for-each-ref
      // 看不到它，必须按前缀直接扫锁文件。只删 60s 之前落的锁，不抢活着的 git。
      const locksCleared = await reclaimStaleRefLocks({
        repoPath: localPath,
        branchRef: `agent-workflow/${task.id}*`,
        log,
      })
      if (locksCleared > 0) {
        log.info('reclaimed stale branch ref locks before retry', {
          taskId: task.id,
          count: locksCleared,
        })
      }
      const listed = await runGit(localPath, [
        'for-each-ref',
        '--format=%(refname)',
        `refs/heads/agent-workflow/${task.id}`,
        `refs/heads/agent-workflow/${task.id}-*`,
      ])
      for (const ref of listed.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)) {
        await runGit(localPath, ['update-ref', '-d', ref])
        log.info('reclaimed a stale prep branch before retry', { taskId: task.id, ref })
      }
    } catch (err) {
      log.warn('could not reclaim stale prep git state', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
