import { DAEMON_BOOT_STEPS } from '@/bootstrap/daemonLifecycleProgram'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { bootImplementation, bootDeclaration, propertyBodies } from './helpers/daemonProgramSource'
// RFC-359 W1-T7d（P0-11）—— PostgreSQL daemon 也装配技能启动屏障。
//
// dual-provider-parity-audit-2026-09-04 P0-11：`composePostgresqlSkillCatalogBoot` 零生产调用方——
// 崩溃残留的 skill_operation_locks / reserving 行在 PG 上永远没人清（该技能永久保存不了、同名永远
// 建不了），`bootReverifyActivated` 恒 false 让损坏快照照常注入任务。SQLite 侧的接线顺序锁在
// rfc223-pr5-boot-restore-wiring.test.ts；这里给 PG daemon 同样的顺序锁，并在两个引擎上各跑一遍屏障。
//
// RFC-359 W4-D23c 起装配只剩一份（`composeSkillCatalogBoot`），两个 daemon 同一个入口，
// 下面的顺序锁与双引擎实跑照旧——它锁的是**接线顺序与可跑性**，与实现份数无关。
//
// RFC-749：旧发布留下的操作行不再在启动时处理；「中途崩溃的新建」一格改用今天的写入摆出来。

import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { attachSkillBootAvailability } from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { beforeStep, createManagedSkill, listSkills, skillContentOf } from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import { gateIsOn, isVerified } from './helpers/skillBootAvailability'

test('PostgreSQL daemon：屏障紧跟 restore、fail-closed、闸在 HTTP 之前，后台 reverify 在 HTTP 之后', () => {
  const source = readFileSync(
    resolve(import.meta.dir, '..', 'src', 'bootstrap', 'daemonApplication.ts'),
    'utf8',
  )
  const restore = source.indexOf('await adapter.afterCore(core)')
  const compose = source.indexOf('composeDaemonResourceCatalogModules({', restore)
  expect(restore).toBeGreaterThan(-1)
  expect(compose).toBeGreaterThan(restore)
  const names: readonly string[] = DAEMON_BOOT_STEPS.map((step) => step.id)
  const expected = [
    'skill-operation-recovery',
    'skill-availability-gate',
    'skill-live-files',
    'task-execution-recovery',
    'resource-reverify',
  ]
  let previous = -1
  for (const name of expected) {
    const position = names.indexOf(name)
    expect(position, `missing or unordered step ${name}`).toBeGreaterThan(previous)
    previous = position
  }
  expect(
    DAEMON_BOOT_STEPS.find((step) => String(step.id) === 'skill-operation-recovery'),
  ).toMatchObject({ phase: 'prepare', failure: 'fail-closed' })
  expect(bootDeclaration('skill-availability-gate')).toMatchObject({
    phase: 'prepare',
    failure: 'fail-closed',
  })
  expect(bootDeclaration('resource-reverify')).toMatchObject({
    phase: 'post-ready',
    failure: 'tracked-detached',
  })
  for (const [id, call] of [
    ['skill-operation-recovery', 'recoverOperations'],
    ['skill-availability-gate', 'activateAvailabilityGate'],
    ['skill-live-files', 'reconcileLiveFiles'],
  ] as const) {
    const bodies = propertyBodies(source, id).filter((body) => body !== 'NotApplicable')
    expect(bodies).toHaveLength(1)
    const body = bodies[0]!
    expect(body).toContain(`skillCatalogBoot.${call}()`)
    if (id !== 'skill-live-files') {
      expect(body).not.toContain('try {')
      expect(body).not.toContain('catch')
    }
  }
  const reverify = bootImplementation(source, 'resource-reverify')
  expect(reverify).toContain('reverifySkillSnapshotsAtBoot(skillCatalogBoot, log)')
  // RFC-739: what the step does is in the catalog's file.
  const step = readFileSync(
    resolve(
      import.meta.dir,
      '../src/modules/resource-catalog/application/skills/skillCatalogBootParticipant.ts',
    ),
    'utf8',
  )
  for (const text of [reverify, step]) expect(text).not.toContain('backfillLegacyVersions')
})

