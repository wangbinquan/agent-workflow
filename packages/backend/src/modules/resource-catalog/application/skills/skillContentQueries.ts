// What the pages show of a skill's files: SKILL.md as a form, the list, one file. All of it comes from the version the
// skill's row names, never from the live tree: what a page shows and the token it saves with speak of the same state,
// and a live tree that lies half-written shows nowhere.

import type { FileNode, Skill, SkillContent } from '@agent-workflow/shared'

import { ConflictError } from '@/platform/errors/domainErrors'

import { skillMarkdownView } from '../../domain/skills/skillMarkdown'
import { encodeSkillToken } from '../../domain/skills/skillToken'
import type { SkillContentReader, SkillContentReference } from './contentReader'
import type { SkillRowReads } from './ports'
import { skillTextView } from './textView'

export interface SkillContentQueryPorts {
  readonly rows: Pick<SkillRowReads, 'snapshot'>
  readonly reader: SkillContentReader
}

export function skillContentReference(skill: SkillContentReference): SkillContentReference {
  return { id: skill.id, name: skill.name, contentVersion: skill.contentVersion }
}

export function createSkillContentQueries({ rows, reader }: SkillContentQueryPorts) {
  return Object.freeze({
    async read(skill: Skill): Promise<SkillContent> {
      const main = await reader.readMain(skillContentReference(skill))
      const view = skillMarkdownView(skillTextView(main, reader))
      // One read for the revision the token names and the description that stands in when the file declares none. Taken
      // apart, a save of the description in between would pair the old text with the new token, and the page's next save
      // would undo it unnoticed.
      const row = await rows.snapshot(skill.id)
      if (row === null) {
        throw new ConflictError('skill-changed', `skill '${skill.name}' changed; reload and retry`)
      }
      const revision = { contentVersion: skill.contentVersion, metaRevision: row.metaRevision }
      return {
        ...view,
        name: skill.name,
        description: view.description ?? row.description,
        token: encodeSkillToken({ skillId: skill.id, ...revision }),
        // The token is opaque to the page; by these two it tells whether this content and its metadata, which it asks for
        // separately, are of the same state.
        ...revision,
      }
    },

    async listFiles(skill: Skill): Promise<FileNode[]> {
      return await reader.listFiles(skillContentReference(skill))
    },

    async readFile(skill: Skill, path: string): Promise<string> {
      return skillTextView(await reader.readFile(skillContentReference(skill), path), reader)
    },
  })
}

export type SkillContentQueries = ReturnType<typeof createSkillContentQueries>
