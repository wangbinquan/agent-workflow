// RFC-746 E: the files of one skill by their names, on both kinds of deployment and both engines.
//
// A standalone deployment keeps a skill as files, a hosted one as rows, and each used to have a rule of its own for a
// name: `./a.md` could be written and then not be read, `a/../b.md` was a file here and an error there, a file could lie
// under the name of a folder. Every case below is asked of both, and the answers have to be the same. The rule by itself
// is in `packages/shared/tests/skill-path.test.ts`, what an archive, a package, a draft or a fusion brings in
// `rfc746-skill-file-imports.test.ts`.
//
// The names an older release let in are planted through the stores, which have no rule of their own.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import { writeSkillFiles } from '@/modules/resource-catalog/infrastructure/local/fileSkillTree'
import { createDatabaseSkillContent } from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'

import {
  SKILL_FILE_SPELLINGS,
  type SkillFileSpelling,
} from '../../shared/tests/helpers/skillFileSpellings'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import {
  everythingOf,
  invalidName as invalid,
  nameClash as clash,
  oldNamesIn,
  PLANTED_MAIN as MAIN,
  plantSkill,
  skillFilesOf,
  toldApart,
  type FilesByName,
  type Refused,
  type SkillFiles,
} from './helpers/skillFileNames'
import { readSkillContent, writeSkillContent } from './helpers/skillUseCases'

const DISK_KEEPS_CASE = toldApart('Case', 'case')

// ---------------------------------------------------------------- what a caller is told

const PROTECTED: Refused = { code: 'skill-md-protected', category: 'conflict' }
const MISSING: Refused = { code: 'skill-file-not-found', category: 'not-found' }

const MAIN_SPELLINGS = ['SKILL.md', './SKILL.md', 'SKILL.md/', 'skill.md', '\u017fKILL.md']

/** What writing, reading and then deleting a name of the table answers in a skill with `SKILL.md` and `keep.md`. */
function expected(spelling: SkillFileSpelling, content: string) {
  const { typed } = spelling
  const all = (refused: Refused) => ({ written: refused, read: refused, removed: refused })
  if (typed === '') return all({ code: 'path-required', category: 'validation' })
  if ('refused' in spelling) return all(invalid(typed, spelling.refused))
  const { stored } = spelling
  if (MAIN_SPELLINGS.includes(typed)) {
    const read = stored === 'SKILL.md' ? { path: 'SKILL.md', content: MAIN } : MISSING
    return { written: PROTECTED, read, removed: PROTECTED }
  }
  if (stored.startsWith('SKILL.md/'))
    return { written: clash(stored, 'SKILL.md', 'file-folder'), read: MISSING, removed: MISSING }
  return { written: stored, read: { path: stored, content }, removed: stored }
}

// ---------------------------------------------------------------- one skill in one place

