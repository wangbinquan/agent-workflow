// RFC-630 proposal §5.3 (design/RFC-630-observability-scope-aspect-navigation/proposal.md,
// 人工介入 › 按处理人) — the people who handled the human gates of a scope: for each account,
// the rounds it decided, the comments it wrote, the questions it answered and how long it took
// to first open a round. Every kind of gate counts (reviews, questions, completion and plan
// confirmations, deliveries); only a unit's own, non-void, closed rounds do, like every other
// gate statistic. Response times exist where a view is recorded (reviews and questions).
//
// Per-person detail: the caller decides whether the viewer may see it.

import type {
  ProcessGateKind,
  ProcessOperationAction,
  ProcessPersonRow,
} from '@agent-workflow/shared'
import { firstOpenOf } from './gateSummary'
import type { ProcessUnitFacts } from './model'
import { median } from './stats'

const VIEW_ACTION: Partial<Record<ProcessGateKind, ProcessOperationAction>> = {
  review: 'review.view',
  clarify: 'clarify.view',
}

export function gatePeopleOf(units: readonly ProcessUnitFacts[]): ProcessPersonRow[] {
  const rows = new Map<
    string,
    { decisions: number; comments: number; answers: number; responses: number[] }
  >()
  const row = (userId: string) => {
    let entry = rows.get(userId)
    if (entry === undefined) {
      entry = { decisions: 0, comments: 0, answers: 0, responses: [] }
      rows.set(userId, entry)
    }
    return entry
  }
  for (const facts of units) {
    for (const gate of facts.gates) {
      if (gate.inherited === true || gate.void || gate.closedAt === null) continue
      const involved = new Set<string>()
      if (gate.deciderUserId !== null) {
        row(gate.deciderUserId).decisions++
        involved.add(gate.deciderUserId)
      }
      for (const person of gate.people) {
        const entry = row(person.userId)
        entry.comments += person.comments
        entry.answers += person.answers
        involved.add(person.userId)
      }
      const action = VIEW_ACTION[gate.kind]
      if (action === undefined) continue
      for (const userId of involved) {
        const opened = firstOpenOf(gate, facts.operations, action, userId)
        if (opened !== null) row(userId).responses.push(opened - gate.openedAt)
      }
    }
  }
  return [...rows]
    .map(([userId, entry]) => ({
      userId,
      decisions: entry.decisions,
      comments: entry.comments,
      answers: entry.answers,
      responseP50: median(entry.responses),
    }))
    .sort(
      (a, b) =>
        b.decisions + b.comments + b.answers - (a.decisions + a.comments + a.answers) ||
        a.userId.localeCompare(b.userId),
    )
}
