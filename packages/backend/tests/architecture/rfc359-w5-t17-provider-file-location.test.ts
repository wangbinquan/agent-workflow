// RFC-359 W5-T17 —— 带引擎名字的文件只许住在 `platform/persistence/`，例外逐个登记。
//
// 以 `sqlite*` / `postgresql*`（含 `legacySqlite*` / `legacyPostgresql*`）开头的文件名，是文件对自己的自述：「我只服务一个引擎」。
// RFC-359 要消灭的正是这种形态：同一件事落成两份实现，一个引擎上修了、另一个漏了。领域与应用层只认中立端口，引擎差异收在
// `platform/persistence/`：方言 SQL、客户端、迁移器本来就该按引擎分叉。
//
// 立这条守卫时全树有 136 份这样的文件，RFC-359 合一之后只剩名字没改的几份，2026-12 那次改名清掉。今天登记的五份都是 system-operations
// 的备份与恢复：引擎自己的机制（SQLite 的快照与文件替换，PostgreSQL 的归档与整代替换），不是同一段业务逻辑的两份。
//   - **增**了：有人又开了一条只有单引擎能走的分叉。改走中立端口，或写进登记并说明它是哪个引擎的什么机制；
//   - **减**了：把登记一起改小。
//
// 第二份登记（目录）堵的是同一判据的绕过口：把 `sqliteFoo.ts` 改叫 `sqlite/foo.ts`。它是空的。

import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SRC = resolve(import.meta.dir, '..', '..', 'src')

/** provider 命名文件唯一允许的家：引擎差异本来就该收在这里。 */
const PERSISTENCE_HOME = 'platform/persistence/'

/** 「我只服务一个引擎」的自述式命名。大小写按仓内实际写法，不做宽松匹配。 */
const PROVIDER_NAMED = /^(sqlite|postgresql|legacySqlite|legacyPostgresql)/

/** 住在 `platform/persistence/` 之外的带引擎名字的文件（相对 `src`），按路径字典序。 */
export const PROVIDER_NAMED_FILE_DEBT: readonly string[] = [
  // RFC-716：SQLite 的备份快照（VACUUM INTO 与逻辑导出）。
  'modules/system-operations/infrastructure/local/sqliteBackupSnapshot.ts',
  // RFC-715：恢复是一套中立协议，每个引擎的准备、替换与核对各一份。
  'modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts',
  'modules/system-operations/infrastructure/postgresqlAdminBackupCoordinator.ts',
  'modules/system-operations/infrastructure/postgresqlRestoreGeneration.ts',
  'modules/system-operations/infrastructure/sqliteMigrationSafetyBackup.ts',
]

/**
 * 还落在 `platform/persistence/` 之外的 provider 命名**目录**（相对 `src`），按路径字典序。只降不升。
 * 这些目录里的文件自己不带 provider 前缀，逃得过上面那条账本，分叉却是同一种。最后一个随 RFC-735 清空。
 */
export const PROVIDER_NAMED_DIRECTORY_DEBT: readonly string[] = []

type Entry = { readonly rel: string; readonly isDirectory: boolean }

/** 遍历整棵 `src`，产出每一个目录与 `.ts` 文件的相对路径。 */
function walkSrc(): Entry[] {
  const out: Entry[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(SRC, dir), { withFileTypes: true })) {
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        out.push({ rel, isDirectory: true })
        walk(rel)
        continue
      }
      if (entry.name.endsWith('.ts')) out.push({ rel, isDirectory: false })
    }
  }
  walk('')
  return out
}

const basename = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)

/** 扫到的全部 backend 源文件——语料下限的分母（RFC-317 T13：扫空 = 假绿）。 */
function sourceFiles(): string[] {
  return walkSrc()
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.rel)
}

/** `platform/persistence/` 里的 provider 命名文件：合法住户，同时也是「匹配器还活着」的活体证据。 */
function providerNamedAtHome(): string[] {
  return walkSrc()
    .filter(
      (entry) =>
        !entry.isDirectory &&
        entry.rel.startsWith(PERSISTENCE_HOME) &&
        PROVIDER_NAMED.test(basename(entry.rel)),
    )
    .map((entry) => entry.rel)
    .sort()
}

