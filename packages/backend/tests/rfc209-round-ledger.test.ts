// RFC-209 —— 工作组房间回合语义归位。
//
// 这条测试锁的回归族：用户 2026-07-20 实报「自由讨论里第 x 回合的轮次总是跳，并且中间
// 一直穿插第 0 回合」。根因是三个缺陷叠加（design/RFC-209-workgroup-round-semantics/design.md §1）：
//   ① fc 的「回合号」其实是 max_rounds 的**预算计数器**（成员 run 累计行数）；
//   ② 并发轮攥着**过期快照**写库，fc 首轮产出的一切永远写 round 0；
//   ③ 路由层四处**硬编码 round: 0**（且 schema 有 .default(0)，省略也静默写 0）。
//
// 本文件锁：
//   1. `deriveBudgetUsed` 与 RFC-209 之前的 `countBudgetUsed` 口径**互 oracle**
//      （允许的差异只有一条：被打断的回合不计，由重跑它的那一行计。它分三次长成：
//      T7 只排除被取代的反问续跑行；2026-07-21 T3B 让 fc 豁免全部 `interrupted`；
//      RFC-370 起 lw 同一口径——此前重启落在最后一轮，任务会以 `max_rounds` 失败）；
//   2. 这条在 **lw 与 fc 都**生效（v1 的打戳方案对 fc 是 no-op —— fc 分支
//      根本不读 wg_round，这一条是它的红→绿）；
//   3. `resolveMessageRound` 的两模式语义：lw = 账本读数、fc 恒 0；
//   4. 写入闸口：`buildRoomMessageRow` 的 `round` 必填（类型层）＋ 路由源码里不再有
//      硬编码 `round: 0`，且所有 `insert(workgroupMessages)` 都经构造器。

import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
// RFC-359 W4-D19c-tail：判据改指生产那份——回合账本的推法住在中立的房间投影里，
// 消息草稿构造器住在中立回合驱动里（`messageDraft`，行的 round 由它带出）。
import { messageDraft as buildRoomMessageRow } from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import {
  deriveBudgetUsed,
  roundedModeOf,
  type RoundLedgerRow,
  type RoundedWorkgroupMode,
} from './helpers/workgroupSelection'

const WG_LEADER = '__wg_leader__'
const WG_MEMBER = '__wg_member__'

let seq = 0
/** 单调 id，保证「更晚的行 id 更大」这一取代判据可控。 */
function row(p: Partial<RoundLedgerRow> & { nodeId: string }): RoundLedgerRow {
  seq += 1
  return {
    seq: null,
    id: `01ROW${String(seq).padStart(21, '0')}`,
    shardKey: null,
    status: 'done',
    rerunCause: null,
    wgRound: null,
    ...p,
  }
}

/**
 * RFC-209 之前 `countBudgetUsed` 的逐字复刻（workgroupRunner.ts:657-690 @ 194f067d），
 * 作为互 oracle 的对照实现。**不要**把它改成调用新实现——它的价值就在于是一份独立副本。
 */
function legacyCountRoundsUsed(
  mode: RoundedWorkgroupMode,
  rows: readonly RoundLedgerRow[],
): number {
  if (mode === 'leader_worker') {
    let max = 0
    let nullQualifying = 0
    for (const r of rows) {
      if (r.nodeId !== WG_LEADER || r.status === 'canceled') continue
      if (r.wgRound !== null) {
        if (r.wgRound > max) max = r.wgRound
      } else if (r.rerunCause !== 'wg-gate' && r.rerunCause !== 'wg-protocol-retry') {
        nullQualifying++
      }
    }
    return max + nullQualifying
  }
  return rows.filter(
    (r) =>
      r.nodeId === WG_MEMBER && r.status !== 'canceled' && r.rerunCause !== 'wg-protocol-retry',
  ).length
}

