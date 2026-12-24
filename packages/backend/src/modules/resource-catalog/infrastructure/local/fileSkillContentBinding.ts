import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillContentBinding } from '../../application/ports/skillContentBinding'
import { createFileSkillContentReader } from './fileSkillContentReader'
import { createFileSkillVersionContentReader } from './fileSkillVersionContentReader'
import { createFileSkillVersionPresenceQueries } from './fileSkillVersionPresenceQueries'
import { createFileSkillSnapshotInspector } from './fileSkillSnapshotInspector'
import { createFileSkillLifecycleContentStore } from './fileSkillLifecycleContentStore'
import { createFileSkillLiveFiles } from './fileSkillLiveFiles'
import { createFileSkillVersionContentStore } from './fileSkillVersionContentStore'
import { createFileSkillCreationContentStore } from './fileSkillCreationContentStore'
import { createFileSkillDeletionContentStore } from './fileSkillDeletionContentStore'
import { createFileSkillVersionRecoveryContentStore } from './fileSkillVersionRecoveryContentStore'
import { createFileSkillIdentityInspector } from './fileSkillIdentityInspector'
import { createFileSkillTreeContentStore } from './fileSkillTreeContentStore'
import { createFileSkillPackageContentReader } from './fileSkillPackageContentReader'

/** A selects this complete local profile binding, including converted references. */
export function createFileSkillContentBinding(db: PersistenceDb, appHome: string) {
  return Object.freeze({
    rootReference: appHome,
    contentKind: 'local-file' as const,
    content: createFileSkillContentReader(appHome, db),
    versionReader: createFileSkillVersionContentReader(appHome, db),
    versionPresence: createFileSkillVersionPresenceQueries(appHome, db),
    snapshotInspector: createFileSkillSnapshotInspector(appHome, db),
    lifecycleContent: createFileSkillLifecycleContentStore(appHome, db),
    versionContent: createFileSkillVersionContentStore(appHome, db),
    liveFiles: createFileSkillLiveFiles(appHome, db),
    creationContent: createFileSkillCreationContentStore(appHome),
    deletionContent: createFileSkillDeletionContentStore(appHome, db),
    versionRecovery: createFileSkillVersionRecoveryContentStore(appHome),
    identityInspector: createFileSkillIdentityInspector(appHome),
    treeContent: createFileSkillTreeContentStore(appHome, db),
    packageContent: createFileSkillPackageContentReader(appHome, db),
  } satisfies SkillContentBinding)
}
