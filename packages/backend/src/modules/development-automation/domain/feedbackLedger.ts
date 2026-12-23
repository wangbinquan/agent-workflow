// RFC-310 PR-7 T73/T74 —— feedback 台账的纯判定（design §10.2）。
//
// 台账行由 MR facts 采集入账（store.upsertFeedbackObservation，唯一键含
// thread revision 与 head——webhook 重放/重复采集不重复起 action）；这里只做
// 两类纯判定：指纹（同内容跨采集稳定去重）与可选集（policy 的 allowed/batch/
// latest-revision 语义）。作者分类随观察而来（integration 的 mrFacts 采集时判定）；
// bot/self 是否处理由 policy 决定，判定本身不做业务选择。

import { sha256Hex } from '@/platform/contracts/hash'

/** feedback 台账行（表结构的 domain 视图；store port re-export 本类型）。 */
export interface FeedbackLedgerRow {
  readonly id: string
  readonly missionId: string
  readonly threadRef: string
  readonly revision: string
  readonly headSha: string
  readonly fingerprint: string
  readonly authorClass: 'human' | 'bot' | 'self'
  readonly state: 'observed' | 'selected' | 'addressed' | 'needs-human' | 'obsolete'
  readonly actionRunId: string | null
  readonly replyEffectId: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * 观察指纹：thread/revision/head + 正文 digest 的稳定组合。同一 (thread,
 * revision, head) 的重复采集恒同指纹；正文被平台外编辑产生新 revision，
 * 自然换指纹。
 */
export function feedbackFingerprint(input: {
  readonly threadRef: string
  readonly revision: string
  readonly headSha: string
  readonly bodyDigest: string
}): string {
  return sha256Hex(
    `${input.threadRef}\u0000${input.revision}\u0000${input.headSha}\u0000${input.bodyDigest}`,
  )
}

/**
 * policy 语义的可选集：
 * 1. requireLatestRevision 时**先**按 threadRef 折叠到 revision 最大行（字符串
 *    字典序比较——provider revision 单调；旧修订永不入选，即便最新行已终结）；
 * 2. 再过滤 state='observed' 且 authorClass ∈ allowedAuthorClasses；
 * 3. 按 createdAt 升序（tie-break id）截断 batchLimit——先来先处理，稳定可回放。
 */
export function selectableFeedback(
  rows: readonly FeedbackLedgerRow[],
  policy: {
    readonly allowedAuthorClasses: readonly string[]
    readonly batchLimit: number
    readonly requireLatestRevision: boolean
  },
): FeedbackLedgerRow[] {
  let pool: readonly FeedbackLedgerRow[] = rows
  if (policy.requireLatestRevision) {
    const latest = new Map<string, FeedbackLedgerRow>()
    for (const row of rows) {
      const prior = latest.get(row.threadRef)
      if (prior === undefined || row.revision > prior.revision) latest.set(row.threadRef, row)
    }
    pool = [...latest.values()]
  }
  return pool
    .filter(
      (row) => row.state === 'observed' && policy.allowedAuthorClasses.includes(row.authorClass),
    )
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, policy.batchLimit)
}
