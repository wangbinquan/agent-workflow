// What git reports of a merge, by class; no execution or filesystem effects.
export type MergeConflictType =
  | 'content'
  | 'modify-delete'
  | 'rename-delete'
  | 'binary'
  | 'submodule'
  /** Listed by git, but of none of the classes above: renamed to two names, a file where the other side has a folder, … */
  | 'unrecognized'

export interface MergeConflictEntry {
  /** Per-repo worktree dir name (multi-repo disambiguation). */
  mountPath: string
  /** Conflicted path relative to that repo root. */
  path: string
  type: MergeConflictType
}

export type MergeConflictManifest = MergeConflictEntry[]
