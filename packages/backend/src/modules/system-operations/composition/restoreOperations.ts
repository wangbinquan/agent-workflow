// RFC-715 — assembly of the restore operation for a standalone installation (the mechanism lives in
// `infrastructure/local/localRestoreOperations.ts`; composition only hands it out).
export {
  createLocalRestoreOperations as composeLocalRestoreOperations,
  createLocalRestorePlanner as composeLocalRestorePlanner,
  createLocalRestoreOperationCommands as composeLocalRestoreOperationCommands,
  lazyLocalRestoreOperations,
  withRestoreArtifactVerifier,
  type LocalRestoreOperationCommands,
  type LocalRestoreOperationsInput,
} from '../infrastructure/local/localRestoreOperations'
