// Locks the second migration stall found by the 4.5GB / 100-client evidence run:
// the daemon's event loop froze **2.8s** during `verifying`, and all 100 status
// clients were dragged to 2.8s with it. The same run at the small seed (two
// orders of magnitude fewer chunks) peaked at 108ms — an O(k²) fingerprint.
//
// The culprit was the copy-receipt grouping inside `assertTargetCoverage`:
//   receiptsByTable.set(tableId, [...current, receipt])
// which rebuilds the array on every receipt, so a table with k chunks costs
// 1+2+…+k element copies. `node_run_events` at the full seed is 10,000,000 rows
// ÷ 1000 rows per chunk = **10,000 chunks** ⇒ ~50 million synchronous copies in
// one uninterrupted loop. bun is single-threaded: that IS the freeze.
//
// 判据为什么是「倍率」而不是「毫秒」（2026-09-17 改，为的是它自己别再假红）
// ------------------------------------------------------------------
// 这条用例的初版断言「1 万个分片 < 150ms」。它在共享 runner 上假红过两次——
// `0e2343757`（2026-09-06，macOS 分片 1/4）与 `b4b1b4cfc`（2026-09-17，macOS 分片 1/6），
// 两次量到的都是 **182ms**。而同一份代码在本机连跑五轮的耗时是 **1.5ms**：
// 150ms 的预算名义上有 100 倍余量，实际却架在一个 **1.5ms 宽的窗口**上——
// runner 上一次 GC 停顿或一次 CPU 抢占（同轮 e2e 腿在刷 `event loop stalled gapMs=19534`）
// 就够越线。两次都落在 182ms 这个量级，也正合「一次同等堆规模的 full GC」的形状。
// 墙钟阈值把「算法复杂度」和「这台机器此刻有多忙」混成了一个数，注定间歇假红；
// 而假红会把所有人训练成「重跑一下就好」，真的 O(k²) 回潮反而被淹掉
// （`docs/audit-backlog.md` 已挂账这一条，本次按它给的正解收掉）。
//
// 现在的判据只依赖**同一台机器上几次测量的相对耗时**。第一条：同一形状跑 k 与 8k，
// 分组这一段线性时耗时比约 **8**，二次方约 **64**，判据取两者的几何中点 **21**。
// runner 的快慢对两次测量同等作用，会被比值约掉;两个规模**交替**测，
// 使某一段时间的整体变慢同样落在两边;每个规模取**多轮最小值**，
// 使单次 GC 停顿（只会把某一轮抬高、不可能压低）被排除在判据之外。
//
// 2026-12-25：从前每一轮还先断言「大规模 < 4000ms」，当作复杂度回潮时早停的闸。它仍是墙钟，macOS 夜跑
// 49149476996 上单轮 4105ms 就红了，倍率根本没算出来。现在没有绝对毫秒：测满 5 轮，或测到时间预算用完（至少两轮），
// 只凭最小值之比判：大规模对小规模，和大规模对一份线性参照（见 MAX_OVER_REFERENCE：机器忙的时候只看前一条会漏掉二次方）。
// 不改成「大规模慢就停在第一轮」：只有一轮就没有最小值可取，只落在大规模上的一次停顿又会假红。
// 也不改成数工作量：分组是 `finalizeSchema` 里的内部循环，从外面只看得见那一次回执查询，数不到它拷贝了什么。
import { withNativeTransactions } from './helpers/nativeTransactions'
import { describe, expect, test } from 'bun:test'

import {
  openPostgresqlLogicalTarget,
  PostgresqlLogicalTargetError,
} from '@/platform/persistence/postgresqlLogicalTarget'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import { digestSchemaContract } from '@/platform/persistence/schemaContract'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { persistenceHead, persistencePostgresqlCatalogs } from '@/bootstrap/persistenceHead'