describeEachProvider('RFC-746 the files of one skill', (harness) => {
  let home: string
  let skillsMade = 0
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-skill-names-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const onDisk = () => createFileSkillContentBinding(harness.db, home)
  const inRows = () => createDatabaseSkillContent({ db: harness.db })

  interface Place {
    /** Who wrote the skill, and who uses it now. */
    readonly written: () => SkillContentBinding
    readonly used: () => SkillContentBinding
  }
  const DISK: Place = { written: onDisk, used: onDisk }
  /** A hosted database that a standalone deployment took over: the first change puts the files on the disk. */
  const TAKEN_OVER: Place = { written: inRows, used: onDisk }
  const ROWS: Place = { written: inRows, used: inRows }
  const DEPLOYMENTS = { 'on a disk': DISK, 'in rows': ROWS }
  const PLACES = { ...DEPLOYMENTS, 'in rows that a standalone deployment took over': TAKEN_OVER }

  /** A skill with these files beside its SKILL.md, whatever they are called. */
  async function skillIn(place: Place, files: FilesByName) {
    const name = `named-${(skillsMade += 1)}`
    const id = await plantSkill(harness.db, place.written(), name, files, 'u_owner')
    return skillFilesOf(harness.db, place.used(), id)
  }
  const everything = (id: string) => everythingOf(harness.db, home, id)

  /** Where a standalone deployment keeps the live files. */
  const liveFolder = (id: string) => join(home, 'skills', id, 'files')

  // -------------------------------------------------------------- one rule

  for (const [where, place] of Object.entries(DEPLOYMENTS)) {
    // Two rules were asked before: a name could be written and then not be read or deleted.
    test(`46 ways to write a name are written, read and deleted as the one rule says, ${where}`, async () => {
      const skill = await skillIn(place, { 'keep.md': 'kept' })
      const answered: unknown[] = []
      for (const { typed } of SKILL_FILE_SPELLINGS) {
        const written = await skill.write(typed, 'text')
        const read = await skill.read(typed)
        answered.push([typed, { written, read, removed: await skill.remove(typed) }])
        // Nothing of it stays behind, no folder either.
        expect([typed, await skill.names(), await skill.folders()]).toEqual([
          typed,
          ['SKILL.md', 'keep.md'],
          [],
        ])
      }
      expect(answered).toEqual(
        SKILL_FILE_SPELLINGS.map((spelling) => [spelling.typed, expected(spelling, 'text')]),
      )
    }, 90_000)
  }

  for (const [where, place] of Object.entries(PLACES)) {
    test(`what one spelling wrote, others read, change and delete, ${where}`, async () => {
      const skill = await skillIn(place, {})
      expect(await skill.write('docs\\a.md', 'first')).toBe('docs/a.md')
      expect(await skill.read('./docs//a.md')).toEqual({ path: 'docs/a.md', content: 'first' })
      expect(await skill.write('docs/./a.md/', 'second')).toBe('docs/a.md')
      expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, 'docs/a.md': 'second' })
      expect(await skill.read('docs/')).toMatchObject({ code: 'skill-file-is-dir' })
      expect(await skill.remove('./docs/a.md')).toBe('docs/a.md')
      expect(await skill.names()).toEqual(['SKILL.md'])
      expect(await skill.remove('./docs/a.md')).toMatchObject(MISSING)
    }, 30_000)

    // ------------------------------------------------------------ refusals

    test(`a name that cannot be, or clashes, is refused and changes not one byte, ${where}`, async () => {
      const skill = await skillIn(place, {
        'docs/a.md': 'a',
        'notes.md': 'n',
        '\u00e9t\u00e9.md': 'e',
      })
      const before = await everything(skill.id)
      const refusals: readonly (readonly [string, Refused])[] = [
        ['../x.md', invalid('../x.md', 'parent')],
        ['docs/../x.md', invalid('docs/../x.md', 'parent')],
        ['/x.md', invalid('/x.md', 'absolute')],
        ['C:/x.md', invalid('C:/x.md', 'drive')],
        ['./', invalid('./', 'empty')],
        ['a\u0000.md', invalid('a\u0000.md', 'nul')],
        // 86 characters of three bytes each: 258.
        ['\u6587'.repeat(86), invalid('\u6587'.repeat(86), 'too-long')],
        ...MAIN_SPELLINGS.map((path) => [path, PROTECTED] as const),
        // A file over a folder, and a file below a file.
        ['docs', clash('docs', 'docs/a.md', 'file-folder')],
        ['notes.md/x.md', clash('notes.md/x.md', 'notes.md', 'file-folder')],
        ['SKILL.md/x.md', clash('SKILL.md/x.md', 'SKILL.md', 'file-folder')],
        // Two names many a disk takes for one.
        ['Notes.md', clash('Notes.md', 'notes.md', 'case')],
        ['docs/A.md', clash('docs/A.md', 'docs/a.md', 'case')],
        ['Docs/A.md', clash('Docs/A.md', 'docs/a.md', 'case')],
        ['Docs', clash('Docs', 'docs', 'case')],
        ['Docs/b.md', clash('Docs', 'docs', 'case')],
        ['e\u0301te\u0301.md', clash('e\u0301te\u0301.md', '\u00e9t\u00e9.md', 'case')],
      ]
      for (const [typed, refusal] of refusals) {
        expect([typed, await skill.write(typed)]).toEqual([typed, refusal])
        expect([typed, await everything(skill.id)]).toEqual([typed, before])
      }
      // A deletion never clashes: such a file is not there. `docs` is, as a folder.
      for (const [typed, refusal] of refusals) {
        if (typed === 'docs') continue
        const answered = refusal.code === 'skill-file-path-conflict' ? MISSING : refusal
        expect([typed, await skill.remove(typed)]).toMatchObject([typed, answered])
        expect([typed, await everything(skill.id)]).toEqual([typed, before])
      }
    }, 90_000)
  }

  // -------------------------------------------------------------- names of an older release

  /** What the page must not lose: an old name stays readable, and a change goes back under it, not into a second file. */
  async function changedUnderItsOwnName(skill: SkillFiles, name: string) {
    expect([name, await skill.read(name)]).toMatchObject([name, { path: name }])
    const before = await skill.names()
    expect([name, await skill.write(name, `${name} again`)]).toEqual([name, name])
    expect([name, await skill.read(name)]).toEqual([name, { path: name, content: `${name} again` }])
    expect(await skill.names()).toEqual(before)
  }

  for (const [where, place] of Object.entries(PLACES)) {
    test(`old names are read, changed and deleted one by one, and stand in no other file’s way, ${where}`, async () => {
      const old = oldNamesIn(place === ROWS ? 'rows' : 'disk')
      const skill = await skillIn(place, { ...old, 'keep.md': 'kept' })
      const { db } = harness
      expect(await skill.contents()).toEqual({ ...old, 'keep.md': 'kept', 'SKILL.md': MAIN })

      // Everything else goes on as before.
      expect(await skill.write('new/file.md', 'new')).toBe('new/file.md')
      expect(await skill.write('keep.md', 'changed')).toBe('keep.md')
      const saved = await writeSkillContent(db, skill.content, skill.id, { bodyMd: 'another body' })
      expect(saved.bodyMd).toContain('another body')
      expect(Object.keys(await skill.contents()).sort()).toEqual(
        [...Object.keys(old), 'SKILL.md', 'keep.md', 'new/file.md'].sort(),
      )

      for (const name of Object.keys(old)) await changedUnderItsOwnName(skill, name)

      let left = await skill.names()
      for (const name of Object.keys(old)) {
        expect([name, await skill.remove(name)]).toEqual([name, name])
        left = left.filter((path) => path !== name)
        expect([name, await skill.names()]).toEqual([name, left])
      }
      expect(left).toEqual(['SKILL.md', 'keep.md', 'new/file.md'])
      expect((await readSkillContent(db, skill.content, skill.id)).bodyMd).toContain('another body')

      // The first version comes back as it was, its clashes with it.
      expect(await skill.restore(1)).not.toHaveProperty('code')
      expect(await skill.contents()).toEqual({ ...old, 'keep.md': 'kept', 'SKILL.md': MAIN })
    }, 120_000)
  }

  test('an old name that is typed otherwise is another name', async () => {
    const skill = await skillIn(ROWS, { 'a\\b.md': 'backslash', 'C:/d.md': 'drive' })
    expect(await skill.read('a/b.md')).toMatchObject(MISSING)
    expect(await skill.write('a/b.md', 'slash')).toBe('a/b.md')
    // Both are there now, and each is still found by its own name.
    expect(await skill.contents()).toMatchObject({ 'a\\b.md': 'backslash', 'a/b.md': 'slash' })
    expect(await skill.remove('./a\\b.md')).toBe('a/b.md')
    expect(await skill.remove('./C:/d.md')).toEqual(invalid('./C:/d.md', 'drive'))
    expect(await skill.names()).toEqual(['C:/d.md', 'SKILL.md', 'a\\b.md'])
  }, 30_000)

  test('a second SKILL.md in other letters is a file like any other, once an older release stored it', async () => {
    const skill = await skillIn(ROWS, { 'skill.md': 'not the main file' })
    expect(await skill.write('skill.md', 'changed')).toBe('skill.md')
    for (const typed of ['SKILL.md', './SKILL.md', './skill.md', 'Skill.md'])
      expect([typed, await skill.write(typed)]).toEqual([typed, PROTECTED])
    expect(await skill.remove('skill.md')).toBe('skill.md')
    // Gone, it does not come back.
    expect(await skill.write('skill.md')).toEqual(PROTECTED)
    expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN })
  }, 30_000)

  test('where a file and a folder share a name, the file goes first and the folder the next time', async () => {
    const skill = await skillIn(ROWS, { docs: 'file', 'docs/a.md': 'a', 'docs/deep/b.md': 'b' })
    expect(await skill.folders()).toEqual(['docs', 'docs/deep'])
    expect(await skill.remove('docs')).toBe('docs')
    expect(await skill.names()).toEqual(['SKILL.md', 'docs/a.md', 'docs/deep/b.md'])
    expect(await skill.remove('docs')).toBe('docs')
    expect(await skill.names()).toEqual(['SKILL.md'])
  }, 30_000)

  // A disk cannot hold both. That has to be said in words, and must not keep the user from putting it right.
  test('a standalone deployment that took such rows over says what clashes, until one of the two is deleted', async () => {
    const skill = await skillIn(TAKEN_OVER, { docs: 'file', 'docs/a.md': 'a' })
    const before = await everything(skill.id)
    expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, docs: 'file', 'docs/a.md': 'a' })
    expect(await skill.write('new.md')).toEqual(clash('docs/a.md', 'docs', 'file-folder'))
    expect(await everything(skill.id)).toEqual(before)

    expect(await skill.remove('docs')).toBe('docs')
    expect(await skill.write('new.md', 'new')).toBe('new.md')
    expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, 'docs/a.md': 'a', 'new.md': 'new' })
    expect(await skill.restore(1)).toEqual(clash('docs/a.md', 'docs', 'file-folder'))
    expect(await skill.names()).toEqual(['SKILL.md', 'docs/a.md', 'new.md'])
  }, 30_000)

  // The first change puts every file on the disk. Written over one another, one of the two would be gone without a word.
  test('no file of such rows is lost on a disk that holds only one of the two', async () => {
    const sharp = '\u017fa.md'
    const pairs = [
      {
        files: { docs: 'file', 'docs/deep/a.md': 'below' },
        kind: 'file-folder',
        heldByADisk: false,
      },
      {
        files: { 'Case.md': 'upper', 'case.md': 'lower' },
        kind: 'case',
        heldByADisk: DISK_KEEPS_CASE,
      },
      {
        files: { 'sa.md': 's', [sharp]: 'long s' },
        kind: 'case',
        heldByADisk: toldApart('sa.md', sharp),
      },
    ] as const
    for (const { files, kind, heldByADisk } of pairs) {
      const skill = await skillIn(TAKEN_OVER, files)
      const [first, second] = Object.keys(files) as [string, string]
      if (heldByADisk) {
        expect(await skill.write('new.md', 'new')).toBe('new.md')
        expect(await skill.contents()).toEqual({ ...files, 'SKILL.md': MAIN, 'new.md': 'new' })
        continue
      }
      const before = await everything(skill.id)
      expect(await skill.write('new.md')).toEqual(clash(second, first, kind))
      expect(await everything(skill.id)).toEqual(before)
      expect(await skill.contents()).toEqual({ ...files, 'SKILL.md': MAIN })
    }
  }, 30_000)

  // -------------------------------------------------------------- folders

  test('a skill that has both Docs/ and docs/ still gets files in either', async () => {
    // A disk that ignores case cannot hold such a skill.
    for (const place of DISK_KEEPS_CASE ? Object.values(PLACES) : [ROWS]) {
      const skill = await skillIn(place, { 'Docs/a.md': 'upper', 'docs/b.md': 'lower' })
      expect(await skill.write('Docs/c.md')).toBe('Docs/c.md')
      expect(await skill.write('docs/d.md')).toBe('docs/d.md')
      expect(await skill.write('DOCS/e.md')).toMatchObject({
        code: 'skill-file-path-conflict',
        details: { path: 'DOCS', kind: 'case' },
      })
      // The two folders are there, but no file may be there twice.
      expect(await skill.write('docs/a.md')).toEqual(clash('docs/a.md', 'Docs/a.md', 'case'))
      expect(await skill.names()).toEqual([
        'Docs/a.md',
        'Docs/c.md',
        'SKILL.md',
        'docs/b.md',
        'docs/d.md',
      ])
      expect(await skill.folders()).toEqual(['Docs', 'docs'])
    }
  }, 30_000)

  for (const [where, place] of Object.entries(PLACES)) {
    test(`a folder goes with its last file, and its name can be a file’s then, ${where}`, async () => {
      const skill = await skillIn(place, { 'docs/deep/a.md': 'a', 'docs/deep/b.md': 'b' })
      expect(await skill.write('docs')).toMatchObject({ code: 'skill-file-path-conflict' })
      expect(await skill.remove('docs/deep/a.md')).toBe('docs/deep/a.md')
      expect(await skill.folders()).toEqual(['docs', 'docs/deep'])
      expect(await skill.remove('docs/deep/b.md')).toBe('docs/deep/b.md')
      expect(await skill.folders()).toEqual([])
      expect(await skill.remove('docs')).toMatchObject(MISSING)
      expect(await skill.write('docs', 'a file now')).toBe('docs')
      expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, docs: 'a file now' })
      if (existsSync(liveFolder(skill.id)))
        expect(readdirSync(liveFolder(skill.id)).sort()).toEqual(['SKILL.md', 'docs'])
    }, 30_000)

    // On a disk that ignores case the old folder used to stay, and the new file ended up in `Docs/`: written as
    // `docs/a.md`, it could not be read by that name.
    test(`a folder is renamed in its letters only: its files are deleted, then written anew, ${where}`, async () => {
      const skill = await skillIn(place, { 'Docs/Deep/a.md': 'old' })
      expect(await skill.remove('Docs/Deep/a.md')).toBe('Docs/Deep/a.md')
      expect(await skill.write('docs/deep/a.md', 'new')).toBe('docs/deep/a.md')
      expect(await skill.read('docs/deep/a.md')).toEqual({ path: 'docs/deep/a.md', content: 'new' })
      expect(await skill.names()).toEqual(['SKILL.md', 'docs/deep/a.md'])
      expect(await skill.folders()).toEqual(['docs', 'docs/deep'])
      expect(await skill.read('Docs/Deep/a.md')).toMatchObject(MISSING)
      if (existsSync(liveFolder(skill.id)))
        expect(readdirSync(liveFolder(skill.id)).sort()).toEqual(['SKILL.md', 'docs'])
    }, 30_000)
  }

  describe('folders an older release left behind empty on the disk', () => {
    async function withEmptyFolders(...folders: string[]) {
      const skill = await skillIn(DISK, { 'keep/a.md': 'kept' })
      // In the version that was made of the files as well: that is what the list shows.
      const version = join(home, 'skills', skill.id, 'versions', 'v1', 'files')
      for (const tree of [liveFolder(skill.id), version]) {
        expect(existsSync(join(tree, 'keep/a.md'))).toBe(true)
        for (const folder of folders) mkdirSync(join(tree, folder), { recursive: true })
      }
      return skill
    }

    // The list used to show them, and deleting one was answered with success and changed nothing.
    test('they are not there, as in rows: not in the list, and not for a deletion', async () => {
      const skill = await withEmptyFolders('docs/deep/deeper', 'keep/empty')
      expect(await skill.folders()).toEqual(['keep'])
      for (const folder of ['docs', 'docs/deep', 'keep/empty'])
        expect([folder, await skill.remove(folder)]).toEqual([folder, MISSING])
      expect(await skill.versions()).toBe(1)
      expect(await skill.remove('keep')).toBe('keep')
      expect(await skill.names()).toEqual(['SKILL.md'])
    }, 30_000)

    // `EISDIR`, a 500.
    test('they give way to a file of the same name', async () => {
      const skill = await withEmptyFolders('docs/deep/deeper', 'keep/a')
      expect(await skill.write('docs', 'a file')).toBe('docs')
      expect(await skill.write('keep/a', 'another')).toBe('keep/a')
      expect(await skill.contents()).toEqual({
        'SKILL.md': MAIN,
        docs: 'a file',
        'keep/a': 'another',
        'keep/a.md': 'kept',
      })
    }, 30_000)

    test('they give way to a folder spelled otherwise, and take a file under their own name', async () => {
      const skill = await withEmptyFolders('Docs/Deep', 'here')
      expect(await skill.write('docs/deep/a.md', 'a')).toBe('docs/deep/a.md')
      expect(await skill.write('here/b.md', 'b')).toBe('here/b.md')
      expect(await skill.names()).toEqual(['SKILL.md', 'docs/deep/a.md', 'here/b.md', 'keep/a.md'])
      expect(await skill.read('docs/deep/a.md')).toEqual({ path: 'docs/deep/a.md', content: 'a' })
      expect(readdirSync(liveFolder(skill.id)).sort()).toEqual(['SKILL.md', 'docs', 'here', 'keep'])
    }, 30_000)

    test('a folder that holds a file does not', async () => {
      const skill = await withEmptyFolders('keep/empty')
      expect(await skill.write('keep')).toEqual(clash('keep', 'keep/a.md', 'file-folder'))
      expect(await skill.write('Keep/b.md')).toEqual(clash('Keep', 'keep', 'case'))
      expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, 'keep/a.md': 'kept' })
    }, 30_000)
  })

  // -------------------------------------------------------------- the disk has the last word

  // APFS takes the long s for an s, the rule does not. The file that is there must not be lost over it.
  test('a disk that takes more names for one than the rule does refuses the second file', async () => {
    const skill = await skillIn(DISK, { 'sa.md': 'first', 'sub/a.md': 'below' })
    if (toldApart('sa.md', '\u017fa.md')) {
      expect(await skill.write('\u017fa.md', 'second')).toBe('\u017fa.md')
      expect(await skill.write('\u017fub/b.md', 'second')).toBe('\u017fub/b.md')
    } else {
      expect(await skill.write('\u017fa.md')).toEqual(clash('\u017fa.md', 'sa.md', 'case'))
      expect(await skill.write('\u017fub/b.md')).toEqual(clash('\u017fub', 'sub', 'case'))
      expect(await skill.names()).toEqual(['SKILL.md', 'sa.md', 'sub/a.md'])
    }
    expect(await skill.contents()).toMatchObject({ 'sa.md': 'first', 'sub/a.md': 'below' })
  }, 30_000)

  // macOS takes 1,024 bytes for the whole way from the root of the disk, of which the skill's folder already has some.
  test('a path the rule lets in and the disk does not is refused like one that is too long', async () => {
    const skill = await skillIn(DISK, {})
    const path = Array.from({ length: 5 }, () => 'n'.repeat(200)).join('/')
    const written = await skill.write(path, 'text')
    if (process.platform === 'darwin') {
      expect(written).toEqual(invalid(path, 'too-long'))
      expect(await skill.names()).toEqual(['SKILL.md'])
    } else {
      expect(written).toBe(path)
      expect(await skill.contents()).toEqual({ 'SKILL.md': MAIN, [path]: 'text' })
    }
    // Rows have no such limit.
    expect(await (await skillIn(ROWS, {})).write(path)).toBe(path)
  }, 30_000)

  // Windows takes some names and keeps the file elsewhere (`rfc746-skill-names-on-this-disk.test.ts` runs there). Here a folder
  // that does not list what is in it stands in for such a disk.
  test('a file that is not there under its name once it is written is refused, not lost', () => {
    if (process.getuid?.() === 0) return // The administrator may list any folder.
    const bytes = new Uint8Array()
    const silent = join(home, 'silent')
    mkdirSync(silent)
    chmodSync(silent, 0o300)
    try {
      expect(() => writeSkillFiles(home, [{ path: 'silent/a.md', bytes }])).toThrow(
        'skill file path "silent/a.md" is not allowed: the disk does not take this name',
      )
    } finally {
      chmodSync(silent, 0o700)
    }
    expect(() => writeSkillFiles(home, [{ path: 'silent/b.md', bytes }])).not.toThrow()
  })

  test('a refused write leaves the number of versions as it was, an accepted one adds one', async () => {
    for (const place of Object.values(DEPLOYMENTS)) {
      const skill = await skillIn(place, { 'docs/a.md': 'a' })
      expect(await skill.write('docs')).toMatchObject({ code: 'skill-file-path-conflict' })
      expect(await skill.versions()).toBe(1)
      expect(await skill.write('./docs/a.md', 'b')).toBe('docs/a.md')
      expect(await skill.versions()).toBe(2)
      // The same text under another spelling of the name is no change.
      expect(await skill.write('docs//a.md', 'b')).toBe('docs/a.md')
      expect(await skill.versions()).toBe(2)
    }
  }, 30_000)
})

