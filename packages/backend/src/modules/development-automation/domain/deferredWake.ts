// RFC-310 T25 —— durable wait/wake 语义（design.md §4.8）。
//
// wait decision 持久化为 deferred wake 行（resumeAt + wake sources + attempt
// ordinal），daemon 重启不重置 backoff；外部 wake 可以提前唤醒但**不清零**
// ordinal（清零等于把「第 5 次重试」洗成「第 1 次」，预算就名存实亡）。
// settle 后行关闭；同一 decision 只有一行（唯一索引）。

export interface DeferredWakeRow {
  readonly missionId: string
  readonly decisionId: string
  readonly reason: string
  readonly resumeAt: number | null
  readonly wakeSources: readonly ('webhook' | 'pipeline' | 'requirement' | 'timer' | 'manual')[]
  readonly attemptOrdinal: number
  readonly state: 'armed' | 'fired' | 'settled'
}
