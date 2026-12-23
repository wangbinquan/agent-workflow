// RFC-730 (RFC-294 W4-E5 step one): what a bound workspace content is at one moment, and where an external indexer runs
// against it. Both are type-only brands, like the workspace reference (RFC-726): at runtime a snapshot identity is the
// 16-hex digest of HEAD, the porcelain status and every dirty file's content it always was, and an index target is the
// checkout path on this host — so cache keys, indexer launches and the hosted task-image answer keep their bytes. Only
// Source Control's content adapters mint them; a consumer keys caches by the one and hands the other to the indexer launch
// it does not interpret.

declare const workspaceContentSnapshotRefBrand: unique symbol
/** The identity of a workspace's content at one moment: equal identities, equal bytes (a cache key, never a path). */
export type WorkspaceContentSnapshotRef = string & {
  readonly [workspaceContentSnapshotRefBrand]: 'WorkspaceContentSnapshotRef'
}

declare const workspaceIndexTargetBrand: unique symbol
/** Where an external indexer process runs against the content (opaque: only the indexer launch interprets it). */
export type WorkspaceIndexTarget = string & {
  readonly [workspaceIndexTargetBrand]: 'WorkspaceIndexTarget'
}