const CONTRACT = getLogicalSchemaContract()
const PLAN = buildPostgresqlSchemaPlan(CONTRACT, {
  schemaHistory: persistenceSchemaBinding.history,
})
const TABLE = CONTRACT.tables.find((table) => table.id === 'maintenance_state')!
const CHUNK_ROWS = 1_000
/** 与 full 种子里 `node_run_events` 同量级：1000 万行 ÷ 每片 1000 行。 */
const CHUNKS = 10_000
/** 8 倍规模：分组这一段线性随之 ×8、二次方随之 ×64；`finalizeSchema` 另有几十毫秒与规模无关的开销，把倍率往下压。 */
const CHUNKS_LARGE = CHUNKS * 8
/** 每个规模最多重测几轮取最小值。最小值对「停顿」免疫：停顿只抬高某一轮，压不低任何一轮。 */
const MAX_ROUNDS = 5
/** 少于两轮就没有「最小值」可言，停顿会直接进判据。 */
const MIN_ROUNDS = 2
/**
 * 开始下一轮之前已经用掉这么多，就不再测。它只决定测几轮，不参与判定快慢：二次方实现一轮要十秒量级（本机大规模约 19s），
 * 测满五轮会撞上用例的 120 秒时限，那时报的是超时而不是比值。
 */
const ROUND_BUDGET_MS = 60_000
/** 分组这一段线性约 8、二次方约 64，取几何中点。整个 `finalizeSchema` 量出来两边都更低，所以另有下面那条。 */
const MAX_GROWTH = 21
/**
 * 线性参照重复几遍：要与线性实现的大规模一样长（几十毫秒）。只跑一遍的参照约 5 毫秒，处理器被间歇拿走时它能整段落在
 * 没被打断的一片里，大规模却每轮都被打断，比值就量成了负载（容器限 0.2 核时，线性实现量到单遍参照的 137 倍）。
 */
const REFERENCE_PASSES = 10
/**
 * 大规模的耗时不得超过同一台机器上「把同一批收据解析、按表计数，重复上面那么多遍」的这么多倍。只看增长倍率不够：机器忙的
 * 时候，小规模的二次方耗时大半花在分配与回收上（那一份是线性的），倍率从 52 掉到 7～20，二次方就漏过去了（2026-12-25 实测）。
 * 对这份参照，线性实现是 1～4 倍；二次方要看写法：展开（`[...current, receipt]`）60 倍以上，`concat` 约 25 倍，都在 12 以上。
 */
const MAX_OVER_REFERENCE = 12

function rows(values: readonly Record<string, unknown>[]): SqlRows {
  return Object.assign(Promise.resolve(values), {
    async values() {
      return values.map((value) => Object.values(value))
    },
  })
}

const RECEIPTS_BY_CHUNK_COUNT = new Map<number, readonly Record<string, unknown>[]>()

/**
 * 收据数组在计时窗口**之外**一次造好并缓存。
 *
 * 不缓存的话，每一轮重测都要现场分配 8 万个对象、随后由 GC 收走——那份分配与回收会被算进
 * 相邻那一轮的耗时里，正是本用例要排除的噪声。
 */
function receiptsFor(chunkCount: number): readonly Record<string, unknown>[] {
  const cached = RECEIPTS_BY_CHUNK_COUNT.get(chunkCount)
  if (cached !== undefined) return cached
  const built = Array.from({ length: chunkCount }, (_unused, index) => ({
    unit_json: JSON.stringify({ table: TABLE.id, chunk: index }),
    rows_written: CHUNK_ROWS,
  }))
  RECEIPTS_BY_CHUNK_COUNT.set(chunkCount, built)
  return built
}

