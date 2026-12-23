// RFC-083 — structural diff service. Mirrors getTaskDiff's task →
// (worktree, baseCommit) resolution + error codes (no-base-commit 409,
// worktree-missing 410) so the structural view degrades exactly like the
// textual diff. Single-repo computes directly; multi-repo merges per-repo
// results (status 'partial' when some repos are unusable).
//
// Scopes: 'task' (base_commit → worktree), 'node' (a write node's pre_snapshot
// → the next write node's pre_snapshot / worktree, single-repo)、以及
// 'wrapper'（`getWrapperStructuralDiff`，需要 `nodeRunId` query 参数）。
// RFC-317 T66 订正：原注释写着「'wrapper' is not yet wired and returns a typed
// 'structural-scope-unsupported'」——该分支早已接上（见下方 scope === 'wrapper'），
// 而 RFC-083 已 Done。这条尤其误导：它写在**文件头的 scope 说明**里，
// 是任何人想知道「支持哪几种 scope」时第一眼看的地方。
//
// RFC-370 §10 V16 — every read runs through the selected revision content and
// every persisted artifact through the selected artifact store, so a hosted
// task (a `cs-workspace:` volume) is analyzed in its volume. A terminal
// generation is served from the store first: no worktree read, no volume wake.
//
// RFC-730 (RFC-294 W4-E5 step one) — the task is read through task execution's
// insight snapshot (one purpose value: status, generation, references, mounts,
// and the node runs when a node / wrapper scope asks for them); a running task's
// views stay live queries over the bound content, path-free (the indexer target
// is opaque, the index cache keyed by the content's snapshot identity).

import { workspaceRefOrNull } from '@/modules/source-control/public/types'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import {
  canonicalRepoKeys,
  isSingleRootRepository,
  computeSummary,
  type StructuralDiff,
  type StructuralScope,
} from '@agent-workflow/shared'
import type {
  TaskInsightNodeRun,
  TaskInsightSnapshot,
  TaskInsightSnapshotInclude,
  TaskInsightSnapshotQuery,
} from '@/modules/task-execution/public/types'
import type {
  CodeReviewArtifactStore,
  StructuralDiffArtifactKey,
} from '../ports/codeReviewArtifacts'
import type { StructuralDeepIndexing } from '../ports/structuralDeepIndexing'
import type { StructuralDiffOptions } from '../ports/taskWorkspaceInsight'
import {
  type RepositoryRevisionContent,
  type RepositoryRevisionContentFactory,
} from '@/modules/source-control/public/participants'
import { computeFromWorktree, computeBetweenRefs } from './revisionAnalysis'
import { computeContentDigest } from '../../domain/structuralDiff/digest'
import { mergeStructuralDiffs } from '../../engine/structuralDiff/assemble'
import { resolveNodeScope, perRepoNodeRuns } from './nodeScope'
import { isTerminalTaskStatus } from '../../domain/structuralDiff/terminalStatus'
import { DEEP_INDEXING_UNAVAILABLE, DeepUnavailableError } from '../../domain/deep/deepIndexing'

/** Deep-mode request: try the external SCIP indexer, fall back to baseline. */
type DeepOpts = StructuralDiffOptions

/**
 * RFC-370 §10 V16 — what the code-review reads run against. RFC-453: the artifact store and the deep indexing are
 * required (the composition always gave them; the application layer no longer builds the standalone file store or
 * the indexer itself). RFC-730: the task is read through task execution's insight snapshot.
 */
export interface CodeReviewReads {
  /** RFC-730 — the task insight snapshot (it replaced the code-workspace queries). */
  readonly tasks: TaskInsightSnapshotQuery
  /** The selected revision content (RFC-725: required; the assembly always gave it). */
  readonly content: RepositoryRevisionContentFactory
  /** The selected artifact store. */
  readonly artifacts: CodeReviewArtifactStore
  /** RFC-453 — the deep (SCIP) indexing behind `mode=deep` and the code-intel clicks. */
  readonly deep: StructuralDeepIndexing
}

