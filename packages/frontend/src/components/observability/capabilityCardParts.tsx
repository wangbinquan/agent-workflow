// RFC-630 — the two pieces of text every type-specific card of the observation page uses: a
// muted explanation line and a heading inside a card. Layout only; the cards themselves are the
// shared `Card`, `MetricTile`, `SegmentedBar`, `ColumnChart` and `.data-table` primitives.
import type { ReactNode } from 'react'

export function CardNote({ children }: { children: ReactNode }) {
  return <p className="muted observation-cap__note">{children}</p>
}

export function CardSubtitle({ children }: { children: ReactNode }) {
  return <h4 className="observation-cap__subtitle">{children}</h4>
}
