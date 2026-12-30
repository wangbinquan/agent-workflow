import type { RepositoryBackupPreparation } from './ports/repositoryBackupPreparation'

/**
 * Composed on the first backup. A restore, a plan or a refusal needs none, and composing it writes `secret.key` where there
 * is none, while a command that refuses an installation says that nothing was changed (RFC-749).
 */
export function preparationOnFirstBackup(
  compose: () => RepositoryBackupPreparation | Promise<RepositoryBackupPreparation>,
): RepositoryBackupPreparation {
  let composed: RepositoryBackupPreparation | undefined
  return Object.freeze<RepositoryBackupPreparation>({
    async prepare(input) {
      composed ??= await compose()
      return await composed.prepare(input)
    },
  })
}
