// RFC-130 D19 — a run that goes on in the session of an earlier one works in that run's folder. What the others have merged
// since the folder was made is brought into it here: the agent sees the task as it is now, as it would in a new folder. The
// base of the folder moves along, so that the merge at the end counts only what the agent itself has done.
//
// All or nothing per repository. Where a newer change meets one of the agent's, the folder and its base stay as they are,
// and the merge at the end settles it. The base moves last, once the folder has been read back: a folder that has taken in
// what the others have done under its old base does no harm, because both sides have made the same change. The other way
// round, the agent would seem to have undone the work of the others.
//
// What the agent had staged is unstaged afterwards, like everything else the platform writes into a folder.
import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { gitCommitExists } from '@/platform/workspace/local/gitQueries'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { Logger } from '@/platform/logging/logger'
import {
  alignWorktreeGitlinks,
  gitDiffNames,
  isoRefName,
  materializeTree,
  resolveSubmodulePool,
  snapshotFullState,
} from './gitRepository'
import { setGitRef } from './gitRefs'
import type { NativeIsoHandle, NativeIsoRepo } from './nativeIsolationHandle'
import { captureSubmoduleTopology, changeInFolder } from './nodeIsolation'
import { resolveSubmoduleParams } from './submoduleParams'

export interface RepositoryLeftBehind {
  readonly mountPath: string
  readonly reason: string
}

/** What git keeps in its directory for as long as an operation is not finished. */
const UNFINISHED_OPERATIONS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'index.lock',
] as const

