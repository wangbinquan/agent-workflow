// RFC-749: `UPGRADE_FLOOR` is the line between the installations and backups this release takes and the older ones, which go
// through another release first. The READMEs, the manuals, the settings page and the release gate say the same line in their
// own words, and a person whose installation was refused acts on exactly those sentences. A line raised in one of the places
// alone sends that person to the wrong release, or tests a promise nobody makes.
//
// A manual changes without any program, so this file is also on the two lists of the documents-only check.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  backupBelowFloor,
  databasePointerLost,
  hostedBackupBelowFloor,
  hostedDatabaseBelowFloor,
  installationBelowFloor,
  switchOutgrown,
  upgradeLeftUnfinished,
  UPGRADE_FLOOR,
  type UpgradeFloor,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { DATABASE_PROVIDERS } from '@/platform/persistence/databaseProviders'
import {
  belowFloor,
  compareTags,
  type ReleaseRegistry,
} from '../../../scripts/release-upgrade/lib/model'

const ROOT = resolve(import.meta.dir, '../../..')
const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')

/** What each place says about the line, in its own words. Whoever raises the line writes every one of these again. */
const STATEMENTS: readonly (readonly [
  path: string,
  statements: (floor: UpgradeFloor) => readonly string[],
])[] = [
  [
    'README.md',
    ({ release, through }) => [
      `Upgrades are supported from ${release}.`,
      `An older installation first goes to ${through}:`,
      `It refuses backups made before ${release} the same way`,
      `the way through ${through}, old backups,`,
    ],
  ],
  [
    'README.zh-CN.md',
    ({ release, through }) => [
      `支持从 ${release} 起的版本直接升级`,
      `更早的安装先升到 ${through}：`,
      `${release} 之前做的备份同样不恢复`,
      `经过 ${through} 的步骤、旧备份、`,
    ],
  ],
  [
    'docs/release-upgrade-rollback.md',
    ({ release, through }) => [
      `**本版本支持从 ${release} 起的安装直接升级**：停掉旧 daemon，`,
      `更早的安装与备份先经过 ${through}，步骤见`,
      `**从 ${release} 起的安装，换二进制后直接启动**`,
      `先用 ${through} 启动一次（§2a）：`,
      `要撤回转换，在装本版本之前用 ${through} 做。`,
      `**本版本支持从 ${release} 起的安装直接升级。更早的安装先升到 ${through}：装上它启动一次，再换成本版本。**`,
      `### 2a. 从 ${release} 之前的版本升级：先经过 ${through}`,
      `### 2b. ${release} 之前做的备份`,
      `本版本只恢复 ${release} 起做的备份。`,
      `做法都是用 ${through} 在**一个空目录**里恢复、启动一次，再换成本版本。`,
      // The steps a person follows one after the other.
      `| ${release} 起的发布版 | 停掉旧 daemon，`,
      `| 先经过 ${through}，见 §2a |`,
      `更早的同样先经过由 ${through} 构建的版本 |`,
      `2. **装 ${through}，用原来的家目录与环境变量运行`,
      `3. 看一眼数据都在，停掉 ${through}。`,
      `启动 ${through}，它会做完，或说还需要什么；`,
      `在装本版本之前，用 ${through} 撤回（§3b）。`,
      `把库放回原来的地址与服务器版本，再启动 ${through}。`,
      `在那里启动一次 ${through} |`,
      `再启动一次 ${through} |`,
      `| ${through} 的转换器与两个空库，见下面的六步 |`,
      `在空目录里用 ${through} \`restore <备份> --yes\``,
      `agent-workflow start # ${through}：开始服务之后停掉`,
      `下面全部用 ${through}：`,
      `重试与撤回用 ${through} 做：`,
      `${release} 之前做的备份见 §2b，`,
      // What a release has to prove before it is published.
      `底线 ${release}、最近登记的那一个，外加旧格式的最后一个`,
      `经过 ${through} 之后候选升得上来`,
      `门里这样的来源有两个：底线 ${release} 与最近登记的那一个`,
      `PostgreSQL 上经过 ${through}，以及它自己的一份 SQLite 备份解到空目录之后经过 ${through}（§2b）。`,
    ],
  ],
  [
    'docs/auto-epoch-migration.md',
    ({ release, through }) => [
      `Versions after ${through} upgrade installations from ${release} on and do not convert older ones.`,
      `change nothing in it and say to go through ${through};`,
      `including the way through ${through}, pre-upgrade backups,`,
      `Backups made before ${release} are refused the same way.`,
    ],
  ],
  [
    'docs/disaster-recovery.md',
    ({ release, through }) => [
      `${release} 之前的安装它不备份、只说下一步，`,
      `${release} **之前**做的备份（旧格式，`,
      `${release} 之前做的备份同样在门口被拒绝（§2.3）。`,
      `暂存在 ${release} 之前的安装上的，`,
      `**本版本只恢复 ${release} 起做的备份**`,
      `### 2.3 ${release} 之前做的备份`,
      `恢复它们的是 ${through}：`,
      `下面是 ${through} 的转换入口，`,
      `${release} 起的较旧版本做的备份`,
    ],
  ],
  [
    'docs/crewstation-deployment.md',
    ({ release, through }) => [
      `**本版本支持从 ${release} 起的数据库升级（RFC-749）**`,
      `更早的数据库与备份先经过由 ${through} 构建的版本：`,
      `加 \`--source <${through} 那个提交的完整 SHA>\``,
      `由 ${through} 构建的版本来恢复：`,
      `**${release} 之前做的备份**`,
    ],
  ],
  [
    'docs/env-flags.md',
    ({ release }) => [
      `A later release refuses an installation or a backup from before ${release} (RFC-749)`,
      `take installations and backups from before ${release} again and convert them`,
    ],
  ],
  [
    'packages/frontend/src/i18n/zh-CN.ts',
    ({ release, through }) => [
      `'这份备份是 ${release} 之前的格式，本版本只恢复 ${release} 起做的备份。没有恢复任何东西。'`,
      `'要恢复它，得先经过 ${through}。`,
    ],
  ],
  [
    'packages/frontend/src/i18n/en-US.ts',
    ({ release, through }) => [
      `'This backup has the database format of a version before ${release}, and this version restores backups made by ${release} or later. Nothing was restored.'`,
      `'To restore it, go through ${through}.`,
    ],
  ],
]

