// RFC-746 E: the one rule for the name of a file inside a skill, and for two names that cannot stand side by side. The
// pages, the archive and package formats and the backend all ask these functions. Before, each entrance had a rule of its
// own: one machine stored `./a.md` and could not read it back, another let a file and a folder share a name.

import { describe, expect, test } from 'bun:test'

import {
  SKILL_FILE_PATH_LIMITS,
  admitSkillFileNames,
  normalizeSkillFilePath,
  skillFileNames,
  skillFilePathInvalidText,
  skillFilePathRefusedText,
  skillPathConflict,
  skillPathConflictText,
} from '../src/skill-path'
import { SKILL_FILE_SPELLINGS } from './helpers/skillFileSpellings'

/** 85 characters of three bytes each. */
const NAME_OF_255_BYTES = '\u540d'.repeat(85)
/** 63 characters of four bytes each, which JavaScript counts as 126, and three letters. */
const EMOJI_OF_255_BYTES = `${'\u{1f600}'.repeat(63)}abc`

describe('normalizeSkillFilePath', () => {
  test('every spelling that was ever tried has the one answer written in the table', () => {
    expect(SKILL_FILE_SPELLINGS).toHaveLength(46)
    expect(new Set(SKILL_FILE_SPELLINGS.map(({ typed }) => typed)).size).toBe(46)
    const answers = SKILL_FILE_SPELLINGS.map(({ typed }) => {
      const name = normalizeSkillFilePath(typed)
      return name.ok ? { typed, stored: name.path } : { typed, refused: name.reason }
    })
    expect(answers).toEqual([...SKILL_FILE_SPELLINGS])
  })

  test('a normal name is its own normal name: the second pass changes nothing', () => {
    for (const spelling of SKILL_FILE_SPELLINGS) {
      if ('stored' in spelling)
        expect(normalizeSkillFilePath(spelling.stored)).toEqual({ ok: true, path: spelling.stored })
    }
  })

  test('one name may have 255 bytes, not 255 letters', () => {
    expect(SKILL_FILE_PATH_LIMITS).toEqual({ nameBytes: 255, pathBytes: 1024 })
    const accepted = [
      NAME_OF_255_BYTES,
      EMOJI_OF_255_BYTES,
      'n'.repeat(255),
      `docs/${'n'.repeat(255)}/a.md`,
    ]
    for (const path of accepted) expect(normalizeSkillFilePath(path)).toEqual({ ok: true, path })
    const refused = [
      `${NAME_OF_255_BYTES}n`,
      `${EMOJI_OF_255_BYTES}d`,
      'n'.repeat(256),
      `docs/${'n'.repeat(256)}/a.md`,
    ]
    for (const path of refused)
      expect(normalizeSkillFilePath(path)).toEqual({ ok: false, reason: 'too-long' })
  })

  test('the whole path may have 1,024 bytes, counted after what the rule drops is gone', () => {
    // Four names of 200 letters with their slashes, and the rest of the 1,024.
    const path = `${`${'n'.repeat(200)}/`.repeat(4)}${'n'.repeat(220)}`
    expect(path).toHaveLength(1024)
    expect(normalizeSkillFilePath(path)).toEqual({ ok: true, path })
    expect(normalizeSkillFilePath(`././${path}/`)).toEqual({ ok: true, path })
    expect(normalizeSkillFilePath(`${path}n`)).toEqual({ ok: false, reason: 'too-long' })
  })

  test('a drive letter counts at the front of the normal name only', () => {
    expect(normalizeSkillFilePath('./C:/a.md')).toEqual({ ok: false, reason: 'drive' })
    expect(normalizeSkillFilePath('docs/C:/a.md')).toEqual({ ok: true, path: 'docs/C:/a.md' })
  })
})

