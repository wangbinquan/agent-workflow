// RFC-746 E: one skill seen by the names of its files, for the cases about what a name may be and what it clashes with:
// typed through the file operations, or brought in by an archive, a package, a draft or a fusion.
//
// `plantSkill` puts files into a skill under any name. The stores have no rule of their own for one, so this is also how
// a case gets the names that older releases let in.

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import { DomainError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

import {
  createManagedSkillWithFiles,
  deleteSkillFile,
  listSkillFiles,
  listSkillVersions,
  openSkillFile,
  restoreSkillVersion,
  writeSkillFile,
} from './skillUseCases'

/** File names with their text. */
export type FilesByName = Readonly<Record<string, string>>

export const PLANTED_MAIN = '---\nname: named\ndescription: d\n---\nbody\n'

const bytes = (text: string) => new TextEncoder().encode(text)

/** Whether the disk of this machine takes the two for different names. Linux does, macOS does not. */
export function toldApart(left: string, right: string): boolean {
  const folder = mkdtempSync(join(tmpdir(), 'aw-skill-names-'))
  try {
    writeFileSync(join(folder, left), '')
    return !existsSync(join(folder, right))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Each two that a disk may take for one. */
const OLD_TWINS = {
  'Case.md': 'upper',
  'case.md': 'lower',
  'skill.md': 'not the main file',
  '\u00e9.md': 'one character',
  'e\u0301.md': 'two characters',
}
/** Only rows can hold these. */
const OLD_ROWS = {
  docs: 'a file',
  'docs/a.md': 'below it',
  'docs/a.md/inner.md': 'below that',
  'SKILL.md/x.md': 'below the main file',
  [`${'n'.repeat(300)}.md`]: 'too long for a disk',
}
/** Names with a text each that older releases stored and the rule refuses today. */
export const oldNamesIn = (store: 'disk' | 'rows'): FilesByName => ({
  'C:/d.md': 'drive',
  'a\\b.md': 'backslash',
  ...(store === 'rows'
    ? { ...OLD_TWINS, ...OLD_ROWS }
    : toldApart('Case', 'case')
      ? OLD_TWINS
      : {}),
})

/** A refusal as the page gets it. */
export interface Refused {
  readonly code: string
  readonly category: string
  readonly details?: unknown
}

/** The answer, or the refusal. An error without a code would be a 500, and fails the case. */
export async function answer<T>(asked: Promise<T>): Promise<T | Refused> {
  try {
    return await asked
  } catch (error) {
    if (!(error instanceof DomainError)) throw error
    return { code: error.code, category: error.category, details: error.details }
  }
}

export const invalidName = (path: string, reason: string): Refused => ({
  code: 'skill-file-path-invalid',
  category: 'validation',
  details: { path, reason },
})
export const nameClash = (
  path: string,
  existing: string,
  kind: 'file-folder' | 'case',
): Refused => ({
  code: 'skill-file-path-conflict',
  category: 'conflict',
  details: { path, existing, kind },
})

/** A new skill with these files beside a SKILL.md; without an owner it is nobody's. */
export async function plantSkill(
  db: PersistenceDb,
  content: SkillContentBinding,
  name: string,
  files: FilesByName,
  ownerUserId?: string,
): Promise<string> {
  const { id } = await createManagedSkillWithFiles(
    db,
    content,
    { name, description: 'd', ...(ownerUserId !== undefined && { ownerUserId }) },
    {
      kind: 'files',
      files: Object.entries(files).map(([path, text]) => ({ path, content: bytes(text) })),
      mainContent: bytes(PLANTED_MAIN),
    },
  )
  return id
}

/** What a caller who may do everything sees of a skill, and can do with its files. */
export function skillFilesOf(db: PersistenceDb, content: SkillContentBinding, id: string) {
  const listed = async (kind: 'file' | 'dir') =>
    (await listSkillFiles(db, content, id))
      .flatMap(({ path, type }) => (type === kind ? [path] : []))
      .sort()
  const read = (path: string) => answer(openSkillFile(db, content, id, path))
  return {
    id,
    content,
    read,
    names: () => listed('file'),
    folders: () => listed('dir'),
    /** The name in the receipt, or the refusal. */
    async write(path: string, text = path) {
      const answered = await answer(writeSkillFile(db, content, id, path, text))
      return 'code' in answered ? answered : answered.path
    },
    async remove(path: string) {
      const answered = await answer(deleteSkillFile(db, content, id, path))
      return 'code' in answered ? answered : answered.deleted.path
    },
    /** Every file in the list, read by the name it has there. */
    async contents(): Promise<Record<string, string>> {
      const texts: Record<string, string> = {}
      for (const path of await listed('file')) {
        const file = await read(path)
        if ('code' in file) throw new Error(`${path}: ${file.code}`)
        if (file.path !== path) throw new Error(`${path} was read as ${file.path}`)
        texts[path] = file.content
      }
      return texts
    },
    restore: (version: number) =>
      answer(
        restoreSkillVersion(db, content, id, version, null, { unfuseForRestore: async () => [] }),
      ),
    versions: async () => (await listSkillVersions(db, content, id)).length,
  }
}
export type SkillFiles = ReturnType<typeof skillFilesOf>

/** Every byte there is of a skill: its row, its versions, its trees in the database, its files on the disk. */
export async function everythingOf(db: PersistenceDb, home: string, id: string) {
  const { skills, skillVersions, skillContentEntries } = tablesOf(db)
  const inOrder = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).sort()
  const files: string[] = []
  const walk = (folder: string) => {
    for (const name of readdirSync(join(home, folder))) {
      const path = `${folder}/${name}`
      if (statSync(join(home, path)).isDirectory()) walk(path)
      else files.push(`${path}: ${readFileSync(join(home, path), 'base64')}`)
    }
  }
  if (existsSync(join(home, 'skills', id))) walk(`skills/${id}`)
  return {
    skill: inOrder(await db.select().from(skills).where(eq(skills.id, id))),
    versions: inOrder(await db.select().from(skillVersions).where(eq(skillVersions.skillId, id))),
    trees: inOrder(
      await db.select().from(skillContentEntries).where(eq(skillContentEntries.skillId, id)),
    ),
    files: files.sort(),
  }
}
