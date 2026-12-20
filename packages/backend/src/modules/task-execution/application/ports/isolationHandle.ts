// RFC-727 (RFC-294 W5 step two, lower half, two) — the engine's isolation handles. The kernel keeps one handle per
// isolated node workspace; it is built only from Source Control's public isolation port (`infrastructure/
// isolationWorkspaceView.ts`), so its references are that port's opaque workspace and repository references. Source
// Control's native isolation keeps its own unbranded representation; the two meet only at the public port. Moved from
// the retired platform contract `platform/contracts/isolationWorkspace.ts` (names and fields unchanged).
import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'

export interface IsoRepo {
  /** Source repo (for `git worktree add/remove` + ref ops). */
  repoPath: RepositoryRef | ''
  /** Canonical worktree — snapshot source + merge-back target. */
  canonWorktreePath: WorkspaceRef
  /** The isolated worktree — the node's opencode cwd. */
  isoWorktreePath: WorkspaceRef
  /** '' for single-repo; the per-repo sub-dir name for multi-repo. */
  mountPath: string
  baseBranch: string
  /** Full-state snapshot commit the iso branched from (merge base). */
  baseSnapshot: string
  /** Canonical HEAD when the iso was created (iso `reset --mixed` target). */
  taskBaseHead: string
  /**
   * RFC-193 K1 必达：this repo's repo-relative force-include roster (archived
   * path-port source files so far in this task). EVERY full-state snapshot of
   * this repo (base / final / ours / conflict-resolve) carries it — gitignored
   * port files must survive all three hops of the propagation chain
   * (producer final → canonical materialize → consumer base), and add -A
   * drops them at each hop (design §4.5).
   */
  forcedRepoRelPaths: string[]
  /**
   * RFC-210: submodule path → its HEAD when this iso was created. The merge base
   * for the per-submodule three-way merge at merge-back. Empty for repos without
   * submodules (the common case) and for passthrough.
   */
  subBases: Record<string, string>
  /**
   * RFC-210: shared object pool backing each submodule, keyed by submodule path (per SUBMODULE, not per repo). A path
   * missing from this map is running degraded and must be skipped. Pool directories are not workspace or repository
   * references (RFC-727 design §4).
   */
  poolDirs: Record<string, string>
  /**
   * RFC-210: submodule paths whose three-way merge conflicted and are still
   * unresolved. Non-empty MUST fail the human-resolve completion closed.
   */
  pendingSubResolves: string[]
}

export interface IsoHandle {
  taskId: string
  /**
   * **物理 iso 键**——路径（`isoWorktreePathFor`）、pin ref（`isoRefName`）、池 ref
   * （`poolRefName`）与 effect 的 `resourceKeys` 都按它派生。
   *
   * ⚠️ 它**不一定等于 node_runs 的行 id**：RFC-210 round 6 P2 起，同一棵 iso 会跨
   * 重试复用原始行的键（D17），而 RFC-356 的代际自愈会在残留清不掉时把它推进成
   * `{原键}-2`。要 DB 身份请用 `dbNodeRunId`。
   */
  nodeRunId: string
  /**
   * **DB 身份**——真实存在的 `node_runs` 行 id。
   *
   * RFC-356 P0-1：凡是要落 effect 账本的地方（`createLocalEffectAttemptObserver`）
   * 必须用它（observer 的 `beforeAct()` 查不到行时抛 `task-continuation-stale`）。
   */
  dbNodeRunId: string
  /** `{appHome}/iso/{taskId}/{nodeRunId}` — the GC/resume cleanup root (D14). */
  containerPath: WorkspaceRef
  repos: IsoRepo[]
  /**
   * True when the canonical worktree is NOT a git repo, so isolation was skipped
   * and the node runs directly in the canonical worktree (no snapshot / merge-back
   * / discard). Only mock harnesses that stub the worktree reach it.
   */
  passthrough: boolean
}

export interface CanonRepo {
  repoPath: RepositoryRef | ''
  worktreePath: WorkspaceRef
  mountPath: string
  baseBranch: string
}

export interface MergeBackConflict {
  mountPath: string
  /** Conflicted paths (back-compat with pre-PR-B callers). */
  paths: string[]
  /** Conflicted auto-merge tree OID — `commit-tree` this to seed resolve-iso (§6.2①). */
  mergedTree: string
  /** Raw `git merge-tree` stdout → parseConflictManifest for the 5-class manifest. */
  rawConflictOutput: string
  /** Merge base (iso baseSnapshot) — the commit-tree parent (§6.2①). */
  base: string
  /** git-ops dir = canonical worktree (shared ODB); the resolution's materialize target. */
  canonWorktreePath: WorkspaceRef
  /** Canonical HEAD when the iso was created — materializeTree's taskBaseHead (§5.3). */
  taskBaseHead: string
  /**
   * RFC-187 §4-2 — cleanly-merged paths ALREADY materialized into canonical
   * despite this repo's conflict (per-path salvage).
   */
  salvagedPaths: string[]
  /** RFC-193 K1：carried from IsoRepo so the resolve-flow snapshots keep force-including the task's port files. */
  forcedRepoRelPaths: string[]
}

export interface MergeBackResult {
  clean: boolean
  /** Per-repo conflicts (only repos that conflicted appear). */
  conflicts: MergeBackConflict[]
}

export interface DiscardLock {
  run<T>(fn: () => Promise<T>): Promise<T>
}
