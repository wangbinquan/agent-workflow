import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { SkillIdentityInspector } from '../../application/skills/identityInspector'
import { rebaseSkillOperationPath } from '../../../../platform/content/locations/skill'
import { legacySkillRootAbs, realDirectoryChainState, skillRootAbs } from './skillPaths'
import { hashRegularFileTree } from './skillTreeHash'
import { ValidationError } from '@/platform/errors/domainErrors'

/** Existing physical proofs; row/version/operation authority is selected by AW. */
export function createFileSkillIdentityInspector(appHome: string): SkillIdentityInspector {
  return {
    assertPublishedReserve(input) {
      const root =
        input.legacyName === undefined
          ? skillRootAbs(appHome, input.skillId)
          : legacySkillRootAbs(appHome, input.legacyName)
      const live = join(root, 'files'),
        version = join(root, 'versions', 'v1', 'files')
      if (
        realDirectoryChainState(root, live) !== 'real-directory' ||
        realDirectoryChainState(root, version) !== 'real-directory' ||
        !isRegularFile(join(live, 'SKILL.md')) ||
        !isRegularFile(join(version, 'SKILL.md'))
      ) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `reserve operation ${input.operationId} has no complete published v1 tree`,
        )
      }
      if (
        hashRegularFileTree(version) !== input.contentHash ||
        hashRegularFileTree(live) !== input.contentHash
      ) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `reserve operation ${input.operationId} published v1 does not match DB authority`,
        )
      }
    },
    assertCommittedDelete(input) {
      const expected = join(appHome, 'skills', '.trash', `${input.skillId}-${input.operationId}`)
      const actual = rebaseSkillOperationPath(appHome, input.backupReference, '.trash')
      if (actual !== expected) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `delete operation ${input.operationId} trash path does not match its identity`,
        )
      }
      const root =
        input.legacyName === undefined
          ? skillRootAbs(appHome, input.skillId)
          : legacySkillRootAbs(appHome, input.legacyName)
      if (pathEntryExists(root)) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `delete operation ${input.operationId} has a committed row deletion but live root remains`,
        )
      }
      if (input.legacyName !== undefined && pathEntryExists(skillRootAbs(appHome, input.skillId))) {
        throw new ValidationError(
          'skill-migration-operation-authority-invalid',
          `legacy delete operation ${input.operationId} has a committed row deletion but canonical root remains`,
        )
      }
    },
  }
}

function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

function probePath(path: string): 'exists' | 'missing' {
  try {
    lstatSync(path)
    return 'exists'
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw new ValidationError(
      'skill-migration-path-unreadable',
      `cannot prove skill path state at ${path}`,
    )
  }
}

function pathEntryExists(path: string): boolean {
  return probePath(path) === 'exists'
}