async function git(repoPath: string, args: string[]): Promise<string> {
  const result = await runGit(repoPath, args)
  if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

const treeOf = (repoPath: string, commit: string): Promise<string> =>
  git(repoPath, ['rev-parse', '--verify', `${commit}^{tree}`])

/** Bring every repository of the folder up to the task's present state, and say which of them stay behind. */
export async function catchUpNodeIso(
  handle: NativeIsoHandle,
  log?: Logger,
): Promise<{ readonly handle: NativeIsoHandle; readonly left: readonly RepositoryLeftBehind[] }> {
  if (handle.passthrough) return { handle, left: [] }
  const repos: NativeIsoRepo[] = []
  const left: RepositoryLeftBehind[] = []
  for (const repo of handle.repos) {
    try {
      repos.push(await catchUpRepository(handle, repo, log))
    } catch (error) {
      repos.push(repo)
      left.push({
        mountPath: repo.mountPath,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { handle: { ...handle, repos }, left }
}

async function catchUpRepository(
  handle: NativeIsoHandle,
  repo: NativeIsoRepo,
  log: Logger | undefined,
): Promise<NativeIsoRepo> {
  const { canonWorktreePath: canon, isoWorktreePath: folder, forcedRepoRelPaths: forced } = repo
  const now = await snapshotFullState(canon, { log, forceIncludePaths: forced })
  const taskHead = await git(canon, ['rev-parse', '--verify', 'HEAD'])
  const startedAt = await git(canon, ['rev-parse', '--verify', `${repo.baseSnapshot}^`])
  const [baseTree, nowTree] = [await treeOf(canon, repo.baseSnapshot), await treeOf(canon, now)]
  if (nowTree === baseTree && taskHead === startedAt) return repo

  await requireNoOpenOperation(folder)
  const change = await changeInFolder(folder, { from: repo.baseSnapshot, to: now }, forced, log)
  if (change.conflicts.length > 0)
    throw new Error(
      `the agent has changed what others have changed too: ${change.conflicts.join(', ')}`,
    )
  const moved = await movedSubmodules(canon, baseTree, nowTree)
  const toAlign = await submodulesToAlign(folder, change.folderTree, moved)
  await requireNothingInTheWay(folder, change)

  const before = await headOfFolder(folder)
  // A commit and push may have moved the branch of the task. The agent keeps what it has committed itself.
  const movesHead = taskHead !== startedAt && before.detached && before.commit === startedAt
  const write = async (to: { tree: string; head: string }, from: string): Promise<void> => {
    if (to.tree !== from) {
      // Only the submodules that others have moved are touched: one that the agent has moved stays where it is.
      await materializeTree(folder, {
        resolveSubmoduleParams,
        mergedTree: to.tree,
        canonCurrentTree: from,
        submoduleMode: 'never',
        ...(log === undefined ? {} : { log }),
      })
      if (toAlign.size > 0)
        await alignWorktreeGitlinks(folder, to.tree, from, {
          resolveSubmoduleParams,
          only: toAlign,
          ...(log === undefined ? {} : { log }),
        })
    }
    if (movesHead) await git(folder, ['reset', '--quiet', '--mixed', to.head])
  }

  try {
    await write({ tree: change.mergedTree, head: taskHead }, change.folderTree)
    // What the folder does not show counts at the end as deleted by the agent, for example a file that is only tracked
    // because of a commit the agent does not have.
    const shown = await treeOf(
      folder,
      await snapshotFullState(folder, { log, forceIncludePaths: forced }),
    )
    if (shown !== change.mergedTree)
      throw new Error('the folder does not show everything that was brought into it')
    const topology = await topologyAfter(repo, moved, log)
    const pinned = await setGitRef(canon, [
      isoRefName(handle.taskId, handle.nodeRunId, 'base'),
      now,
    ])
    if (pinned.exitCode !== 0) throw new Error(`git update-ref: ${pinned.stderr.trim()}`)
    return { ...repo, ...topology, baseSnapshot: now, taskBaseHead: taskHead }
  } catch (error) {
    try {
      await write({ tree: change.folderTree, head: before.commit }, change.mergedTree)
    } catch (failure) {
      log?.warn(
        'what was brought into a folder could not be taken out again; its base is the old one',
        {
          folder,
          error: failure instanceof Error ? failure.message : String(failure),
        },
      )
    }
    throw error
  }
}

/** Writing into the folder would end an operation of the agent that git still has open there. */
async function requireNoOpenOperation(folder: string): Promise<void> {
  const gitDir = await git(folder, ['rev-parse', '--absolute-git-dir'])
  const open = UNFINISHED_OPERATIONS.find((name) => existsSync(join(gitDir, name)))
  if (open !== undefined)
    throw new Error(`the agent has not finished an operation of git there (${open})`)
  if ((await git(folder, ['ls-files', '--unmerged'])) !== '')
    throw new Error('the agent has not settled a conflict there')
}

/** Files that git does not list, ignored ones above all, are the agent's too: nothing is written over them. */
async function requireNothingInTheWay(
  folder: string,
  change: { readonly folderTree: string; readonly mergedTree: string },
): Promise<void> {
  if (change.folderTree === change.mergedTree) return
  const goes = new Set(await gitDiffNames(folder, change.folderTree, change.mergedTree, 'DT'))
  for (const path of await gitDiffNames(folder, change.folderTree, change.mergedTree, 'A')) {
    const parts = path.split('/')
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const at = parts.slice(0, depth).join('/')
      if (goes.has(at)) break
      const there = lstatSync(join(folder, at), { throwIfNoEntry: false })
      if (there === undefined) break
      if (depth === parts.length || !there.isDirectory())
        throw new Error(`something of the agent's lies where a new file belongs: ${at}`)
    }
  }
}

interface MovedSubmodule {
  readonly path: string
  /** The commit it stood at when the folder was made, and the one it stands at now; `null` where there is none. */
  readonly from: string | null
  readonly to: string | null
}

async function movedSubmodules(
  repoPath: string,
  from: string,
  to: string,
): Promise<readonly MovedSubmodule[]> {
  // `:<mode> <mode> <object> <object> <status>`, then the path. The settings of a repository may hide its submodules.
  const listed = await runGit(repoPath, [
    'diff-tree',
    '-r',
    '-z',
    '--raw',
    '--no-renames',
    '--ignore-submodules=none',
    from,
    to,
  ])
  if (listed.exitCode !== 0) throw new Error(`git diff-tree: ${listed.stderr.trim()}`)
  const fields = listed.stdout.split('\0')
  const moved: MovedSubmodule[] = []
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [oldMode, newMode, oldObject, newObject] = fields[at]!.slice(1).split(' ')
    if (oldMode !== '160000' && newMode !== '160000') continue
    moved.push({
      path: fields[at + 1]!,
      from: oldMode === '160000' ? oldObject! : null,
      to: newMode === '160000' ? newObject! : null,
    })
  }
  return moved
}

async function submoduleIn(folder: string, tree: string, path: string): Promise<string | null> {
  const listed = await runGit(folder, ['ls-tree', '-z', tree, '--', path])
  return /^160000 commit ([0-9a-f]+)\t/.exec(listed.stdout)?.[1] ?? null
}

/** The submodules to move in the folder. The agent's own work in one of them is a conflict, whatever it is. */
async function submodulesToAlign(
  folder: string,
  folderTree: string,
  moved: readonly MovedSubmodule[],
): Promise<ReadonlySet<string>> {
  const toAlign = new Set<string>()
  for (const { path, from, to } of moved) {
    const stands = await submoduleIn(folder, folderTree, path)
    const attached = existsSync(join(folder, path, '.git'))
    const touched =
      (stands !== from && stands !== to) ||
      (attached && !(await isUntouched(join(folder, path), to === null)))
    if (touched)
      throw new Error(`the agent has worked in a submodule that others have moved: ${path}`)
    if (stands === to) continue
    if (to !== null) {
      const objects = attached ? join(folder, path) : await resolveSubmodulePool(folder, path)
      if (objects === null || !(await gitCommitExists(objects, to)))
        throw new Error(`the commit of a submodule cannot be reached: ${path} at ${to}`)
    }
    toAlign.add(path)
  }
  return toAlign
}

/** A submodule that goes takes its ignored files with it, so those count as well. */
async function isUntouched(submodule: string, itGoes: boolean): Promise<boolean> {
  const status = await runGit(submodule, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none',
    ...(itGoes ? ['--ignored'] : []),
  ])
  return status.exitCode === 0 && status.stdout.trim() === ''
}

/** Every other submodule keeps the base it had: where the agent has moved it is not one. */
async function topologyAfter(
  repo: NativeIsoRepo,
  moved: readonly MovedSubmodule[],
  log: Logger | undefined,
): Promise<Pick<NativeIsoRepo, 'subBases' | 'poolDirs'>> {
  if (moved.length === 0) return { subBases: repo.subBases, poolDirs: repo.poolDirs }
  const now = await captureSubmoduleTopology(repo.isoWorktreePath, repo.canonWorktreePath, log)
  const isMoved = (path: string) =>
    moved.some((submodule) => path === submodule.path || path.startsWith(`${submodule.path}/`))
  const renewed = (had: Record<string, string>, has: Record<string, string>) =>
    Object.fromEntries([
      ...Object.entries(had).filter(([path]) => !isMoved(path)),
      ...Object.entries(has).filter(([path]) => isMoved(path)),
    ])
  return {
    subBases: renewed(repo.subBases, now.subBases),
    poolDirs: renewed(repo.poolDirs, now.poolDirs),
  }
}

async function headOfFolder(
  folder: string,
): Promise<{ readonly commit: string; readonly detached: boolean }> {
  const branch = await runGit(folder, ['symbolic-ref', '--quiet', 'HEAD'])
  return {
    commit: await git(folder, ['rev-parse', '--verify', 'HEAD']),
    detached: branch.exitCode !== 0,
  }
}
