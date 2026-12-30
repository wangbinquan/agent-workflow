import type { SkillVersionContentChange } from '../../application/skills/versionContentStore'
import { withoutSkillFile, withSkillFile } from '../../domain/skills/skillFiles'
import type { SkillTreeFile } from './databaseSkillTrees'

const MAIN = 'SKILL.md'

/** What a change makes of a skill's files. A restore reads another tree instead, which each store does its own way. */
export function changedSkillFiles(
  files: readonly SkillTreeFile[],
  change: Exclude<SkillVersionContentChange, { readonly kind: 'restore-version' }>,
): readonly SkillTreeFile[] {
  switch (change.kind) {
    case 'retain':
      return files
    case 'write-main':
      // Nothing an older release stored beside it may keep SKILL.md from being saved.
      return withMain(files, change.content)
    case 'write-file':
      return withSkillFile(files, { path: change.path, bytes: change.content })
    case 'delete-file':
      return withoutSkillFile(files, change.path)
    case 'replace-files':
      return withMain(
        change.files.map(({ path, content }) => ({ path, bytes: content })),
        change.mainContent,
      )
  }
}

function withMain(files: readonly SkillTreeFile[], bytes: Uint8Array): readonly SkillTreeFile[] {
  return [...files.filter(({ path }) => path !== MAIN), { path: MAIN, bytes }]
}
