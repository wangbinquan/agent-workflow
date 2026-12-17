// RFC-395 II-a A7 / T11：覆盖全部 registry 表，防止 II-b 换 adapter 时外域静默失效。
// T41 的用例内账本已并入模块 JSON 账本（RFC-654）；模块与横向目录的账本各自精确匹配且只减不增。
// RFC-317 T41 · R5（findings DE-01 / DE-02）—— **表归属**。
//
// RFC-294 明令：bounded context 之间「不得以共享表、内部 import 或
// `bootstrap if type === development` 重新耦合」。前两种此前只有一种被守住——
// `rfc294-architecture-preflight` 的 `crossContextViolations` 逐条钉死了
// `@/modules/<ctx>/...` 形态的内部 import 边。**共享表完全没有防线**：
// 表是从全局 `@/db/schema` 命名空间取的，它不是一条 module import 边，
// 于是所有基于 import 的守卫都对它失明。
//
// 实测代价（两条互为镜像）：
//   · DE-01 —— 通用 OS 的 `writerCutover.ts` 直接查 development-automation 的四张
//     Mission 表，还抄了一份「已了结审批状态」词表。通用 OS 因此离开 development 的
//     schema 就装配不起来；development 改一列会静默改坏它。
//   · DE-02 —— 反过来，development-automation 直接查 OS 的私表 `employeeReactionRounds`，
//     读它冻结的 planJson，并按 `state === 'completed'` 过滤——把 OS 的内部状态机枚举
//     变成了一条没有声明、没有 schema、没有主人的事实合同。
// 两条都已在 T41 收口成 public 端口；本文件是让它们不会再长回来的机制。
//
// ---------------------------------------------------------------------------
// 判据为什么按**registry 声明**归属，而不是按引用推断
// ---------------------------------------------------------------------------
//
// 按引用推断（「只有一个 context 引用它 ⇒ 它归那个 context」）在真实语料上会把最严重
// 的一类越界判成合法：`employeeRoundWorkspaceStates` 明明是 Digital Employee OS 的表
// （与其余 13 张 employee* 表同批建、同一个 store 写），却**只**被
// development-automation 引用过。按引用推断会得出「它归 development-automation」，
// 于是「另一个 context 独占了你的表」这种最坏情况反而一条都不报。
// 所以归属必须是**声明**出来的，编译后的 registry 就是那份声明。（这段写的是当时的语料：RFC-664 已把这些读写迁回 digital-employee。）

import moduleDebt from '../fixtures/rfc395-module-table-ownership-debt.json'
import horizontalDebt from '../fixtures/rfc395-horizontal-table-ownership-debt.json'
import { OFFERED_CONTEXT_PAIRS } from './rfc294Target'
import {
  referencedPersistenceTables,
  tableOwnerContext,
  horizontalTableReferences,
  ownershipReferenceDelta,
  ownershipKeyHash,
  snapshotDelta,
  successorProblems,
} from './tableOwnership'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { packageSrcUnits, sourceUnit, tableOwnershipCrossings } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

// 所有表的 owner 与物理表名均来自编译 registry，不按前缀或引用数量推断。
const TABLE_OWNERS: Readonly<Record<string, string>> = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.owner]),
)

interface OwnershipDebt {
  readonly table: string
  readonly owner: string
  readonly file: string
  /** 为什么现在还能接受。 */
  readonly why: string
  /** 什么时候消失——必须指向具体任务 / RFC，不允许写「以后再说」。 */
  readonly removeWhen: string
}

