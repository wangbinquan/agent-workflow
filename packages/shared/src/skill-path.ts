// The one rule for the name of a file inside a skill: the pages, the wire formats and the backend all ask here.
//
// It is for names that come in: typed, uploaded, packaged, written by an agent. A name that is stored already is used
// as it is. Older releases stored names this rule refuses, and a skill that holds one has to stay readable, editable
// and exportable.

import { utf8ByteLength } from './utf8'

/**
 * Bytes of UTF-8 in one name between two slashes, and in the whole path. Linux stores no longer name, macOS no longer
 * absolute path, and PostgreSQL keeps the path in a primary key that ends at about 2,700.
 */
export const SKILL_FILE_PATH_LIMITS = { nameBytes: 255, pathBytes: 1024 } as const

export type SkillFilePathReason = 'parent' | 'absolute' | 'drive' | 'empty' | 'too-long' | 'nul'

export type NormalizedSkillFilePath =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: SkillFilePathReason }

/** The one spelling a path is stored in: `a/b.md`, without `./`, `//`, backslashes or a slash at the end. */
export function normalizeSkillFilePath(raw: string): NormalizedSkillFilePath {
  const refuse = (reason: SkillFilePathReason) => ({ ok: false, reason }) as const
  if (raw.includes('\u0000')) return refuse('nul')
  const written = raw.replace(/\\/g, '/')
  if (written.startsWith('/')) return refuse('absolute')
  const segments = written.split('/')
  if (segments.includes('..')) return refuse('parent')
  const names = segments.filter((segment) => segment !== '' && segment !== '.')
  if (names.length === 0) return refuse('empty')
  if (/^[A-Za-z]:/.test(names[0]!)) return refuse('drive')
  const path = names.join('/')
  const { nameBytes, pathBytes } = SKILL_FILE_PATH_LIMITS
  if (utf8ByteLength(path) > pathBytes || names.some((name) => utf8ByteLength(name) > nameBytes))
    return refuse('too-long')
  return { ok: true, path }
}

export interface SkillPathConflict {
  /** The name that cannot be added: the file itself, or a new folder on the way to it. */
  readonly path: string
  readonly existing: string
  /** `case`: the two differ only in upper/lower case or in how their letters are encoded. */
  readonly kind: 'file-folder' | 'case'
}

/** The files of one skill, as far as their names are concerned. A folder is there when a file lies below it. */
export interface SkillFileNames {
  readonly has: (path: string) => boolean
  /** Null when `path` can be added, or is there already. */
  readonly conflictWith: (path: string) => SkillPathConflict | null
  readonly add: (path: string) => void
}