// ---------------------------------------------------------------- the same through the API

describeEachProviderHttpApplication(
  'RFC-746 the file API of a skill',
  {
    token: 'd'.repeat(64),
    opencodeVersion: null,
    dbVersion: 17,
    tempPrefix: 'aw-rfc746-skill-files-',
  },
  (scope) => {
    const headers = {
      Authorization: `Bearer ${'d'.repeat(64)}`,
      'content-type': 'application/json',
    }

    const refused = (code: string, message: string, details?: unknown) => ({
      ok: false,
      code,
      message,
      ...(details === undefined ? {} : { details }),
    })
    /** What is asked, and what both kinds of deployment have to answer; a token is only looked at for being there. */
    const CONVERSATION: readonly (readonly [
      method: 'GET' | 'PUT' | 'DELETE',
      path: string | null,
      status: number,
      body: unknown,
    ])[] = [
      ['PUT', './docs//a.md', 200, { ok: true, path: 'docs/a.md', token: expect.any(String) }],
      ['GET', 'docs\\a.md', 200, { path: 'docs/a.md', content: 'text of ./docs//a.md' }],
      ['GET', 'docs/', 422, refused('skill-file-is-dir', "'docs' is a directory")],
      [
        'PUT',
        'docs',
        409,
        refused(
          'skill-file-path-conflict',
          'skill file "docs" clashes with "docs/a.md": one name cannot be both a file and a folder',
          { path: 'docs', existing: 'docs/a.md', kind: 'file-folder' },
        ),
      ],
      [
        'PUT',
        'Docs/b.md',
        409,
        refused(
          'skill-file-path-conflict',
          'skill file "Docs/b.md" clashes with "docs": "Docs" differs from it only in upper/lower case or in how its letters are encoded',
          { path: 'Docs', existing: 'docs', kind: 'case' },
        ),
      ],
      [
        'PUT',
        'docs/../x.md',
        422,
        refused(
          'skill-file-path-invalid',
          'skill file path "docs/../x.md" is not allowed: it must not contain ".."',
          { path: 'docs/../x.md', reason: 'parent' },
        ),
      ],
      [
        'GET',
        '/x.md',
        422,
        refused(
          'skill-file-path-invalid',
          'skill file path "/x.md" is not allowed: it must not start with a slash',
          { path: '/x.md', reason: 'absolute' },
        ),
      ],
      [
        'DELETE',
        'C:/x.md',
        422,
        refused(
          'skill-file-path-invalid',
          'skill file path "C:/x.md" is not allowed: it must not start with a drive letter',
          { path: 'C:/x.md', reason: 'drive' },
        ),
      ],
      [
        'PUT',
        './SKILL.md',
        409,
        refused(
          'skill-md-protected',
          'cannot write or delete SKILL.md; edit content via POST /api/skills/:id/save',
        ),
      ],
      [
        'GET',
        './SKILL.md/x',
        404,
        refused('skill-file-not-found', "file 'SKILL.md/x' not found in skill 'named'"),
      ],
      ['GET', null, 422, refused('path-required', "'path' query parameter is required")],
      ['DELETE', 'docs/a.md/', 200, { token: expect.any(String) }],
    ]

    const hosted = () => ({
      skillContent: createDatabaseSkillContent({ db: scope.harness.db }),
    })
    const deployments = {
      'a standalone deployment': () => ({}),
      'a hosted deployment': hosted,
    }
    for (const [deployment, content] of Object.entries(deployments)) {
      test(`${deployment} answers with the stored name, and says which file is refused and why`, async () => {
        const { app } = await scope.open(content())
        const created = await app.request('/api/skills', {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'named', description: 'd', bodyMd: 'body' }),
        })
        expect(created.status).toBe(201)
        const { id } = (await created.json()) as { id: string }
        for (const [method, path, status, body] of CONVERSATION) {
          const query = path === null ? '' : `?${new URLSearchParams({ path })}`
          const response = await app.request(`/api/skills/${id}/file${query}`, {
            method,
            headers,
            ...(method === 'PUT' && { body: JSON.stringify({ content: `text of ${path}` }) }),
          })
          expect([method, path, response.status, await response.json()]).toEqual([
            method,
            path,
            status,
            body,
          ])
        }
        const files = await app.request(`/api/skills/${id}/files`, { headers })
        expect(((await files.json()) as { path: string }[]).map(({ path }) => path)).toEqual([
          'SKILL.md',
        ])
      }, 60_000)
    }
  },
)