// RFC-654: the in-file T41 entries (W4-E8 adapter definitions, the former W4-E9 workspace tables) now live in the
// module JSON ledger with their successors; there is one module ledger.
const OWNERSHIP_DEBT: readonly OwnershipDebt[] = moduleDebt.entries
// RFC-683: the entries with their module and kind, typed — the cleared ledger's empty JSON array would infer `never[]`
// (`OWNERSHIP_DEBT` keeps its declaration: `rfc654` pins it).
const MODULE_DEBT: readonly (OwnershipDebt & {
  readonly module: string
  readonly kind: string
})[] = moduleDebt.entries
const TABLE_IDS = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.id]),
)
// 开账快照只用于限制移除，不能用新的债替换旧债或重新加入已关闭站点。
// RFC-661 (RFC-294 S19; review-2026-12-06 F30): the snapshot is the current ledger's hash set (RFC-395 II-a opened it with
// 199; RFC-654 to RFC-660 cleared 150 without tightening it, so a cleared key could come back with its ledger entry alone).
// It equals the ledger (`snapshotDelta`): every clearance deletes the entry and its hash here in the same change.
// RFC-664 (S17 batch 8) deleted eleven (digital-employee persistence back to its owner, repository locations through
// source-control, the doctor's sealed URL through system-operations; this line added by the 2026-12-16 dated review R45).
// RFC-665 (S17 batch 9) deleted five (recovery events in task execution, maintenance state in development automation).
// RFC-666 (S17 batch 10) deleted eight (the single crossings: runtime tests, memory scope, plugin path, runtimes, fusion skills).
// RFC-667 (S17 batch 11) deleted seven (the ACL roster: other contexts' tables answered by their owners).
// RFC-674 (S15 batch 1) deleted one (task membership's account reads go through identity-access).
// RFC-676 (S17 exit gate) deleted one (the task visibility rule composes collaboration's member task ids subquery).
// RFC-677 (S17 batch 12, entry F) deleted one (the autonomous clarify dismissal requeues through task-execution's participant).
// RFC-678 (S17 batch 12, entry G) deleted nine (the workgroup task room moved into task-execution with its four tables).
// RFC-680 (S17 batch 13) deleted four (the development adapter definitions' storage moved into development automation).
// RFC-682 (S15 batch 4b) deleted one (the node-run projection reads the review document versions through collaboration's
// `TaskNodeRunClarifyNavPort`).
// RFC-683 (S15 batch 5a) deleted the last (the clarify automatic dispatch reads its operation's committed events through
// the platform's `listCommittedEventPayloadsByOperation`): the module ledger and its snapshot are empty, and the scan
// still reports any new crossing (the S17 exit gate).
const INITIAL_DEBT = new Set<string>([])

const units = packageSrcUnits(REPO_ROOT, 'backend')
const TABLES = persistenceSchema.tables.map((table) => table.schemaSymbol)

const key = (entry: { readonly table: string; readonly file: string }): string =>
  `${entry.table}|${entry.file}`

// Window decision T-4 keeps the original publication debt identity while the
// single epoch-1 table becomes target object/publication companions. No other
// target table or copied path may spend these frozen predecessor identities.
// RFC-401 A3b moved one site verbatim — the workgroup human-member check that
// reads `users` — from the workgroup repository into the one workgroup write
// participant; the move keeps the original debt identity the same way.
const CONTENT_DEBT_SUCCESSORS: Readonly<Record<string, string>> = {
  // RFC-658 settled the two RFC-486 successors (the root task admission's member and user statements moved to their owners).
  // RFC-659 settled the RFC-401 A3b successor (the workgroup write participant's human-member check reads identity-access).
  // RFC-562: the three hosted publication successors are settled — the journal moved into platform/content (the owner
  // of both tables) and System Operations' restore normalization releases through the journal's closed operation.
}
const snapshotKeys = (entries: readonly OwnershipDebt[]): string[] =>
  entries.map((debt) => CONTENT_DEBT_SUCCESSORS[key(debt)] ?? key(debt))

/**
 * RFC-661 (RFC-294 S19; review-2026-12-06 F31): the successors still open for the two ledgers (RFC-664 closed batch
 * 8, RFC-665 batch 9, RFC-666 batch 10, RFC-667 batch 11, RFC-676 the S17 exit gate, RFC-678 batch 12 of RFC-654 design
 * appendix A, RFC-680 W4-E8's last entries as S17 batch 13, RFC-683 S15's last entry). Each entry's `removeWhen` starts with
 * exactly one of them; each is named by at least one entry, so the change that clears a successor's last entry deletes it
 * here, and a closed successor (`RFC-395 T11`, an S17 batch already done) can no longer be named. Both ledgers are empty
 * now, so no successor is open.
 */
const OPEN_SUCCESSORS: readonly string[] = []

/**
 * 有 offered 边仍须记账的被重塑表站点（RFC-395 II-a 集中验证发现）：
 *   · 人工门 journal 被 task-execution 生命周期持久化反向 import，改走 owner public participant
 *     会形成文件级值依赖环（RFC-376 backend-value-scc，模块初始化 TDZ）；
 *   · code-capability 在 RFC-376 结构门里按物理目录计为独立 context，经 resource-catalog 闭合越出已提交 DAG；
 *   · runtime-management → resource-catalog 的值边会把 runtime-management 拉进存量上下文环。
 */
const OFFERED_BUT_BLOCKED = new Set<string>()

