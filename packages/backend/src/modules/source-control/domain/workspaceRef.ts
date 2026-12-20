// RFC-726 (RFC-294 W5 step two, lower half, one): workspace and repository references are opaque outside Source Control.
// The brand is type-only — at runtime a reference is the string it always was (a host path in a standalone deployment, a
// `cs-workspace:` reference in a hosted one) — so stored values, digests, DTOs and helper command arguments keep their
// bytes. Public signatures spell an unbound reference `null` (the reclamation participant, which is handed the task row's
// record as it is, keeps the stored spelling `''`); records keep the stored spelling. Outside this module a reference is
// minted only where the RFC-726 guard names it: the task read's projection and the row mappers, the readers of the task
// DTO, the stored decodes, and the places a named invariant keeps a value bound (RFC-727).

declare const workspaceRefBrand: unique symbol
/** Where a task's (or a mount's) working copy lives, as only Source Control interprets it. */
export type WorkspaceRef = string & { readonly [workspaceRefBrand]: 'WorkspaceRef' }

declare const repositoryRefBrand: unique symbol
/** Where a mount's source repository (the clone its worktree was added from) lives, as only Source Control interprets it. */
export type RepositoryRef = string & { readonly [repositoryRefBrand]: 'RepositoryRef' }

/** A stored workspace reference for a public signature: `''` and NULL are both unbound (`null`). */
export function workspaceRefFromStored(value: string | null): WorkspaceRef | null {
  return value === null || value === '' ? null : (value as WorkspaceRef)
}

/** A branded reference in its stored spelling, as a public signature spells it (`''` → `null`); mints nothing. */
export function workspaceRefOrNull(ref: WorkspaceRef | ''): WorkspaceRef | null {
  return ref === '' ? null : ref
}

/** A stored workspace reference kept in its stored spelling (`''` stays `''`, the value is not touched). */
export function storedWorkspaceRef(value: string): WorkspaceRef | ''
export function storedWorkspaceRef(value: string | null): WorkspaceRef | '' | null
export function storedWorkspaceRef(value: string | null): WorkspaceRef | '' | null {
  return value as WorkspaceRef | '' | null
}

/** A stored repository reference kept in its stored spelling (`''` stays `''`, the value is not touched). */
export function storedRepositoryRef(value: string): RepositoryRef | ''
export function storedRepositoryRef(value: string | null): RepositoryRef | '' | null
export function storedRepositoryRef(value: string | null): RepositoryRef | '' | null {
  return value as RepositoryRef | '' | null
}

/**
 * A stored reference the caller's own invariant keeps bound: branded as it is (an empty value would pass on unchanged, as
 * before). RFC-727: each caller is named by the RFC-726 minting guard with its invariant — the drive's preparation gate
 * (the engine's task root and mount worktrees), a rollback plan entry's recorded pre-snapshot, the launch's upload rule
 * and collaboration's validated rollback plan. Its repository counterpart went with RFC-727: a repository reference is
 * carried in its stored spelling (`storedRepositoryRef`).
 */
export function boundWorkspaceRef(value: string): WorkspaceRef {
  return value as WorkspaceRef
}