export interface ResolvedCodeReviewReads {
  readonly tasks: TaskInsightSnapshotQuery
  readonly content: RepositoryRevisionContentFactory
  readonly artifacts: CodeReviewArtifactStore
  readonly deep: StructuralDeepIndexing
}

export function codeReviewReads(input: CodeReviewReads): ResolvedCodeReviewReads {
  return {
    tasks: input.tasks,
    content: input.content,
    artifacts: input.artifacts,
    deep: input.deep,
  }
}

/** The stored artifact of the task's generation, else whatever the store still
 *  holds for the scope (a store keyed by generation has nothing more). */
export async function readStoredTaskDiff(
  artifacts: CodeReviewArtifactStore,
  key: StructuralDiffArtifactKey,
): Promise<StructuralDiff | null> {
  if (key.generation !== null) {
    const exact = await artifacts.readStructuralDiff(key)
    if (exact !== null) return exact
  }
  return artifacts.readStructuralDiff({ ...key, generation: null })
}

/** A deep request that cannot index answers its baseline with the reason. */
function deepUnavailable(baseline: StructuralDiff): StructuralDiff {
  return { ...baseline, engine: 'baseline', degradedReason: DEEP_INDEXING_UNAVAILABLE }
}

/** Compute the baseline, then (if deep requested) try to upgrade its impact to
 *  precise SCIP-resolved callers — falling back to baseline on ANY failure. */
async function withDeep(
  deep: StructuralDeepIndexing,
  deepOpts: DeepOpts | undefined,
  content: RepositoryRevisionContent,
  computeBaseline: () => Promise<StructuralDiff>,
  /** RFC-258 (impl-gate P1-2) — share the code-intel index cache per repo. */
  cacheScope?: { taskId: string; repoKey: string },
): Promise<StructuralDiff> {
  const baseline = await computeBaseline()
  if (deepOpts?.mode !== 'deep') return baseline
  // RFC-370 §10 V16: an indexer runs only where the content lives on this host.
  if (!content.capabilities.indexing) return deepUnavailable(baseline)
  try {
    return await deep.computeDeepStructuralDiff({
      baseline,
      indexTarget: content.capabilities.indexTarget,
      deps: {
        deepCfg: deepOpts.deepCfg,
        snapshot: () => content.snapshot(),
        ...(cacheScope !== undefined ? { cacheScope } : {}),
      },
    })
  } catch (err) {
    const reason = err instanceof DeepUnavailableError ? err.reason : 'build-failed'
    return { ...baseline, engine: 'baseline', degradedReason: reason }
  }
}

/** A terminal generation's stored diff, when this request may be served by it. */
async function storedFirst(
  reads: ResolvedCodeReviewReads,
  key: StructuralDiffArtifactKey,
  content: RepositoryRevisionContent,
  deepOpts: DeepOpts | undefined,
): Promise<StructuralDiff | null> {
  if (key.generation === null) return null
  const deep = deepOpts?.mode === 'deep'
  // A deep request that can index computes; deep results are never stored.
  if (deep && content.capabilities.indexing) return null
  const stored = await reads.artifacts.readStructuralDiff(key)
  if (stored === null) return null
  return deep ? deepUnavailable(stored) : stored
}

export async function getTaskStructuralDiff(
  input: CodeReviewReads,
  taskId: string,
  scope: StructuralScope = 'task',
  nodeRunId?: string,
  deepOpts?: DeepOpts,
): Promise<StructuralDiff> {
  const reads = codeReviewReads(input)
  const task = await reads.tasks.find(taskId, nodeRunsRead(scope, nodeRunId))
  if (task === null) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }

  if (scope === 'node') {
    return getNodeStructuralDiff(reads, task, nodeRunId, deepOpts)
  }
  if (scope === 'wrapper') {
    return getWrapperStructuralDiff(reads, task, nodeRunId, deepOpts)
  }
  return taskScopeStructuralDiff(reads, task, deepOpts)
}

/**
 * The task scope of one snapshot (RFC-730: the change narrative computes its input from the snapshot it read, so the
 * diff and the narrative's prompt describe one read of the task).
 */
