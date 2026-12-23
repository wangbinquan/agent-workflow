// RFC-310 PR-5 T59 —— 交付的纯判定面（design §9.0）：Mission 身份在 Git ref 里的写法、
// 提交文案与机器追踪标记。source branch 由平台生成、Agent 永远不供名：交付链按策略的
// 前缀 + Mission id 拼出（development-automation `application/missionDeliveryChain.ts`），
// 同名分支已被占用时由推送判定（`application/deliverCandidate.ts` 只走「新建或 fast-forward」）。

import { stableGitRefComponent } from '@/platform/contracts/gitRef'

/**
 * Business Case identities are not Git ref components: OS child identities,
 * for example, contain `:`. Preserve the readable legacy form when it is a
 * small closed-safe token; otherwise use a full deterministic digest. The
 * original identity remains in the commit/MR machine marker, so the ref never
 * becomes the identity authority.
 */
export function missionGitRefComponent(missionId: string): string {
  return stableGitRefComponent(missionId)
}

/** commit message / MR body 里的机器 marker（§9.3）。 */
export function missionMachineMarker(missionId: string): string {
  return `[aw-mission:${missionId}]`
}

export interface DeliveryContextEnvelope {
  readonly employeeCaseRef: string
  readonly issueContextRef: string
  readonly schemaRef: 'issue-handling.v1'
  readonly workItemRef: string
}

export function renderDeliveryContextEnvelope(envelope: DeliveryContextEnvelope): string {
  const line = (value: string): string =>
    value
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 1_000)
  return [
    `Agent-Workflow-Case: ${line(envelope.employeeCaseRef)}`,
    `Agent-Workflow-Context: ${line(envelope.issueContextRef)}`,
    `Agent-Workflow-Schema: ${envelope.schemaRef}`,
    `Work-Item: ${line(envelope.workItemRef)}`,
  ].join('\n')
}

/** §9.2：业务提交文案由执行器产出，平台只规范标题并追加机器追踪标记。 */
export function candidateCommitMessage(input: {
  readonly missionId: string
  readonly summarySource: string
  readonly contextEnvelope?: DeliveryContextEnvelope
}): string {
  const [rawFirstLine = '', ...rawBodyLines] = input.summarySource
    .replace(/\r\n/g, '\n')
    .split('\n')
  const firstLine = rawFirstLine.trim().slice(0, 72)
  const subject = firstLine.length === 0 ? 'apply mission change candidate' : firstLine
  const businessBody = rawBodyLines
    .filter((line) => {
      const value = line.trim()
      return !(
        /\[aw-mission:/i.test(value) ||
        /^(?:Mission|Agent-Workflow-Case|Agent-Workflow-Context|Agent-Workflow-Schema|Work-Item):/i.test(
          value,
        )
      )
    })
    .join('\n')
    .trim()
    .slice(0, 5_000)
  const body = businessBody.length === 0 ? '' : `\n${businessBody}\n`
  const context =
    input.contextEnvelope === undefined
      ? ''
      : `\n${renderDeliveryContextEnvelope(input.contextEnvelope)}\n`
  return `aw: ${subject}\n${body}\nMission: ${input.missionId}\n${missionMachineMarker(input.missionId)}${context}\n`
}
