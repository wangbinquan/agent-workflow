// The files of a skill on a disk. A disk may fold case or the encoding of letters and keep folders that hold nothing;
// a skill is a list of names, so here a file is there only under exactly its own name.

import { foldSkillFileName, skillFileNames, type SkillPathConflict } from '@agent-workflow/shared'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { realpathWriteInside } from '@/platform/workspace/local/safePath'
import {
  placeSkillFile,
  skillFilePathConflict,
  skillFilePathRefusedByDisk,
} from '../../domain/skills/skillFiles'
import type { SkillTreeFile } from '../skills/databaseSkillTrees'

/** The rights of what is created, where they are not the usual ones of the process. */
interface SkillTreeModes {
  readonly directory: number
  readonly file: number
}

const PRIVATE: SkillTreeModes = { directory: 0o700, file: 0o600 }

/** Whether there is an entry of this name, spelled like this on every level; a link is one. */
export function hasSkillEntry(root: string, path: string): boolean {
  let directory = root
  for (const name of path.split('/')) {
    if (!namesIn(directory).includes(name)) return false
    directory = join(directory, name)
  }
  return true
}

/** Whether there is a file of this name, or a folder with a file somewhere below it. */
export function hasSkillFileOrFolder(root: string, path: string): boolean {
  return hasSkillEntry(root, path) && !holdsNoFile(join(root, path))
}

/** Whether two spellings lead to the same thing on this disk. */
export function isSameSkillEntry(left: string, right: string): boolean {
  try {
    const [found, other] = [statSync(left), statSync(right)]
    return found.dev === other.dev && found.ino === other.ino
  } catch {
    return false
  }
}

/** Writes the files of a skill into an empty folder. */
export function writeSkillFiles(
  root: string,
  files: readonly SkillTreeFile[],
  modes?: SkillTreeModes,
): void {
  for (const { path, bytes } of files) createFile(root, path, bytes, modes)
  assertKeptByName(
    root,
    files.map(({ path }) => path),
  )
}

/** Adds a file, or writes over the one of this name. */
export function writeSkillFile(
  root: string,
  path: string,
  bytes: Uint8Array,
  modes?: SkillTreeModes,
): void {
  const target = realpathWriteInside(root, join(root, path))
  if (hasSkillEntry(root, path) && !lstatSync(target).isDirectory()) {
    writeFileSync(target, bytes)
    return
  }
  makeRoom(root, path)
  createFile(root, path, bytes, modes)
  assertKeptByName(root, [path])
}

/**
 * A skill as a resource package or a draft leaves it, written into an empty folder: what is stored stays as it is,
 * SKILL.md is made anew from the stored one, and the files that came with the update are put beside them.
 */
export function writeUpdatedSkill(
  root: string,
  update: {
    readonly stored: readonly SkillTreeFile[]
    readonly main: (previous: string | null) => string
    readonly files: readonly SkillTreeFile[]
  },
): void {
  mkdirSync(root, { recursive: true, mode: PRIVATE.directory })
  writeSkillFiles(root, update.stored, PRIVATE)
  const main = join(root, 'SKILL.md')
  const previous = existsSync(main) ? readFileSync(main, 'utf8') : null
  writeFileSync(main, update.main(previous), { mode: PRIVATE.file })
  const names = skillFileNames([...update.stored.map(({ path }) => path), 'SKILL.md'])
  for (const { path, bytes } of update.files) {
    placeSkillFile(names, path)
    writeSkillFile(root, path, bytes, PRIVATE)
  }
}

/** Removes a file, or a folder with all that is in it, and the folders above that hold no file any more. */
export function removeSkillFile(root: string, path: string): void {
  if (!hasSkillEntry(root, path)) return
  rmSync(realpathWriteInside(root, join(root, path)), { recursive: true, force: true })
  for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
    const folder = join(root, path.slice(0, slash))
    if (!holdsNoFile(folder)) return
    rmSync(folder, { recursive: true, force: true })
  }
}