export async function taskScopeStructuralDiff(
  reads: ResolvedCodeReviewReads,
  task: TaskInsightSnapshot,
  deepOpts?: DeepOpts,
): Promise<StructuralDiff> {
  const taskId = task.taskId
  const scope: StructuralScope = 'task'
  const storeKey: StructuralDiffArtifactKey = {
    taskId,
    scope,
    generation: task.generation,
  }
  const content = reads.content.bind(workspaceRefOrNull(task.worktreePath))
  const stored = await storedFirst(reads, storeKey, content, deepOpts)
  if (stored !== null) return withContentDigest(stored)

  if (isSingleRootRepository(task.repos.map((repo) => repo.mountPath))) {
    if (task.baseCommit === null) {
      throw new DomainError(
        'task-no-base-commit',
        `task '${taskId}' has no base commit recorded; cannot compute structural diff`,
        'conflict',
      )
    }
    if ((await content.presence()) !== 'git') {
      // Worktree GC'd OR no longer a git repo (source repo moved/deleted) —
      // serve the eager-persisted artifact if we have one, else a clean 410
      // (RFC-089 P1: `existsSync` alone let a broken worktree reach `git diff`
      // and 500; the git presence check collapses it to the same 410 as the
      // textual diff tab).
      const fallback = await readStoredTaskDiff(reads.artifacts, storeKey)
      if (fallback !== null) return withContentDigest(fallback)
      throw new DomainError(
        'task-worktree-missing',
        `worktree '${task.worktreePath}' is unavailable (missing or no longer a git repository); cannot compute structural diff`,
        'gone',
      )
    }
    const baseCommit = task.baseCommit
    const diff = withContentDigest(
      withEmptyHint(
        await withDeep(
          reads.deep,
          deepOpts,
          content,
          () =>
            computeFromWorktree({
              taskId,
              scope,
              worktreePath: task.worktreePath,
              fromRef: baseCommit,
              content,
            }),
          { taskId, repoKey: '' },
        ),
        task.spaceKind,
      ),
    )
    // Persist the BASELINE for terminal tasks so the view survives a later
    // worktree GC. Never persist a deep request's result (deep is on-demand).
    if (deepOpts?.mode !== 'deep' && isTerminalTaskStatus(task.status))
      void reads.artifacts.writeStructuralDiff(storeKey, diff)
    return diff
  }

  // Multi-repo: merge per-repo diffs, labeling files by repo dir.
  if ((await content.presence()) === 'absent') {
    const fallback = await readStoredTaskDiff(reads.artifacts, storeKey)
    if (fallback !== null) return withContentDigest(fallback)
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${task.worktreePath}' does not exist; cannot compute structural diff`,
      'gone',
    )
  }
  const candidates = task.repos.filter((r) => r.baseCommit !== null && r.baseCommit !== '')
  // RFC-089 P1: a repo worktree dir can outlive its source repo, so existence
  // isn't enough — drop non-git ones as bad shards (mirrors getTaskDiff).
  const presence = await Promise.all(
    candidates.map((r) => reads.content.bind(workspaceRefOrNull(r.worktreePath)).presence()),
  )
  const usable = candidates.filter((_, i) => presence[i] === 'git')
  if (usable.length === 0) {
    throw new DomainError(
      'task-no-base-commit',
      `task '${taskId}' has no repo with a recorded base commit; cannot compute structural diff`,
      'conflict',
    )
  }
  // RFC-239 — canonical labels are computed over the FULL repo list so the
  // text-diff markers and these structural prefixes agree per repo even when
  // the two paths filter different usable subsets.
  const allLabels = canonicalRepoKeys(task.repos)
  const labelOf = new Map(task.repos.map((r, i) => [r, allLabels[i] ?? 'repo']))
  const parts: Array<{ label: string; diff: StructuralDiff }> = []
  for (const repo of usable) {
    const diff = await computeFromWorktree({
      taskId,
      scope,
      worktreePath: repo.worktreePath,
      fromRef: repo.baseCommit as string,
      content: reads.content.bind(workspaceRefOrNull(repo.worktreePath)),
    })
    parts.push({ label: labelOf.get(repo) ?? 'repo', diff })
  }
  const merged = withContentDigest(
    withEmptyHint(
      mergeStructuralDiffs(
        {
          scope,
          taskId,
          fromRef: 'multi',
          toRef: 'WORKTREE',
          engine: 'baseline',
          status: usable.length === task.repos.length ? 'ok' : 'partial',
          // RFC-248: 前端拆前缀时用它，不自己猜 key 集合。
          repoKeys: allLabels,
        },
        parts,
      ),
      task.spaceKind,
    ),
  )
  if (isTerminalTaskStatus(task.status)) void reads.artifacts.writeStructuralDiff(storeKey, merged)
  return merged
}

