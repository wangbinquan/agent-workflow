// RFC-727 (RFC-294 W5 step two, lower half, two) — the engine's repository mount. The drive's execution state holds one
// per task repository and hands it to every engine port that works on the canonical worktrees; a
// wrapper body's mounts are built from its isolation handle. Its references are Source Control's opaque references,
// minted once where the drive loads the task's mounts (`infrastructure/taskEngineApplicationPersistence.ts`) or
// synthesizes the one of a task without mount rows (`infrastructure/taskRepositorySurface.ts`): a drive runs only after
// its repository preparation answered `ready`, so the task root — and every mount worktree derived from it — is bound.
// The repository reference keeps the stored spelling: a mount-less legacy task's synthesized mount falls back to `''`
// when its stored source has no path (`platform/persistence/taskRepositorySurface.ts`).
// The platform's `TaskRepositoryMount` stays the creation path's and the DTO's shape.
import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskRepositoryMount } from '../../domain/taskRepository'

export interface TaskEngineMount extends Omit<TaskRepositoryMount, 'repoPath' | 'worktreePath'> {
  readonly repoPath: RepositoryRef | ''
  readonly worktreePath: WorkspaceRef
}
