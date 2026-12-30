// The files of one skill and what may lie beside what. The rule for a name is the shared one (`skill-path.ts`), which
// the pages ask too; here is how the backend refuses, and what a write or a deletion makes of a list of files.

import {
  skillFileNames,
  skillFilePathInvalidText,
  skillFilePathRefusedText,
  skillPathConflictText,
  type SkillFileNames,
  type SkillFilePathReason,
  type SkillPathConflict,
} from '@agent-workflow/shared'

import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'

export function skillFilePathInvalid(path: string, reason: SkillFilePathReason): ValidationError {
  return new ValidationError('skill-file-path-invalid', skillFilePathInvalidText(path, reason), {
    path,
    reason,
  })
}

/** The rule lets the name in, the disk does not take it. */
export function skillFilePathRefusedByDisk(path: string, reason?: 'too-long'): ValidationError {
  return new ValidationError('skill-file-path-invalid', skillFilePathRefusedText(path, reason), {
    path,
    ...(reason !== undefined && { reason }),
  })
}

export function skillFilePathConflict(file: string, conflict: SkillPathConflict): ConflictError {
  return new ConflictError('skill-file-path-conflict', skillPathConflictText(file, conflict), {
    ...conflict,
  })
}

export function skillMainFileProtected(): ConflictError {
  return new ConflictError(
    'skill-md-protected',
    'cannot write or delete SKILL.md; edit content via POST /api/skills/:id/save',
  )
}

/** Takes one more file among the names, or says what stands in its way. One that is there already is written over. */
export function placeSkillFile(names: SkillFileNames, path: string): void {
  const conflict = names.conflictWith(path)
  if (conflict !== null) throw skillFilePathConflict(path, conflict)
  names.add(path)
}

export function isInsideSkillDirectory(path: string, directory: string): boolean {
  return path.length > directory.length + 1 && path.startsWith(`${directory}/`)
}

export function withSkillFile<F extends { readonly path: string }>(
  files: readonly F[],
  file: F,
): F[] {
  placeSkillFile(skillFileNames(files.map(({ path }) => path)), file.path)
  return [...files.filter(({ path }) => path !== file.path), file]
}

/**
 * A file goes alone, a folder with everything in it. Where an older release stored both under one name, the file goes
 * first and the folder the next time.
 */
export function withoutSkillFile<F extends { readonly path: string }>(
  files: readonly F[],
  path: string,
): F[] {
  const others = files.filter((file) => file.path !== path)
  return others.length < files.length
    ? others
    : files.filter((file) => !isInsideSkillDirectory(file.path, path))
}
