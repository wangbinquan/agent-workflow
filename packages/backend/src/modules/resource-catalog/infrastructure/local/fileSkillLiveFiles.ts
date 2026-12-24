import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { safeJoin } from '@/platform/workspace/local/safePath'

import type { SkillLiveFiles } from '../../application/skills/ports'
import { skillFilesAbs } from '../legacy/skillIdentityPaths'
import {
  fileSkillReferencePath,
  fileSkillTreeReference,
  readFileSkillReference,
} from './fileSkillReferences'

/** A standalone deployment's live tree: files under the app home, or the rows a converted database still keeps. */
export function createFileSkillLiveFiles(appHome: string, db: PersistenceDb): SkillLiveFiles {
  return Object.freeze({
    async has(skillId, path) {
      const reference = await fileSkillTreeReference(db, skillId)
      const root =
        reference?.kind === 'local-file'
          ? fileSkillReferencePath(appHome, reference)
          : skillFilesAbs(appHome, skillId)
      const target = safeJoin(root, path)
      if (reference?.kind === 'local-file') return existsSync(target)
      // A live tree still kept as rows, as a converted database leaves it.
      const live = await readFileSkillReference(appHome, db, reference)
      const name = relative(root, target).split(sep).join('/')
      return live?.nodes.some((node) => node.path === name) ?? false
    },
    isMain: (skillId, path) => resolvesToMain(skillFilesAbs(appHome, skillId), path),
  } satisfies SkillLiveFiles)
}

/**
 * Names the lexical check cannot see, because they meet only on the file system: APFS folding `ſKILL.md` (U+017F)
 * onto SKILL.md's inode, or a symbolic link that points at it. Real paths first, then device and inode. On a file
 * system that keeps case these are different files.
 */
function resolvesToMain(root: string, path: string): boolean {
  const main = join(root, 'SKILL.md')
  let target: string
  try {
    target = safeJoin(root, path)
  } catch {
    return false
  }
  try {
    if (realpathSync(target) === realpathSync(main)) return true
  } catch {
    // One of them is not there yet; the inodes decide.
  }
  try {
    const [found, original] = [statSync(target), statSync(main)]
    return found.dev === original.dev && found.ino === original.ino
  } catch {
    // Nothing on disk to meet.
    return false
  }
}
