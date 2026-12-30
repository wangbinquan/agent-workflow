// RFC-170 §6a/T7② — a skill version write is serialised by the skill's lock (a
// concurrent same-skill write → busy 409) and its crash is recovered: rollback
// discards the uncommitted staged/version dirs; rollforward verifies the committed
// snapshot and publishes canonical live before freeing the lock.
//
// RFC-401 T5：写入经 skill 写入场景（journal + 持久 claim + 同一把锁），恢复是 AtomicApply 的 skill 场景。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { expect, test, beforeEach, afterEach } from 'bun:test'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  beforeStep,
  commitSkillVersion,
  createManagedSkill,
  skillContentOf,
} from './helpers/skillUseCases'
import {
  skillFilesAbs,
  skillRootAbs,
} from '../src/modules/resource-catalog/infrastructure/local/skillPaths'
import { acquireOpLocks } from '../src/modules/resource-catalog/infrastructure/skills/skillLocks'
import { ConflictError } from '../src/platform/errors/domainErrors'
import { attachSkillBootAvailability } from '../src/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import {
  createSkillBootAvailability,
  type SkillBootAvailability,
} from '../src/modules/resource-catalog/domain/skills/skillBootAvailability'
import { describeEachProvider } from './helpers/eachProvider'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { skillContentOfKind } from '../src/modules/resource-catalog/infrastructure/skills/skillContentOfKind'
import { createSkillApplyRecoveryScene } from '../src/modules/resource-catalog/infrastructure/skills/skillApplyRecovery'
import { isVerified } from './helpers/skillBootAvailability'

