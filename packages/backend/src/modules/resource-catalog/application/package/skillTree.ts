import { isProtectedSkillMainFile, parseSkillMarkdown } from '@agent-workflow/shared'

import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'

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
  // A disk that ignores case may have the main file under another spelling.
  const main =
    entries.find(({ path }) => path === 'SKILL.md') ??
    entries.find(({ path }) => isProtectedSkillMainFile(path))
  const { frontmatterExtra, bodyMd } =
    main === undefined
      ? { frontmatterExtra: {}, bodyMd: '' }
      : parseSkillMarkdown(decodeSkillText(main.bytes))
  const files = entries
    .filter((entry) => entry !== main)
    .map(({ path, bytes }) => Object.freeze({ path, bytes: new Uint8Array(bytes) }))
  assertPackageCanHold(
    skill.name,
    files.map(({ path }) => path),
  )
  return Object.freeze({ frontmatterExtra, bodyMd, files })
}

/**
 * An archive writes `\` as `/`. So two names an older release let in can come to one name there, and one can lead out of
 * its folder. Only deleting such a file makes the skill, and all that uses it, exportable again: the answer names it.
 */
function assertPackageCanHold(skill: string, paths: readonly string[]): void {
  const cannot = `skill ${JSON.stringify(skill)} cannot be exported`
  const packed = new Map<string, string>()
  for (const path of paths) {
    const entry = path.replaceAll('\\', '/')
    if (entry.split('/').includes('..'))
      throw new ValidationError(
        'skill-file-path-invalid',
        `${cannot}: its file ${JSON.stringify(path)} would lie outside the skill in the package; delete it first`,
        { skill, path, reason: 'parent' },
      )
    const existing = packed.get(entry)
    if (existing !== undefined)
      throw new ConflictError(
        'skill-file-path-conflict',
        `${cannot}: its files ${JSON.stringify(existing)} and ${JSON.stringify(path)} would have one name in the package; delete one of them first`,
        { skill, path, existing, kind: 'package' },
      )
    packed.set(entry, path)
  }
}

/** Package payload path; the ref and ZIP entry are intentionally identical. */
export function packagedSkillFileRef(slug: string, relPath: string): string {
  return `skills/${slug}/files/${relPath}`
}
