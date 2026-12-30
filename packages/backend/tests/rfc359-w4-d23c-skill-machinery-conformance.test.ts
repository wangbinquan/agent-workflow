// RFC-359 W4-D23c —— 技能崩溃安全机器的**双引擎**取证。
//
// D23c 把 PostgreSQL 的 3342 行原生技能实现退役，两个数据库从此跑同一套崩溃安全机器
// （两阶段提交的 op + 锁、恢复驱动、身份迁移屏障、启动重验）。
// 问题是那套机器的既有套件（skill-boot-verify / skill-op-recovery / skill-identity-migration /
// skill-versioning …共 14 个文件）**全是单引擎**的——合一之后它们描述的就是 PG 的行为，
// 却一次都没在 PG 上跑过。合一如果只把实现并成一份、验收面仍只覆盖一个引擎，
// 就等于把「一个测到、一个没测到」换了个位置放，正是本 RFC 要消灭的形态。
//
// 这份套件补上那一层：挑**引擎语义真的可能分叉**的路径，在两个引擎上各跑一遍。
// 纯文件系统的部分（目录换入 / 树哈希）与引擎无关，留给既有单引擎套件，不在这里重复。
//
//   ① 写入的锁互斥 —— 同一技能的第二次写入必须撞锁（唯一约束的跨引擎行为）
//   ② 唯一冲突分类 —— `engineOf(tx).classifyError` 在两个引擎上都要把重名判成 409，
//      而不是 500（SQLite 看 errno、PG 看 SQLSTATE，这是最容易只在一侧成立的一条）
//   ④ 身份迁移屏障的引用完整性复核 —— D23c 把 SQLite 的 `PRAGMA foreign_key_check`
//      改写成两个引擎都能跑的孤儿行查询（PG 那份原生实现此前**整条略过**了这道复核），
//      所以这一条必须在两个引擎上都真的**拦下**孤儿版本行
//   ⑤ 版本提交 / 回滚 —— 版本行与 live 内容在两个引擎上同形
//
// RFC-749：原来的 ③（崩溃恢复）、⑥（孤儿锁回收）、⑦（逐段推进）测的是旧发布的写入操作，那套机器已经删除。今天的写入怎样在崩溃
// 之后收尾、锁怎样放掉，见 rfc401-skill-write-stack 与 rfc359-t7d-postgresql-skill-catalog-boot，同样是两个引擎各跑一遍。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import {
  commitSkillVersion,
  createManagedSkill,
  deleteSkill,
  listSkillVersions,
  restoreSkillVersion,
} from './helpers/skillUseCases'
import {
  acquireOpLocks,
  releaseOpLocks,
} from '@/modules/resource-catalog/infrastructure/skills/skillLocks'
import { removeTempDirSync } from './fixtures/tempDir'
import { describeEachProvider } from './helpers/eachProvider'

const OWNER = 'user-d23c'
const ACTOR = {
  user: { id: OWNER, username: OWNER, displayName: OWNER, role: 'admin', status: 'active' },
  userId: OWNER,
  source: 'session',
  permissions: new Set(['resource-acl:private']),
} as never

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) removeTempDirSync(d)
})

function appHomeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aw-d23c-machinery-'))
  dirs.push(dir)
  return dir
}

async function seed(db: PersistenceDb, appHome: string, name: string): Promise<{ id: string }> {
  const skill = await createManagedSkill(
    db,
    { appHome },
    { name, description: 'd23c fixture', frontmatterExtra: {}, bodyMd: 'ORIGINAL' },
    { ownerUserId: OWNER, actor: ACTOR },
  )
  return { id: skill.id }
}

const liveMd = (appHome: string, id: string): string =>
  readFileSync(join(appHome, 'skills', id, 'files', 'SKILL.md'), 'utf8')

describeEachProvider('RFC-359 W4-D23c —— 技能崩溃安全机器在两个引擎上同形', (harness) => {
  test('① 同一技能的第二次写入撞锁——互斥不依赖引擎', async () => {
    const appHome = appHomeDir()
    const { id } = await seed(harness.db, appHome, 'lock-mutex')
    const session = databaseSessionFor(harness.db)
    const { skillApplyJournal } = tablesOf(harness.db)
    const records = async () => (await harness.db.select().from(skillApplyJournal)).length
    const before = await records()

    const holder = ulid()
    await session.transaction((tx) => acquireOpLocks(tx, holder, [id]))
    // 第二次写入抢同一把锁：必须拒，且**不能**留下半条写入记录。
    await expect(deleteSkill(harness.db, { appHome }, id, ACTOR)).rejects.toMatchObject({
      code: 'skill-operation-busy',
    })
    expect(await records()).toBe(before)

    // 放掉之后锁真的释放了——同一技能可以再写。
    await session.transaction((tx) => releaseOpLocks(tx, holder))
    await deleteSkill(harness.db, { appHome }, id, ACTOR)
    expect(await records()).toBe(before + 1)
  })

  test('② 重名冲突在两个引擎上都判成 409 —— 唯一冲突分类不是单引擎的 errno 判据', async () => {
    const appHome = appHomeDir()
    await seed(harness.db, appHome, 'dup-name')
    // SQLite 看 errno、PostgreSQL 看 SQLSTATE；分类错了这里会是 500 而不是 409。
    await expect(seed(harness.db, appHome, 'dup-name')).rejects.toMatchObject({
      category: 'conflict',
      code: 'skill-name-in-use',
    })
    const { skillOperationLocks } = tablesOf(harness.db),
      { skills } = tablesOf(harness.db)
    // 失败的那次不留残渣：没有多出来的行、没有挂着的锁。
    expect(await harness.db.select().from(skills)).toHaveLength(1)
    expect(await harness.db.select().from(skillOperationLocks)).toHaveLength(0)
  })

  // Canonical identity, orphan reference and filesystem outcomes now enter the
  // frozen converter in skill-identity-migration.test.ts / rfc395-boot-skill-conversion.test.ts.

  test('⑤ 版本提交与回滚在两个引擎上同形：版本行、live 内容、序号都一致', async () => {
    const appHome = appHomeDir()
    const { id } = await seed(harness.db, appHome, 'version-roundtrip')
    const baseline = liveMd(appHome, id)

    await commitSkillVersion(
      harness.db,
      { appHome },
      id,
      (dir) => writeFileSync(join(dir, 'SKILL.md'), '---\nname: version-roundtrip\n---\n\nV2\n'),
      { source: 'editor', authorUserId: OWNER },
    )
    expect(liveMd(appHome, id)).toContain('V2')
    const afterCommit = await listSkillVersions(harness.db, { appHome }, id)
    expect(afterCommit.map((v) => v.versionIndex).sort((a, b) => a - b)).toEqual([1, 2])

    await restoreSkillVersion(harness.db, { appHome }, id, 1, OWNER, {
      unfuseForRestore: async () => [],
    })
    // 回滚铸一个内容等于 v1 的新版本，而不是就地改写历史。
    expect(liveMd(appHome, id)).toBe(baseline)
    const afterRestore = await listSkillVersions(harness.db, { appHome }, id)
    expect(afterRestore.map((v) => v.versionIndex).sort((a, b) => a - b)).toEqual([1, 2, 3])
  })
})