function runtimeFor(
  statements: string[],
  chunkCount: number,
  orphanReceipt = false,
): PostgresqlDatabaseRuntime {
  const receipts = orphanReceipt
    ? [
        {
          unit_json: JSON.stringify({ table: 'outside_roster', chunk: 0 }),
          rows_written: CHUNK_ROWS,
        },
      ]
    : receiptsFor(chunkCount)
  const head = persistenceHead()
  // 目标库的实时目录取 head 那一版的 catalog（history 有多版之后，第 0 个是最早一版的）。
  const artifact = persistencePostgresqlCatalogs().find(
    (entry) => entry.planDigest === head.postgresql.digest,
  )!
  let state = {
    sourceGenerationId: 'dbg_source_0001',
    contractDigest: CONTRACT.digest,
    planDigest: PLAN.digest,
    stage: 'prepared',
  }
  const connection: PostgresqlReservedConnection = withNativeTransactions({
    unsafe(sql, values = []) {
      statements.push(sql)
      if (sql.includes('pg_try_advisory_lock')) return rows([{ acquired: true }])
      if (sql.includes('pg_advisory_unlock')) return rows([{ released: true }])
      if (sql.startsWith('SELECT COUNT(*)'))
        return rows([
          {
            count:
              !orphanReceipt && sql.includes(`"${TABLE.providerTables.postgresql}"`)
                ? chunkCount * CHUNK_ROWS
                : 0,
          },
        ])
      if (sql.includes('FROM "agent_workflow_meta"."migration_units"')) return rows(receipts)
      if (sql.includes('FROM "agent_workflow_meta"."migration_records"'))
        return rows([
          { record_json: JSON.stringify(state), record_digest: digestSchemaContract(state) },
        ])
      if (sql.startsWith('INSERT INTO "agent_workflow_meta"."migration_records"')) {
        state = JSON.parse(String(values[1]))
        return rows([])
      }
      if (sql.includes('rfc349-invariant:')) return rows([])
      if (sql.includes('pg_get_serial_sequence') && !sql.includes('setval'))
        return rows([{ sequence_name: 'agent_workflow.fixture_identity_seq' }])
      if (sql.includes('SELECT last_value')) return rows([{ last_value: 1, is_called: false }])
      if (sql.includes('AS max_value')) return rows([{ max_value: null }])
      if (sql.includes('SELECT nextval')) return rows([{ next_value: 1 }])
      if (sql.includes('SELECT 1 FROM information_schema.tables')) return rows([{ present: 1 }])
      if (sql.includes('FROM "agent_workflow_meta"."schema_history"'))
        return rows([
          {
            version: head.contract.version,
            contract_digest: head.contract.contract.digest,
            sqlite_plan_digest: head.sqlite.digest,
            postgresql_plan_digest: head.postgresql.digest,
            applied_at: 1,
            artifact_json: JSON.stringify(head),
          },
        ])
      if (sql.includes("current_setting('server_version_num')"))
        return rows([{ version: artifact.postgresqlMajor * 10000 }])
      if (sql.includes("SELECT 'relation' AS kind"))
        return rows(artifact.catalog.map((entry) => ({ ...entry })))
      return rows([])
    },
    release() {},
  })
  const pool: PostgresqlPool = {
    async reserve() {
      return connection
    },
    unsafe() {
      throw new Error('finalization must retain its reserved connection')
    },
    async close() {},
  }
  return {
    provider: 'postgresql',
    generationId: 'dbg_linear_0001',
    async health() {
      throw new Error('not used')
    },
    async readiness() {
      throw new Error('not used')
    },
    async acquireMigrationAdvisoryLock() {
      throw new Error('not used')
    },
    providerPool: () => pool,
    async close() {},
  }
}

function expectedTables(chunkCount: number) {
  return CONTRACT.tables.map((table) => ({
    table: table.id,
    disposition: table.disposition,
    rowCount: table.id === TABLE.id ? chunkCount * CHUNK_ROWS : 0,
    chunkCount: table.id === TABLE.id ? chunkCount : 0,
  }))
}

/** 只量 `finalizeSchema` 一次调用：建目标、造收据、关闭都在窗口之外。 */
async function measureFinalizeMs(chunkCount: number): Promise<number> {
  const statements: string[] = []
  const target = await openPostgresqlLogicalTarget({
    schemaHistory: persistenceSchemaBinding.history,
    headContract: CONTRACT,
    runtime: runtimeFor(statements, chunkCount),
    operationId: 'dbm_linear_0001',
    sourceGenerationId: 'dbg_source_0001',
    contract: CONTRACT,
    plan: PLAN,
  })
  try {
    const started = performance.now()
    await target.finalizeSchema(10, expectedTables(chunkCount))
    const elapsed = performance.now() - started
    // A full roster must share one receipt census; rescanning all chunks per table
    // adds a table-count multiplier that the two chunk-size timings cannot detect.
    expect(
      statements.filter((sql) => sql.includes('FROM "agent_workflow_meta"."migration_units"')),
    ).toHaveLength(1)
    return elapsed
  } finally {
    await target.close()
  }
}

