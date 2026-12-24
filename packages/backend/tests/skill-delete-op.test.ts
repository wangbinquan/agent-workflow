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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { eq } from 'drizzle-orm'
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
