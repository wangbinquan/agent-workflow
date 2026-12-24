// The history of a skill: its versions, what one of them held, how two differ, and going back to one. Going back never
// takes anything away: it adds a version whose content is that of the earlier one.

import type {
  RestoreSkillVersion,
  Skill,
  SkillVersion,
  SkillVersionContent,
  SkillVersionDiff,
} from '@agent-workflow/shared'

import { NotFoundError } from '@/platform/errors/domainErrors'

import { skillMainDescription, skillMarkdownView } from '../../domain/skills/skillMarkdown'
import { gitStyleDirDiff } from '../../domain/skills/skillTreeDiff'
import type { SkillOperationContext } from '../../public/participants'
import type { RestoreSkillVersionCatalogReceipt } from './operationContracts'
import type { SkillRowReads, SkillWriteStore } from './ports'
import { currentSkillToken, skillWriteFence } from './skillWrites'
import { skillTextView, skillTreeTextView } from './textView'
import type { SkillVersionContentReader } from './versionContentReader'

export interface SkillVersionPorts {
  readonly rows: Pick<SkillRowReads, 'snapshot' | 'versions'>
  readonly reader: SkillVersionContentReader
  readonly writes: Pick<SkillWriteStore, 'restore'>
}

function requireVersion(
  versions: readonly SkillVersion[],
  skill: Skill,
  versionIndex: number,
): SkillVersion {
  const version = versions.find((candidate) => candidate.versionIndex === versionIndex)
  if (version !== undefined) return version
  throw new NotFoundError(
    'skill-version-not-found',
    `skill '${skill.id}' has no version ${versionIndex}`,
  )
}

export function createSkillVersions({ rows, reader, writes }: SkillVersionPorts) {
  return Object.freeze({
    async list(skill: Skill): Promise<SkillVersion[]> {
      return [...(await rows.versions(skill))].sort((a, b) => b.versionIndex - a.versionIndex)
    },

    async read(skill: Skill, versionIndex: number): Promise<SkillVersionContent> {
      requireVersion(await rows.versions(skill), skill, versionIndex)
      const { main, files } = await reader.readSnapshot({
        skillId: skill.id,
        version: versionIndex,
      })
      const view = skillMarkdownView(main === null ? '' : skillTextView(main, reader))
      return {
        versionIndex,
        content: { ...view, name: skill.name, description: view.description ?? '' },
        files: [...files],
      }
    },

    async diff(skill: Skill, from: number, to: number): Promise<SkillVersionDiff> {
      const versions = await rows.versions(skill)
      requireVersion(versions, skill, from)
      requireVersion(versions, skill, to)
      const before = await reader.readTree({ skillId: skill.id, version: from })
      const after = await reader.readTree({ skillId: skill.id, version: to })
      return {
        from,
        to,
        diff: gitStyleDirDiff(skillTreeTextView(before, reader), skillTreeTextView(after, reader)),
      }
    },

    async restore(
      authority: SkillOperationContext,
      skill: Skill,
      versionIndex: number,
      input: RestoreSkillVersion,
    ): Promise<RestoreSkillVersionCatalogReceipt> {
      requireVersion(await rows.versions(skill), skill, versionIndex)
      const fence = skillWriteFence(skill, input.expectedToken)
      const { main } = await reader.readSnapshot({ skillId: skill.id, version: versionIndex })
      // Every version has a SKILL.md. One without it lost its files, and restoring it would empty the skill.
      if (main === null)
        throw new NotFoundError(
          'skill-md-missing',
          `version ${versionIndex} of skill '${skill.id}' has no SKILL.md; nothing was restored`,
        )
      const restored = await writes.restore({
        skillId: skill.id,
        version: versionIndex,
        summary: input.reason ? input.reason : `Restored from v${versionIndex}`,
        // With the file the description it declares becomes the current one.
        description: skillMainDescription(skillTextView(main, reader)),
        authorUserId: authority.user.id,
        fence,
      })
      const version = (await rows.versions(skill)).find(
        (candidate) => candidate.versionIndex === restored.versionIndex,
      )
      if (version === undefined) throw new Error('skill_versions row disappeared after commit')
      return Object.freeze({
        version,
        unfusedMemoryIds: Object.freeze([...restored.unfusedMemoryIds]),
        token: await currentSkillToken(rows, skill.id),
      })
    },
  })
}