describeEachProvider('RFC-359 T7d —— 技能启动屏障在两个引擎上各跑一遍', (harness) => {
  test('空目录上屏障 / 闸 / 对齐 / 回填 / reverify 全部可跑，闸激活后 boot reverify 生效', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc359-skill-boot-'))
    mkdirSync(join(tmp, 'skills'), { recursive: true })
    const availability = createSkillBootAvailability()
    const detach = attachSkillBootAvailability(harness.db, availability)
    try {
      // W4-D23c：不再按引擎分叉装配——同一个 `composeSkillCatalogBoot` 两个引擎各跑一遍。
      const boot = composeSkillCatalogBoot({
        db: harness.db,
        appHome: tmp,
        content: skillContentOf(harness.db, { appHome: tmp }),
      })
      expect(await boot.recoverOperations()).toEqual({ failed: 0, rolledForward: 0 })
      boot.activateAvailabilityGate()
      expect(gateIsOn(availability)).toBe(true)
      await boot.reconcileLiveFiles()
      expect(await boot.reverifySnapshots()).toMatchObject({ verified: 0, quarantined: 0 })
    } finally {
      detach()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P0-11 非空启动：原 boot 屏障收掉中途崩溃的新建和它的锁，真实同名创建恢复', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-skill-boot-recovery-'))
    const { db } = harness
    const detach = attachSkillBootAvailability(db, createSkillBootAvailability())
    const input = { name: 'crashed-boot-create', description: 'recovered', frontmatterExtra: {} }
    const { skillApplyJournal, skillOperationLocks, skills } = tablesOf(db)
    try {
      // The process died while the files of a new skill were being laid down: nobody came to take them back.
      const died = () => {
        throw new Error('the process died')
      }
      const content = skillContentOf(db, { appHome })
      await expect(
        createManagedSkill(
          db,
          beforeStep(
            beforeStep(content, 'versionContent', 'captureVersion', died),
            'versionContent',
            'abort',
            died,
          ),
          { ...input, bodyMd: 'HALF WRITTEN' },
        ),
      ).rejects.toThrow('the process died')
      const [left] = await db.select().from(skillApplyJournal)
      expect(left).toMatchObject({ operation: 'create', state: 'prepared' })
      expect((await db.select().from(skillOperationLocks)).map((lock) => lock.opId)).toEqual([
        left!.id,
      ])
      expect(existsSync(join(appHome, 'skills', left!.skillId))).toBe(true)

      const boot = composeSkillCatalogBoot({ db, appHome, content })
      await boot.recoverOperations()
      // Observe actual persistence, independent of the barrier's receipt.
      expect(
        (await db.select().from(skillApplyJournal)).map((row) => row.state),
        'P0-11 recoverOperations must settle the crashed creation',
      ).toEqual(['failed'])
      expect(await db.select().from(skillOperationLocks)).toEqual([])
      expect(await db.select().from(skills)).toEqual([])
      expect(existsSync(join(appHome, 'skills', left!.skillId))).toBe(false)
      const revived = await createManagedSkill(db, { appHome }, { ...input, bodyMd: 'LIVE' })
      expect(revived.id).not.toBe(left!.skillId)
      expect((await listSkills(db)).map((row) => row.id)).toEqual([revived.id])
      expect(
        readFileSync(join(appHome, 'skills', revived.id, 'files', 'SKILL.md'), 'utf8'),
      ).toContain('LIVE')
    } finally {
      detach()
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  test('P0-11 非空启动：原 boot 重验健康快照并恢复本次启动的目录可用状态', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-skill-boot-snapshot-'))
    const { db } = harness
    let detach = attachSkillBootAvailability(db, createSkillBootAvailability())
    try {
      const skill = await createManagedSkill(
        db,
        { appHome },
        {
          name: 'persisted-boot-snapshot',
          description: 'healthy snapshot',
          frontmatterExtra: {},
          bodyMd: 'PERSISTED',
        },
      )
      const { skillVersions } = tablesOf(db)
      const versions = await db
        .select()
        .from(skillVersions)
        .where(eq(skillVersions.skillId, skill.id))
      expect(versions).toHaveLength(1)
      const livePath = join(appHome, 'skills', skill.id, 'files', 'SKILL.md')
      const snapshotPath = join(appHome, 'skills', skill.id, 'versions', 'v1', 'files', 'SKILL.md')
      const storedContent = readFileSync(snapshotPath, 'utf8')
      expect(readFileSync(livePath, 'utf8')).toBe(storedContent)
      // A new boot starts with no remembered verification of persisted rows.
      detach()
      const availability = createSkillBootAvailability()
      detach = attachSkillBootAvailability(db, availability)
      const boot = composeSkillCatalogBoot({
        db,
        appHome,
        content: skillContentOf(db, { appHome }),
      })
      await boot.recoverOperations()
      boot.activateAvailabilityGate()
      expect(gateIsOn(availability)).toBe(true)
      expect(isVerified(availability, skill.id)).toBe(false)
      expect((await listSkills(db)).map((row) => row.id)).toEqual([])
      await boot.reconcileLiveFiles()
      await boot.reverifySnapshots()
      expect(isVerified(availability, skill.id)).toBe(true)
      expect((await listSkills(db)).map((row) => row.id)).toEqual([skill.id])
      expect(
        await db.select().from(skillVersions).where(eq(skillVersions.skillId, skill.id)),
      ).toEqual(versions)
      expect(readFileSync(snapshotPath, 'utf8')).toBe(storedContent)
      expect(readFileSync(livePath, 'utf8')).toBe(storedContent)
    } finally {
      detach()
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})