describe('RFC-395 II-a A7 / RFC-317 T41 · R5 —— 一张表只属于一个 bounded context', () => {
  test('语料下限：真的扫到了 backend 的生产源码与 schema', () => {
    // 没有这条，下面「跨界集合等于账本」在语料为空时会以「两边都是空」的形式假绿。
    // RFC-294 review-2026-12-09 F48 / R34：下限从 701 收紧到 3,000（实测约 3,640 个后端源码文件，与其他整树守卫同一量级）——
    // S17 各批的专属锁按 RFC-661 只读改动文件，已清偿的键回到别的文件时，全仓兜底只剩本门，701 只挡得住「空语料」。
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(TABLES.length).toBeGreaterThan(120)
  })

  test('跨 context 的表引用与账本**逐条相等**（新增一条 ⇒ 红；修掉一条也 ⇒ 红）', () => {
    const actual = tableOwnershipCrossings({
      units,
      tables: TABLES,
      owners: TABLE_OWNERS,
      tableIds: TABLE_IDS,
    })
      .map(key)
      .sort()
    // RFC-395 II-a A7: compare the same exact key set with one sorting rule.
    expect(
      actual,
      '要么这次新长出了跨 context 的表引用（去补 public 端口），要么某条债已还清（把账本里对应那条删掉）——两种都不该静默通过',
    ).toEqual([...OWNERSHIP_DEBT].map(key).sort())
  })

  test('全 registry 覆盖与只减不增；旧账本的精确表归属保留', () => {
    // registry 是归属的唯一声明：每张表都声明了真实存在的 owner（模块 context 或 platform 机制目录），
    // 而扫描的正是整张 registry（含 II-b 要重塑的 7 张），不是手写子集。
    const moduleContexts = new Set(
      readdirSync(resolve(REPO_ROOT, 'packages/backend/src/modules')).map(tableOwnerContext),
    )
    expect(TABLES.length).toBeGreaterThan(200)
    for (const table of persistenceSchema.tables) {
      const owner = tableOwnerContext(table.owner)
      expect(
        owner.startsWith('platform/')
          ? existsSync(resolve(REPO_ROOT, 'packages/backend/src', owner))
          : moduleContexts.has(owner),
        `${table.schemaSymbol} → ${table.owner}`,
      ).toBe(true)
    }
    for (const reshaped of [
      'tasks',
      'taskRepositoryMounts',
      'nodeRuns',
      'nodeRunOutputs',
      'agents',
      'workflows',
      'clarifyRounds',
    ] as const) {
      expect(TABLES, reshaped).toContain(reshaped)
    }
    // RFC-661: the snapshot is exactly the ledger (a T-4 successor keeps its predecessor's identity).
    expect(OWNERSHIP_DEBT.length).toBe(INITIAL_DEBT.size)
    expect(snapshotDelta(snapshotKeys(OWNERSHIP_DEBT), INITIAL_DEBT)).toEqual({
      unsnapshotted: [],
      stale: [],
    })
    for (const debt of OWNERSHIP_DEBT) expect(TABLE_OWNERS[debt.table], key(debt)).toBe(debt.owner)
    for (const debt of MODULE_DEBT.filter((entry) => entry.kind === 'reshaped')) {
      expect(
        OFFERED_CONTEXT_PAIRS.has(`${debt.module}->${tableOwnerContext(debt.owner)}`) &&
          !OFFERED_BUT_BLOCKED.has(key(debt)),
        key(debt),
      ).toBe(false)
    }
    // 例外逐条精确：每条都必须仍在账本里（闭合后连同例外一起删除）。
    for (const blocked of OFFERED_BUT_BLOCKED) {
      expect(OWNERSHIP_DEBT.map(key), blocked).toContain(blocked)
    }
  })

  test('T-4 successor identities are exact, live and backed by the original debt', () => {
    for (const [successor, predecessor] of Object.entries(CONTENT_DEBT_SUCCESSORS)) {
      expect(OWNERSHIP_DEBT.map(key)).toContain(successor)
      expect(INITIAL_DEBT.has(ownershipKeyHash(predecessor))).toBe(true)
      expect(CONTENT_DEBT_SUCCESSORS[successor.replace('.ts', 'Copy.ts')]).toBeUndefined()
    }
    expect(
      CONTENT_DEBT_SUCCESSORS[
        'taskNodeClarifyDirectives|collaboration/infrastructure/taskCollaborationReads.ts'
      ],
    ).toBeUndefined()
  })

  test('每条债都写了 why 与 removeWhen（写不出出路的债不该记）', () => {
    for (const debt of OWNERSHIP_DEBT) {
      expect(debt.why.length, `${key(debt)}.why`).toBeGreaterThan(20)
      expect(debt.removeWhen.length, `${key(debt)}.removeWhen`).toBeGreaterThan(10)
    }
  })

  test('RFC-661: every removeWhen names one open successor, and every open successor still has debt', () => {
    const entries = [...OWNERSHIP_DEBT, ...HORIZONTAL_DEBT].map((debt) => ({
      key: key(debt),
      removeWhen: debt.removeWhen,
    }))
    expect(successorProblems(entries, OPEN_SUCCESSORS)).toEqual({ unknown: [], unused: [] })
  })

  test('RFC-661 negative controls: a re-added cleared key, a hash left behind, a closed successor', () => {
    const keys = snapshotKeys(OWNERSHIP_DEBT)
    // A crossing an earlier batch cleared (RFC-395 O2), put back together with its ledger entry.
    const cleared = 'tasks|runtime-management/infrastructure/realtimeStore.ts'
    expect(keys).not.toContain(cleared)
    expect(snapshotDelta([...keys, cleared], INITIAL_DEBT)).toEqual({
      unsnapshotted: [cleared],
      stale: [],
    })
    // An ordinary clearance deletes the entries and the same hashes: clean. Deleting only the entry leaves a stale hash.
    // RFC-683: the ledger is empty, so the clearance runs on two synthetic keys over the real (empty) snapshot — the
    // `const [first, second] = keys` of RFC-661 had nothing to take.
    const synthetic = [
      'probeTable|probe-context/infrastructure/first.ts',
      'probeTable|probe-context/infrastructure/second.ts',
    ]
    const [first, second] = synthetic
    const opened = new Set([...INITIAL_DEBT, ...synthetic.map(ownershipKeyHash)])
    expect(snapshotDelta([...keys, ...synthetic], opened)).toEqual({
      unsnapshotted: [],
      stale: [],
    })
    const tightened = new Set(
      [...opened].filter(
        (hash) => hash !== ownershipKeyHash(first!) && hash !== ownershipKeyHash(second!),
      ),
    )
    expect(snapshotDelta(keys, tightened)).toEqual({ unsnapshotted: [], stale: [] })
    expect(snapshotDelta([...keys, second!], opened)).toEqual({
      unsnapshotted: [],
      stale: [ownershipKeyHash(first!)],
    })
    // A closed successor, a batch whose name is only a prefix, and a successor with no debt left.
    const probe = (removeWhen: string) =>
      successorProblems([{ key: 'probe', removeWhen }], OPEN_SUCCESSORS).unknown
    expect(probe('RFC-395 T11 resource-catalog/resourceVisibility 边界任务')).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 7 批（integration 与 memory 的参与者）')).toEqual(['probe'])
    // RFC-664 cleared batch 8's last entry and closed it; RFC-665 batch 9's.
    expect(probe('RFC-294 S17 第 8 批（数字员工工作区）')).toEqual(['probe'])
    expect(
      probe(
        'RFC-294 S17 第 9 批（恢复事件日志）：恢复事件的读写改经 system-operations 的 owner 端口',
      ),
    ).toEqual(['probe'])
    // RFC-666 cleared batch 10's last entry and closed it; RFC-667 batch 11's.
    expect(probe('RFC-294 S17 第 10 批（单条跨越）')).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 11 批（ACL 名册）')).toEqual(['probe'])
    // RFC-676 cleared the S17 exit gate's only entry and closed it (no read-model registry: the owner hands over the
    // same-statement fragment through composition).
    expect(
      probe(
        'RFC-294 S17 收门（读模型登记）：把 taskAuthorization 的可见性子查询登记为读模型（门先加登记机制与负对照）后移出账本。',
      ),
    ).toEqual(['probe'])
    expect(probe('RFC-294 S17 收门')).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 1 批')).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 100 批')).toEqual(['probe'])
    // RFC-678 cleared batch 12's last entries (entry G, the workgroup task room) and closed it; RFC-677 had cleared F.
    expect(
      probe('RFC-294 S17 第 12 批（工作组任务房）：工作组任务房迁入 task-execution 后删除此站点。'),
    ).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 12 批')).toEqual(['probe'])
    // RFC-680 cleared W4-E8's last entries (the development adapter definitions, as S17 batch 13) and closed it.
    expect(probe('RFC-294 W4-E8 将定义存储收回 Development Automation')).toEqual(['probe'])
    expect(probe('RFC-294 S17 第 13 批')).toEqual(['probe'])
    // RFC-683 cleared S15's last entry (the clarify automatic dispatch's committed-event read) and closed it here.
    expect(probe('RFC-294 S15（存量用例归位）：autoDispatch.ts 迁入 application')).toEqual([
      'probe',
    ])
    expect(
      successorProblems(
        [
          {
            key: 'probe',
            removeWhen: 'RFC-294 S15（存量用例归位）：autoDispatch.ts 迁入 application',
          },
        ],
        ['RFC-294 S15'],
      ),
    ).toEqual({ unknown: [], unused: [] })
    expect(
      successorProblems(
        [{ key: 'probe', removeWhen: 'RFC-294 S15（存量用例归位）' }],
        ['RFC-294 S15', 'RFC-294 W4-E8'],
      ).unused,
    ).toEqual(['RFC-294 W4-E8'])
  })

  test('账本里没有重复条目（同一 (表,文件) 记两次会让「只减不增」失效）', () => {
    const keys = OWNERSHIP_DEBT.map(key)
    expect([...new Set(keys)].sort()).toEqual([...keys].sort())
  })
})

