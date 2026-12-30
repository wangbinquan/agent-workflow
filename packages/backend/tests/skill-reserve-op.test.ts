import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-170 §9 — creating a skill: a mid-create skill is invisible (reservation_state='reserving') until published+ready,
// and a crash after the commit is finished by the recovery (the skill stays a complete, visible skill).
//
// RFC-401 T5：新建经 skill 写入场景（v1 先暂存，ready 行在提交事务里写入），提交后的故障由 AtomicApply 恢复前滚。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { expect, test, beforeEach, afterEach } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  beforeStep,
  createManagedSkill,
  createManagedSkillWithFiles,
  listSkills,
  skillContentOf,
} from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { skillContentOfKind } from '../src/modules/resource-catalog/infrastructure/skills/skillContentOfKind'
import { createSkillApplyRecoveryScene } from '../src/modules/resource-catalog/infrastructure/skills/skillApplyRecovery'

describeEachProvider('RFC-170 creating a skill', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { appHome: string }

  beforeEach(() => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-reserve-'))
    fsOpts = { appHome }
    db = harness.db
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  const rowState = async (id: string) => {
    const { skills } = tablesOf(db)
    return (
      await first(
        db
          .select({ reservationState: skills.reservationState })
          .from(skills)
          .where(eq(skills.id, id)),
      )
    )?.reservationState
  }

  async function getSkill(name: string) {
    return (await listSkills(db)).find((skill) => skill.name === name) ?? null
  }

  test('createManagedSkill publishes a ready, visible skill with a v1', async () => {
    const s = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd',
      bodyMd: 'body',
      frontmatterExtra: {},
    })
    expect(s.name).toBe('foo')
    expect(await rowState(s.id)).toBe('ready')
    expect(await getSkill('foo')).not.toBeNull()
    expect((await listSkills(db)).map((x) => x.name)).toContain('foo')
    // v1 archived.
    const dir = join(appHome, 'skills', s.id, 'versions', 'v1', 'files')
    expect(existsSync(dir)).toBe(true)
  })

  test('a reserving skill is invisible to getSkill + listSkills', async () => {
    // Plant a row still at 'reserving'.
    const id = ulid()
    const { skills } = tablesOf(db)
    await insertOne(db, skills, {
      id,
      name: 'pending',
      ...contentRowColumns(legacyContentRef('skill-path', 'local-file', 'skills/pending/files')),
      reservationState: 'reserving',
    })
    expect(await getSkill('pending')).toBeNull()
    expect((await listSkills(db)).map((x) => x.name)).not.toContain('pending')
  })

  test('in-process fault after db-committed keeps the ready row and its journal for roll-forward', async () => {
    await expect(
      createManagedSkillWithFiles(
        db,
        beforeStep(skillContentOf(db, fsOpts), 'versionContent', 'publish', () => {
          throw new Error('finish-fault')
        }),
        { name: 'committed-create', description: 'd' },
        (filesDir) => {
          writeFileSync(
            join(filesDir, 'SKILL.md'),
            '---\nname: committed-create\ndescription: d\n---\nbody',
          )
        },
      ),
    ).rejects.toThrow('finish-fault')
    const { skillOperationLocks } = tablesOf(db),
      { skills } = tablesOf(db)
    const row = (await first(db.select().from(skills).where(eq(skills.name, 'committed-create'))))!
    expect(row.reservationState).toBe('ready')
    // live 还没发布：v1 在暂存树与版本快照里，提交后的尾部由恢复完成。
    expect(existsSync(join(appHome, 'skills', row.id, 'files', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(appHome, 'skills', row.id, 'versions', 'v1', 'files', 'SKILL.md'))).toBe(
      true,
    )
    expect(await db.select().from(skillOperationLocks)).toHaveLength(1)

    expect(
      await createAtomicApplyRecovery([
        createSkillApplyRecoveryScene({ db, content: skillContentOfKind(db, appHome) }),
      ]).converge({ skill: [] }),
    ).toEqual({ failed: 0, rolledForward: 1 })
    expect(existsSync(join(appHome, 'skills', row.id, 'files', 'SKILL.md'))).toBe(true)
    expect(await db.select().from(skillOperationLocks)).toHaveLength(0)
    expect(await getSkill('committed-create')).not.toBeNull()
  })
})
