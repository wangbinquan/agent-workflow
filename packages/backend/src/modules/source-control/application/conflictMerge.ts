// RFC-310 PR-7b T77 —— conflict merge 的 prepare/finish（design §8.5/§10）。
//
// 平台只做**merge target into source**这一种收敛（方向固定；§0.3 不变量禁止
// rebase/force），且绝不用 `-X ours`/`-X theirs`/`--strategy=*` 之类捷径吞掉
// 任何一侧——冲突必须留给 repair Agent 逐个人工语义解决（conflict markers
// 原样保留在 workspace）。finish 只收冲突集内的解决结果：Agent 顺手改的其它
// 文件如实拒绝（`conflict-extra-changes`），不静默剪枝也不顺手收编。merge
// commit 用平台内部 git identity（AW_INTERNAL_GIT_IDENTITY），Agent 不碰
// Git；push 不在本文件——finish 只产本地 merge commit，发布仍走
// deliverCandidate 的 exact-head CAS 面。

import { AW_INTERNAL_GIT_IDENTITY } from '@/modules/source-control/domain/gitRepositoryModel'
import type { ConflictMergeWorkspaceEffects } from './ports/conflictMergeWorkspaceEffects'
import { residualConflictMarkers } from '../domain/mergeConflictResolution'
import type { RepositoryRef, WorkspaceRef } from '../domain/workspaceRef'

export type PrepareConflictMergeResult =
  | {
      readonly ok: true
      readonly workspacePath: WorkspaceRef
      readonly conflictPaths: readonly string[]
      cleanup(): void | Promise<void>
    }
  | {
      readonly ok: false
      readonly code: 'conflict-workspace-failed' | 'no-conflict' | 'merge-failed'
      readonly detail: string
    }

/**
 * 临时 clone baseline → detach 到 sourceSha → `merge --no-commit --no-ff
 * targetSha`。干净合并 = `no-conflict`（调用方按 mergeable 处理，不该派
 * repair）；冲突 = ok（workspace 带 conflict markers，MERGE_HEAD 保留，供
 * finish 收口）。调用方负责 cleanup()（成功路径也要）。
 */
export async function prepareConflictMerge(
  input: {
    readonly baselineRepoPath: RepositoryRef
    readonly sourceSha: string
    readonly targetSha: string
    /**
     * workspace 宿主根。生产必须落 appHome 之下——RFC-308 的 exclude participant
     * 对平台家外的 worktree 抛 owner-mismatch，交给 Agent 的 task 会起不来
     * （actionWorkspace 同款约束）；缺省 tmpdir 仅供不派 Agent 的 merge 单测。
     */
    readonly workspacesRoot?: WorkspaceRef
  },
  effects: ConflictMergeWorkspaceEffects,
): Promise<PrepareConflictMergeResult> {
  const ws = await effects.allocate(input.workspacesRoot, input.baselineRepoPath)
  const cleanup = (): void | Promise<void> => effects.discard(ws)
  const fail = async (
    code: 'conflict-workspace-failed' | 'no-conflict' | 'merge-failed',
    detail: string,
  ): Promise<{ ok: false; code: typeof code; detail: string }> => {
    await cleanup()
    return { ok: false, code, detail }
  }

  const clone = await effects.cloneBaseline(ws, input.baselineRepoPath)
  if (clone.exitCode !== 0) {
    return fail('conflict-workspace-failed', clone.stderr.slice(0, 300))
  }
  const checkout = await effects.run(ws, ['checkout', '--quiet', '--detach', input.sourceSha])
  if (checkout.exitCode !== 0) {
    return fail('conflict-workspace-failed', checkout.stderr.slice(0, 300))
  }
  // repair Agent 拿到的现场必须与普通 action workspace 同形，否则它不能直接
  // 交给 Agent 跑：①无 remote（Agent 永不自己发布 Git，clone 继承的 origin
  // 先摘掉）；②RFC-308 平台运行物整目录 exclude（先于任何快照/写入，否则
  // finish 的 `status --porcelain` 会把平台自己的运行物当成 Agent 顺手改动）。
  const removeOrigin = await effects.run(ws, ['remote', 'remove', 'origin'])
  if (removeOrigin.exitCode !== 0) {
    return fail('conflict-workspace-failed', removeOrigin.stderr.slice(0, 300))
  }
  await effects.installPlatformExclude(ws)

  const merge = await effects.run(ws, ['merge', '--no-commit', '--no-ff', input.targetSha], {
    env: { ...AW_INTERNAL_GIT_IDENTITY },
  })
  if (merge.exitCode === 0) {
    return fail(
      'no-conflict',
      `merge of ${input.targetSha.slice(0, 12)} into ${input.sourceSha.slice(0, 12)} is clean`,
    )
  }
  // `-z`：文件名按原样列出。不带它，中文名是带引号的转义形式，后面读不到这个文件，也认不出 Agent 改的就是它。
  const unresolved = await effects.run(ws, ['diff', '--name-only', '-z', '--diff-filter=U'])
  if (unresolved.exitCode !== 0) {
    return fail('merge-failed', unresolved.stderr.slice(0, 300))
  }
  const conflictPaths = unresolved.stdout
    .split('\0')
    .filter((path) => path !== '')
    .sort()
  if (conflictPaths.length === 0) {
    // merge 非零退出但没有 U 文件：不是内容冲突（如 unrelated histories）。
    return fail('merge-failed', merge.stderr.slice(0, 300))
  }
  return { ok: true, workspacePath: ws, conflictPaths, cleanup }
}

