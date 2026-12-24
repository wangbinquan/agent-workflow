import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import type { SkillContentBinding } from '../../application/ports/skillContentBinding'
import type { SkillContentKind } from '../../application/ports/skillMutation'
import { createDatabaseSkillContent } from './databaseSkillContent'
import { createFileSkillContentBinding } from '../local/fileSkillContentBinding'

/**
 * The stores a write recorded, for finishing it after a restart: files under `appHome`, or rows of this database.
 * Which of the two a deployment writes is its own choice; what an unfinished write used is in its record.
 */
export function skillContentOfKind(
  db: PersistenceDb,
  appHome: string,
): (kind: SkillContentKind) => SkillContentBinding {
  let files: SkillContentBinding | undefined
  let rows: SkillContentBinding | undefined
  return (kind) =>
    kind === 'local-file'
      ? (files ??= createFileSkillContentBinding(db, appHome))
      : (rows ??= createDatabaseSkillContent({ db }))
}
