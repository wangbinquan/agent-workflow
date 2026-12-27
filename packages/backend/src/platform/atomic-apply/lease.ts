// RFC-401 T4（design §10.1）—— AtomicApply 的租约参数与恢复侧的 claim 操作。
//
// 租约 60 s，apply 进行中每 20 s 续租一次；恢复只接管租约已过期（或旧版本留下、没有 claim 行）的记录。此前恢复判据是「不在
// 本进程活跃快照且 updatedAt 超过十分钟」，另一进程中超过十分钟的 staging 可能被补偿。
//
// 恢复先列出 journal，再逐条接管。租约只在写入进行中有效：写入做完就释放租约，所以“租约已过期”既可能是写入者死了，也可能是它
// 在列出之后做完了。因此接管之后要在同一事务里重读 journal 行，按重读到的状态决定做什么。先接管、后重读的次序不能反：
// PostgreSQL（read committed）上先读再接管，两句之间仍可能有一次提交；接管之后旧持有者写不了状态（它的每次状态写都先以令牌续
// 租），读到的才是终局。
import type {
  AtomicApplyClaims,
  AtomicApplyJournal,
  AtomicApplyPatch,
  AtomicApplyRecoveryScene,
  AtomicApplyRow,
} from '@/platform/contracts/atomicApply'

export const ATOMIC_APPLY_LEASE_MS = 60_000
export const ATOMIC_APPLY_RENEW_EVERY_MS = 20_000

/** 撤销这次接管：抛出它让 claim 事务回滚，claim 行（令牌、纪元、尾部）保持写入者留下的样子。 */
class NothingToRecover extends Error {}

/** 各场景的恢复适配共用的 claim 接管与 fencing 写回。 */
export function atomicApplyRecoveryClaims<Tx, Key, Insert, Row extends AtomicApplyRow>(
  journal: AtomicApplyJournal<Tx, Key, Insert, Row>,
  claims: AtomicApplyClaims<Tx>,
  options: {
    /**
     * RFC-401 T5：终态写回（补偿完成记为 failed、前滚完成记为尾部 complete）事务内的场景写，skill 场景在这里释放技能锁。
     */
    readonly settle?: (tx: Tx, row: Row) => Promise<void>
  } = {},
): Pick<AtomicApplyRecoveryScene<string, Row>, 'claim' | 'compareAndSet'> {
  return {
    async claim(listed, claim) {
      const journalId = listed.id
      try {
        return await journal.transaction(async (tx) => {
          // 绝大多数记录早已做完：只读就能放过，不必写了再回滚。
          if ((await claims.find(tx, journalId))?.tailState === 'complete')
            return { kind: 'settled' }
          const taken = await claims.takeOver(
            tx,
            { journalId, token: claim.token, expiresAt: claim.expiresAt },
            claim.now,
          )
          if (taken === undefined) return { kind: 'held' }
          const row = await journal.read(tx, journalId)
          if (row === undefined || row.state === 'failed' || taken.tailState === 'complete')
            throw new NothingToRecover()
          // 旧版本留下的 committed 记录没有 claim 行，尾部从 `none` 记为 `pending`。
          if (row.state === 'committed' && taken.tailState !== 'pending')
            await claims.renew(
              tx,
              { journalId, token: claim.token, expiresAt: claim.expiresAt, tail: 'pending' },
              claim.now,
            )
          return { kind: 'taken', row }
        })
      } catch (error) {
        if (error instanceof NothingToRecover) return { kind: 'settled' }
        throw error
      }
    },
    compareAndSet: (row, patch: AtomicApplyPatch, fence) =>
      journal.transaction(async (tx) => {
        const renewed = await claims.renew(
          tx,
          {
            journalId: row.id,
            token: fence.token,
            expiresAt: fence.release === true ? fence.now : fence.now + ATOMIC_APPLY_LEASE_MS,
            ...(fence.tail === undefined ? {} : { tail: fence.tail }),
          },
          fence.now,
        )
        if (!renewed) return false
        const terminal = patch.state === 'failed' || fence.tail === 'complete'
        // 无字段的写回只是续租 / 改尾部（例如尾部完成）：journal 行不动。
        const written =
          Object.keys(patch).length === 0 ||
          (await journal.compareAndSet(tx, row.id, row.state, patch))
        if (written && terminal) await options.settle?.(tx, row)
        return written
      }),
  }
}
