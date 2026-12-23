import { createDatabaseSkillContent } from '../databaseSkillContent'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  fileSkillTreeReference,
  fileSkillReferencePath,
  readFileSkillReference,
} from './fileSkillReferences'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SkillLifecycleContentStore } from '../../application/skills/lifecycleContentStore'

/** Original live reconciliation effects. */
export function createFileSkillLifecycleContentStore(
  appHome: string,
  db?: PersistenceDb,
): SkillLifecycleContentStore {
  return Object.freeze({
    async restoreLiveIfMissing(skillId, version) {
      const liveRef = await fileSkillTreeReference(appHome, db, skillId)
      if (!liveRef) return
      if (liveRef.kind === 'database-bytes') {
        if (!db) throw new Error('skill-entry-reader-unavailable')
        return createDatabaseSkillContent({ db }).lifecycleContent.restoreLiveIfMissing(
          skillId,
          version,
        )
      }
      const filesDir = fileSkillReferencePath(appHome, liveRef)
      if (existsSync(join(filesDir, 'SKILL.md'))) return
      const snapshot = await readFileSkillReference(
        appHome,
        db,
        await fileSkillTreeReference(appHome, db, skillId, version),
      )
      if (!snapshot) return
      rmSync(filesDir, { recursive: true, force: true })
      for (const file of snapshot.files) {
        const path = join(filesDir, file.path)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, file.bytes)
      }
    },
  } satisfies SkillLifecycleContentStore)
}
