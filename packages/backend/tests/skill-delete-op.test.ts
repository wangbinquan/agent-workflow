// RFC-170 §6a — deleting a managed skill, crash-safe: root → trash → DELETE row → drop trash, lock freed. Undoing one that
// was not committed puts the files back only where it is clear that they are the skill's.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { buildActor } from './helpers/auth/actor'
import { expect, test, beforeEach, afterEach } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createManagedSkill,
  deleteSkill,
  listSkills,
  skillContentOf,
} from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'

async function getSkill(db: PersistenceDb, name: string) {
  return (await listSkills(db)).find((skill) => skill.name === name) ?? null
}

// RFC-203 T6: reference-disclosure needs a principal — an admin actor keeps
// these service-level tests' original full-visibility expectations.
const T6_ACTOR = buildActor({
  user: { id: 'u-t6-test', username: 'u-t6', displayName: 'T6', role: 'admin', status: 'active' },
  source: 'session',
})

describeEachProvider('RFC-170 delete op', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { appHome: string }
  let skillId: string

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-del-op-'))
    fsOpts = { appHome }
    db = harness.db
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: '',
      bodyMd: 'body',
      frontmatterExtra: {},
    })
    skillId = skill.id
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  const root = () => join(appHome, 'skills', skillId)

  // RFC-401 T5：删除经 skill 写入场景。
  test('forward: deleteSkill removes row + files, settles its journal, releases the lock, leaves no trash', async () => {
    const skill = await getSkill(db, 'foo')
    expect(skill).not.toBeNull()
    await deleteSkill(db, fsOpts, skill!.id, T6_ACTOR)
    expect(await getSkill(db, 'foo')).toBeNull()
    expect(existsSync(root())).toBe(false)
    const { skillApplyJournal, skillOperationLocks } = tablesOf(db)
    expect(
      (
        await db.select().from(skillApplyJournal).where(eq(skillApplyJournal.skillId, skill!.id))
      ).map((row) => [row.operation, row.state]),
    ).toEqual([
      ['create', 'committed'],
      ['delete', 'committed'],
    ])
    expect(await db.select().from(skillOperationLocks)).toEqual([])
    // No leftover trash under skills/.trash.
    const trashDir = join(appHome, 'skills', '.trash')
    if (existsSync(trashDir)) {
      const { readdirSync } = await import('node:fs')
      expect(readdirSync(trashDir)).toHaveLength(0)
    }
  })

  test('undoing a deletion stops when it is not clear which files are the skill’s', async () => {
    const store = skillContentOf(db, fsOpts).deletionContent
    const main = (folder: string) => readFileSync(join(folder, 'files', 'SKILL.md'), 'utf-8')
    expect(() => store.plan({ skillId, operationId: 'op-1' })).toThrow(
      'delete operation has invalid op_id: op-1',
    )
    // The record names the folder the files were moved to, and that folder carries the operation's id. One that names
    // another folder is not this operation's to move back or to delete.
    const other = join(appHome, 'skills', '.trash', `${skillId}-${ulid()}`)
    expect(() => store.plan({ skillId, operationId: ulid(), recordedBackupRef: other })).toThrow(
      'backup path does not match its op identity',
    )

    // Nothing written down about what was moved: the skill's folder as a whole is in one of the two places.
    const whole = store.plan({ skillId, operationId: ulid() })
    cpSync(root(), whole.backupRef, { recursive: true })
    for (const [recovery, label] of [
      [false, 'delete rollback'],
      [true, 'delete recovery'],
    ] as const)
      await expect(store.rollback(whole, recovery)).rejects.toThrow(
        `${label} collision for skill ${skillId}`,
      )
    expect([main(root()), main(whole.backupRef)]).toEqual([
      expect.stringContaining('body'),
      expect.stringContaining('body'),
    ])
    rmSync(whole.backupRef, { recursive: true })

    // Written down: a folder that has appeared at the old place since then is not overwritten.
    const listed = store.plan({ skillId, operationId: ulid() })
    await store.stage(listed)
    expect(existsSync(root())).toBe(false)
    mkdirSync(join(root(), 'files'), { recursive: true })
    writeFileSync(join(root(), 'files', 'SKILL.md'), 'newer')
    await expect(store.rollback(listed, true)).rejects.toThrow(
      `delete rollback collision for skill ${skillId}`,
    )
    expect([main(root()), main(join(listed.backupRef, '0'))]).toEqual([
      'newer',
      expect.stringContaining('body'),
    ])

    for (const folder of [root(), listed.backupRef]) rmSync(folder, { recursive: true })
    await expect(store.rollback(whole, true)).rejects.toThrow(
      `delete recovery lost both root and trash for skill ${skillId}`,
    )
  })
})
