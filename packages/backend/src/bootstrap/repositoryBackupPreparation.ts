import { createSecretBox } from '@/platform/crypto/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { Paths } from '@/platform/configuration/installationPaths'
import { composeRepositoryWorkspacePorts } from './repositoryWorkspacePorts'
import {
  composeRepositoryWorkspaceStore,
  composeRepositoryWorkspaceOperations,
} from '@/modules/source-control/composition'

export function composeRepositoryBackupPreparation(db: PersistenceDb) {
  return composeRepositoryWorkspaceOperations(
    composeRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
    createSecretBox(Paths.secretKeyFile),
  ).backupPreparation
}