// ---------------------------------------------------------------------------
// 负向 fixture —— 证明判据真的会咬，且咬的是**声明的**归属而不是推断的归属。
// ---------------------------------------------------------------------------

const OWNER_UNIT = sourceUnit(
  'packages/backend/src/modules/alpha-context/infrastructure/store.ts',
  `import { alphaThings } from '@/db/schema'
   export const read = () => alphaThings`,
)
const FOREIGN_UNIT = sourceUnit(
  'packages/backend/src/modules/beta-context/composition/uses.ts',
  `import { alphaThings, betaThings } from '@/db/schema'
   export const peek = () => [alphaThings, betaThings]`,
)
const ORPHAN_FOREIGN_UNIT = sourceUnit(
  'packages/backend/src/modules/beta-context/composition/orphan.ts',
  `import { alphaOrphan } from '@/db/schema'
   export const only = () => alphaOrphan`,
)

describe('RFC-317 T41 · R5 负向 fixture', () => {
  const owners = {
    alphaThings: 'alpha-context',
    alphaOrphan: 'alpha-context',
    betaThings: 'beta-context',
  }

  test('外来 context 引用别人的表 ⇒ 报出来', () => {
    expect(
      tableOwnershipCrossings({
        units: [OWNER_UNIT, FOREIGN_UNIT],
        tables: ['alphaThings', 'betaThings'],
        owners,
      }).map(key),
    ).toEqual(['alphaThings|beta-context/composition/uses.ts'])
  })

  test('**只被外来 context 引用**的表照样报出来（这正是按引用推断会漏掉的那类）', () => {
    // alphaOrphan 归 alpha-context（registry 声明），但 alpha 自己一次都没引用它。
    // 按引用推断会说「它归 beta-context，合法」；按声明归属，它是越界。
    expect(
      tableOwnershipCrossings({
        units: [OWNER_UNIT, ORPHAN_FOREIGN_UNIT],
        tables: ['alphaThings', 'alphaOrphan'],
        owners,
      }).map(key),
    ).toEqual(['alphaOrphan|beta-context/composition/orphan.ts'])
  })

  test('自己 context 引用自己的表不算越界', () => {
    expect(
      tableOwnershipCrossings({
        units: [OWNER_UNIT],
        tables: ['alphaThings'],
        owners,
      }),
    ).toEqual([])
  })

  test('helper 只处理显式 registry 输入；生产调用必须传入整个 registry', () => {
    expect(
      tableOwnershipCrossings({
        units: [FOREIGN_UNIT],
        tables: ['tasks', 'workflows'],
        owners,
      }),
    ).toEqual([])
  })
})