describe('RFC-209 §1 — deriveBudgetUsed 与旧口径互 oracle', () => {
  const fixtures: { name: string; mode: RoundedWorkgroupMode; rows: RoundLedgerRow[] }[] = [
    { name: '空账本', mode: 'leader_worker', rows: [] },
    {
      name: 'lw 全打戳（含协议重试共享轮号）',
      mode: 'leader_worker',
      rows: [
        row({ nodeId: WG_LEADER, wgRound: 1, rerunCause: 'wg-leader-round' }),
        row({ nodeId: WG_LEADER, wgRound: 1, rerunCause: 'wg-protocol-retry' }),
        row({ nodeId: WG_LEADER, wgRound: 2, rerunCause: 'wg-leader-round' }),
      ],
    },
    {
      name: 'lw 混合尾巴（打戳 + 引擎外 mint 的 NULL 行）',
      mode: 'leader_worker',
      rows: [
        row({ nodeId: WG_LEADER, wgRound: 3, rerunCause: 'wg-leader-round' }),
        row({ nodeId: WG_LEADER, rerunCause: 'clarify-answer', status: 'pending' }),
      ],
    },
    {
      name: 'lw 排除 wg-gate / canceled',
      mode: 'leader_worker',
      rows: [
        row({ nodeId: WG_LEADER, wgRound: 2, rerunCause: 'wg-leader-round' }),
        row({ nodeId: WG_LEADER, rerunCause: 'wg-gate' }),
        row({ nodeId: WG_LEADER, status: 'canceled' }),
        row({ nodeId: WG_MEMBER, wgRound: 2, rerunCause: 'wg-assignment' }),
      ],
    },
    {
      name: 'fc 计数制（成员行，排除 canceled / 协议重试）',
      mode: 'free_collab',
      rows: [
        row({ nodeId: WG_MEMBER, rerunCause: 'wg-message-turn' }),
        row({ nodeId: WG_MEMBER, rerunCause: 'wg-assignment' }),
        row({ nodeId: WG_MEMBER, rerunCause: 'wg-protocol-retry' }),
        row({ nodeId: WG_MEMBER, status: 'canceled' }),
        row({ nodeId: WG_LEADER, rerunCause: 'wg-gate' }),
      ],
    },
  ]

  for (const f of fixtures) {
    test(`${f.name} —— 新旧逐值相同`, async () => {
      expect(await deriveBudgetUsed(f.mode, f.rows)).toBe(legacyCountRoundsUsed(f.mode, f.rows))
    })
  }

  test('RFC-370：被打断、还没有重跑的续跑行不计入（旧口径计）', async () => {
    const rows = [
      row({ nodeId: WG_LEADER, wgRound: 3, rerunCause: 'wg-leader-round' }),
      row({ nodeId: WG_LEADER, rerunCause: 'clarify-answer', status: 'interrupted' }),
    ]
    expect(await deriveBudgetUsed('leader_worker', rows)).toBe(3)
    expect(legacyCountRoundsUsed('leader_worker', rows)).toBe(4)
  })

  test('RFC-370：被打断的打戳回合不计入，重跑的同号回合计一次；它的协议重试被打断也一样', async () => {
    const leader = (wgRound: number, status = 'done', rerunCause = 'wg-leader-round') =>
      row({ nodeId: WG_LEADER, wgRound, status, rerunCause })
    const used = (...rows: RoundLedgerRow[]) => deriveBudgetUsed('leader_worker', rows)
    const [first, killed] = [leader(1), leader(2, 'interrupted')]
    expect(await used(first, killed)).toBe(1)
    expect(await used(first, killed, leader(2, 'running'))).toBe(2)
    const [again, retry] = [leader(3), leader(3, 'interrupted', 'wg-protocol-retry')]
    expect(await used(first, again, retry)).toBe(1)
  })
})

describe('RFC-209 T7 — 被重铸的反问续跑不再双计', () => {
  // 场景：daemon 重启把已答复的反问续跑行杀成 `interrupted`（**不是** canceled），
  // `reviveKilledClarifyContinuations` 重铸一行；两行同时进账本 ⇒ 一个逻辑轮被数两次。
  // 改动前 lw 会多烧一格 max_rounds 且回合号跳 1；fc 更糟——它的 max_rounds 是硬杀。

  test('lw：被取代的 interrupted 续跑行被排除（改动前必红）', async () => {
    const shard = null
    const killed = row({
      nodeId: WG_LEADER,
      shardKey: shard,
      status: 'interrupted',
      rerunCause: 'clarify-answer',
    })
    const revived = row({
      nodeId: WG_LEADER,
      shardKey: shard,
      status: 'pending',
      rerunCause: 'clarify-answer',
    })
    const rows = [
      row({ nodeId: WG_LEADER, wgRound: 3, rerunCause: 'wg-leader-round' }),
      killed,
      revived,
    ]
    expect(await deriveBudgetUsed('leader_worker', rows)).toBe(4)
    // 旧口径把同一个逻辑回合数了两次
    expect(legacyCountRoundsUsed('leader_worker', rows)).toBe(5)
  })

  test('fc：同样生效 —— v1 的「打 wg_round 戳」方案对 fc 是 no-op（fc 分支不读 wg_round）', async () => {
    const shard = 'assign-1'
    const killed = row({
      nodeId: WG_MEMBER,
      shardKey: shard,
      status: 'interrupted',
      rerunCause: 'clarify-answer',
    })
    const revived = row({
      nodeId: WG_MEMBER,
      shardKey: shard,
      status: 'pending',
      rerunCause: 'clarify-answer',
    })
    const rows = [row({ nodeId: WG_MEMBER, rerunCause: 'wg-message-turn' }), killed, revived]
    expect(await deriveBudgetUsed('free_collab', rows)).toBe(2)
    expect(legacyCountRoundsUsed('free_collab', rows)).toBe(3)
  })

  test('NULL 尾巴有多条时逐行判定（k≥2 也正确）', async () => {
    const mk = (shard: string) => [
      row({
        nodeId: WG_LEADER,
        shardKey: shard,
        status: 'interrupted',
        rerunCause: 'clarify-answer',
      }),
      row({ nodeId: WG_LEADER, shardKey: shard, status: 'pending', rerunCause: 'clarify-answer' }),
    ]
    const rows = [
      row({ nodeId: WG_LEADER, wgRound: 2, rerunCause: 'wg-leader-round' }),
      ...mk('a'),
      ...mk('b'),
    ]
    // 两个 lineage 各贡献 1（取代者），而不是各 2
    expect(await deriveBudgetUsed('leader_worker', rows)).toBe(4)
    expect(legacyCountRoundsUsed('leader_worker', rows)).toBe(6)
  })

  test('分组按 (nodeId, shardKey)：协议重试归它那个 shard 的回合', async () => {
    // 两张卡交错重试，只有 a 的重试被打断 ⇒ 只有 a 那一回合不计。
    const member = (shardKey: string, rerunCause: string, status = 'done') =>
      row({ nodeId: WG_MEMBER, shardKey, rerunCause, status })
    const rows = [
      member('a', 'wg-assignment'),
      member('b', 'wg-assignment'),
      member('a', 'wg-protocol-retry', 'interrupted'),
      member('b', 'wg-protocol-retry'),
    ]
    expect(await deriveBudgetUsed('free_collab', rows)).toBe(1)
  })
})