export type FinishConflictMergeResult =
  | { readonly ok: true; readonly mergeCommitSha: string; readonly treeOid: string }
  | {
      readonly ok: false
      readonly code: 'conflict-unresolved' | 'conflict-extra-changes' | 'finish-failed'
      readonly detail: string
    }

export type InspectConflictMergeResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: 'conflict-unresolved' | 'conflict-extra-changes' | 'finish-failed'
      readonly detail: string
    }

/** `git status --porcelain -z` → 涉及的路径（rename 形态两侧都算；旧名是紧跟的下一个字段）。 */
function porcelainPaths(stdout: string): string[] {
  const fields = stdout.split('\0')
  const paths: string[] = []
  for (let at = 0; at < fields.length; at++) {
    const entry = fields[at]!
    if (entry === '') continue
    paths.push(entry.slice(3))
    if (/[RC]/.test(entry.slice(0, 2))) paths.push(fields[++at] ?? '')
  }
  return paths
}

/** 冲突文件当初由 git 写成的样子（带标记）：把同一次合并在内存里再做一遍，取其中的文件。 */
function conflictsAsWritten(
  workspacePath: WorkspaceRef,
  effects: ConflictMergeWorkspaceEffects,
): (path: string) => Promise<string | null> {
  let tree: string | undefined
  return async (path) => {
    if (tree === undefined) {
      const merged = await effects.run(workspacePath, [
        'merge-tree',
        '--write-tree',
        '--no-messages',
        'HEAD',
        'MERGE_HEAD',
      ])
      tree = (merged.stdout.split('\n')[0] ?? '').trim()
    }
    // 合并没做成：当作 git 什么都没写，文件里的等号行一律算没处理完。
    if (tree === '') return ''
    const file = await effects.run(workspacePath, ['show', `${tree}:${path}`])
    return file.exitCode === 0 ? file.stdout : null
  }
}

/**
 * Read-only half of conflict finish. The Agent execution boundary calls this
 * before its envelope is accepted, so validation cannot accidentally create a
 * commit for an invalid envelope. The deterministic platform work item calls
 * `finishConflictMerge` only after settlement accepted that envelope.
 */
export async function inspectConflictMerge(
  input: {
    readonly workspacePath: WorkspaceRef
    readonly conflictPaths: readonly string[]
    /**
     * Platform-authoritative delta relative to the prepared merge scene. When
     * present, this is stronger than `git status`: checkpoint materialization
     * intentionally flattens the merge index, so status also lists untouched
     * automatic merge results as working-tree changes relative to source HEAD.
     */
    readonly validatedChangedPaths?: readonly string[]
  },
  effects: ConflictMergeWorkspaceEffects,
): Promise<InspectConflictMergeResult> {
  const written = conflictsAsWritten(input.workspacePath, effects)
  const remaining: string[] = []
  for (const path of input.conflictPaths) {
    const text = await effects.readConflictFile(input.workspacePath, path)
    if (text === null) continue
    // 一行等号可能是文件自己的（标题的下划线），这时才去问 git 当初写的是什么。
    const mayBeItsOwn = text.includes('=======')
    if (residualConflictMarkers(text, mayBeItsOwn ? await written(path) : null)) {
      remaining.push(path)
    }
  }
  if (remaining.length > 0) {
    return {
      ok: false,
      code: 'conflict-unresolved',
      detail: `unresolved conflicts: ${[...remaining].sort().join(', ')}`,
    }
  }

  const allowed = new Set(input.conflictPaths)
  if (input.validatedChangedPaths !== undefined) {
    const extras = input.validatedChangedPaths.filter((path) => !allowed.has(path))
    if (extras.length > 0) {
      return {
        ok: false,
        code: 'conflict-extra-changes',
        detail: `workspace has validated changes outside the conflict set: ${[...new Set(extras)]
          .sort()
          .join(', ')}`,
      }
    }
    return { ok: true }
  }

  const status = await effects.run(input.workspacePath, ['status', '--porcelain', '-z'])
  if (status.exitCode !== 0) {
    return { ok: false, code: 'finish-failed', detail: status.stderr.slice(0, 300) }
  }
  const extras = porcelainPaths(status.stdout).filter((path) => !allowed.has(path))
  if (extras.length > 0) {
    return {
      ok: false,
      code: 'conflict-extra-changes',
      detail: `workspace has changes outside the conflict set: ${[...new Set(extras)].sort().join(', ')}`,
    }
  }
  return { ok: true }
}

