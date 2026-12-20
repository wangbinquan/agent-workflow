// RFC-729 (RFC-294 W5 step three): development automation lays its scenes out (case, round, attempt) under its application
// root — the hosted shared volume's root reference, or the standalone app home — and stores none of them. The locations are
// Source Control's reference dialect (a `cs-workspace:` reference, a host path): this file is development automation's one
// derivation of the locations it hands Source Control's participants, as `taskMountPath` is task-execution's of a mount.
// The application root is its only bare input; every other location derives from a reference. Development automation's
// other paths under the same root (the seeds, the action storage root, frozen artifacts) stay plain strings: they never
// reach a branded member. Calls of these functions are mints for the RFC-726 guard (listed per calling file).
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { AutomationWorkspaceEffectsFactory } from './ports/automationWorkspaceEffects'

/** The application root the scenes live under: the hosted shared volume's root reference, else the standalone app home. */
export function applicationSceneRoot(
  factory: Pick<AutomationWorkspaceEffectsFactory, 'applicationRootReference'>,
  appHome: string,
): WorkspaceRef {
  return (factory.applicationRootReference ?? appHome) as WorkspaceRef
}

/** A scene location below `base` (the application root or another scene location). */
export function sceneLocation(
  factory: Pick<AutomationWorkspaceEffectsFactory, 'resolve'>,
  base: WorkspaceRef,
  ...segments: readonly string[]
): WorkspaceRef {
  return factory.resolve(base, ...segments) as WorkspaceRef
}

/** The scene location that holds `location`. */
export function sceneParent(
  factory: Pick<AutomationWorkspaceEffectsFactory, 'parent'>,
  location: WorkspaceRef,
): WorkspaceRef {
  return factory.parent(location) as WorkspaceRef
}
