import { cpSync, mkdirSync } from 'node:fs'
import { relative } from 'node:path'
import type { SkillVersionRecoveryContentStore } from '../../application/skills/versionRecoveryContentStore'
import { rebaseSkillOperationPath } from '@/platform/content/locations/skill'
import { realDirectoryChainState, skillFilesAbs, skillRootAbs } from './skillPaths'
import { cleanupOpDirs, opBackupDir, swapInStaged } from './skillTreePublish'
import { hashRegularFileTree } from './skillTreeHash'

type RecoveryOperation = { readonly opId: string; readonly targetVersion: number }

/** A committed version, published again from its snapshot on the local disk. */
export function createFileSkillVersionRecoveryContentStore(
  appHome: string,
): SkillVersionRecoveryContentStore {
  return Object.freeze({
    plan(input) {
      const { skillId } = input
      const op = { opId: input.operationId, targetVersion: input.version }
      const staging = requireStagingOpPath(appHome, input.stagingReference, skillId, op)
      const candidate = requireCandidateOpPath(appHome, input.versionReference, skillId, op)
      return {
        skillId,
        operationId: input.operationId,
        version: input.version,
        publicationId: staging.publishId,
        rootRef: skillRootAbs(appHome, skillId),
        liveRef: skillFilesAbs(appHome, skillId),
        stagingRef: staging.path,
        versionRef: candidate,
      }
    },
    rollForward(plan, contentHash) {
      const op = { opId: plan.operationId, targetVersion: plan.version }
      const root = plan.rootRef
      assertRealDirectory(root, root, op, 'skill root')
      assertRealDirectory(root, plan.versionRef, op, 'version candidate')
      const stagingExists = assertRealDirectoryIfPresent(root, plan.stagingRef, op, 'staged tree')
      const filesDir = plan.liveRef
      const liveExists = assertRealDirectoryIfPresent(root, filesDir, op, 'canonical live tree')
      assertRealDirectoryIfPresent(
        root,
        opBackupDir(filesDir, plan.publicationId),
        op,
        'backup tree',
      )
      assertTreeFingerprint(root, plan.versionRef, contentHash, op, 'version snapshot')

      if (stagingExists) {
        assertTreeFingerprint(root, plan.stagingRef, contentHash, op, 'staged tree')
      } else if (!liveExists || hashRegularFileTree(filesDir) !== contentHash) {
        // A crash can land before publish, between files→backup and staged→files,
        // or after an earlier recovery lost its staged directory. The committed,
        // fingerprint-verified version snapshot is the durable source of truth.
        mkdirSync(plan.rootRef, { recursive: true })
        cpSync(plan.versionRef, plan.stagingRef, { recursive: true })
        assertRealDirectory(root, plan.stagingRef, op, 'rebuilt staged tree')
      }

      if (assertRealDirectoryIfPresent(root, plan.stagingRef, op, 'staged tree')) {
        swapInStaged(filesDir, plan.publicationId)
      }
      assertTreeFingerprint(root, filesDir, contentHash, op, 'canonical live tree')
      cleanupOpDirs(filesDir, plan.publicationId)
    },
  } satisfies SkillVersionRecoveryContentStore)
}

function requireStagingOpPath(
  appHome: string,
  storedPath: string | null,
  key: string,
  op: RecoveryOperation,
): { path: string; publishId: string } {
  if (storedPath === null) {
    throw new Error(`version-write ${op.opId} is missing its staging path`)
  }
  const rebased = rebaseSkillOperationPath(appHome, storedPath, key)
  const rel = relative(skillRootAbs(appHome, key), rebased).replaceAll('\\', '/')
  const match = /^files\.op-([0-9A-HJKMNP-TV-Z]{26})\.staged$/.exec(rel)
  if (match === null) {
    throw new Error(
      `version-write ${op.opId} staging path does not match its identity/phase payload`,
    )
  }
  return { path: rebased, publishId: match[1] as string }
}

function requireCandidateOpPath(
  appHome: string,
  storedPath: string | null,
  key: string,
  op: RecoveryOperation,
): string {
  if (storedPath === null) {
    throw new Error(`version-write ${op.opId} is missing its candidate path`)
  }
  const rebased = rebaseSkillOperationPath(appHome, storedPath, key)
  const rel = relative(skillRootAbs(appHome, key), rebased).replaceAll('\\', '/')
  if (op.targetVersion === null || rel !== `versions/v${op.targetVersion}/files`) {
    throw new Error(
      `version-write ${op.opId} candidate path does not match its identity/phase payload`,
    )
  }
  return rebased
}

function assertTreeFingerprint(
  root: string,
  path: string,
  expected: string,
  op: RecoveryOperation,
  label: string,
): void {
  if (
    !assertRealDirectoryIfPresent(root, path, op, label) ||
    hashRegularFileTree(path) !== expected
  ) {
    throw new Error(`version-write ${op.opId} ${label} does not match committed content hash`)
  }
}

function assertRealDirectory(
  root: string,
  path: string,
  op: RecoveryOperation,
  label: string,
): void {
  if (!assertRealDirectoryIfPresent(root, path, op, label)) {
    throw new Error(`version-write ${op.opId} ${label} is missing or not a real directory`)
  }
}

function assertRealDirectoryIfPresent(
  root: string,
  path: string,
  op: RecoveryOperation,
  label: string,
): boolean {
  try {
    return realDirectoryChainState(root, path) === 'real-directory'
  } catch (err) {
    throw new Error(`version-write ${op.opId} ${label} is not a real directory`, { cause: err })
  }
}
