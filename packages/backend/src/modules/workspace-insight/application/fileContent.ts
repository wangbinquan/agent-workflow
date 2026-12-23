// RFC-239 §3.5 — full-text file content for the markdown rendered-diff view.
// `MarkdownDiffView` needs COMPLETE left/right documents; the unified patch
// cannot reconstruct them, and the pre-existing file API only serves the
// worktree (after) side.
//
// Two hard requirements from the design gate:
//   - P0-2: rename-aware sides — base reads `basePath ?? path` (the caller
//     passes the structural diff's `renamedFrom`), and BOTH sides answer a
//     missing file with 200 `{exists:false}` (a pure add has no base side, a
//     pure delete has no worktree side; neither is an error).
//   - P0-3: the worktree side must not check-then-reopen (the resident
//     `readWorktreeFile` pattern) — a live agent can swap a symlink between
//     the containment check and the read. We open FIRST (O_NOFOLLOW on the
//     already-realpath'd target), then verify regular-file/size/NUL on the
//     file handle and read from that same handle.

import { workspaceRefOrNull } from '@/modules/source-control/public/types'
import { basename } from 'node:path'
import { canonicalRepoKeys, isSingleRootRepository, parseRepoKeyWire } from '@agent-workflow/shared'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type { TaskInsightSnapshotQuery } from '@/modules/task-execution/public/types'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { MAX_ANALYZE_BYTES } from '../engine/structuralDiff/baseline'
import type { FileContentResult } from './ports/taskWorkspaceInsight'

/** Same ceiling as the structural analyzer (1.5 MiB) — beyond it the rendered
 *  view falls back to the textual diff anyway. */
export const FILE_CONTENT_MAX_BYTES = MAX_ANALYZE_BYTES

// RFC-725: `openContainedFile` (the standalone contained read under this ceiling) left with its last production reader;
// the worktree side reads through the selected revision content (Source Control's local one is built on the same
// `openContainedFileWithin`).

export interface FileContentDeps {
  /** RFC-370 §10 V16 — the selected revision content. RFC-725: required (the assembly always gave it). */
  readonly content: RepositoryRevisionContentFactory
}

/**
 * One side of a task file for the rendered diff. Non-single-root layouts select the
 * repo by canonical label (same labels the diff markers / structural prefixes
 * carry); single-root tasks may omit `repo`. RFC-730: the task is task execution's
 * insight snapshot (a mount-less task reads as its one root repository, as the
 * worktree locator's empty mount list did).
 */
export async function getTaskFileContent(
  tasks: TaskInsightSnapshotQuery,
  taskId: string,
  q: { path: string; side: 'base' | 'worktree'; basePath?: string; repo?: string },
  deps: FileContentDeps,
): Promise<FileContentResult> {
  if (q.path === '') {
    throw new ValidationError('file-content-missing-path', 'path query param required')
  }
  const task = await tasks.find(taskId)
  if (task === null) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }

  let worktreePath = task.worktreePath
  let baseCommit = task.baseCommit
  const mounts = task.repos.length === 0 ? [''] : task.repos.map((repo) => repo.mountPath)
  if (!isSingleRootRepository(mounts)) {
    if (q.repo === undefined || q.repo === '') {
      throw new ValidationError(
        'file-content-repo-required',
        'repo query param required for a multi-repo task',
      )
    }
    const labels = canonicalRepoKeys(task.repos)
    // RFC-258 (gate F-04): the ROOT repo's canonical key is '' which a query
    // param cannot carry — accept its RFC-248 wire alias '.' here too, so the
    // source viewer can read root-repo files in a multi-repo task.
    const idx = labels.indexOf(parseRepoKeyWire(q.repo))
    const repo = idx >= 0 ? task.repos[idx] : undefined
    if (repo === undefined) {
      throw new NotFoundError('file-content-repo-not-found', `repo '${q.repo}' not found`)
    }
    worktreePath = repo.worktreePath
    baseCommit = repo.baseCommit
  }

  // RFC-726: the public signature spells an unbound reference `null`.
  const content = deps.content.bind(workspaceRefOrNull(worktreePath))

  if (q.side === 'base') {
    if (baseCommit === null || baseCommit === '') {
      throw new DomainError(
        'task-no-base-commit',
        `task '${taskId}' has no base commit recorded; cannot read the base side`,
        'conflict',
      )
    }
    // basePath ?? path: a renamed file's base side lives at its OLD path
    // (design gate P0-2) — the caller passes the structural renamedFrom.
    const basePath = q.basePath ?? q.path
    const blob = (
      await content.readRevision({
        rev: baseCommit,
        paths: [basePath],
        maxBytes: FILE_CONTENT_MAX_BYTES,
      })
    ).get(basePath) ?? { kind: 'absent' as const }
    if (blob.kind === 'absent') return { exists: false }
    if (blob.kind === 'oversized') {
      throw new DomainError(
        'file-content-oversized',
        'file exceeds the rendered-view limit',
        'payload-too-large',
      )
    }
    if (blob.kind === 'binary' || blob.content.includes('\x00')) {
      throw new DomainError(
        'file-content-binary',
        'binary file has no rendered view',
        'unsupported-media-type',
      )
    }
    return { exists: true, content: blob.content, size: blob.size }
  }

  const read = await content.readWorktree({ path: q.path, maxBytes: FILE_CONTENT_MAX_BYTES })
  switch (read.kind) {
    case 'text':
      return { exists: true, content: read.content, size: read.size }
    case 'absent':
      return { exists: false }
    case 'outside':
      throw new ValidationError(
        'file-content-path-escapes',
        `path '${basename(q.path)}' resolves outside the worktree`,
      )
    case 'oversized':
      throw new DomainError(
        'file-content-oversized',
        'file exceeds the rendered-view limit',
        'payload-too-large',
      )
    case 'binary':
      throw new DomainError(
        'file-content-binary',
        'binary file has no rendered view',
        'unsupported-media-type',
      )
  }
}