/** Two names with the same answer differ only in case or in how their letters are encoded: many disks keep one of them. */
export function foldSkillFileName(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

/** `a/b/c.md` → `a`, `a/b`. */
function foldersAbove(path: string): string[] {
  const folders: string[] = []
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
    folders.push(path.slice(0, slash))
  return folders
}

/** `stored` is taken as it is: names an older release let in are not held against each other. */
export function skillFileNames(stored: Iterable<string>): SkillFileNames {
  const files = new Set<string>()
  /** Folder → a file below it. */
  const folders = new Map<string, string>()
  const spellings = { files: new Map<string, string>(), folders: new Map<string, string>() }
  const remember = (known: Map<string, string>, name: string): void => {
    const folded = foldSkillFileName(name)
    if (!known.has(folded)) known.set(folded, name)
  }
  const spelledLike = (name: string, first: 'files' | 'folders'): string | undefined => {
    const folded = foldSkillFileName(name)
    return (
      spellings[first].get(folded) ?? spellings.files.get(folded) ?? spellings.folders.get(folded)
    )
  }
  const add = (path: string): void => {
    files.add(path)
    remember(spellings.files, path)
    for (const folder of foldersAbove(path)) {
      if (folders.has(folder)) continue
      folders.set(folder, path)
      remember(spellings.folders, folder)
    }
  }
  const conflictWith = (path: string): SkillPathConflict | null => {
    if (files.has(path)) return null
    const above = foldersAbove(path)
    const file = above.find((folder) => files.has(folder)) ?? folders.get(path)
    if (file !== undefined) return { path, existing: file, kind: 'file-folder' }
    const twin = spelledLike(path, 'files')
    if (twin !== undefined) return { path, existing: twin, kind: 'case' }
    for (const folder of above) {
      // A skill that has both `Docs/` and `docs/` can still get files in either.
      if (folders.has(folder)) continue
      const existing = spelledLike(folder, 'folders')
      if (existing !== undefined) return { path: folder, existing, kind: 'case' }
    }
    return null
  }
  for (const path of stored) add(path)
  return { has: (path) => files.has(path), conflictWith, add }
}

/** What stands in the way of a new file `path` in a skill that has the files `names`. */
export function skillPathConflict(names: Iterable<string>, path: string): SkillPathConflict | null {
  return skillFileNames(names).conflictWith(path)
}

const REASONS: Readonly<Record<SkillFilePathReason, string>> = {
  parent: 'it must not contain ".."',
  absolute: 'it must not start with a slash',
  drive: 'it must not start with a drive letter',
  empty: 'it names no file',
  'too-long': `each name may have ${SKILL_FILE_PATH_LIMITS.nameBytes} bytes, the whole path ${SKILL_FILE_PATH_LIMITS.pathBytes}`,
  nul: 'it must not contain the character U+0000',
}

/** Quoted and escaped; a path that is refused for its length is not repeated in full. */
const quote = (path: string): string =>
  JSON.stringify(path.length > 160 ? `${path.slice(0, 160)}…` : path)

const notAllowed = (path: string, why: string): string =>
  `skill file path ${quote(path)} is not allowed: ${why}`

/** For the message of an error, which is all that a program or an agent reads. */
export function skillFilePathInvalidText(raw: string, reason: SkillFilePathReason): string {
  return notAllowed(raw, REASONS[reason])
}

/** The same for a name the rule lets in and the disk does not take. On some, the way to the skill's folder counts too. */
export function skillFilePathRefusedText(path: string, reason?: 'too-long'): string {
  return notAllowed(
    path,
    reason === undefined
      ? 'the disk does not take this name'
      : 'the disk this skill lies on does not take a path this long',
  )
}

/** `file` is the file that was to be written; the conflict may lie in a folder on the way to it. */
export function skillPathConflictText(file: string, conflict: SkillPathConflict): string {
  const { path, existing, kind } = conflict
  if (kind === 'file-folder')
    return `skill file ${quote(file)} clashes with ${quote(existing)}: one name cannot be both a file and a folder`
  return `skill file ${quote(file)} clashes with ${quote(existing)}: ${quote(path)} differs from it only in upper/lower case or in how its letters are encoded`
}

export interface SkillFileNameProblem {
  /** The name as it was given. */
  readonly file: string
  readonly code: 'skill-file-path-invalid' | 'skill-file-path-conflict'
  readonly message: string
}

/**
 * Names that arrive together and make up one tree: all in normal form, or the first that cannot be in it. `kept` are the
 * names of that tree that were stored before.
 */
export function admitSkillFileNames(
  kept: Iterable<string>,
  incoming: readonly string[],
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly problem: SkillFileNameProblem } {
  const names = skillFileNames(kept)
  const paths: string[] = []
  for (const file of incoming) {
    const refuse = (code: SkillFileNameProblem['code'], message: string) =>
      ({ ok: false, problem: { file, code, message } }) as const
    const normal = normalizeSkillFilePath(file)
    if (!normal.ok)
      return refuse('skill-file-path-invalid', skillFilePathInvalidText(file, normal.reason))
    const { path } = normal
    if (names.has(path))
      return refuse('skill-file-path-conflict', `skill file ${quote(path)} is there twice`)
    const conflict = names.conflictWith(path)
    if (conflict !== null)
      return refuse('skill-file-path-conflict', skillPathConflictText(path, conflict))
    names.add(path)
    paths.push(path)
  }
  return { ok: true, paths }
}
