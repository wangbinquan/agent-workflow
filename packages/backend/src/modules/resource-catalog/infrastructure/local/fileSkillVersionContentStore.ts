import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  fileSkillTreeReference,
  readFileSkillReference,
  fileSkillReferencePath,
} from './fileSkillReferences'
import { hashSkillTree } from '../databaseSkillTrees'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { realpathWriteInside, safeJoin } from '@/platform/workspace/local/safePath'
import { writeFileSkillTree } from './fileSkillTree'
import type {
  SkillVersionContentChange,
  SkillVersionContentStore,
  SkillVersionPublication,
} from '../../application/skills/versionContentStore'
import { assertRegularFileTree, hashRegularFileTree } from '../legacy/skillHash'
import { cleanupOpDirs, opStagedDir, swapInStaged } from '../legacy/skillFsPublish'
import {
  realDirectoryChainState,
  skillFilesAbs,
  skillRootAbs,
  skillVersionAbs,
} from '../legacy/skillIdentityPaths'

/** Original local pre-commit cleanup, also used by old serialized journal callers. */
export function abortFileSkillVersionPublication(publication: SkillVersionPublication): void {
  cleanupOpDirs(publication.liveRef, publication.publicationId)
  rmSync(publication.versionRef, { recursive: true, force: true })
}

/** The staged tree becomes the live one, and what is live then is what was committed. */
export function publishFileSkillVersion(
  appHome: string,
  publication: SkillVersionPublication,
  contentHash: string,
): void {
  const { liveRef, publicationId, skillId, version } = publication
  mkdirSync(dirname(liveRef), { recursive: true })
  swapInStaged(liveRef, publicationId)
  const root = skillRootAbs(appHome, skillId)
  if (realDirectoryChainState(root, liveRef) !== 'real-directory') {
    throw new Error(`skill version ${version} live publish is not a real directory`)
  }
  if (hashRegularFileTree(liveRef) !== contentHash) {
    throw new Error(`skill version ${version} live publish does not match committed content hash`)
  }
  cleanupOpDirs(liveRef, publicationId)
}

/** The steps of a version write on the local disk. */
export function createFileSkillVersionContentStore(
  appHome: string,
  db: PersistenceDb,
): SkillVersionContentStore {
  return Object.freeze({
    plan(input) {
      const liveRef = skillFilesAbs(appHome, input.skillId)
      const stagingRef = opStagedDir(liveRef, input.publicationId)
      const versionRef = skillVersionAbs(appHome, input.skillId, input.version)
      return {
        ...input,
        liveRef,
        stagingRef,
        versionRef,
        stagingJournalRef: relative(appHome, stagingRef),
        versionJournalRef: relative(appHome, versionRef),
      }
    },
    async stage(publication, change, compareLive) {
      const { stagingRef } = publication
      rmSync(stagingRef, { recursive: true, force: true })
      mkdirSync(stagingRef, { recursive: true })
      const liveReference = await fileSkillTreeReference(db, publication.skillId)
      const live = await readFileSkillReference(appHome, db, liveReference)
      if (liveReference?.kind === 'local-file' && live !== null) {
        // Preserve the original tree while staging; individual changes and the final
        // regular-tree check must see every entry, including symbolic links.
        cpSync(fileSkillReferencePath(appHome, liveReference), stagingRef, { recursive: true })
      } else if (live)
        for (const file of live.files) {
          const path = join(stagingRef, file.path)
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, file.bytes)
        }
      if (change.kind === 'restore-version') {
        const snapshot = await readFileSkillReference(
          appHome,
          db,
          await fileSkillTreeReference(db, publication.skillId, change.version),
        )
        for (const entry of readdirSync(stagingRef))
          rmSync(join(stagingRef, entry), { recursive: true, force: true })
        for (const file of snapshot?.files ?? []) {
          const path = join(stagingRef, file.path)
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, file.bytes)
        }
      } else applyChange(stagingRef, change)
      const contentHash = hashRegularFileTree(stagingRef)
      return {
        contentHash,
        matchesLive: compareLive && live !== null && contentHash === hashSkillTree(live.files),
      }
    },
    discardStage(publication) {
      rmSync(publication.stagingRef, { recursive: true, force: true })
    },
    captureVersion(publication) {
      rmSync(publication.versionRef, { recursive: true, force: true })
      mkdirSync(dirname(publication.versionRef), { recursive: true })
      cpSync(publication.stagingRef, publication.versionRef, { recursive: true })
      assertRegularFileTree(publication.versionRef)
    },
    publish: (publication, contentHash) =>
      publishFileSkillVersion(appHome, publication, contentHash),
    abort: abortFileSkillVersionPublication,
  } satisfies SkillVersionContentStore)
}

function applyChange(
  staging: string,
  change: Exclude<SkillVersionContentChange, { kind: 'restore-version' }>,
): void {
  switch (change.kind) {
    case 'retain':
      return
    case 'write-main': {
      const target = realpathWriteInside(staging, join(staging, 'SKILL.md'))
      writeFileSync(target, change.content)
      return
    }
    case 'write-file': {
      const abs = safeJoin(staging, change.path)
      const target = realpathWriteInside(staging, abs)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, change.content)
      return
    }
    case 'delete-file': {
      const abs = safeJoin(staging, change.path)
      if (!existsSync(abs)) return
      const target = realpathWriteInside(staging, abs)
      if (lstatSync(target).isSymbolicLink()) {
        unlinkSync(target)
        return
      }
      if (statSync(target).isDirectory()) rmSync(target, { recursive: true })
      else unlinkSync(target)
      return
    }
    case 'replace-files': {
      for (const entry of readdirSync(staging))
        rmSync(join(staging, entry), { recursive: true, force: true })
      writeFileSkillTree(staging, change)
      return
    }
  }
}