describeEachProvider('RFC-170 T7② — version-write op', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { appHome: string }
  let skillId: string
  let availability: SkillBootAvailability
  let detach: () => void

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-vw-op-'))
    fsOpts = { appHome }
    db = harness.db
    // RFC-652：本用例的实例挂在 harness 的库上并启用闸门（标记只有闸门开着才读得出来），断言写入方的标记。
    availability = createSkillBootAvailability()
    detach = attachSkillBootAvailability(db, availability)
    availability.activate()
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd',
      bodyMd: 'body0',
      frontmatterExtra: {},
    })
    skillId = skill.id
  })
  afterEach(() => {
    detach()
    rmSync(appHome, { recursive: true, force: true })
  })

  const recoverJournals = () =>
    createAtomicApplyRecovery([
      createSkillApplyRecoveryScene({ db, content: skillContentOfKind(db, appHome) }),
    ]).converge({ skill: [] })
  const locks = async () => {
    const { skillOperationLocks } = tablesOf(db)
    return db.select().from(skillOperationLocks)
  }
  const versionJournal = async () => {
    const { skillApplyJournal } = tablesOf(db)
    return (
      await db.select().from(skillApplyJournal).where(eq(skillApplyJournal.skillId, skillId))
    ).find((row) => row.operation === 'version')
  }

  test('a normal commit settles its journal and frees the lock', async () => {
    await commitSkillVersion(
      db,
      fsOpts,
      skillId,
      (s) => {
        writeFileSync(join(s, 'SKILL.md'), '---\nname: foo\n---\nv1', 'utf-8')
      },
      { source: 'editor', authorUserId: 'u' },
    )
    expect((await versionJournal())?.state).toBe('committed')
    expect(await locks()).toEqual([])
  })

  test('a held lock makes a concurrent commit busy (409)', async () => {
    // Someone else holds the skill's op lock.
    await databaseSessionFor(db).transaction(
      async (tx) => await acquireOpLocks(tx, ulid(), [skillId]),
    )
    await expect(
      commitSkillVersion(db, fsOpts, skillId, () => {}, {
        source: 'editor',
        authorUserId: 'u',
      }),
    ).rejects.toThrow(ConflictError)
  })

  test('pre-commit cleanup fault preserves the lock until recovery proves cleanup', async () => {
    await expect(
      commitSkillVersion(
        db,
        beforeStep(skillContentOf(db, fsOpts), 'versionContent', 'abort', () => {
          throw new Error('cleanup-fault')
        }),
        skillId,
        () => {
          throw new Error('producer-fault')
        },
        { source: 'editor', authorUserId: 'u' },
      ),
    ).rejects.toThrow('producer-fault')
    expect((await versionJournal())?.state).toBe('prepared')
    expect(await locks()).toHaveLength(1)
    expect(
      readdirSync(skillRootAbs(appHome, skillId)).some((name) =>
        /^files\.op-.*\.staged$/.test(name),
      ),
    ).toBe(true)

    expect(await recoverJournals()).toEqual({ failed: 1, rolledForward: 0 })
    expect((await versionJournal())?.state).toBe('failed')
    expect(await locks()).toHaveLength(0)
    expect(
      readdirSync(skillRootAbs(appHome, skillId)).some((name) =>
        /^files\.op-.*\.(?:staged|backup|candidate)$/.test(name),
      ),
    ).toBe(false)
  })

  test('a vanished staged tree cannot no-op publish old live as the new authority', async () => {
    expect(isVerified(availability, skillId)).toBe(true)
    await expect(
      commitSkillVersion(
        db,
        fsOpts,
        skillId,
        (staging) => {
          writeFileSync(join(staging, 'SKILL.md'), '---\nname: foo\n---\nnew-v2')
        },
        {
          source: 'editor',
          authorUserId: 'u',
          hooks: () => ({
            after: () => {
              const staged = readdirSync(skillRootAbs(appHome, skillId)).find((name) =>
                /^files\.op-.*\.staged$/.test(name),
              )
              if (staged === undefined) throw new Error('staged fixture missing')
              rmSync(join(skillRootAbs(appHome, skillId), staged), {
                recursive: true,
                force: true,
              })
            },
          }),
        },
      ),
    ).rejects.toThrow(/no staged tree|live publish does not match committed content hash/)
    expect((await versionJournal())?.state).toBe('committed')
    expect(await locks()).toHaveLength(1)
    expect(isVerified(availability, skillId)).toBe(false)
    expect(readFileSync(join(skillFilesAbs(appHome, skillId), 'SKILL.md'), 'utf-8')).toContain(
      'body0',
    )

    // 恢复从已提交的版本快照重建暂存树再发布，不会把旧 live 当成新一代。
    expect(await recoverJournals()).toEqual({ failed: 0, rolledForward: 1 })
    expect(await locks()).toEqual([])
    expect(isVerified(availability, skillId)).toBe(true)
    expect(readFileSync(join(skillFilesAbs(appHome, skillId), 'SKILL.md'), 'utf-8')).toContain(
      'new-v2',
    )
  })

  test('a post-DB-commit fault keeps the lock and hides the old admission until recovery', async () => {
    expect(isVerified(availability, skillId)).toBe(true)
    await expect(
      commitSkillVersion(
        db,
        beforeStep(skillContentOf(db, fsOpts), 'versionContent', 'publish', () => {
          throw new Error('post-commit-fault')
        }),
        skillId,
        (staging) => {
          writeFileSync(join(staging, 'SKILL.md'), '---\nname: foo\n---\nnew-v2')
        },
        { source: 'editor', authorUserId: 'u' },
      ),
    ).rejects.toThrow('post-commit-fault')
    expect((await versionJournal())?.state).toBe('committed')
    const { skills } = tablesOf(db)
    expect(await locks()).toHaveLength(1)
    expect(isVerified(availability, skillId)).toBe(false)
    expect(
      await first(
        db.select({ version: skills.contentVersion }).from(skills).where(eq(skills.id, skillId)),
      ),
    ).toEqual({ version: 2 })
    // RFC-401 T5：不再等到重启——恢复（维护作业或启动步骤）前滚发布并释放锁。
    expect(await recoverJournals()).toEqual({ failed: 0, rolledForward: 1 })
    expect(await locks()).toEqual([])
    expect(isVerified(availability, skillId)).toBe(true)
    expect(readFileSync(join(skillFilesAbs(appHome, skillId), 'SKILL.md'), 'utf-8')).toContain(
      'new-v2',
    )
  })
})