describe('2026-07-21 T3B 回归 — fc 的 interrupted 前身行不计费', () => {
  // 事故：daemon（并发开发的 --watch）反复重启，orphan reap 把在跑的 fc 成员行
  // 杀成 `interrupted`（orphanReconcile.ts 注释自述这是「安全默认 → auto-RESUME」），
  // 恢复后卡片由**新 run** 重跑。旧口径把前身行也计入 max_rounds ⇒ 同一逻辑消耗
  // 双重计费。实测任务 01KY25DM7EC2T7J2ZKGMQA10B1：160 格预算里 33 格（20.6%）
  // 烧在 interrupted 前身行上，任务被逼进 max-rounds-wrapup 假触顶——8 张 open 卡
  // 明明还有真实预算可用。修法与 `wg-protocol-retry` 豁免同构：一次逻辑消耗只计一次
  // （协议重试豁免重试行；中断豁免前身行，重跑行照常计费）。
  // lw 当时故意不在范围，RFC-370 起同一口径（见第一个 describe）。

  test('fc：interrupted 前身 + 重跑 done ⇒ 只计重跑那 1 格', async () => {
    const rows = [
      row({ nodeId: WG_MEMBER, shardKey: 'card-1', status: 'interrupted' }), // 被 reap 的前身
      row({ nodeId: WG_MEMBER, shardKey: 'card-1', status: 'done' }), // resume 后的重跑
    ]
    expect(await deriveBudgetUsed('free_collab', rows)).toBe(1)
  })

  test('fc：T3B 事故形状 —— done×3 + interrupted×2 + protocol-retry×1 ⇒ 3', async () => {
    const rows = [
      row({ nodeId: WG_MEMBER, status: 'done' }),
      row({ nodeId: WG_MEMBER, status: 'done' }),
      row({ nodeId: WG_MEMBER, status: 'done' }),
      row({ nodeId: WG_MEMBER, status: 'interrupted' }), // daemon 重启收割，无 revive 对应行
      row({ nodeId: WG_MEMBER, status: 'interrupted', rerunCause: 'wg-assignment' }),
      row({ nodeId: WG_MEMBER, rerunCause: 'wg-protocol-retry' }),
    ]
    expect(await deriveBudgetUsed('free_collab', rows)).toBe(3)
  })

  test('fc：还在跑（running/pending）照常占格 —— 豁免只针对 interrupted', async () => {
    const rows = [
      row({ nodeId: WG_MEMBER, status: 'running' }),
      row({ nodeId: WG_MEMBER, status: 'pending' }),
      row({ nodeId: WG_MEMBER, status: 'interrupted' }),
    ]
    expect(await deriveBudgetUsed('free_collab', rows)).toBe(2)
  })
})

describe('RFC-209 §2.1 — roundedModeOf 窄化', () => {
  test('两种回合制模式原样返回；dynamic_workflow 返回 null 而不是静默落 fc 分支', () => {
    expect(roundedModeOf('leader_worker')).toBe('leader_worker')
    expect(roundedModeOf('free_collab')).toBe('free_collab')
    expect(roundedModeOf('dynamic_workflow')).toBeNull()
  })
})