function createFile(
  root: string,
  path: string,
  bytes: Uint8Array,
  modes: SkillTreeModes | undefined,
): void {
  const target = join(root, path)
  try {
    mkdirSync(dirname(target), { recursive: true, ...(modes && { mode: modes.directory }) })
    // Never over something else: a disk that folds case would lose the other file.
    writeFileSync(target, bytes, { flag: 'wx', ...(modes && { mode: modes.file }) })
  } catch (error) {
    throw refusedByDisk(root, path, error)
  }
}

/**
 * A disk may say yes and keep the file under another name or inside another file: Windows takes `a:b` for a part of `a`.
 * The file would be lost without a word. How the letters of a name are encoded is the disk's affair.
 */
function assertKeptByName(root: string, paths: readonly string[]): void {
  const asStored = (name: string): string => name.normalize('NFC')
  const listed = new Map<string, ReadonlySet<string>>()
  for (const path of paths) {
    let directory = root
    for (const name of path.split('/')) {
      const names = listed.get(directory) ?? new Set(namesIn(directory).map(asStored))
      listed.set(directory, names)
      if (!names.has(asStored(name))) throw skillFilePathRefusedByDisk(path)
      directory = join(directory, name)
    }
  }
}

/** The disk has the last word on a name; what it says becomes the same answer the rule would have given. */
function refusedByDisk(root: string, path: string, error: unknown): unknown {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'EEXIST':
    case 'EISDIR':
    case 'ENOTDIR':
      return skillFilePathConflict(path, whatIsInTheWay(root, path))
    case 'ENAMETOOLONG':
      return skillFilePathRefusedByDisk(path, 'too-long')
    // ENOENT too: the folders are there, so nothing is missing. Windows answers it to a name it cannot store.
    case 'EINVAL':
    case 'ENOENT':
      return skillFilePathRefusedByDisk(path)
    default:
      return error
  }
}

function whatIsInTheWay(root: string, path: string): SkillPathConflict {
  const names = path.split('/')
  for (const [index, name] of names.entries()) {
    const above = names.slice(0, index)
    const here = [...above, name].join('/')
    const directory = join(root, ...above)
    const found = namesIn(directory)
    if (found.includes(name)) {
      if (namesIn(join(root, here)).length > 0) continue
      return { path, existing: here, kind: 'file-folder' }
    }
    const twin = found.find((other) => isSameSkillEntry(join(directory, other), join(root, here)))
    if (twin === undefined) break
    return { path: here, existing: [...above, twin].join('/'), kind: 'case' }
  }
  return { path, existing: path, kind: 'file-folder' }
}

/**
 * Deleting used to leave emptied folders behind. Nothing is lost with them, so they give way. Whatever else answers to
 * the name does not: some disks fold more than the rule does, and would put the file into a folder spelled otherwise.
 */
function makeRoom(root: string, path: string): void {
  let directory = root
  const names = path.split('/')
  for (const [index, name] of names.entries()) {
    const found = namesIn(directory)
    if (index < names.length - 1 && found.includes(name)) {
      directory = join(directory, name)
      continue
    }
    for (const other of found) {
      const entry = join(directory, other)
      if (foldSkillFileName(other) === foldSkillFileName(name) && holdsNoFile(entry))
        rmSync(entry, { recursive: true, force: true })
    }
    if (existsSync(join(directory, name)))
      throw skillFilePathConflict(path, whatIsInTheWay(root, path))
    return
  }
}

/** A folder with nothing but such folders in it. */
function holdsNoFile(entry: string): boolean {
  return (
    lstatSync(entry).isDirectory() &&
    readdirSync(entry).every((name) => holdsNoFile(join(entry, name)))
  )
}

/** None for what is not there, or is no folder. */
function namesIn(directory: string): readonly string[] {
  try {
    return readdirSync(directory)
  } catch {
    return []
  }
}
