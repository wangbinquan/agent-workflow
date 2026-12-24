import type { SkillVersionPresenceQueries } from '../skills/contentAvailability'
import type { SkillContentReader } from '../skills/contentReader'
import type { SkillCreationContentStore } from '../skills/creationContentStore'
import type { SkillDeletionContentStore } from '../skills/deletionContentStore'
import type { SkillIdentityInspector } from '../skills/identityInspector'
import type {
  SkillLifecycleContentStore,
  SkillSnapshotInspector,
} from '../skills/lifecycleContentStore'
import type { SkillPackageContentReader } from '../skills/packageContentReader'
import type { SkillLiveFiles } from '../skills/ports'
import type { SkillTreeContentStore } from '../skills/treeContentStore'
import type { SkillVersionContentReader } from '../skills/versionContentReader'
import type { SkillVersionContentStore } from '../skills/versionContentStore'
import type { SkillVersionRecoveryContentStore } from '../skills/versionRecoveryContentStore'
import type { SkillContentKind } from './skillMutation'

/**
 * Where a deployment keeps skill content. One complete selection serves editing, availability and restart recovery. It
 * is handed on whole and read by member: a binding may inherit its members, and a spread copy would lose them.
 */
export interface SkillContentBinding {
  /** Logical namespace for the owner's existing persisted content references. */
  readonly rootReference: string
  /** Where the content lies. Every write records it, and a restart picks the stores by the record. */
  readonly contentKind: SkillContentKind
  readonly content: SkillContentReader
  readonly versionReader: SkillVersionContentReader
  readonly versionPresence: SkillVersionPresenceQueries
  readonly snapshotInspector: SkillSnapshotInspector
  readonly lifecycleContent: SkillLifecycleContentStore
  readonly versionContent: SkillVersionContentStore
  readonly liveFiles: SkillLiveFiles
  readonly creationContent: SkillCreationContentStore
  readonly deletionContent: SkillDeletionContentStore
  readonly versionRecovery: SkillVersionRecoveryContentStore
  readonly identityInspector: SkillIdentityInspector
  readonly packageContent: SkillPackageContentReader
  /** RFC-370 §10 V20: strict version trees and fusion candidates (RFC-525: required — both bindings give it). */
  readonly treeContent: SkillTreeContentStore
}
