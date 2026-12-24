import { parseSkillMarkdown } from '@agent-workflow/shared'

import { ValidationError } from '@/platform/errors/domainErrors'

import type { SkillPackageContentReader } from '../skills/packageContentReader'
import type { SkillRowReads } from '../skills/ports'
import { skillContentReference } from '../skills/skillContentQueries'
import { decodeSkillText } from '../skills/textView'
import type { ResourcePackageSkillTree } from './ports'

/**
 * Provider-neutral package skill payload. Persistence and filesystem lookup
 * are bound by Resource Catalog infrastructure before the legacy W6 export
 * algorithm receives its reader callback.
 */
export interface SkillTree {
  /** SKILL.md frontmatter excluding name/description, which live on the row. */
  frontmatterExtra: Record<string, unknown>
  bodyMd: string
  /** Every auxiliary file except SKILL.md, preserving binary bytes. */
  files: Array<{ path: string; bytes: Uint8Array }>
}

/**
 * What an export takes of a skill: SKILL.md taken apart, and every other file. The content reader answers with the whole
 * of the current version or not at all, so that a package never leaves a file out unnoticed, and a skill this process
 * may not hand out is as good as gone. The files stand in the order of their whole path; it becomes the order of the
 * entries in the archive.
 */
export async function readPackageSkillTree(
  rows: Pick<SkillRowReads, 'get'>,
  content: SkillPackageContentReader,
  skillId: string,
): Promise<ResourcePackageSkillTree> {
  const skill = await rows.get(skillId)
  if (skill === null) {
    throw new ValidationError('package-invalid', `skill '${skillId}' vanished mid-export`)
  }
  const entries = [...(await content.readTree(skillContentReference(skill)))].sort((left, right) =>
    left.path.localeCompare(right.path),
  )
  const main = entries.find(({ path }) => path === 'SKILL.md')
  const { frontmatterExtra, bodyMd } =
    main === undefined
      ? { frontmatterExtra: {}, bodyMd: '' }
      : parseSkillMarkdown(decodeSkillText(main.bytes))
  const files = entries
    .filter((entry) => entry !== main)
    .map(({ path, bytes }) => Object.freeze({ path, bytes: new Uint8Array(bytes) }))
  return Object.freeze({ frontmatterExtra, bodyMd, files })
}

/** Package payload path; the ref and ZIP entry are intentionally identical. */
export function packagedSkillFileRef(slug: string, relPath: string): string {
  return `skills/${slug}/files/${relPath}`
}