describe('RFC-395 II-a A7 全表负向控制', () => {
  const table = {
    schemaSymbol: 'futureTaskSubjects',
    id: 'future_task_subjects',
    owner: 'task-execution',
  }
  const unit = (text: string, context = 'collaboration') =>
    sourceUnit(`packages/backend/src/modules/${context}/infrastructure/example.ts`, text)
  test('新增 successor 无需前缀或手写表清单即可被捕获', () => {
    for (const text of [
      "import { futureTaskSubjects as subject } from '@/db/schema'; use(subject)",
      "import * as persistence from '@/platform/persistence/sessionTables'; const t = persistence.tablesOf(db); use(t.futureTaskSubjects)",
      "import * as persistence from '@/platform/persistence/sessionTables'; type Row = persistence.PersistenceTables['futureTaskSubjects']",
      'db.query.futureTaskSubjects.findMany()',
      "import * as schema from '@/db/schema'; use(schema['futureTaskSubjects'])",
      "import { tablesOf as tables } from '@/platform/persistence/sessionTables'; const { futureTaskSubjects: subject } = tables(db)",
      "import { tablesOf } from '@/platform/persistence/sessionTables'; const first = tablesOf(tx); const second = first; use(second.futureTaskSubjects)",
      "import { tablesOf } from '@/platform/persistence/sessionTables'; use(tablesOf(db)['futureTaskSubjects'])",
      "import type { PersistenceTables as Tables } from '@/platform/persistence/sessionTables'; type Row = Tables['futureTaskSubjects']['$inferSelect']",
      `db.execute('SELECT id FROM "future_task_subjects" WHERE id = ?')`,
      'db.execute(sql`UPDATE future_task_subjects SET value = ${value}`)',
      'db.execute("DELETE FROM future_task_subjects")',
      'db.execute("INSERT INTO future_task_subjects VALUES (?)")',
      'db.execute("SELECT t.id FROM other t JOIN public.future_task_subjects f ON t.id = f.id")',
      'db.execute("SELECT o.id FROM other o, future_task_subjects f WHERE o.id = f.id")',
      'db.execute(sql`DELETE FROM other o USING future_task_subjects f WHERE o.id = f.id`)',
    ]) {
      expect(referencedPersistenceTables(unit(text), [table]), text).toEqual([table.schemaSymbol])
      expect(
        tableOwnershipCrossings({
          units: [unit(text)],
          tables: [table.schemaSymbol],
          owners: { [table.schemaSymbol]: table.owner },
          tableIds: { [table.schemaSymbol]: table.id },
        }),
        text,
      ).toHaveLength(1)
    }
  })
  test('注释、普通字段和纯 DTO 类型不是存储访问；code-capability 按 development-automation 归域', () => {
    expect(
      referencedPersistenceTables(
        unit(`// SELECT * FROM future_task_subjects
      const dto = { futureTaskSubjects: [] }; use(dto.futureTaskSubjects);
      type Row = { futureTaskSubjects: string }; const name = 'future_task_subjects'`),
        [table],
      ),
    ).toEqual([])
    expect(tableOwnerContext('code-capability')).toBe('development-automation')
    expect(tableOwnerContext('code-capability/history')).toBe('development-automation')
    expect(
      tableOwnershipCrossings({
        units: [unit("import { things } from '@/db/schema'", 'code-capability')],
        tables: ['things'],
        owners: { things: 'code-capability/history' },
      }),
    ).toEqual([])
  })
  test('相同扫描器可用于横向目录，但模块账本不吞并后续目录的债', () => {
    const horizontal = sourceUnit(
      'packages/backend/src/services/example.ts',
      'db.execute("SELECT * FROM future_task_subjects")',
    )
    expect(referencedPersistenceTables(horizontal, [table])).toEqual([table.schemaSymbol])
    expect(
      tableOwnershipCrossings({
        units: [horizontal],
        tables: [table.schemaSymbol],
        owners: { [table.schemaSymbol]: table.owner },
      }),
    ).toEqual([])
  })
})

