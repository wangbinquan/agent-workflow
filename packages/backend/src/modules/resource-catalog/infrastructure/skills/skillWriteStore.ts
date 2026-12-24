// The writes of the skill use cases, through the skill write scene (`skillAtomicApply.ts`): one record, one lock, the
// content staged and published around the transaction that writes the rows. What is the same for every edit is said
// here once, and so is what a restore takes back.

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'

import type { SkillContentBinding } from '../../application/ports/skillContentBinding'
import type { SkillWriteStore } from '../../application/skills/ports'
import { createSkillApplyScene } from '../skillAtomicApply'
import { SkillDeleteReferencedError } from '../skillMutationParticipant'

/**
 * Which memories a restore takes back: knowledge-evolution's rule and memory's rows, in the transaction that adds the
 * version, so that a memory counts as fused exactly while its text is in the current one. Bootstrap hands it over:
 * RFC-294's edge table has no way from this module to knowledge-evolution (RFC-353 T7).
 */
export interface SkillRestoreMembershipPort {
  unfuseForRestore(
    tx: PersistenceTx,
    request: { readonly skillId: string; readonly targetVersion: number },
  ): readonly string[] | Promise<readonly string[]>
}

export interface SkillWriteStoreDependencies {
  readonly db: PersistenceDb
  readonly content: SkillContentBinding
  readonly restoreMembership: SkillRestoreMembershipPort
}

export function createSkillWriteStore({
  db,
  content,
  restoreMembership,
}: SkillWriteStoreDependencies): SkillWriteStore {
  const scene = createSkillApplyScene({ db, content })
  return Object.freeze({
    create: (request) => scene.create(request),

    async advance({ skillId, change, description, authorUserId, fence }) {
      await scene.version({
        skillId,
        change,
        compareLive: true,
        mutation: {
          fence,
          source: 'editor',
          summary: null,
          fusionId: null,
          restoredFromVersion: null,
          authorUserId,
          ...(description === undefined ? {} : { description }),
          advance: 'on-change',
        },
      })
    },

    async restore({ skillId, version, summary, description, authorUserId, fence }) {
      let unfusedMemoryIds: readonly string[] = []
      const written = await scene.version({
        skillId,
        change: { kind: 'restore-version', version },
        mutation: {
          fence,
          source: 'restore',
          summary,
          fusionId: null,
          restoredFromVersion: version,
          authorUserId,
          description,
          // Going back to a version is worth one of its own even when its content is the current one.
          advance: 'always',
        },
        hooks: (tx) => ({
          async after() {
            // A transaction the database makes run again asks again: the last answer is the one that was committed.
            unfusedMemoryIds = await restoreMembership.unfuseForRestore(tx, {
              skillId,
              targetVersion: version,
            })
          },
        }),
      })
      return { versionIndex: written.versionIndex, unfusedMemoryIds }
    },

    async delete(request) {
      try {
        await scene.delete(request)
        return []
      } catch (error) {
        // By now the scene has put the content back and released the lock.
        if (error instanceof SkillDeleteReferencedError) return error.refs
        throw error
      }
    },
  } satisfies SkillWriteStore)
}