const statedFor = (floor: UpgradeFloor): { path: string; statement: string }[] =>
  STATEMENTS.flatMap(([path, statements]) =>
    statements(floor).map((statement) => ({ path, statement })),
  )

/** A document breaks its lines where it likes, a Chinese one also in the middle of a sentence. */
const withoutSpace = (text: string): string => text.replace(/\s+/g, '')

/** The statements about `floor` that are not in the place they belong to. */
function notStated(floor: UpgradeFloor): { path: string; statement: string }[] {
  return statedFor(floor).filter(
    ({ path, statement }) => !withoutSpace(read(path)).includes(withoutSpace(statement)),
  )
}

/** What the program says to a person whose installation, database or backup is older than the line, or was left half way there. */
const refusals = (floor: UpgradeFloor): string[] => [
  installationBelowFloor(floor, { restorePending: true }),
  upgradeLeftUnfinished(floor, 'dbm_e2_example'),
  switchOutgrown('dbm_e2_example', { undo: false }),
  ...DATABASE_PROVIDERS.map((provider) => databasePointerLost('/home/aw', provider)),
  hostedDatabaseBelowFloor(floor),
  hostedBackupBelowFloor(floor),
  ...(['old-sqlite', 'old-postgresql', 'numbered'] as const).map((kind) =>
    backupBelowFloor(floor, kind),
  ),
]

