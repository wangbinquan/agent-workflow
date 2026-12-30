// RFC-169 (T12, backend small-piece ①) — the SKILL.md write/delete guard.
//
// Before RFC-169 the file-tree write path had NO SKILL.md check (adding a file
// named `SKILL.md` truncated the main file) and the delete path only did a raw
// `=== 'SKILL.md'` compare, bypassable via `./SKILL.md`, a trailing separator
// (`SKILL.md/` → safeJoin resolves back to the root file), or a case variant on
// a case-insensitive filesystem. This locks both the lexical guard
// (isProtectedSkillMainFile, shared) and the backend realpath/dev+inode
// fallback that catches what only the file system knows: a link to the file.
//
// Since RFC-746 `ſKILL.md` (U+017F) counts as a spelling of SKILL.md everywhere.
// Until then the answer came from the disk: refused on a Mac, a second file on
// Linux and on a hosted deployment.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isProtectedSkillMainFile } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createManagedSkill,
  deleteSkillFile,
  skillRoot,
  writeSkillFile,
} from './helpers/skillUseCases'
import { getSkill } from './helpers/resourceLookup'
import { ConflictError } from '../src/platform/errors/domainErrors'

describe('isProtectedSkillMainFile (lexical, shared)', () => {
  test('rejects the root main file and its pure aliases', () => {
    for (const p of [
      'SKILL.md',
      './SKILL.md',
      'SKILL.md/',
      './SKILL.md//',
      'SKILL.md/.',
      'skill.md',
      'Skill.md',
      'SKILL.MD',
      './skill.md',
      '.\\SKILL.md',
      '\u017fKILL.md',
    ]) {
      expect(isProtectedSkillMainFile(p)).toBe(true)
    }
  })

  test('allows genuine support files and nested SKILL.md', () => {
    for (const p of [
      'skillset.md',
      'docs/SKILL.md',
      'templates/a.txt',
      'a/skill.md',
      'SKILLXMD',
      'SKILL.md/x', // a file below it — refused as a clash (skill-path.ts)
      '../SKILL.md', // traversal — not the root main file (rejected by the rule for names, skill-path.ts)
    ]) {
      expect(isProtectedSkillMainFile(p)).toBe(false)
    }
  })
})

describeEachProvider('writeSkillFile / deleteSkillFile SKILL.md guard', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { readonly appHome: string }
  let skillId: string

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-skill-guard-'))
    db = harness.db
    fsOpts = { appHome }
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: '',
      bodyMd: 'orig body',
      frontmatterExtra: {},
    })
    skillId = skill.id
  })
  afterEach(() => {
    rmSync(appHome, { recursive: true, force: true })
  })

  const ALIASES = [
    'SKILL.md',
    './SKILL.md',
    'SKILL.md/',
    'skill.md',
    'Skill.md',
    './SKILL.md//',
    '\u017fKILL.md',
  ]

  test('write is refused for every SKILL.md alias', async () => {
    for (const alias of ALIASES) {
      await expect(writeSkillFile(db, fsOpts, skillId, alias, 'HACKED')).rejects.toBeInstanceOf(
        ConflictError,
      )
    }
  })

  test('delete is refused for every SKILL.md alias', async () => {
    for (const alias of ALIASES) {
      await expect(deleteSkillFile(db, fsOpts, skillId, alias)).rejects.toBeInstanceOf(
        ConflictError,
      )
    }
  })

  test('genuine support files write and delete normally', async () => {
    await writeSkillFile(db, fsOpts, skillId, 'skillset.md', 'not the main file')
    await writeSkillFile(db, fsOpts, skillId, 'docs/SKILL.md', 'nested is fine')
    await deleteSkillFile(db, fsOpts, skillId, 'skillset.md')
    await deleteSkillFile(db, fsOpts, skillId, 'docs/SKILL.md')
  })

  // What no reading of the name can tell: the file is SKILL.md under a second name on the disk.
  test('a second name of the same file on the disk is refused too, and the file stays as it is', async () => {
    const skill = await getSkill(db, 'foo')
    if (skill === null) throw new Error('skill missing')
    const main = join(skillRoot(skill, fsOpts), 'SKILL.md')
    const before = readFileSync(main, 'utf8')
    linkSync(main, join(skillRoot(skill, fsOpts), 'same.md'))
    await expect(writeSkillFile(db, fsOpts, skillId, 'same.md', 'HACK')).rejects.toMatchObject({
      code: 'skill-md-protected',
    })
    await expect(deleteSkillFile(db, fsOpts, skillId, 'same.md')).rejects.toMatchObject({
      code: 'skill-md-protected',
    })
    expect(readFileSync(main, 'utf8')).toBe(before)
  })
})
