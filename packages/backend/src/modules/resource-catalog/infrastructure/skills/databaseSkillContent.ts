// RFC-370 M0 — the skill content binding of a deployment without a persistent
// local disk: every content port over `skill_content_entries`.
//
// References keep the canonical relative layout (`skills/<id>/files`,
// `skills/<id>/versions/v<n>/files`, `skills/<id>/files.op-<pub>.staged`,
// `skills/.trash/<id>-<op>`) so the metadata AW persists for skills and their
// operations is identical in both deployments. Each step is one transaction:
// publishing swaps the live tree atomically, so recovery never meets a
// half-swapped tree, and a legacy name-keyed layout never exists here.
import {
  DATABASE_SKILL_ROOT,
  skillStagingPath,
  skillTrashPath,
  decodeSkillStagingPath,
} from '@/platform/content/locations/skill'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type {
  SkillContentReader,
  SkillContentReference,
} from '../../application/skills/contentReader'
import type {
  SkillCreationContentStore,
  SkillTreeFiles,
} from '../../application/skills/creationContentStore'
import type { SkillDeletionContentStore } from '../../application/skills/deletionContentStore'
import type { SkillIdentityInspector } from '../../application/skills/identityInspector'
import type {
  SkillLifecycleContentStore,
  SkillSnapshotInspector,
} from '../../application/skills/lifecycleContentStore'
import type { SkillPackageContentReader } from '../../application/skills/packageContentReader'
import type { SkillLiveFiles } from '../../application/skills/ports'
import type { SkillTreeContentStore } from '../../application/skills/treeContentStore'
import type {
  SkillVersionContentReader,
  SkillVersionTreeEntry,
} from '../../application/skills/versionContentReader'
import type {
  SkillVersionContentChange,
  SkillVersionContentStore,
  SkillVersionPublication,
} from '../../application/skills/versionContentStore'
import type { SkillVersionRecoveryContentStore } from '../../application/skills/versionRecoveryContentStore'
import type { SkillContentBinding } from '../../application/ports/skillContentBinding'
import type { SkillVersionPresenceQueries } from '../../application/skills/contentAvailability'
import {
  skillFilesRel,
  skillRootRel,
  skillVersionRelPath,
} from '../../../../platform/content/locations/skill'
import {
  LIVE_TREE,
  copyTree,
  decodeEntry,
  deleteTree,
  fileExists,
  fileNodesOf,
  hashSkillTree,
  isInsideSkillDirectory,
  liveTreeNames,
  normalizeSkillPath,
  readTree,
  readTreeRows,
  createSkillContentLocationQuery,
  renameTree,
  stagingTree,
  trashTreeNames,
  trashTreeOf,
  trashTreePrefix,
  treeExists,
  versionTree,
  writeTree,
  type SkillTreeFile,
} from './databaseSkillTrees'
import { createDatabaseSkillTreeContent } from './databaseSkillTreeContent'

const MAIN = 'SKILL.md'
const stagingRef = skillStagingPath
const trashRef = skillTrashPath

/** `writeFileSkillTree`: files except SKILL.md, then SKILL.md from the main content. */
function treeOfFiles(content: SkillTreeFiles): SkillTreeFile[] {
  const files = content.files
    .filter((file) => file.path !== MAIN && !file.path.endsWith('/'))
    .map((file) => ({ path: normalizeSkillPath(file.path), bytes: file.content }))
  return [...files, { path: MAIN, bytes: content.mainContent }]
}

function withFile(
  files: readonly SkillTreeFile[],
  path: string,
  bytes: Uint8Array,
): SkillTreeFile[] {
  return [...files.filter((file) => file.path !== path), { path, bytes }]
}

function withoutPath(files: readonly SkillTreeFile[], path: string): SkillTreeFile[] {
  return files.filter((file) => file.path !== path && !isInsideSkillDirectory(file.path, path))
}

export interface DatabaseSkillContent extends SkillContentBinding {
  readonly packageContent: SkillPackageContentReader
  /** RFC-370 §10 V20: fusion seeds and proposal candidates. */
  readonly treeContent: SkillTreeContentStore
}