// RFC-395 II-a A7 part 2：横向目录无 owner，全表扫描不按目录豁免。
// 仅下列具体文件/表属于 design §2.1 的全局机制；业务访问另记只减账本。
const GLOBAL_INFRASTRUCTURE: Readonly<
  Record<
    string,
    {
      readonly tables: readonly string[]
      readonly why: string
    }
  >
> = {
  'platform/persistence/sqlite/baseline.ts': {
    tables: ['authLoginPolicy'],
    why: '迁移后的内存数据库夹具初始化；只设置既有 bootstrap 标记，不提供领域业务操作。',
  },
  'platform/events/committed/appendProgram.ts': {
    tables: [
      'committedEventAggregateHeads',
      'committedEventDeliveries',
      'committedEventFamilyCutovers',
      'committedEvents',
    ],
    why: '平台 committed-events 机制：原子追加、聚合序号和消费投递。',
  },
  'platform/events/committed/appendShared.ts': {
    tables: ['committedEventFamilyCutovers', 'committedEvents'],
    why: '平台 committed-events 机制：家族路由与持久事件身份。',
  },
  'platform/events/committed/deliveryPersistence.ts': {
    tables: ['committedEventDeliveries', 'committedEventFamilyCutovers', 'committedEvents'],
    why: '平台 committed-events 机制：消费投递、游标和重试状态。',
  },
  'platform/events/committed/committedEventReads.ts': {
    tables: ['committedEvents'],
    why: 'RFC-657 / RFC-683：平台 committed-events 机制的只读查询（生产方自己的投影按 producer / family / 类型 / 起始时间取事件；澄清自动派发按 producer / family / 操作 / 类型取一次操作的事件）。',
  },
  'platform/persistence/hostedInstallationSeed.ts': {
    tables: ['authLoginPolicy'],
    why: '全库迁移播种，从刚迁移的源库复制 registry 各表初始行并标记一次性完成。',
  },
  'platform/persistence/portableApplicationAssets.ts': {
    tables: ['taskRepositoryMounts', 'taskWorkspaces', 'tasks', 'workflows'],
    why: '全库便携备份/恢复的应用资产附件，按原有选择规则导出工作流和工作区。',
  },
  'platform/persistence/sqlite/systemProviderRestore.ts': {
    tables: ['skills'],
    why: 'RFC-715：恢复的用例已归 system-operations（任务归一由 task-execution 的参与方、恢复事件由 system-operations 自己的表记），这里只剩备份包的只读检查：库里有技能行时必须带技能文件载荷。',
  },
  'platform/content/infrastructure/contentStore.ts': {
    tables: ['contentBytes', 'contentObjects', 'contentPublications'],
    why: 'RFC-395 II-b: ContentStore owns its object, bytes and publication tables; this is not a cross-context business-table exemption.',
  },
  'platform/content/infrastructure/hostedObjectPublications.ts': {
    tables: ['contentObjects', 'contentPublications'],
    why: "RFC-562: the hosted object publication journal is the content owner's mechanism (moved here from system-operations); it reads and writes its own object and publication tables, not a cross-context business table.",
  },
  'platform/content/migration/probes.ts': {
    tables: ['contentBytes', 'contentObjects', 'contentPublications'],
    why: 'RFC-395 II-b: the content owner validates its own object/bytes/publication closure after conversion.',
  },
  'platform/atomic-apply/infrastructure/claimStore.ts': {
    tables: ['atomicApplyClaims'],
    why: 'RFC-401 T4：AtomicApply 机制读写自己拥有的 claim / lease / fencing 表；不是跨 context 业务表豁免。',
  },
}
// RFC-661: the current horizontal ledger's hash set (RFC-395 II-a opened it with 30), kept equal to the ledger.
// RFC-665 (S17 batch 9) cleared the last two (the maintenance run store and maintenance state moved into system
// operations): the ledger and its snapshot are empty, and the scan below still reports any new horizontal reference.
const INITIAL_HORIZONTAL_DEBT = new Set<string>([])
interface HorizontalDebt extends OwnershipDebt {
  readonly tableId: string
}
/** Typed: an empty JSON array would infer `never[]`. */
const HORIZONTAL_DEBT: readonly HorizontalDebt[] = horizontalDebt.entries
const horizontalDebtKeys = HORIZONTAL_DEBT.map(key)
const globalInfrastructureKeys = Object.entries(GLOBAL_INFRASTRUCTURE).flatMap(([file, entry]) =>
  entry.tables.map((table) => key({ table, file })),
)

