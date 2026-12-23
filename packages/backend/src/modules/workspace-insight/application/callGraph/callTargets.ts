// RFC-085 T3 — worktree-backed call-target expansion.
//
// Wraps the pure `expandMethod` with worktree I/O: a cached, shallow class→file
// index over the whole repo (so the chain can穿透 into unchanged files) + a
// path-safe file reader. The index is cheap (regex over decl lines) and cached
// per worktree path. Best-effort by design.
//
// RFC-370 §10 V16 — the index and the file reads come from the selected
// revision content (the native worktree, or a hosted task volume).
//
// RFC-730 — a running task's index is keyed by the content's snapshot identity: a
// worktree whose content changed (the task's agent edits it) is indexed afresh when
// the identity is next read (at most `CONTENT_IDENTITY_REUSE_MS` later) instead of
// serving the stale index for good. A finished task's index is keyed by its
// generation and reads no identity (its content no longer changes, and the identity
// costs a `git status` plus hashing). The task is task execution's insight snapshot.

import {
  workspaceRefOrNull,
  type WorkspaceContentSnapshotRef,
} from '@/modules/source-control/public/types'
import { isSingleRootRepository, type CallTarget } from '@agent-workflow/shared'
import type { TaskInsightSnapshotQuery } from '@/modules/task-execution/public/types'
import {
  type RepositoryClassIndex,
  type RepositoryRevisionContent,
  type RepositoryRevisionContentFactory,
} from '@/modules/source-control/public/participants'
import { DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import { resolveLang } from '../../domain/lang/languages'
import { expandMethod, type ExpandCtx } from '../../engine/callGraph/expandMethod'

const MAX_FILE_BYTES = 2_000_000
/**
 * RFC-730: how long a running task's content identity is reused. Reading it costs a `git status` and a hash of every
 * dirty file, and the sequence view expands up to 80 callees one request after another: within this window they share
 * one read. An index is therefore at most this much older than the content (hosted content answers reads from a memo of
 * the same length, so there up to twice as much).
 */
const CONTENT_IDENTITY_REUSE_MS = 5_000

/**
 * RFC-730: what a root's cached index is filed under — a finished task's generation, else the content's snapshot
 * identity.
 */
export type CallGraphIndexVersion = WorkspaceContentSnapshotRef | `generation:${string}`

/**
 * RFC-709 (RFC-294 S20, workspace-insight): the class→file index per worktree root. Its data source is the worktree
 * itself (the files under the app home, or a hosted task volume), so each deployment profile builds one instance and
 * states it in its host state (`DeploymentSelections.hostState`): the source and candidate provider applications of one
 * daemon read the same worktrees and share it, and the profile's own workspace maintenance filesystem invalidates it
 * when it removes a worktree. Profiles composed separately (tests) each have their own.
 *
 * RFC-730: each root keeps one index, the one built for the version it was asked with; another version (the content
 * changed, or the task finished again) builds afresh and replaces it — one entry per root, as before.
 */
export interface CallGraphIndexCache {
  /** RFC-730: a running task's content identity, read at most once per root within `CONTENT_IDENTITY_REUSE_MS`
   *  (concurrent and following requests share the read). A failed read is not kept. */
  identityFor(
    root: string,
    content: Pick<RepositoryRevisionContent, 'snapshot'>,
  ): Promise<WorkspaceContentSnapshotRef>
  /** Build (and cache per worktree, for its version) the class→file index by shallow-scanning every source file's
   *  declaration lines. A failed build is not cached. */
  classIndexFor(
    root: string,
    version: CallGraphIndexVersion,
    content: RepositoryRevisionContent,
  ): Promise<RepositoryClassIndex>
  /** Drop a worktree's cached index and identity (e.g. after it changes/GCs). */
  invalidate(root: string): void
}

export function createCallGraphIndexCache(
  options: { readonly now?: () => number } = {},
): CallGraphIndexCache {
  // Monotonic: a wall clock set back would stretch the reuse window.
  const now = options.now ?? (() => performance.now())
  const identities = new Map<
    string,
    { readonly at: number; readonly identity: Promise<WorkspaceContentSnapshotRef> }
  >()
  const indexes = new Map<
    string,
    {
      readonly version: CallGraphIndexVersion
      readonly index: Promise<RepositoryClassIndex>
    }
  >()
  return {
    identityFor(root, content) {
      const at = now()
      const known = identities.get(root)
      if (known !== undefined && at - known.at < CONTENT_IDENTITY_REUSE_MS) return known.identity
      const entry = { at, identity: content.snapshot() }
      identities.set(root, entry)
      entry.identity.catch(() => {
        if (identities.get(root) === entry) identities.delete(root)
      })
      return entry.identity
    },
    classIndexFor(root, version, content) {
      const cached = indexes.get(root)
      if (cached !== undefined && cached.version === version) return cached.index
      const built = content.classIndex()
      const entry = { version, index: built }
      indexes.set(root, entry)
      built.catch(() => {
        if (indexes.get(root) === entry) indexes.delete(root)
      })
      return built
    },
    invalidate(root) {
      identities.delete(root)
      indexes.delete(root)
    },
  }
}

/** Path-safe reader: only text files inside the worktree. */
function makeReader(content: RepositoryRevisionContent): (p: string) => Promise<string | null> {
  return async (p) => {
    const read = await content.readWorktree({ path: p, maxBytes: MAX_FILE_BYTES })
    return read.kind === 'text' ? read.content : null
  }
}

/** Build an ExpandCtx over a worktree directory (testable seam). RFC-730: a finished task's index is filed under its
 *  generation; a running task's under the content's snapshot identity, read before the build: an index of earlier bytes
 *  is never filed under a later identity (one of later bytes under an earlier identity is rebuilt at the next read). */
export async function worktreeExpandCtx(
  callGraphIndex: CallGraphIndexCache,
  root: string,
  content: RepositoryRevisionContent,
  generation: string | null = null,
): Promise<ExpandCtx> {
  const version: CallGraphIndexVersion =
    generation !== null
      ? `generation:${generation}`
      : await callGraphIndex.identityFor(root, content)
  return {
    readFile: makeReader(content),
    classIndex: await callGraphIndex.classIndexFor(root, version, content),
    grammarFor: resolveLang,
    maxBytes: MAX_FILE_BYTES,
  }
}

/**
 * RFC-089 P4 — split a (possibly repo-label-prefixed) call-chain ref into its
 * repo dir + the in-repo ref. In a multi-repo task the graph's refs are
 * `${mountPath}/${filePath}#${qn}` (mergeStructuralDiffs prefixes them);
 * call expansion must run in THAT repo's worktree against the UN-prefixed ref.
 * Longest matching `${dir}/` prefix wins; no match → `{ dir: null, innerRef }`.
 * Pure (exported for tests).
 */
export function splitRepoRef(
  repoDirs: readonly string[],
  ref: string,
): { dir: string | null; innerRef: string } {
  let best: string | null = null
  for (const dir of repoDirs) {
    if (dir !== '' && ref.startsWith(`${dir}/`) && (best === null || dir.length > best.length)) {
      best = dir
    }
  }
  return best === null
    ? { dir: null, innerRef: ref }
    : { dir: best, innerRef: ref.slice(best.length + 1) }
}

/** Re-apply a repo label to one id segment (before `#` for refs / `::` for
 *  ownerClass) so the next lazy expand resolves back to the same repo. */
function prefixSeg(label: string, id: string, delim: string): string {
  const i = id.indexOf(delim)
  return i < 0 ? `${label}/${id}` : `${label}/${id.slice(0, i)}${id.slice(i)}`
}

function reprefixTarget(label: string, t: CallTarget): CallTarget {
  return {
    ...t,
    ref: t.ref !== undefined ? prefixSeg(label, t.ref, '#') : undefined,
    ownerClass: t.ownerClass !== undefined ? prefixSeg(label, t.ownerClass, '::') : undefined,
  }
}

/** Resolve the task's worktree + expand one method's direct callees. */
export async function getCallTargets(
  callGraphIndex: CallGraphIndexCache,
  tasks: TaskInsightSnapshotQuery,
  taskId: string,
  methodRef: string,
  /** RFC-370 §10 V16 — the selected revision content (RFC-725: required; the assembly always gave it). */
  revisionContent: RepositoryRevisionContentFactory,
): Promise<CallTarget[]> {
  // RFC-730: the task insight snapshot (a mount-less task reads as its one root repository, as the read model did).
  const workspace = await tasks.find(taskId)
  if (workspace === null) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }

  // Single root: expand against the task worktree with the ref as-is. Other
  // layouts (RFC-089 P4): the ref is `${mountPath}/…`, so pick that repo's worktree
  // and strip the prefix before expanding, then re-prefix the results so the
  // chain keeps resolving within the same repo on the next click.
  let worktreePath = workspace.worktreePath
  let innerRef = methodRef
  let label: string | null = null
  const mounts = workspace.repos.length === 0 ? [''] : workspace.repos.map((repo) => repo.mountPath)
  if (!isSingleRootRepository(mounts)) {
    const split = splitRepoRef(mounts, methodRef)
    if (split.dir === null) {
      throw new NotFoundError(
        'call-target-repo-unresolved',
        `call-chain ref '${methodRef}' does not match any repo in task '${taskId}'`,
      )
    }
    const repo = workspace.repos.find((candidate) => candidate.mountPath === split.dir)!
    worktreePath = repo.worktreePath
    innerRef = split.innerRef
    label = split.dir
  }

  // RFC-726: the public signature spells an unbound reference `null` (the text keeps the stored spelling).
  const content = revisionContent.bind(workspaceRefOrNull(worktreePath))
  if ((await content.presence()) !== 'git') {
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${worktreePath}' is unavailable (missing or no longer a git repository); cannot expand call chain`,
      'gone',
    )
  }
  const ctx = await worktreeExpandCtx(callGraphIndex, worktreePath, content, workspace.generation)
  const targets = await expandMethod(innerRef, ctx)
  return label === null ? targets : targets.map((t) => reprefixTarget(label, t))
}
