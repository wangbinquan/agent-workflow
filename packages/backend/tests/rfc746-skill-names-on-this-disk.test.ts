// RFC-746 E: what the disk of this machine makes of the unusual names the rule lets in. Linux and macOS keep every one of
// them. Windows cannot, and it does not always say so: `ab:c.md` is taken and becomes a part of the file `ab`, which would be
// a file lost without a word. So this file also runs on a Windows kernel (`.github/workflows/windows-platform.yml`).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'

import { SKILL_FILE_SPELLINGS } from '../../shared/tests/helpers/skillFileSpellings'
import { describeEachProvider } from './helpers/eachProvider'
import { answer, PLANTED_MAIN, plantSkill, skillFilesOf } from './helpers/skillFileNames'

/** Every name the rule stores, but for those around SKILL.md, which have rules of their own. */
const NAMES = [
  ...new Set(
    SKILL_FILE_SPELLINGS.flatMap((spelling) =>
      'stored' in spelling && !/^.KILL\.md(\/|$)/iu.test(spelling.stored) ? [spelling.stored] : [],
    ),
  ),
]
/** No Windows disk has a file of this name. */
const NEVER_ON_WINDOWS = ['a?b*.md', 'ab:c.md']

const refusal = (path: string) => ({
  code: 'skill-file-path-invalid',
  category: 'validation',
  details: { path },
})

describeEachProvider('RFC-746 unusual names on the disk of this machine', (harness) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-skill-disk-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  test('a name is kept as it is or refused, and no other file changes', async () => {
    const content = createFileSkillContentBinding(harness.db, home)
    // `ab` is the file that `ab:c.md` would become a part of.
    const others = { ab: 'beside', 'keep.md': 'kept' }
    const id = await plantSkill(harness.db, content, 'unusual', others, 'u_owner')
    const skill = skillFilesOf(harness.db, content, id)
    const before = { ...others, 'SKILL.md': PLANTED_MAIN }
    const refused: string[] = []
    for (const name of NAMES) {
      const written = await skill.write(name, 'text')
      if (written === name) {
        expect([name, await skill.contents()]).toEqual([name, { ...before, [name]: 'text' }])
        expect([name, await skill.remove(name)]).toEqual([name, name])
      } else {
        expect([name, written]).toMatchObject([name, refusal(name)])
        refused.push(name)
      }
      expect([name, await skill.contents()]).toEqual([name, before])
    }
    expect(NAMES.length).toBeGreaterThan(15)
    if (process.platform === 'win32')
      expect(refused).toEqual(expect.arrayContaining(NEVER_ON_WINDOWS))
    else expect(refused).toEqual([])
  }, 90_000)

  test('a skill that arrives with such a file is made whole or not at all', async () => {
    const content = createFileSkillContentBinding(harness.db, home)
    for (const [index, name] of NEVER_ON_WINDOWS.entries()) {
      const files = { 'keep.md': 'kept', [name]: 'text' }
      const made = await answer(plantSkill(harness.db, content, `arrived-${index}`, files))
      if (process.platform === 'win32') {
        expect([name, made]).toMatchObject([name, refusal(name)])
        continue
      }
      expect(await skillFilesOf(harness.db, content, made as string).contents()).toEqual({
        ...files,
        'SKILL.md': PLANTED_MAIN,
      })
    }
  }, 60_000)
})
