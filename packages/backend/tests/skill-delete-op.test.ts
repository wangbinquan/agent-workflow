// RFC-170 §6a — the `delete` op (crash-safe managed-skill deletion) + its boot
// recovery. Forward: root → trash → DELETE row → drop trash, lock freed. Recovery:
// a crash pre-db-committed restores the root from trash (delete never committed);
// post-db-committed drops the trash (row already gone).

// RFC-170 §6a — the `delete` op (crash-safe managed-skill deletion) + its boot
// recovery. Forward: root → trash → DELETE row → drop trash, lock freed. Recovery:
// a crash pre-db-committed restores the root from trash (delete never committed);
// post-db-committed drops the trash (row already gone).
import { tablesOf } from '@/platform/persistence/sessionTables'
import { buildActor } from './helpers/auth/actor'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { expect, test, beforeEach, afterEach } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
import { advancePhase } from '../src/modules/resource-catalog/infrastructure/skills/skillOperationLog'
import { activeSkillOperation, plantSkillOperation } from './helpers/skillOperation'
import { recoverSkillOperations } from '../src/modules/resource-catalog/infrastructure/skills/skillOperationRecovery'
import { SKILL_OP_RECOVERY_REGISTRY } from '../src/modules/resource-catalog/infrastructure/skills/skillOperationHandlers'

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

  // RFC-401 T5：删除经 skill 写入场景；下面两条手工构造的旧 delete operation 仍由启动兼容执行器排空。
  test('forward: deleteSkill removes row + files, settles its journal, releases the lock, leaves no trash', async () => {
    const skill = await getSkill(db, 'foo')
    expect(skill).not.toBeNull()
    await deleteSkill(db, fsOpts, skill!.id, T6_ACTOR)
    expect(await getSkill(db, 'foo')).toBeNull()
    expect(existsSync(root())).toBe(false)
    expect(await activeSkillOperation(db, skill!.id)).toBeNull()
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

  test('recovery ROLLBACK: crash pre-db-committed restores the root; skill survives', async () => {
    const skill = await getSkill(db, 'foo')
    const currentSkillId = skill!.id
    // Plant a crashed op at fs-staged: root moved to trash, row still present.
    const opId = await databaseSessionFor(db).transaction(
      async (tx) =>
        await plantSkillOperation(tx, {
          skillId: currentSkillId,
          kind: 'delete',
          preconditionJson: JSON.stringify({ skillId: currentSkillId }),
        }),
    )
    const trash = join(appHome, 'skills', '.trash', `${currentSkillId}-${opId}`)
    mkdirSync(dirname(trash), { recursive: true })
    renameSync(root(), trash)
    await databaseSessionFor(db).transaction(
      async (tx) => await advancePhase(tx, opId, 'fs-staged', { backupPath: trash }),
    )
    expect(existsSync(root())).toBe(false)

    await recoverSkillOperations(db, skillContentOf(db, fsOpts), SKILL_OP_RECOVERY_REGISTRY)

    // Root restored, row intact, lock freed — the delete never committed.
    expect(existsSync(root())).toBe(true)
    expect(readFileSync(join(root(), 'files', 'SKILL.md'), 'utf-8')).toContain('body')
    expect(await getSkill(db, 'foo')).not.toBeNull()
    expect(await activeSkillOperation(db, currentSkillId)).toBeNull()
    expect(existsSync(trash)).toBe(false)
  })

  // The record names the folder its files were moved to, and that folder carries the operation's id. One that names
  // another folder is not this operation's to move back or to delete.
  test.each(['fs-staged', 'db-committed'] as const)(
    'recovery at %s: a record that names another operation’s trash stops, and nothing moves',
    async (phase) => {
      const opId = await databaseSessionFor(db).transaction(
        async (tx) =>
          await plantSkillOperation(tx, {
            skillId,
            kind: 'delete',
            preconditionJson: JSON.stringify({ skillId }),
          }),
      )
      const own = join(appHome, 'skills', '.trash', `${skillId}-${opId}`)
      const other = join(appHome, 'skills', '.trash', `${skillId}-${ulid()}`)
      for (const trash of [own, other]) {
        mkdirSync(trash, { recursive: true })
        writeFileSync(join(trash, 'SKILL.md'), trash)
      }
      rmSync(root(), { recursive: true })
      await databaseSessionFor(db).transaction(
        async (tx) => await advancePhase(tx, opId, phase, { backupPath: other }),
      )

      await expect(
        recoverSkillOperations(db, skillContentOf(db, fsOpts), SKILL_OP_RECOVERY_REGISTRY),
      ).rejects.toThrow('backup path does not match its op identity')

      expect(existsSync(root())).toBe(false)
      expect([own, other].map((trash) => readFileSync(join(trash, 'SKILL.md'), 'utf-8'))).toEqual([
        own,
        other,
      ])
      expect((await activeSkillOperation(db, skillId))?.phase).toBe(phase)
    },
  )

  test('undoing a deletion stops when it is not clear which files are the skill’s', async () => {
    const store = skillContentOf(db, fsOpts).deletionContent
    const main = (folder: string) => readFileSync(join(folder, 'files', 'SKILL.md'), 'utf-8')
    expect(() => store.plan({ skillId, operationId: 'op-1' })).toThrow(
      'delete operation has invalid op_id: op-1',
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

  test('recovery ROLLFORWARD: crash post-db-committed drops the trash; skill stays gone', async () => {
    const skill = await getSkill(db, 'foo')
    const currentSkillId = skill!.id
    const opId = await databaseSessionFor(db).transaction(
      async (tx) =>
        await plantSkillOperation(tx, {
          skillId: currentSkillId,
          kind: 'delete',
          preconditionJson: JSON.stringify({ skillId: currentSkillId }),
        }),
    )
    const trash = join(appHome, 'skills', '.trash', `${currentSkillId}-${opId}`)
    mkdirSync(dirname(trash), { recursive: true })
    renameSync(root(), trash)
    await databaseSessionFor(db).transaction(
      async (tx) => await advancePhase(tx, opId, 'fs-staged', { backupPath: trash }),
    )
    // Simulate db-committed reached (row deleted) but crash before trash cleanup.
    await databaseSessionFor(db).transaction(async (tx) => {
      const { skills } = tablesOf(tx)
      await tx.delete(skills).where(eq(skills.id, currentSkillId))
      await advancePhase(tx, opId, 'db-committed')
    })
    expect(existsSync(trash)).toBe(true)

    await recoverSkillOperations(db, skillContentOf(db, fsOpts), SKILL_OP_RECOVERY_REGISTRY)

    // Trash dropped, skill stays deleted, lock freed — the delete completes.
    expect(existsSync(trash)).toBe(false)
    expect(await getSkill(db, 'foo')).toBeNull()
    expect(await activeSkillOperation(db, currentSkillId)).toBeNull()
  })
})
