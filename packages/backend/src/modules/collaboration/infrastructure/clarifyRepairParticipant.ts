// RFC-359 W7 —— RFC-057 S3 修复的协作侧事实面（自澄清轮次的开启判定 / 最近一条封存轮次 / 重开）：
// 一份实现，两个 provider 共用。合一前的 `sqliteClarifyRepairParticipant.ts` /
// `postgresqlClarifyRepairParticipant.ts` 是**零功能分叉**——同一组 where 子句、同一段排序、
// 连下面那处「已被 inArray 排除的 awaiting_human 判断」都逐字复制了两遍。
//
// RFC-395 II-b: reopen 交给 answer-write port，在同一事务内锁 round、CAS 终态并清理答案行。
// 独立 attribution 与 draft 行继续保留；此处不再直接更新轮次 JSON 列。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, desc, eq, inArray } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createClarifyAnswerWritePort } from './clarifyAnswerWrite'
import type { ClarifyRepairParticipant } from '../application/ports/clarifyRepairParticipant'

export function createClarifyRepairParticipant(db: PersistenceDb): ClarifyRepairParticipant {
  return Object.freeze({
    async hasOpenForNodeRun(input: Parameters<ClarifyRepairParticipant['hasOpenForNodeRun']>[0]) {
      const { clarifyRounds } = tablesOf(db)
      const row = (
        await db
          .select({ id: clarifyRounds.id })
          .from(clarifyRounds)
          .where(
            and(
              eq(clarifyRounds.taskId, input.taskId),
              eq(clarifyRounds.kind, 'self'),
              eq(clarifyRounds.intermediaryNodeRunId, input.nodeRunId),
              eq(clarifyRounds.status, 'awaiting_human'),
            ),
          )
          .limit(1)
      )[0]
      return row !== undefined
    },
    async latestClosedForNodeRun(
      input: Parameters<ClarifyRepairParticipant['latestClosedForNodeRun']>[0],
    ) {
      const { clarifyRounds } = tablesOf(db)
      const row = (
        await db
          .select({ roundId: clarifyRounds.id, status: clarifyRounds.status })
          .from(clarifyRounds)
          .where(
            and(
              eq(clarifyRounds.taskId, input.taskId),
              eq(clarifyRounds.kind, 'self'),
              eq(clarifyRounds.intermediaryNodeRunId, input.nodeRunId),
              inArray(clarifyRounds.status, ['answered', 'canceled', 'abandoned']),
            ),
          )
          .orderBy(desc(clarifyRounds.createdAt), desc(clarifyRounds.id))
          .limit(1)
      )[0]
      // `awaiting_human` 这一支运行期不可达（上面的 inArray 已排除它），留着是把列的四值枚举
      // 收窄到端口声明的三值封存态；删掉它类型就对不上。合一前两侧逐字复制了这处判断。
      if (row === undefined || row.status === 'awaiting_human') return null
      return { roundId: row.roundId, status: row.status }
    },
    async reopen(input: Parameters<ClarifyRepairParticipant['reopen']>[0]) {
      return createClarifyAnswerWritePort(db).transition({
        ...input,
        kind: 'reopen',
        roundKind: 'self',
      })
    },
  })
}
