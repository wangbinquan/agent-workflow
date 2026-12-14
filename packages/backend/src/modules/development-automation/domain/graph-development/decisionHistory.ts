import type { GraphWatchChange } from '@agent-workflow/shared'

type Judgment = GraphWatchChange['judgments'][number]
type Entry = { kind: string; payloadJson: string }
export function graphDecisionHistory(
  records: readonly (Entry & { status: string })[],
  links: readonly Entry[],
  revision: number,
) {
  const proposals = new Map<string, string[]>()
  for (const link of links) {
    if (link.kind !== 'import') continue
    const { decisionJudgmentId, proposalId, appliedRevision } = JSON.parse(link.payloadJson) as {
      decisionJudgmentId?: string
      proposalId?: string
      appliedRevision?: number | null
    }
    if (!decisionJudgmentId || !proposalId || (appliedRevision && appliedRevision > revision))
      continue
    proposals.set(decisionJudgmentId, [...(proposals.get(decisionJudgmentId) ?? []), proposalId])
  }
  return records
    .filter((r) => r.kind === 'decision-judgment' && r.status === 'completed')
    .map((r) => JSON.parse(r.payloadJson) as Judgment)
    .filter((j) => j.expectedRevision <= revision)
    .sort((a, b) => b.at - a.at || b.requestId.localeCompare(a.requestId))
    .map((j) => ({ ...j, proposalIds: proposals.get(j.requestId) ?? [] }))
}
