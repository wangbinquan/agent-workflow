// RFC-630 (carried from process-metrics/ProcessFacts.tsx) — a few named facts as a definition
// list: the basics of one task or case, the type-specific facts of a capability. A fact whose
// value is a chip or a link passes it as a node.
import type { ReactNode } from 'react'
import { EmptyState } from '@/components/EmptyState'

export interface ObservationFact {
  readonly key: string
  readonly label: string
  readonly value: ReactNode
}

export function ObservationFacts(props: {
  facts: readonly ObservationFact[]
  /** Shown when there is no fact at all. */
  empty?: string
  testid?: string
}) {
  if (props.facts.length === 0)
    return props.empty === undefined ? null : <EmptyState size="compact" title={props.empty} />
  return (
    <dl className="observation-cap__facts" data-testid={props.testid}>
      {props.facts.map((fact) => (
        <div key={fact.key}>
          <dt>{fact.label}</dt>
          <dd>{fact.value}</dd>
        </div>
      ))}
    </dl>
  )
}
