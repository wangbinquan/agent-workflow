// RFC-019: parseSkillZipEntries — locks in wrapper detection, per-skill
// collection, dirname-as-name policy, and duplicate / invalid-name errors.

import { describe, expect, test } from 'bun:test'
import type { SkillZipErrorCode } from '../src/schemas/skill'
import { parseSkillZipEntries, SKILL_ZIP_LIMITS, type ZipEntryRef } from '../src/skill-zip'

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function fileEntry(path: string, content: string | Uint8Array): ZipEntryRef {
  const bytes = typeof content === 'string' ? utf8(content) : content
  return { path, isDir: false, size: bytes.byteLength, bytes: () => bytes }
}

function dirEntry(path: string): ZipEntryRef {
  return { path, isDir: true, size: 0, bytes: () => new Uint8Array() }
}

const skillMd = (name: string, desc = 'desc') =>
  `---\nname: ${name}\ndescription: ${desc}\n---\nBody.\n`

describe('SKILL_ZIP_LIMITS (RFC-196)', () => {
  test('keeps the public safety limits stable', () => {
    expect(SKILL_ZIP_LIMITS).toEqual({
      totalBytes: 64 * 1024 * 1024,
      perFileBytes: 10 * 1024 * 1024,
      entries: 2000,
      depth: 12,
    })
  })
})