/** RFC-239 — differentiate the "nothing here" states: a scratch-space task with
 *  no git-visible change reads very differently from a repo task that modified
 *  nothing (the former confused users into thinking the analysis broke). Only
 *  stamped when the diff is genuinely empty. */
function withEmptyHint(diff: StructuralDiff, spaceKind: string): StructuralDiff {
  if (diff.files.length > 0 || diff.dependencyChanges.length > 0) return diff
  return { ...diff, emptyHint: spaceKind === 'scratch' ? 'scratch-space' : 'no-changes' }
}

/** RFC-239 §3.6 — stamp the canonical content digest on every task-scope
 *  response (live or stored; pre-RFC-239 stored artifacts get it backfilled on
 *  read). The narrative freezes the digest it generated from; the frontend only
 *  ever compares those two backend-computed values. */
function withContentDigest(diff: StructuralDiff): StructuralDiff {
  if (diff.contentDigest !== undefined) return diff
  return { ...diff, contentDigest: computeContentDigest(diff) }
}

type ResolvedTask = TaskInsightSnapshot

/** RFC-730: the node runs a scope reads: the node scope compares the task's runs, the wrapper scope reads the one it
 *  names, the task scope none. */
function nodeRunsRead(
  scope: StructuralScope,
  nodeRunId: string | undefined,
): TaskInsightSnapshotInclude {
  if (scope === 'node') return { nodeRuns: true }
  return scope === 'wrapper' && nodeRunId !== undefined ? { nodeRuns: { id: nodeRunId } } : {}
}

/** RFC-730: the node runs a node / wrapper scope read (the snapshot carries them when asked). */
function nodeRunsOf(task: ResolvedTask): readonly TaskInsightNodeRun[] {
  return task.nodeRuns ?? []
}

/** RFC-370 §10 V16 — a per-node / per-wrapper diff of a terminal generation is
 *  stored too, so browsing nodes of a finished task never wakes its volume. */
function persistScoped(
  reads: ResolvedCodeReviewReads,
  key: StructuralDiffArtifactKey,
  diff: StructuralDiff,
  deepOpts: DeepOpts | undefined,
): StructuralDiff {
  if (key.generation !== null && deepOpts?.mode !== 'deep')
    void reads.artifacts.writeStructuralDiff(key, diff).catch(() => undefined)
  return diff
}

