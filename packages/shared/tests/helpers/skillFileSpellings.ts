// RFC-746 E: the 46 ways to write the name of a skill's file that were tried on both kinds of deployment before there was
// one rule. `packages/shared/tests/skill-path.test.ts` asks the rule itself, `packages/backend/tests/
// rfc746-skill-file-names.test.ts` asks both kinds of skill store through the use cases.

import type { SkillFilePathReason } from '../../src/skill-path'

export type SkillFileSpelling =
  /** The name the file is stored by. */
  | { readonly typed: string; readonly stored: string }
  | { readonly typed: string; readonly refused: SkillFilePathReason }

/** 40 folders deep. */
const DEEP = `${Array.from({ length: 40 }, (_, level) => `d${level}`).join('/')}/x.md`
/** 1,607 letters, none of the names too long by itself. */
const LONG_PATH = Array.from({ length: 8 }, () => 'n'.repeat(200)).join('/')

export const SKILL_FILE_SPELLINGS: readonly SkillFileSpelling[] = [
  // One file, written in several ways.
  { typed: './a.md', stored: 'a.md' },
  { typed: 'a//b.md', stored: 'a/b.md' },
  { typed: 'a/./b.md', stored: 'a/b.md' },
  { typed: 'a\\b.md', stored: 'a/b.md' },
  { typed: 'a/', stored: 'a' },
  { typed: 'a.md/', stored: 'a.md' },
  { typed: 'a/.', stored: 'a' },
  // Out of the skill, or no file at all.
  { typed: 'a/../b.md', refused: 'parent' },
  { typed: '../b.md', refused: 'parent' },
  { typed: '..\\b.md', refused: 'parent' },
  { typed: 'a/..', refused: 'parent' },
  { typed: '..', refused: 'parent' },
  { typed: '/a.md', refused: 'absolute' },
  { typed: '\\a.md', refused: 'absolute' },
  { typed: '/', refused: 'absolute' },
  { typed: '//', refused: 'absolute' },
  { typed: '.', refused: 'empty' },
  { typed: './', refused: 'empty' },
  { typed: '', refused: 'empty' },
  { typed: 'C:/a.md', refused: 'drive' },
  { typed: 'C:a.md', refused: 'drive' },
  { typed: 'a\u0000b.md', refused: 'nul' },
  { typed: 'n'.repeat(300), refused: 'too-long' },
  { typed: LONG_PATH, refused: 'too-long' },
  // Unusual names. Not one letter of them is changed.
  { typed: 'a..b.md', stored: 'a..b.md' },
  { typed: ' a.md', stored: ' a.md' },
  { typed: 'a.md ', stored: 'a.md ' },
  { typed: ' ', stored: ' ' },
  { typed: 'a.', stored: 'a.' },
  { typed: '...', stored: '...' },
  { typed: '.hidden', stored: '.hidden' },
  { typed: '.git/x', stored: '.git/x' },
  { typed: 'NUL', stored: 'NUL' },
  { typed: 'a?b*.md', stored: 'a?b*.md' },
  { typed: 'ab:c.md', stored: 'ab:c.md' },
  { typed: 'a\u0001b.md', stored: 'a\u0001b.md' },
  { typed: '\u00e9.md', stored: '\u00e9.md' },
  { typed: 'e\u0301.md', stored: 'e\u0301.md' },
  { typed: DEEP, stored: DEEP },
  { typed: 'docs/SKILL.md', stored: 'docs/SKILL.md' },
  // The rule for names says nothing about SKILL.md; what may be done with it is another matter.
  { typed: 'SKILL.md', stored: 'SKILL.md' },
  { typed: './SKILL.md', stored: 'SKILL.md' },
  { typed: 'SKILL.md/', stored: 'SKILL.md' },
  { typed: 'SKILL.md/x', stored: 'SKILL.md/x' },
  { typed: 'skill.md', stored: 'skill.md' },
  { typed: '\u017fKILL.md', stored: '\u017fKILL.md' },
]