describe('parseSkillZipEntries', () => {
  test('shape A: top-level is skill dirs, two skills', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('skill-foo/SKILL.md', skillMd('skill-foo', 'foo desc')),
      fileEntry('skill-foo/reference/notes.md', '# notes'),
      fileEntry('skill-bar/SKILL.md', skillMd('skill-bar', 'bar desc')),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.errors).toEqual([])
    expect(r.skills).toHaveLength(2)
    const foo = r.skills.find((s) => s.name === 'skill-foo')!
    expect(foo.description).toBe('foo desc')
    expect(foo.files.map((f) => f.relPath).sort()).toEqual(['SKILL.md', 'reference/notes.md'])
    const bar = r.skills.find((s) => s.name === 'skill-bar')!
    expect(bar.files.map((f) => f.relPath)).toEqual(['SKILL.md'])
  })

  // The decoder hands folders over without the slash at the end (backend, `skill-zip-decode.test.ts`). Written with it, this
  // case did not see that the wrapper's own entry stayed behind as one more skill "without files".
  test('shape B: wrapper dir gets peeled, three skills found', () => {
    const entries: ZipEntryRef[] = [
      dirEntry('pack'),
      dirEntry('pack/skill-a'),
      fileEntry('pack/skill-a/SKILL.md', skillMd('skill-a')),
      fileEntry('pack/skill-b/SKILL.md', skillMd('skill-b')),
      fileEntry('pack/skill-b/data.txt', 'x'),
      fileEntry('pack/skill-c/SKILL.md', skillMd('skill-c')),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.errors).toEqual([])
    expect(r.skills.map((s) => s.name).sort()).toEqual(['skill-a', 'skill-b', 'skill-c'])
  })

  test('shape B with single inner skill', () => {
    const entries: ZipEntryRef[] = [fileEntry('my-pack/only/SKILL.md', skillMd('only'))]
    const r = parseSkillZipEntries(entries)
    expect(r.errors).toEqual([])
    expect(r.skills.map((s) => s.name)).toEqual(['only'])
  })

  test('shape A with a single skill dir', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('lone/SKILL.md', skillMd('lone')),
      fileEntry('lone/extra.md', '# extra'),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.errors).toEqual([])
    expect(r.skills.map((s) => s.name)).toEqual(['lone'])
  })

  test('top has one dir but SKILL.md is directly inside → treat as single skill (no wrapper peel)', () => {
    // Top level is `my-skill/`. `my-skill/SKILL.md` exists directly, so we
    // must treat `my-skill` as the skill itself, not a wrapper to peel away.
    const entries: ZipEntryRef[] = [
      fileEntry('my-skill/SKILL.md', skillMd('my-skill')),
      fileEntry('my-skill/reference/x.md', '# x'),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.errors).toEqual([])
    expect(r.skills).toHaveLength(1)
    expect(r.skills[0]!.name).toBe('my-skill')
  })

  test('SKILL.md missing in candidate → per-row error', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('skill-ok/SKILL.md', skillMd('skill-ok')),
      fileEntry('skill-bad/notes.md', '# notes'),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills.map((s) => s.name)).toEqual(['skill-ok'])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]!.code).toBe('skill-md-missing')
    expect(r.errors[0]!.path).toBe('skill-bad')
  })

  test('invalid kebab-case dir name → per-row error', () => {
    const entries: ZipEntryRef[] = [fileEntry('Skill_With_Caps/SKILL.md', skillMd('whatever'))]
    const r = parseSkillZipEntries(entries)
    // Capital letter triggers SKILL_NAME_RE failure; wrapper peel applies
    // because there's only one top-level segment and SKILL.md is nested
    // beneath it, but the actual single-skill case detection sees SKILL.md
    // directly inside the only dir so it stays unpeeled.
    expect(r.skills).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]!.code).toBe('skill-name-invalid')
  })

  test('duplicate dir names (case-insensitive) inside zip → both errored', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('Foo/SKILL.md', skillMd('foo')),
      fileEntry('foo/SKILL.md', skillMd('foo')),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills).toEqual([])
    expect(r.errors.every((e) => e.code === 'skill-name-duplicated-in-zip')).toBe(true)
    expect(r.errors).toHaveLength(2)
  })

  test('YAML failure inside SKILL.md → candidate kept with warning', () => {
    const entries: ZipEntryRef[] = [fileEntry('skill-y/SKILL.md', '---\n: : :\n---\nbody\n')]
    const r = parseSkillZipEntries(entries)
    expect(r.skills).toHaveLength(1)
    expect(r.skills[0]!.warnings.some((w) => w.includes('yaml-parse-failed'))).toBe(true)
  })

  // RFC-746: a skill whose text cannot be stored is left out by name; before, it was imported on SQLite and broke the
  // whole request on PostgreSQL.
  test('a NUL in the front matter or the body leaves out that skill only, and says where', () => {
    const r = parseSkillZipEntries([
      fileEntry('skill-ok/SKILL.md', skillMd('skill-ok')),
      fileEntry('skill-head/SKILL.md', skillMd('skill-head', '"boom\\0bang"')),
      fileEntry(
        'skill-extra/SKILL.md',
        '---\nname: skill-extra\nmetadata:\n  tags: ["x\\0y"]\n---\nBody.\n',
      ),
      fileEntry('skill-body/SKILL.md', `${skillMd('skill-body')}first\u0000second\n`),
    ])
    expect(r.skills.map((skill) => skill.name)).toEqual(['skill-ok'])
    expect(r.errors.map(({ path, code }) => [path, code]).sort()).toEqual([
      ['skill-body', 'text-nul-character'],
      ['skill-extra', 'text-nul-character'],
      ['skill-head', 'text-nul-character'],
    ])
    const messageOf = (path: string) => r.errors.find((error) => error.path === path)!.message
    expect(messageOf('skill-head')).toContain("'skill-head': field 'frontmatter.description'")
    expect(messageOf('skill-head')).toContain('boom␀bang')
    expect(messageOf('skill-extra')).toContain("field 'frontmatter.metadata.tags.0'")
    expect(messageOf('skill-body')).toContain("field 'body'")
  })

  test('a NUL in another file of a skill is content, not text of the skill', () => {
    const r = parseSkillZipEntries([
      fileEntry('skill-bin/SKILL.md', skillMd('skill-bin')),
      fileEntry('skill-bin/data.txt', 'a\u0000b'),
    ])
    expect(r.errors).toEqual([])
    expect(r.skills[0]!.files.find((file) => file.relPath === 'data.txt')!.bytes).toEqual(
      utf8('a\u0000b'),
    )
  })

  test('frontmatter `name` differs from dirname → dirname wins, warning emitted', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('actual-dir/SKILL.md', skillMd('different-name', 'd')),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills[0]!.name).toBe('actual-dir')
    expect(r.skills[0]!.warnings.some((w) => w.includes('different-name'))).toBe(true)
  })

  test('empty entries → no-skill-found', () => {
    const r = parseSkillZipEntries([])
    expect(r.skills).toEqual([])
    expect(r.errors).toEqual([
      { path: '', code: 'no-skill-found', message: 'zip contains no skill directory' },
    ])
  })

  test('only loose top-level files (no dirs) → no-skill-found via invalid name on file segment', () => {
    // A file `SKILL.md` directly at the root has top-segment 'SKILL.md',
    // which is not a valid kebab-case skill name → reported as invalid name.
    const entries: ZipEntryRef[] = [fileEntry('SKILL.md', '---\n---\n')]
    const r = parseSkillZipEntries(entries)
    expect(r.skills).toEqual([])
    expect(r.errors.some((e) => e.code === 'skill-name-invalid')).toBe(true)
  })

  test('nested subdirectories preserved in file slices', () => {
    const entries: ZipEntryRef[] = [
      fileEntry('skill-n/SKILL.md', skillMd('skill-n')),
      fileEntry('skill-n/ref/inner/a.md', '# a'),
      fileEntry('skill-n/ref/inner/deep/b.txt', 'b'),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills).toHaveLength(1)
    expect(r.skills[0]!.files.map((f) => f.relPath).sort()).toEqual([
      'SKILL.md',
      'ref/inner/a.md',
      'ref/inner/deep/b.txt',
    ])
  })

  test('binary file bytes preserved verbatim', () => {
    const bin = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const entries: ZipEntryRef[] = [
      fileEntry('skill-bin/SKILL.md', skillMd('skill-bin')),
      fileEntry('skill-bin/logo.jpg', bin),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills).toHaveLength(1)
    const jpg = r.skills[0]!.files.find((f) => f.relPath === 'logo.jpg')!
    expect(Array.from(jpg.bytes)).toEqual(Array.from(bin))
  })

  // RFC-746 E: the archive used to be taken as it was, and the skill store refused such a skill in the words of the
  // operating system, or kept only one of the two files.
  test.each([
    [
      'two names that differ only in case',
      ['Docs/a.md', 'docs/A.md'],
      'docs/A.md',
      'skill-file-path-conflict',
      '"docs/A.md" clashes with "Docs/a.md"',
    ],
    [
      'one name in two encodings',
      ['\u00e9.md', 'e\u0301.md'],
      'e\u0301.md',
      'skill-file-path-conflict',
      'clashes with "\u00e9.md"',
    ],
    [
      'a file and a folder of one name',
      ['docs/a.md', 'docs'],
      'docs',
      'skill-file-path-conflict',
      '"docs" clashes with "docs/a.md"',
    ],
    [
      'a second SKILL.md in small letters',
      ['skill.md'],
      'skill.md',
      'skill-file-path-conflict',
      '"skill.md" clashes with "SKILL.md"',
    ],
    [
      'a drive letter',
      ['C:/a.md'],
      'C:/a.md',
      'skill-file-path-invalid',
      'it must not start with a drive letter',
    ],
    [
      'a name longer than a disk stores',
      ['n'.repeat(256)],
      'n'.repeat(256),
      'skill-file-path-invalid',
      'each name may have 255 bytes',
    ],
  ])('%s: only that skill is left out, and the file is named', (_what, names, file, code, said) => {
    const { skills, errors } = parseSkillZipEntries([
      fileEntry('good/SKILL.md', skillMd('good')),
      fileEntry('good/Docs/a.md', 'a'),
      fileEntry('bad/SKILL.md', skillMd('bad')),
      ...names.map((name) => fileEntry(`bad/${name}`, name)),
      fileEntry('other/SKILL.md', skillMd('other')),
    ])
    expect(skills.map(({ name }) => name)).toEqual(['good', 'other'])
    expect(errors).toEqual([
      { path: `bad/${file}`, code: code as SkillZipErrorCode, message: expect.any(String) },
    ])
    expect(errors[0]!.message).toContain(said)
  })

  test('totalBytes sums all file slices', () => {
    const md = '---\nname: skill-sz\n---\nhi'
    const mdBytes = new TextEncoder().encode(md).byteLength
    const entries: ZipEntryRef[] = [
      fileEntry('skill-sz/SKILL.md', md),
      fileEntry('skill-sz/extra.bin', new Uint8Array([1, 2, 3, 4, 5])),
    ]
    const r = parseSkillZipEntries(entries)
    expect(r.skills[0]!.totalBytes).toBe(mdBytes + 5)
  })
})