/** Per-node structural diff: what did this specific node run change? */
async function getNodeStructuralDiff(
  reads: ResolvedCodeReviewReads,
  task: ResolvedTask,
  nodeRunId: string | undefined,
  deepOpts?: DeepOpts,
): Promise<StructuralDiff> {
  if (nodeRunId === undefined || nodeRunId === '') {
    throw new ValidationError(
      'structural-node-run-required',
      `structural-diff scope 'node' requires a 'nodeRunId' query param`,
    )
  }
  const rows = nodeRunsOf(task)
  const storeKey: StructuralDiffArtifactKey = {
    taskId: task.taskId,
    scope: 'node',
    nodeRunId,
    generation: task.generation,
  }

  // RFC-089 P3 — multi-repo node scope: resolve + compute per repo (reusing the
  // single-repo resolveNodeScope over each repo's column via perRepoNodeRuns),
  // then merge. Wrapper structural scope still requires a single root repo;
  // this branch consumes the node's per-repository snapshots.
  if (!isSingleRootRepository(task.repos.map((repo) => repo.mountPath))) {
    if (!rows.some((r) => r.id === nodeRunId)) {
      throw new NotFoundError(
        'node-run-not-found',
        `node run '${nodeRunId}' not found in task '${task.taskId}'`,
      )
    }
    const stored = await storedFirst(
      reads,
      storeKey,
      reads.content.bind(workspaceRefOrNull(task.worktreePath)),
      deepOpts,
    )
    if (stored !== null) return stored
    const parts: Array<{ label: string; diff: StructuralDiff }> = []
    let hadSnapshot = false
    let hadError = false
    const nodeLabels = canonicalRepoKeys(task.repos)
    for (const [repoIdx, repo] of task.repos.entries()) {
      const res = resolveNodeScope(perRepoNodeRuns([...rows], repo.mountPath), nodeRunId)
      if (res.kind !== 'between' && res.kind !== 'to-worktree') continue // node didn't write this repo
      hadSnapshot = true
      const content = reads.content.bind(workspaceRefOrNull(repo.worktreePath))
      if ((await content.presence()) !== 'git') {
        hadError = true
        continue
      }
      const label = nodeLabels[repoIdx] ?? 'repo'
      try {
        const diff = await withDeep(reads.deep, deepOpts, content, () =>
          res.kind === 'between'
            ? computeBetweenRefs({
                taskId: task.taskId,
                scope: 'node',
                nodeRunId,
                worktreePath: repo.worktreePath,
                fromRef: res.fromRef,
                toRef: res.toRef,
                content,
              })
            : computeFromWorktree({
                taskId: task.taskId,
                scope: 'node',
                nodeRunId,
                worktreePath: repo.worktreePath,
                fromRef: res.fromRef,
                content,
              }),
        )
        parts.push({ label, diff })
      } catch {
        hadError = true
      }
    }
    if (parts.length === 0) {
      // A snapshot existed somewhere but nothing computed → pruned; otherwise the
      // node simply wrote no repo → readonly. Mirrors the single-repo codes.
      return hadSnapshot
        ? emptyNodeDiff(task.taskId, nodeRunId, 'snapshot-pruned', 'pruned')
        : emptyNodeDiff(task.taskId, nodeRunId, 'readonly-node-no-snapshot')
    }
    const merged = mergeStructuralDiffs(
      {
        scope: 'node',
        taskId: task.taskId,
        nodeRunId,
        fromRef: 'multi',
        toRef: 'WORKTREE',
        engine: 'baseline',
        status: hadError ? 'partial' : 'ok',
      },
      parts,
    )
    return hadError ? merged : persistScoped(reads, storeKey, merged, deepOpts)
  }

  // Single root repository — unchanged.
  // A git-wrapper node selected in the per-node picker → use its recorded
  // baseline (the wrapper's diff is baseline → worktree, not a snapshot pair).
  const target = rows.find((r) => r.id === nodeRunId)
  if (target !== undefined && target.wrapperBaseline !== null) {
    return getWrapperStructuralDiff(reads, task, nodeRunId, deepOpts)
  }

  const res = resolveNodeScope(perRepoNodeRuns(rows, ''), nodeRunId)
  if (res.kind === 'not-found') {
    throw new NotFoundError(
      'node-run-not-found',
      `node run '${nodeRunId}' not found in task '${task.taskId}'`,
    )
  }
  if (res.kind === 'readonly') {
    // Readonly / non-write node correctly contributes nothing.
    return emptyNodeDiff(task.taskId, nodeRunId, 'readonly-node-no-snapshot')
  }
  const worktreePath = task.worktreePath
  const content = reads.content.bind(workspaceRefOrNull(worktreePath))
  const stored = await storedFirst(reads, storeKey, content, deepOpts)
  if (stored !== null) return stored
  if ((await content.presence()) !== 'git') {
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${task.worktreePath}' is unavailable (missing or no longer a git repository); cannot compute structural diff`,
      'gone',
    )
  }
  const resolution = res
  try {
    const diff = await withDeep(reads.deep, deepOpts, content, () =>
      resolution.kind === 'between'
        ? computeBetweenRefs({
            taskId: task.taskId,
            scope: 'node',
            nodeRunId,
            worktreePath,
            fromRef: resolution.fromRef,
            toRef: resolution.toRef,
            content,
          })
        : computeFromWorktree({
            taskId: task.taskId,
            scope: 'node',
            nodeRunId,
            worktreePath,
            fromRef: resolution.fromRef,
            content,
          }),
    )
    return persistScoped(reads, storeKey, diff, deepOpts)
  } catch (error) {
    // An older task image cannot answer at all: that is not a pruned snapshot.
    if (error instanceof DomainError && error.category === 'gone') throw error
    // Snapshot objects pruned by a post-GC `git gc` — surface gracefully.
    return emptyNodeDiff(task.taskId, nodeRunId, 'snapshot-pruned', 'pruned')
  }
}