describe('RFC-209 §2.2 — 消息行构造器是唯一写入闸口', () => {
  test('round 原样落行；mentions 归一成 JSON；可选列缺省成 null', () => {
    const r = buildRoomMessageRow({
      round: 7,
      authorKind: 'human',
      kind: 'chat',
      bodyMd: 'hi',
    })
    expect(r.round).toBe(7)
    // 中立草稿把 mentions 留成数组，归一成 JSON 是持久化那一层的事（`workgroupTurnsOperations`）。
    expect(r.mentionMemberIds).toEqual([])
    expect(r.authorMemberId).toBeNull()
    expect(r.authorUserId).toBeNull()
    expect(r.assignmentId).toBeNull()
    expect(r.triggerMessageId).toBeNull()
  })

  test('round 是必填字段（类型层锁 —— schema 的 .default(0) 会让省略静默写 0）', () => {
    // RFC-359 W4-D19c-tail：legacy 工作组引擎岛已退役，房间消息的行形状由中立驱动的
    // `WorkgroupTurnMessageDraft` 定义，两个 provider 共用这一份。RFC-411：该类型随轮次端口迁到
    // task-execution 的 application/ports/workgroupTurns.ts。
    const SRC = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'ports',
        'workgroupTurns.ts',
      ),
      'utf8',
    )
    // 必填 = 没有 `?`；有默认值会让「忘了带回合号」重新变成静默 round 0。
    const block = SRC.slice(
      SRC.indexOf('export interface WorkgroupTurnMessageDraft'),
      SRC.indexOf('}', SRC.indexOf('export interface WorkgroupTurnMessageDraft')),
    )
    expect(block).toMatch(/\n\s*readonly round: number\n/)
    expect(block).not.toMatch(/round\?:/)
    expect(block).toMatch(/\n\s*readonly triggerMessageId: string \| null\n/)
    expect(block).not.toMatch(/triggerMessageId\?:/)
  })
})

describe('RFC-209 §1.3 — 路由层不再硬编码 round: 0', () => {
  // RFC-678: the room (routes and commands) moved into task-execution.
  const ROUTES = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'inbound',
      'http',
      'workgroupTaskRoutes.ts',
    ),
    'utf8',
  )

  test('房间路由里 `round: 0` 字面量归零', () => {
    expect(ROUTES.split('round: 0').length - 1).toBe(0)
  })

  test('房间里每一处 insert(workgroupMessages) 的 round 都来自账本，没有硬编码（RFC-217 T4 / RFC-359 W4-D19b）', () => {
    // G2 终态：route 层裸写归零。写编排先迁进 Resource Catalog 的 legacy 实现（经
    // `buildRoomMessageRow` 构造器），RFC-359 W4-D19b 房间合一后落在中立命令面里——
    // 那里不再走构造器，而是逐处显式取 round，所以这条锁改为直接检查 round 的来源。
    // RFC-679：命令进 task-execution 的 application，消息行经房间会话的 `insertMessage` 原样落库；
    // 会话只把行交给插入（不补、不改 round），见下面对会话实现的检查。
    expect(ROUTES.split('insert(workgroupMessages)').length - 1).toBe(0)
    const COMMANDS = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'workgroup',
        'taskRoomCommands.ts',
      ),
      'utf8',
    )
    const SESSION = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'infrastructure',
        'workgroupTaskRoom.ts',
      ),
      'utf8',
    )
    expect(SESSION.split('insert(workgroupMessages)').length - 1).toBe(0)
    expect(SESSION.replace(/\s+/g, ' ')).toContain(
      'async insertMessage(row) { const { workgroupMessages } = tablesOf(transaction) return insertOne(transaction, workgroupMessages, row) }',
    )
    const source = ts.createSourceFile('commands.ts', COMMANDS, ts.ScriptTarget.Latest, true)
    const rounds: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        let values: ts.Expression | undefined
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'insertMessage'
        )
          values = node.arguments[0]
        if (values) {
          if (!ts.isObjectLiteralExpression(values))
            throw new Error('message values must declare their round')
          const round = values.properties.find(
            (property) => property.name?.getText(source) === 'round',
          )
          rounds.push(
            round && ts.isPropertyAssignment(round)
              ? round.initializer.getText(source)
              : round && ts.isShorthandPropertyAssignment(round)
                ? round.name.text
                : '<missing>',
          )
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(rounds).toHaveLength(5)
    for (const round of rounds)
      expect(round).toMatch(
        /^(?:round|assignment\.round|await messageRound\(participant, input\.taskId, loaded\.config\.mode\))$/,
      )
    expect(COMMANDS).toContain('const round = await messageRound(')
    expect(COMMANDS.split('round: 0').length - 1).toBe(0)
  })
})