/** Remove one platform-created conflict scene after its commit was published. */
export function discardConflictMergeWorkspace(
  input: { readonly workspacePath: WorkspaceRef },
  effects: ConflictMergeWorkspaceEffects,
): void | Promise<void> {
  return effects.discard(input.workspacePath)
}

/**
 * 收口：冲突集必须全部解决（残留 U 即拒），且工作区除冲突集外不得有任何
 * 其它改动（Agent 顺手改的文件如实拒绝，绝不顺手收编）。通过后以平台身份产
 * merge commit（MERGE_HEAD 已在，两 parent = source/target）。当调用方提供了
 * 平台验证过的 delta 时，重建整个 merge index，确保现场物化时被扁平化的自动
 * 合并结果也进入 merge commit；否则保留旧接口的仅 add 冲突集行为。
 */
export async function finishConflictMerge(
  input: {
    readonly workspacePath: WorkspaceRef
    readonly sourceSha: string
    readonly targetSha: string
    readonly conflictPaths: readonly string[]
    readonly validatedChangedPaths?: readonly string[]
    readonly missionId: string
  },
  effects: ConflictMergeWorkspaceEffects,
): Promise<FinishConflictMergeResult> {
  const ws = input.workspacePath

  // 幂等重入：merge commit 已经产出（HEAD 的两个 parent 恰是 S/T、MERGE_HEAD
  // 已清）就原样回执。发布是 finish 之后的独立一步，进程在两步之间挂掉时
  // 收口侧会重入本函数——不认这个已完成态的话，重入必然撞 `nothing to
  // commit` 并把一次**已经解好的**冲突判成失败。
  if (!(await effects.mergeHeadExists(ws))) {
    const first = await effects.run(ws, ['rev-parse', '--verify', 'HEAD^1'])
    const second = await effects.run(ws, ['rev-parse', '--verify', 'HEAD^2'])
    if (
      first.exitCode === 0 &&
      second.exitCode === 0 &&
      first.stdout.trim() === input.sourceSha &&
      second.stdout.trim() === input.targetSha
    ) {
      const head = await effects.run(ws, ['rev-parse', 'HEAD'])
      const tree = await effects.run(ws, ['rev-parse', 'HEAD^{tree}'])
      if (head.exitCode === 0 && tree.exitCode === 0) {
        return { ok: true, mergeCommitSha: head.stdout.trim(), treeOid: tree.stdout.trim() }
      }
    }
  }

  // 「已解决」看**工作树内容**而不是索引态：Agent 写完解决内容时索引仍是
  // unmerged（add 是 finish 的职责，不是 Agent 的——Agent 无 Git）。
  const inspected = await inspectConflictMerge(
    {
      workspacePath: ws,
      conflictPaths: input.conflictPaths,
      validatedChangedPaths: input.validatedChangedPaths,
    },
    effects,
  )
  if (!inspected.ok) return inspected

  const stageArgs =
    input.validatedChangedPaths !== undefined
      ? ['add', '-A', '--', '.']
      : input.conflictPaths.length > 0
        ? ['add', '--', ...input.conflictPaths]
        : null
  if (stageArgs !== null) {
    const add = await effects.run(ws, stageArgs)
    if (add.exitCode !== 0) {
      return { ok: false, code: 'finish-failed', detail: add.stderr.slice(0, 300) }
    }
  }

  const message = `merge ${input.targetSha.slice(0, 12)} into ${input.sourceSha.slice(0, 12)} (mission ${input.missionId})`
  const commit = await effects.run(ws, ['commit', '--no-edit', '-m', message], {
    env: { ...AW_INTERNAL_GIT_IDENTITY },
  })
  if (commit.exitCode !== 0) {
    return { ok: false, code: 'finish-failed', detail: commit.stderr.slice(0, 300) }
  }
  const head = await effects.run(ws, ['rev-parse', 'HEAD'])
  const tree = await effects.run(ws, ['rev-parse', 'HEAD^{tree}'])
  if (head.exitCode !== 0 || tree.exitCode !== 0) {
    return { ok: false, code: 'finish-failed', detail: 'cannot resolve merge commit identity' }
  }
  return { ok: true, mergeCommitSha: head.stdout.trim(), treeOid: tree.stdout.trim() }
}

/** RFC-511 — a selected conflict-merge effect set is complete. RFC-527: the selection is required. */
export function requireConflictMergeWorkspaceEffects(
  selected: ConflictMergeWorkspaceEffects,
): void {
  if (
    selected === null ||
    typeof selected !== 'object' ||
    [
      'allocate',
      'cloneBaseline',
      'run',
      'installPlatformExclude',
      'readConflictFile',
      'mergeHeadExists',
      'discard',
    ].some((name) => typeof selected[name as keyof ConflictMergeWorkspaceEffects] !== 'function')
  ) {
    throw new Error('conflict-merge-workspace-effects-incomplete')
  }
}