describe('skillPathConflict', () => {
  const FILES = ['SKILL.md', 'docs/a.md', 'notes', 'R\u00e9sum\u00e9.md']

  test.each([
    ['a file that takes the place of a folder', 'docs', 'docs', 'docs/a.md', 'file-folder'],
    ['a file below a file', 'notes/more.md', 'notes/more.md', 'notes', 'file-folder'],
    ['a file far below a file', 'notes/x/y/z.md', 'notes/x/y/z.md', 'notes', 'file-folder'],
    ['a file below SKILL.md', 'SKILL.md/x', 'SKILL.md/x', 'SKILL.md', 'file-folder'],
    ['a name that differs in case', 'docs/A.md', 'docs/A.md', 'docs/a.md', 'case'],
    ['a second spelling of SKILL.md', 'skill.md', 'skill.md', 'SKILL.md', 'case'],
    [
      'the same letters encoded another way',
      'Re\u0301sume\u0301.md',
      'Re\u0301sume\u0301.md',
      'R\u00e9sum\u00e9.md',
      'case',
    ],
    ['a folder that differs in case', 'Docs/b.md', 'Docs', 'docs', 'case'],
    ['a file named like a folder but for its case', 'DOCS', 'DOCS', 'docs', 'case'],
    ['a folder named like a file but for its case', 'Notes/b.md', 'Notes', 'notes', 'case'],
  ] as const)('%s', (_what, file, path, existing, kind) => {
    expect(skillPathConflict(FILES, file)).toEqual({ path, existing, kind })
  })

  test('a file that is there already is written over, whatever else is there', () => {
    for (const path of FILES) expect(skillPathConflict(FILES, path)).toBeNull()
    // An older release let these two in.
    expect(skillPathConflict(['docs', 'docs/a.md'], 'docs')).toBeNull()
    expect(skillPathConflict(['docs', 'docs/a.md'], 'docs/a.md')).toBeNull()
  })

  test('what merely begins alike is no conflict', () => {
    for (const path of ['doc', 'docs2', 'docs/a.md.bak', 'notes.md', 'other/docs/a.md'])
      expect(skillPathConflict(FILES, path)).toBeNull()
  })

  test('where both spellings of a folder are there, either can still get files', () => {
    const both = ['SKILL.md', 'Docs/a.md', 'docs/b.md']
    expect(skillPathConflict(both, 'Docs/c.md')).toBeNull()
    expect(skillPathConflict(both, 'docs/c.md')).toBeNull()
    // Not a third spelling, and not the same file on both sides.
    expect(skillPathConflict(both, 'DOCS/c.md')?.kind).toBe('case')
    expect(skillPathConflict(both, 'docs/a.md')).toEqual({
      path: 'docs/a.md',
      existing: 'Docs/a.md',
      kind: 'case',
    })
  })

  test('a file above comes before a difference in case', () => {
    expect(skillPathConflict(['docs', 'Docs/a.md'], 'docs/a.md')).toEqual({
      path: 'docs/a.md',
      existing: 'docs',
      kind: 'file-folder',
    })
  })

  test('a list that grows remembers what was added', () => {
    const names = skillFileNames(['SKILL.md'])
    expect(names.conflictWith('docs')).toBeNull()
    names.add('docs/a.md')
    expect(names.has('docs/a.md')).toBe(true)
    expect(names.has('docs')).toBe(false)
    expect(names.conflictWith('docs')).toEqual({
      path: 'docs',
      existing: 'docs/a.md',
      kind: 'file-folder',
    })
  })
})

describe('admitSkillFileNames', () => {
  test('all in normal form, in the order they came', () => {
    expect(admitSkillFileNames(['SKILL.md'], ['./b.md', 'docs\\a.md'])).toEqual({
      ok: true,
      paths: ['b.md', 'docs/a.md'],
    })
  })

  test('the first that cannot be there is named as it was given', () => {
    const refusal = (kept: readonly string[], incoming: readonly string[]) => {
      const admitted = admitSkillFileNames(kept, incoming)
      if (admitted.ok) throw new Error('the names were let in')
      return admitted.problem
    }
    expect(refusal([], ['a.md', '../b.md', '/c.md'])).toEqual({
      file: '../b.md',
      code: 'skill-file-path-invalid',
      message: 'skill file path "../b.md" is not allowed: it must not contain ".."',
    })
    expect(refusal([], ['Docs/a.md', 'docs/A.md'])).toEqual({
      file: 'docs/A.md',
      code: 'skill-file-path-conflict',
      message:
        'skill file "docs/A.md" clashes with "Docs/a.md": "docs/A.md" differs from it only in upper/lower case or in how its letters are encoded',
    })
    expect(refusal([], ['a.md', './a.md'])).toEqual({
      file: './a.md',
      code: 'skill-file-path-conflict',
      message: 'skill file "a.md" is there twice',
    })
    expect(refusal(['docs/a.md'], ['docs'])).toEqual({
      file: 'docs',
      code: 'skill-file-path-conflict',
      message:
        'skill file "docs" clashes with "docs/a.md": one name cannot be both a file and a folder',
    })
  })

  test('names that were stored before are not held against each other', () => {
    expect(admitSkillFileNames(['docs', 'docs/a.md', 'C:/x.md'], ['new.md'])).toEqual({
      ok: true,
      paths: ['new.md'],
    })
  })
})

describe('what an answer says to a reader who sees nothing but the message', () => {
  test.each([
    ['parent', '../b.md', '"../b.md" is not allowed: it must not contain ".."'],
    ['absolute', '\\a.md', '"\\\\a.md" is not allowed: it must not start with a slash'],
    ['drive', 'C:/a.md', '"C:/a.md" is not allowed: it must not start with a drive letter'],
    ['empty', './', '"./" is not allowed: it names no file'],
    ['nul', 'a\u0000.md', '"a\\u0000.md" is not allowed: it must not contain the character U+0000'],
  ] as const)('a refusal names the path and the reason: %s', (reason, typed, said) => {
    expect(skillFilePathInvalidText(typed, reason)).toBe(`skill file path ${said}`)
  })

  test('a disk refuses in other words than the rule: its limits are not the ones the rule names', () => {
    expect(skillFilePathRefusedText('a?.md')).toBe(
      'skill file path "a?.md" is not allowed: the disk does not take this name',
    )
    expect(skillFilePathRefusedText('deep/a.md', 'too-long')).toBe(
      'skill file path "deep/a.md" is not allowed: the disk this skill lies on does not take a path this long',
    )
  })

  test('a path refused for its length is not repeated in full', () => {
    const said = skillFilePathInvalidText('n'.repeat(5000), 'too-long')
    expect(said).toBe(
      `skill file path "${'n'.repeat(160)}\u2026" is not allowed: each name may have 255 bytes, the whole path 1024`,
    )
  })

  test('a clash in a folder on the way names the file, the folder that is there and the one meant', () => {
    const conflict = skillPathConflict(['docs/a.md'], 'Docs/b.md')!
    expect(skillPathConflictText('Docs/b.md', conflict)).toBe(
      'skill file "Docs/b.md" clashes with "docs": "Docs" differs from it only in upper/lower case or in how its letters are encoded',
    )
  })
})