/** The code spans of a manual that quote such a sentence. */
const quotesIn = (markdown: string): string[] =>
  [
    ...markdown.matchAll(
      /`((?:This (?:installation|database|backup)|Another version|A restore|Nothing has to be) [^`]+)`/g,
    ),
  ].map((match) => match[1]!)

/** Whether one of the sentences reads like the quote; `…` stands for a part the manual leaves out. */
function isSaid(quote: string, sentences: readonly string[]): boolean {
  const pieces = quote
    .split('…')
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '')
  return sentences.some((sentence) => {
    let from = 0
    return pieces.every((piece) => {
      const at = sentence.indexOf(piece, from)
      from = at + piece.length
      return at >= 0
    })
  })
}

const MANUALS_THAT_QUOTE = [
  'docs/release-upgrade-rollback.md',
  'docs/crewstation-deployment.md',
] as const

describe('one line between the supported installations and the older ones', () => {
  test('the READMEs, the manuals and the settings page name the versions the program goes by', () => {
    expect(notStated(UPGRADE_FLOOR)).toEqual([])
  })

  test('what a manual quotes is what the program says', () => {
    for (const path of MANUALS_THAT_QUOTE) {
      const quotes = quotesIn(read(path))
      expect(quotes.length, path).toBeGreaterThanOrEqual(2)
      expect(
        quotes.filter((quote) => !isSaid(quote, refusals(UPGRADE_FLOOR))),
        path,
      ).toEqual([])
    }
  })

  test('the release gate draws the line where the program does, and tries the release to go through', () => {
    const { releases } = JSON.parse(
      read('packages/backend/tests/fixtures/release-upgrade/releases.json'),
    ) as ReleaseRegistry
    // The line is a release for people and a number for the database: both have to part the releases alike.
    for (const release of releases)
      expect([release.tag, belowFloor(release)]).toEqual([
        release.tag,
        (release.epoch2?.version ?? -1) < UPGRADE_FLOOR.schemaVersion,
      ])
    const supported = releases.filter((release) => !belowFloor(release))
    const [oldest] = supported.sort((a, b) => compareTags(a.tag, b.tag))
    expect([oldest!.tag, oldest!.l2.gate]).toEqual([UPGRADE_FLOOR.release, true])

    // An installation that has been there must be taken afterwards, and nobody may lack that release for the system an older
    // one runs on.
    const through = supported.find((release) => release.tag === UPGRADE_FLOOR.through)!
    const systems = new Set(
      releases.filter(belowFloor).flatMap((older) => Object.keys(older.binaries)),
    )
    expect(systems.size).toBeGreaterThan(0)
    expect([...systems].filter((system) => !(system in through.binaries))).toEqual([])
  })

  test('negative control: a line raised in the program alone is reported at every place', () => {
    const { release, through, schemaVersion } = UPGRADE_FLOOR
    const raised = { release: 'v98.0.0', through: 'v98.0.1', schemaVersion }
    // Every statement names the line or the way, or it would hold for any.
    expect(notStated(raised)).toEqual(statedFor(raised))
    // One half of the line alone: each statement that speaks of it, and the others stand.
    const today = statedFor(UPGRADE_FLOOR)
    for (const half of [
      { ...raised, through },
      { ...raised, release },
    ]) {
      const about = statedFor(half).filter(
        ({ statement }, at) => statement !== today[at]!.statement,
      )
      expect(about).not.toEqual([])
      expect(notStated(half)).toEqual(about)
    }

    for (const path of MANUALS_THAT_QUOTE)
      expect(
        quotesIn(read(path)).filter((quote) => !isSaid(quote, refusals(raised))),
        path,
      ).not.toEqual([])
    // A quote is the whole of what the manual keeps, in its order.
    const said = refusals(UPGRADE_FLOOR)
    expect(isSaid('This database has … and nothing else.', said)).toBe(false)
    expect(isSaid('It was not changed. … This database has the format', said)).toBe(false)
    expect(quotesIn('it says `This backup is fine …` and `restore`')).toEqual([
      'This backup is fine …',
    ])
  })
})