const horizontalDelta = (sourceUnits: typeof units) =>
  ownershipReferenceDelta(
    horizontalTableReferences(sourceUnits, persistenceSchema.tables).map(key),
    [...globalInfrastructureKeys, ...horizontalDebtKeys],
  )

describe('RFC-395 II-a A7 part 2 横向全表引用闭合', () => {
  test('扫描全部非模块源文件，基础设施与债务恰好覆盖每一个引用', () => {
    // The non-module corpus shrinks by design: RFC-294 W9-D moves legacy files into modules (RFC-576 / RFC-577 took it below 600).
    // This floor only proves the scan is not empty; it is not the guard's ledgered floor (`units.length > 700` above,
    // `minCorpusFiles` in guard-manifest.json), which is unchanged. Lower it with the corpus, never below what an empty scan rules out.
    expect(
      units.filter((unit) => !unit.path.startsWith('packages/backend/src/modules/')).length,
    ).toBeGreaterThan(500)
    expect(horizontalDelta(units)).toEqual({ unexpected: [], stale: [], duplicates: [] })
    for (const entry of Object.values(GLOBAL_INFRASTRUCTURE)) {
      expect(entry.why.length).toBeGreaterThan(20)
      for (const table of entry.tables) expect(TABLES.some((symbol) => symbol === table)).toBe(true)
    }
  })
  test('横向账本只减不增，归属与 registry 一致，每条债都有明确退出任务', () => {
    // RFC-661: the snapshot is exactly the ledger; the successor vocabulary is checked with the module ledger above.
    expect(HORIZONTAL_DEBT.length).toBe(INITIAL_HORIZONTAL_DEBT.size)
    expect(snapshotDelta(horizontalDebtKeys, INITIAL_HORIZONTAL_DEBT)).toEqual({
      unsnapshotted: [],
      stale: [],
    })
    // RFC-665: a cleared horizontal key put back together with its ledger entry is not in the (empty) snapshot.
    const cleared = 'maintenanceRuns|platform/persistence/maintenanceRunStore.ts'
    expect(snapshotDelta([...horizontalDebtKeys, cleared], INITIAL_HORIZONTAL_DEBT)).toEqual({
      unsnapshotted: [cleared],
      stale: [],
    })
    for (const entry of HORIZONTAL_DEBT) {
      expect(TABLE_OWNERS[entry.table]).toBe(entry.owner)
      expect(String(TABLE_IDS[entry.table])).toBe(entry.tableId)
      expect(entry.why.length).toBeGreaterThan(20)
      expect(globalInfrastructureKeys).not.toContain(key(entry))
    }
  })
  test('任一横向目录的新文件同样报红，包括 platform/persistence/sqlite', () => {
    for (const directory of [
      'auth',
      'cli',
      'db',
      'platform',
      'platform/persistence',
      'platform/persistence/sqlite',
      'services',
      'routes',
      'mcp',
      'ws',
      'server',
      'util',
      'bootstrap',
      'future',
    ]) {
      const file = `${directory}/new-store.ts`
      const unit = sourceUnit(`packages/backend/src/${file}`, 'db.execute("SELECT id FROM tasks")')
      expect(horizontalDelta([...units, unit]).unexpected).toContain(`tasks|${file}`)
    }
  })
  test('允许的机制文件不能借文件级豁免增加业务表，克隆机制文件也报红', () => {
    const file = 'platform/events/committed/appendShared.ts'
    const current = units.find((unit) => unit.path === `packages/backend/src/${file}`)!
    const replacement = sourceUnit(
      current.path,
      current.text + '\ndb.execute("SELECT * FROM tasks")',
    )
    expect(
      horizontalDelta(units.map((unit) => (unit === current ? replacement : unit))).unexpected,
    ).toEqual([`tasks|${file}`])
    const clone = sourceUnit(
      'packages/backend/src/platform/events/committed/clone.ts',
      current.text,
    )
    expect(horizontalDelta([...units, clone]).unexpected.length).toBeGreaterThan(0)
  })
  test('陈旧或重复例外均报红，移走债务不能用新路径顶替', () => {
    // RFC-665: the horizontal ledger is empty, so the allowed key the probe drops is a global-infrastructure one.
    // RFC-715: the restore no longer writes `recovery_events` from platform; the probe uses the key that remains.
    const allowedKey = key({
      table: 'skills',
      file: 'platform/persistence/sqlite/systemProviderRestore.ts',
    })
    const actual = horizontalTableReferences(units, persistenceSchema.tables).map(key)
    const allowed = [...globalInfrastructureKeys, ...horizontalDebtKeys]
    expect(actual).toContain(allowedKey)
    expect(
      ownershipReferenceDelta(
        actual.filter((item) => item !== allowedKey),
        allowed,
      ).stale,
    ).toEqual([allowedKey])
    expect(ownershipReferenceDelta(actual, [...allowed, allowedKey]).duplicates).toEqual([
      allowedKey,
    ])
    // A cleared debt moved to a new path is not in the snapshot either.
    expect(
      INITIAL_HORIZONTAL_DEBT.has(
        ownershipKeyHash(key({ table: 'maintenanceState', file: 'services/replacement.ts' })),
      ),
    ).toBe(false)
  })
  test('未来 registry 表无需编辑扫描器；模块引用不计入横向账本', () => {
    const table = { schemaSymbol: 'futureTasks', id: 'future_tasks', owner: 'task-execution' }
    const text =
      "import { tablesOf as read } from '@/platform/persistence/sessionTables'; const { futureTasks: task } = read(db)"
    const horizontal = sourceUnit('packages/backend/src/bootstrap/future.ts', text)
    const module = sourceUnit(
      'packages/backend/src/modules/task-execution/infrastructure/future.ts',
      text,
    )
    expect(horizontalTableReferences([horizontal, module], [table])).toEqual([
      { table: 'futureTasks', owner: 'task-execution', file: 'bootstrap/future.ts' },
    ])
  })
})