export function createDatabaseSkillContent(input: {
  readonly db: PersistenceDb
  readonly now?: () => number
}): DatabaseSkillContent {
  const db = input.db
  const session = databaseSessionFor(db)
  const now = input.now ?? Date.now
  const tx = <T>(run: (handle: PersistenceDb) => Promise<T>): Promise<T> => session.transaction(run)

  /** Match epoch-1 live reads during the commit-to-publication window. */
  const readRoot = async (reference: SkillContentReference): Promise<string> => {
    if (reference.contentVersion === 0) return LIVE_TREE
    const snapshot = await createSkillContentLocationQuery(db).locate(reference.id, {
      kind: 'version',
      version: reference.contentVersion,
    })
    if (!snapshot || !(await treeExists(db, reference.id, versionTree(reference.contentVersion))))
      return LIVE_TREE
    return versionTree(reference.contentVersion)
  }

  const content = Object.freeze({
    textBom: 'strip' as const,
    async readMain(reference) {
      const tree = await readRoot(reference)
      const main = (await readTreeRows(db, reference.id, tree)).find((row) => row.path === MAIN)
      if (main === undefined) {
        throw new NotFoundError('skill-md-missing', `SKILL.md not found for skill ${reference.id}`)
      }
      return decodeEntry(main)
    },
    async listFiles(reference) {
      return fileNodesOf(await readTreeRows(db, reference.id, await readRoot(reference)))
    },
    async readFile(reference, relPath) {
      const path = normalizeSkillPath(relPath)
      const rows = await readTreeRows(db, reference.id, await readRoot(reference))
      const row = rows.find((candidate) => candidate.path === path)
      if (row !== undefined) return decodeEntry(row)
      if (rows.some((candidate) => isInsideSkillDirectory(candidate.path, path))) {
        throw new ValidationError('skill-file-is-dir', `'${relPath}' is a directory`)
      }
      throw new NotFoundError(
        'skill-file-not-found',
        `file '${relPath}' not found in skill '${reference.name}'`,
      )
    },
  } satisfies SkillContentReader)

  const versionReader = Object.freeze({
    textBom: 'strip' as const,
    async readSnapshot(reference) {
      const rows = await readTreeRows(db, reference.skillId, versionTree(reference.version))
      const main = rows.find((row) => row.path === MAIN)
      return {
        main: main === undefined ? null : decodeEntry(main),
        files: fileNodesOf(rows),
      }
    },
    async readTree(reference) {
      const out = new Map<string, SkillVersionTreeEntry>()
      for (const file of await readTree(db, reference.skillId, versionTree(reference.version))) {
        out.set(file.path, file.bytes)
      }
      return out
    },
  } satisfies SkillVersionContentReader)

  const creationContent = Object.freeze({
    plan: (skillId) => ({ skillId, rootRef: skillRootRel(skillId) }),
    async discard(root) {
      await tx(async (handle) => {
        for (const tree of await liveTreeNames(handle, root.skillId)) {
          await deleteTree(handle, root.skillId, tree)
        }
      })
    },
  } satisfies SkillCreationContentStore)

  const applyChange = async (
    handle: PersistenceDb,
    publication: SkillVersionPublication,
    change: SkillVersionContentChange,
    staged: readonly SkillTreeFile[],
  ): Promise<readonly SkillTreeFile[]> => {
    switch (change.kind) {
      case 'retain':
        return staged
      case 'write-main':
        return withFile(staged, MAIN, change.content)
      case 'write-file':
        return withFile(staged, normalizeSkillPath(change.path), change.content)
      case 'delete-file':
        return withoutPath(staged, normalizeSkillPath(change.path))
      case 'restore-version':
        return await readTree(handle, publication.skillId, versionTree(change.version))
      case 'replace-files':
        return treeOfFiles(change)
    }
  }

  const versionContent = Object.freeze({
    plan(planInput) {
      const liveRef = skillFilesRel(planInput.skillId)
      const staging = stagingRef(planInput.skillId, planInput.publicationId)
      const versionRef = skillVersionRelPath(planInput.skillId, planInput.version)
      return {
        ...planInput,
        liveRef,
        stagingRef: staging,
        versionRef,
        stagingJournalRef: staging,
        versionJournalRef: versionRef,
      }
    },
    async stage(publication, change, compareLive) {
      return await tx(async (handle) => {
        const live = await readTree(handle, publication.skillId, LIVE_TREE)
        const staged = await applyChange(handle, publication, change, live)
        await writeTree(
          handle,
          publication.skillId,
          stagingTree(publication.publicationId),
          staged,
          now(),
        )
        const contentHash = hashSkillTree(staged)
        return { contentHash, matchesLive: compareLive && contentHash === hashSkillTree(live) }
      })
    },
    async discardStage(publication) {
      await tx((handle) =>
        deleteTree(handle, publication.skillId, stagingTree(publication.publicationId)),
      )
    },
    async captureVersion(publication) {
      await tx((handle) =>
        copyTree(
          handle,
          publication.skillId,
          stagingTree(publication.publicationId),
          versionTree(publication.version),
          now(),
        ),
      )
    },
    async publish(publication, contentHash) {
      await tx(async (handle) => {
        const staging = stagingTree(publication.publicationId)
        const staged = await readTree(handle, publication.skillId, staging)
        if (hashSkillTree(staged) !== contentHash) {
          throw new Error(
            `skill version ${publication.version} live publish does not match committed content hash`,
          )
        }
        await copyTree(handle, publication.skillId, staging, LIVE_TREE, now())
        await deleteTree(handle, publication.skillId, staging)
      })
    },
    async abort(publication) {
      await tx(async (handle) => {
        await deleteTree(handle, publication.skillId, stagingTree(publication.publicationId))
        await deleteTree(handle, publication.skillId, versionTree(publication.version))
      })
    },
  } satisfies SkillVersionContentStore)

  const liveFiles = Object.freeze({
    async has(skillId, relPath) {
      const path = normalizeSkillPath(relPath)
      return (await readTreeRows(db, skillId, LIVE_TREE)).some(
        (row) => row.path === path || isInsideSkillDirectory(row.path, path),
      )
    },
    // Rows have one name each.
    isMain: () => false,
  } satisfies SkillLiveFiles)

  const deletionContent = Object.freeze({
    plan(planInput) {
      const backupRef = trashRef(planInput.skillId, planInput.operationId)
      if (planInput.recordedBackupRef != null && planInput.recordedBackupRef !== backupRef) {
        throw new Error(
          `delete operation ${planInput.operationId} backup path does not match its op identity`,
        )
      }
      return {
        skillId: planInput.skillId,
        operationId: planInput.operationId,
        rootRef: skillRootRel(planInput.skillId),
        backupRef,
        backupJournalRef: backupRef,
      }
    },
    async stage(plan) {
      await tx(async (handle) => {
        for (const tree of await liveTreeNames(handle, plan.skillId)) {
          await renameTree(handle, plan.skillId, tree, trashTreeOf(plan.operationId, tree))
        }
      })
    },
    async rollback(plan, recovery) {
      await tx(async (handle) => {
        const label = recovery ? 'delete recovery' : 'delete rollback'
        const live = await liveTreeNames(handle, plan.skillId)
        const trash = await trashTreeNames(handle, plan.skillId, plan.operationId)
        if (live.length > 0 && trash.length > 0) {
          throw new Error(`${label} collision for skill ${plan.skillId}`)
        }
        if (live.length === 0 && trash.length === 0) {
          throw new Error(`${label} lost both root and trash for skill ${plan.skillId}`)
        }
        const prefix = trashTreePrefix(plan.operationId)
        for (const tree of trash) {
          await renameTree(handle, plan.skillId, tree, tree.slice(prefix.length))
        }
      })
    },
    async discard(plan) {
      await tx(async (handle) => {
        for (const tree of await trashTreeNames(handle, plan.skillId, plan.operationId)) {
          await deleteTree(handle, plan.skillId, tree)
        }
      })
    },
  } satisfies SkillDeletionContentStore)

  const lifecycleContent = Object.freeze({
    async restoreLiveIfMissing(skillId, version) {
      await tx(async (handle) => {
        if (await fileExists(handle, skillId, LIVE_TREE, MAIN)) return
        if (!(await treeExists(handle, skillId, versionTree(version)))) return
        await copyTree(handle, skillId, versionTree(version), LIVE_TREE, now())
      })
    },
  } satisfies SkillLifecycleContentStore)

  const snapshotInspector = Object.freeze({
    async inspect(inspection) {
      const reject = (reason: string) => ({ ok: false as const, reason })
      for (const version of inspection.versions) {
        if (version.reference !== skillVersionRelPath(inspection.skillId, version.version)) {
          return reject(`version ${version.version} path is not canonical`)
        }
        const files = await readTree(db, inspection.skillId, versionTree(version.version))
        if (files.length === 0) return reject(`version ${version.version} directory missing`)
        if (!files.some((file) => file.path === MAIN)) {
          return reject(`version ${version.version} SKILL.md missing`)
        }
        if (hashSkillTree(files) !== version.contentHash) {
          return reject(`version ${version.version} hash mismatch (tampered/corrupt)`)
        }
      }
      const current = inspection.versions.find(
        (version) => version.version === inspection.currentVersion,
      )!
      const live = await readTree(db, inspection.skillId, LIVE_TREE)
      if (live.length === 0) return reject('canonical live files directory missing')
      if (hashSkillTree(live) !== current.contentHash) {
        return reject('canonical live tree differs from current committed version')
      }
      return { ok: true as const }
    },
  } satisfies SkillSnapshotInspector)

  const versionRecovery = Object.freeze({
    plan(planInput) {
      const staging = decodeSkillStagingPath(planInput.stagingReference)
      if (staging === null || staging.skillId !== planInput.skillId) {
        throw new Error(
          `version-write ${planInput.operationId} staging path does not match its identity/phase payload`,
        )
      }
      const versionRef = skillVersionRelPath(planInput.skillId, planInput.version)
      if (planInput.versionReference !== versionRef) {
        throw new Error(
          `version-write ${planInput.operationId} candidate path does not match its identity/phase payload`,
        )
      }
      return {
        skillId: planInput.skillId,
        operationId: planInput.operationId,
        version: planInput.version,
        publicationId: staging.publicationId,
        rootRef: skillRootRel(planInput.skillId),
        liveRef: skillFilesRel(planInput.skillId),
        stagingRef: planInput.stagingReference,
        versionRef,
      }
    },
    matchesVersionReference: (plan, reference) => reference === plan.versionRef,
    async rollback(plan) {
      await tx(async (handle) => {
        if (!(await fileExists(handle, plan.skillId, LIVE_TREE, MAIN))) {
          throw new Error(
            `version-write ${plan.operationId} rollback cannot prove a canonical live tree`,
          )
        }
        await deleteTree(handle, plan.skillId, stagingTree(plan.publicationId))
        await deleteTree(handle, plan.skillId, versionTree(plan.version))
      })
    },
    async rollForward(plan, contentHash) {
      await tx(async (handle) => {
        const candidate = await readTree(handle, plan.skillId, versionTree(plan.version))
        if (candidate.length === 0 || hashSkillTree(candidate) !== contentHash) {
          throw new Error(
            `version-write ${plan.operationId} version snapshot does not match committed content hash`,
          )
        }
        const live = await readTree(handle, plan.skillId, LIVE_TREE)
        if (live.length === 0 || hashSkillTree(live) !== contentHash) {
          await writeTree(handle, plan.skillId, LIVE_TREE, candidate, now())
        }
        await deleteTree(handle, plan.skillId, stagingTree(plan.publicationId))
      })
    },
  } satisfies SkillVersionRecoveryContentStore)

  const identityInspector = Object.freeze({
    async assertPublishedReserve(reserve) {
      const live = await readTree(db, reserve.skillId, LIVE_TREE)
      const first = await readTree(db, reserve.skillId, versionTree(1))
      if (!live.some((file) => file.path === MAIN) || !first.some((file) => file.path === MAIN)) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `reserve operation ${reserve.operationId} has no complete published v1 tree`,
        )
      }
      if (
        hashSkillTree(first) !== reserve.contentHash ||
        hashSkillTree(live) !== reserve.contentHash
      ) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `reserve operation ${reserve.operationId} published v1 does not match DB authority`,
        )
      }
    },
    async assertCommittedDelete(deletion) {
      if (deletion.backupReference !== trashRef(deletion.skillId, deletion.operationId)) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `delete operation ${deletion.operationId} trash path does not match its identity`,
        )
      }
      if ((await liveTreeNames(db, deletion.skillId)).length > 0) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `delete operation ${deletion.operationId} has a committed row deletion but live root remains`,
        )
      }
    },
  } satisfies SkillIdentityInspector)

  const versionPresence = Object.freeze({
    exists: (reference) => treeExists(db, reference.id, versionTree(reference.contentVersion)),
  } satisfies SkillVersionPresenceQueries)

  const packageContent = Object.freeze({
    async readTree(reference) {
      const files = await readTree(db, reference.id, await readRoot(reference))
      if (files.length === 0) {
        throw new ValidationError(
          'resource-package-skill-tree-invalid',
          `skill ${reference.id} has no stored content`,
        )
      }
      return [...files]
        .sort((left, right) => left.path.localeCompare(right.path))
        .map((file) => Object.freeze({ path: file.path, bytes: file.bytes }))
    },
  } satisfies SkillPackageContentReader)

  return Object.freeze({
    rootReference: DATABASE_SKILL_ROOT,
    contentKind: 'database-bytes' as const,
    content,
    versionReader,
    lifecycleContent,
    deletionContent,
    versionContent,
    liveFiles,
    creationContent,
    versionPresence,
    snapshotInspector,
    versionRecovery,
    identityInspector,
    packageContent,
    treeContent: createDatabaseSkillTreeContent({ db, now }),
  })
}