/** 同一批收据的线性参照：每条解析一次、按表累加，与正确的分组做一样多的事。 */
function measureReferenceMs(): number {
  const receipts = receiptsFor(CHUNKS_LARGE)
  const started = performance.now()
  const counts = new Map<string, number>()
  for (let pass = 0; pass < REFERENCE_PASSES; pass += 1)
    for (const receipt of receipts) {
      const { table } = JSON.parse(String(receipt.unit_json)) as { table: string }
      counts.set(table, (counts.get(table) ?? 0) + Number(receipt.rows_written))
    }
  const elapsed = performance.now() - started
  expect(counts.get(TABLE.id)).toBe(REFERENCE_PASSES * CHUNKS_LARGE * CHUNK_ROWS)
  return elapsed
}

/** 两个规模与参照交替测，各取最小值；`now` 由下面的用例换成假时钟。 */
async function fastestRounds(
  measure: (chunkCount: number) => Promise<number>,
  measureReference: () => number,
  now: () => number = () => performance.now(),
): Promise<{
  small: number
  large: number
  growth: number
  overReference: number
  rounds: number
}> {
  const started = now()
  let small = Number.POSITIVE_INFINITY
  let large = Number.POSITIVE_INFINITY
  let reference = Number.POSITIVE_INFINITY
  let rounds = 0
  while (rounds < MAX_ROUNDS && (rounds < MIN_ROUNDS || now() - started < ROUND_BUDGET_MS)) {
    // 交替测两个规模：runner 若在某一段时间整体变慢，两边同样吃到，比值把它约掉。
    small = Math.min(small, await measure(CHUNKS))
    large = Math.min(large, await measure(CHUNKS_LARGE))
    reference = Math.min(reference, measureReference())
    rounds += 1
  }
  return { small, large, growth: large / small, overReference: large / reference, rounds }
}