/** 判据本体：provider 命名、且不在 `platform/persistence/` 底下的路径（文件与目录同一条）。 */
const misplaced = (paths: readonly string[]): string[] =>
  paths
    .filter((rel) => !rel.startsWith(PERSISTENCE_HOME) && PROVIDER_NAMED.test(basename(rel)))
    .sort()

/** 同一判据的目录形态（绕过口）。 */
const directories = (): string[] =>
  walkSrc()
    .filter((entry) => entry.isDirectory)
    .map((entry) => entry.rel)

describe('RFC-359 W5-T17 —— provider 命名文件只允许在 platform/persistence/', () => {
  test('语料非空：确实扫到了整棵 backend 源码树，且命名匹配器仍能咬到东西（扫空 = 假绿）', () => {
    expect(
      sourceFiles().length,
      '扫到的 backend 源文件太少——扫描根多半失效了，此刻这条守卫零预言力。',
    ).toBeGreaterThanOrEqual(1500)
    expect(
      providerNamedAtHome().length,
      '`platform/persistence/` 里一个 provider 命名文件都没扫到——命名匹配器已经不咬人了；' +
        '账本清空后这条守卫会变成永久假绿，先修匹配器再说。',
    ).toBeGreaterThanOrEqual(10)
  }, 20_000)

  test('落在 platform/persistence/ 之外的 provider 命名文件与账本逐字相等（增了是新分叉，减了是收敛，都要改账本）', () => {
    expect(
      misplaced(sourceFiles()),
      'provider 命名文件的落位与账本不符。' +
        '**增**了说明有人又新开了一条只有单引擎能走的分叉——把它写成中立端口 + ' +
        '`platform/persistence/` 里的方言实现；确有理由留在原地就把新增写进 ' +
        '`PROVIDER_NAMED_FILE_DEBT` 并说明为什么。' +
        '**减**了把账本一起改小。',
    ).toEqual([...PROVIDER_NAMED_FILE_DEBT])
  })

  test('落在 platform/persistence/ 之外的 provider 命名目录与账本逐字相等（堵住「改叫 sqlite/foo.ts」的绕过口）', () => {
    expect(
      misplaced(directories()),
      'provider 命名目录与账本不符。新建这样的目录等于把分叉藏进路径里躲开文件名判据；' +
        '**增**了要么改走中立端口，要么写进 `PROVIDER_NAMED_DIRECTORY_DEBT` 并说明；' +
        '**减**了把账本一起改小。',
    ).toEqual([...PROVIDER_NAMED_DIRECTORY_DEBT])
  })

  test('负对照：放错地方的文件与目录都认得出，家里的与中立命名的放过', () => {
    expect(
      misplaced([
        'modules/sample/infrastructure/postgresqlSampleStore.ts',
        'modules/sample/infrastructure/legacySqliteSampleStore.ts',
        'modules/sample/infrastructure/sqlite',
        'platform/background/sqliteSampleQueue.ts',
        'platform/persistence/sqlite/databaseClient.ts',
        'platform/persistence/postgresqlSample.ts',
        'modules/sample/infrastructure/sampleStore.ts',
      ]),
    ).toEqual([
      'modules/sample/infrastructure/legacySqliteSampleStore.ts',
      'modules/sample/infrastructure/postgresqlSampleStore.ts',
      'modules/sample/infrastructure/sqlite',
      'platform/background/sqliteSampleQueue.ts',
    ])
  })

  test('两份账本都按路径字典序、无重复（清点稳定的前提）', () => {
    for (const [name, ledger] of [
      ['PROVIDER_NAMED_FILE_DEBT', PROVIDER_NAMED_FILE_DEBT],
      ['PROVIDER_NAMED_DIRECTORY_DEBT', PROVIDER_NAMED_DIRECTORY_DEBT],
    ] as const) {
      expect(new Set(ledger).size, `${name} 里有重复条目`).toBe(ledger.length)
      expect([...ledger].sort(), `${name} 没有按路径字典序排列`).toEqual([...ledger])
    }
  })
})
