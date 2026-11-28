// RFC-630 §9.1 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the jumps inside
// the observation page, composed from the three transitions of `observationSearch.ts`.
//
// Every in-page link starts from the search on screen, so the time range, the comparison and
// (where it is still valid) the "only" filter travel with it; every result passes through the
// validator, so a link never carries what its target cannot show.
import type {
  ObservationAspect,
  ObservationOnly,
  ObservationPosition,
  ObservationUnitType,
  ObservationViewerScope,
} from '@agent-workflow/shared'
import {
  validateObservationSearch,
  withAspect,
  withOnly,
  withPosition,
  type ObservationSearch,
} from './observationSearch'

/** What `<Link {...link}>` and `navigate(link)` take; the same shape `observationLink` returns. */
export interface ObservationPageLink {
  readonly to: '/observability'
  readonly search: ObservationSearch
}

export const pageLink = (search: ObservationSearch): ObservationPageLink => ({
  to: '/observability',
  search,
})

/** Another place in the scope tree, optionally on another aspect. */
export function positionSearch(
  search: ObservationSearch,
  position: ObservationPosition,
  viewerScope: ObservationViewerScope,
  aspect?: ObservationAspect,
): ObservationSearch {
  const moved = withPosition(search, position, viewerScope)
  return aspect === undefined ? moved : withAspect(moved, aspect, viewerScope)
}

/** One task or case, with the capability it belongs to when that is known. */
export function unitPosition(
  unit: { readonly type: ObservationUnitType; readonly id: string },
  capabilityId: string | null,
): ObservationPosition {
  return { type: unit.type, capability: capabilityId, unit: unit.id }
}

/** The search with an "only" filter set (or cleared with null). */
export function onlySearch(
  search: ObservationSearch,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope,
): ObservationSearch {
  return withOnly(search, only, viewerScope)
}

/**
 * The search with fields no transition covers (the comparison, the time, the dimension, the kind
 * of human gate, the records' search, filter, sort, columns and page); `undefined` removes one.
 */
export function withFields(
  search: ObservationSearch,
  fields: { readonly [K in keyof ObservationSearch]?: ObservationSearch[K] | undefined },
  viewerScope: ObservationViewerScope,
): ObservationSearch {
  const next: Record<string, unknown> = { ...search }
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return validateObservationSearch(next, viewerScope)
}