describe('RFC-349 live epoch-2 target coverage groups copy receipts in linear time', () => {
  test('grouping cost grows with the chunk count, not with its square', async () => {
    const { small, large, growth, overReference, rounds } = await fastestRounds(
      measureFinalizeMs,
      measureReferenceMs,
    )

    // 注意二次方版本那十几秒只是**同步阻塞**的下界，而且随分片数二次增长。
    // 真实迁移里它落在 `verifying`，把 100 个客户端的 status 一起拖住。
    expect(
      growth,
      `分组回到了 O(k²)：分片数放大 8 倍（${CHUNKS} → ${CHUNKS_LARGE}），` +
        `耗时放大了 ${growth.toFixed(1)} 倍——线性实现不超过约 8 倍，二次方最多约 64 倍。` +
        `本次各取 ${rounds} 轮最小值：${small.toFixed(2)}ms → ${large.toFixed(2)}ms。` +
        '判据是同一台机器上的相对耗时，机器忙不忙会被比值约掉，所以这条红读作复杂度回潮，不是负载',
    ).toBeLessThan(MAX_GROWTH)
    expect(
      overReference,
      `分组回到了 O(k²)：${CHUNKS_LARGE} 个分片用了 ${large.toFixed(2)}ms，是同一台机器上逐条解析计数 ${REFERENCE_PASSES} 遍的 ` +
        `${overReference.toFixed(1)} 倍——线性实现 1～4 倍，二次方里展开写法 60 倍以上、concat 约 25 倍`,
    ).toBeLessThan(MAX_OVER_REFERENCE)
  }, 120_000)

  // 判据自己的用例：按给定的每轮耗时放一遍，时钟是假的，机器快慢不进来。
  test.each([
    // 夜跑 49149476996 的形状：整台机器慢了几百倍，线性实现的大规模每轮都超过从前的 4 秒闸。
    {
      name: '慢机器上的线性实现',
      small: [600],
      large: [4_105],
      reference: [3_000],
      rounds: 5,
      quadratic: false,
    },
    // 容器限 0.2 核真的量到的一次：处理器被间歇拿走，线性实现也量到参照的 3.3 倍，判据要容得下。
    {
      name: '处理器被间歇拿走时的线性实现',
      small: [2_903, 2_401],
      large: [1_988, 2_196],
      reference: [602, 615],
      rounds: 5,
      quadratic: false,
    },
    // 停顿只落在大规模的第一轮：最小值把它去掉。只测一轮就会把它读成二次方。
    {
      name: '第一轮大规模撞上停顿',
      small: [2],
      large: [4_105, 14],
      reference: [100],
      rounds: 5,
      quadratic: false,
    },
    // 停顿落在最后一轮也一样：两个规模都取最小值，不是取最后一次。
    {
      name: '最后一轮大规模撞上停顿',
      small: [2],
      large: [14, 14, 14, 14, 4_105],
      reference: [100],
      rounds: 5,
      quadratic: false,
    },
    {
      name: '最后一轮小规模撞上停顿，盖不住二次方',
      small: [2, 2, 2, 2, 900],
      large: [128],
      reference: [100],
      rounds: 5,
      quadratic: true,
    },
    // 慢到预算在第一轮就用完，仍有第二轮可取最小值。
    {
      name: '预算在第一轮用完，仍测第二轮',
      small: [900],
      large: [65_000, 7_000],
      reference: [5_000],
      rounds: 2,
      quadratic: false,
    },
    {
      name: '二次方实现',
      small: [300],
      large: [19_200],
      reference: [100],
      rounds: 4,
      quadratic: true,
    },
    {
      name: '慢机器上的二次方实现',
      small: [800],
      large: [51_200],
      reference: [400],
      rounds: 2,
      quadratic: true,
    },
    // 机器忙时真的量到过的二次方（倍率只有 15.9）：小规模被分配与回收抬高，只有参照认得出；参照自己最后一轮撞上停顿，也不改变判定。
    {
      name: '小规模被抬高的二次方实现',
      small: [443],
      large: [7_029],
      reference: [200, 200, 200, 200, 900],
      rounds: 5,
      quadratic: true,
    },
  ])('rounds and verdict: $name', async (scenario) => {
    let clock = 0
    const calls: number[] = []
    let referenceCalls = 0
    const at = (series: readonly number[], round: number) =>
      series[Math.min(round, series.length - 1)]!
    const measured = await fastestRounds(
      async (chunkCount) => {
        const round = calls.filter((count) => count === chunkCount).length
        calls.push(chunkCount)
        const elapsed = at(chunkCount === CHUNKS ? scenario.small : scenario.large, round)
        clock += elapsed
        return elapsed
      },
      () => at(scenario.reference, referenceCalls++),
      () => clock,
    )
    expect(measured.rounds).toBe(scenario.rounds)
    expect(referenceCalls).toBe(scenario.rounds)
    expect(calls).toEqual(
      Array.from({ length: scenario.rounds }, () => [CHUNKS, CHUNKS_LARGE]).flat(),
    )
    expect(measured.growth >= MAX_GROWTH || measured.overReference >= MAX_OVER_REFERENCE).toBe(
      scenario.quadratic,
    )
  })

  // 遍数与倍数是一对：参照的长短由遍数定，倍数是按那个长短量出来的。把遍数改回 1，在不忙的机器上照样是绿的，要到处理器被
  // 间歇拿走的夜里才假红；所以在这里钉住，与机器快慢无关。要改就两个一起重量：限 0.2 核的线性实现，和 `concat` 写法的二次方。
  test('the reference stays as long as its limit was measured for', () => {
    expect({ passes: REFERENCE_PASSES, limit: MAX_OVER_REFERENCE }).toEqual({
      passes: 10,
      limit: 12,
    })
  })

  test('a receipt for a table outside the roster is still rejected', async () => {
    const statements: string[] = []
    const target = await openPostgresqlLogicalTarget({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: CONTRACT,
      runtime: runtimeFor(statements, 1, true),
      operationId: 'dbm_linear_0001',
      sourceGenerationId: 'dbg_source_0001',
      contract: CONTRACT,
      plan: PLAN,
    })
    try {
      await expect(target.finalizeSchema(10, expectedTables(0))).rejects.toBeInstanceOf(
        PostgresqlLogicalTargetError,
      )
    } finally {
      await target.close()
    }
    // 次序随机：排在第一个时，头一次打开目标的冷启动算在它头上（忙的 Linux 上 11.2 秒，不在第一个时不到一毫秒）。
  }, 120_000)
})