function emptyNodeDiff(
  taskId: string,
  nodeRunId: string,
  degradedReason: string,
  status: StructuralDiff['status'] = 'ok',
  scope: StructuralScope = 'node',
): StructuralDiff {
  return {
    scope,
    taskId,
    nodeRunId,
    fromRef: '',
    toRef: '',
    engine: 'baseline',
    status,
    degradedReason,
    files: [],
    dependencyChanges: [],
    impact: [],
    classEdges: [],
    summary: computeSummary([], []),
  }
}

// RFC-730: the git wrapper's recorded baseline arrives decoded in the snapshot's node runs (`wrapperBaseline`); the
// decode (`parseWrapperGitBaseline` here, `readWrapperGitBaseline` in task execution's public queries) left with it.

/** Per-wrapper structural diff: what did a git-wrapper's inner scope change?
 *  fromRef = the wrapper's recorded baseline commit; toRef = the worktree. */
async function getWrapperStructuralDiff(
  reads: ResolvedCodeReviewReads,
  task: ResolvedTask,
  nodeRunId: string | undefined,
  deepOpts?: DeepOpts,
): Promise<StructuralDiff> {
  if (nodeRunId === undefined || nodeRunId === '') {
    throw new ValidationError(
      'structural-node-run-required',
      `structural-diff scope 'wrapper' requires a 'nodeRunId' query param`,
    )
  }
  if (!isSingleRootRepository(task.repos.map((repo) => repo.mountPath))) {
    throw new ValidationError(
      'structural-wrapper-scope-multi-repo-unsupported',
      `per-wrapper structural diff is single-repo only in v1`,
    )
  }
  const row = nodeRunsOf(task).find((run) => run.id === nodeRunId)
  if (row === undefined) {
    throw new NotFoundError(
      'node-run-not-found',
      `node run '${nodeRunId}' not found in task '${task.taskId}'`,
    )
  }
  const baseline = row.wrapperBaseline
  if (baseline === null) {
    throw new ValidationError(
      'structural-wrapper-not-git',
      `node run '${nodeRunId}' is not a git-wrapper with a recorded baseline commit`,
    )
  }
  const worktreePath = task.worktreePath
  const content = reads.content.bind(workspaceRefOrNull(worktreePath))
  const storeKey: StructuralDiffArtifactKey = {
    taskId: task.taskId,
    scope: 'wrapper',
    nodeRunId,
    generation: task.generation,
  }
  const stored = await storedFirst(reads, storeKey, content, deepOpts)
  if (stored !== null) return stored
  if ((await content.presence()) !== 'git') {
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${task.worktreePath}' is unavailable (missing or no longer a git repository); cannot compute structural diff`,
      'gone',
    )
  }
  try {
    const diff = await withDeep(reads.deep, deepOpts, content, () =>
      computeFromWorktree({
        taskId: task.taskId,
        scope: 'wrapper',
        nodeRunId,
        worktreePath,
        fromRef: baseline,
        content,
      }),
    )
    return persistScoped(reads, storeKey, diff, deepOpts)
  } catch (error) {
    if (error instanceof DomainError && error.category === 'gone') throw error
    return emptyNodeDiff(task.taskId, nodeRunId, 'snapshot-pruned', 'pruned', 'wrapper')
  }
}
