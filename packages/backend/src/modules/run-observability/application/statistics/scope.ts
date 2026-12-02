// RFC-633 §8 — the units a request reads, as the statistics queries take them: the window, the
// types and capability of the position, a run-attribute filter, a revision split and the viewer.

import type { ObservationRequest } from '../process/observationScope'
import { scopeTargetOf } from '../process/observationScope'
import type { StatisticsScope } from './ports'

export type UnitType = 'workflow' | 'workgroup' | 'agent' | 'digital-employee'
export const UNIT_TYPES: readonly UnitType[] = [
  'workflow',
  'workgroup',
  'agent',
  'digital-employee',
]

/**
 * The units of a request in a window, before a run-attribute filter and a revision split (what
 * catalogues, origin counts and the newest unit are read from, design §2.2), and after them.
 */
export function statisticsScopesOf(
  request: ObservationRequest,
  window: { readonly from: number; readonly to: number },
): { readonly unfiltered: StatisticsScope; readonly filtered: StatisticsScope } {
  const target = scopeTargetOf(request.position)
  const types: readonly UnitType[] = !request.readable
    ? []
    : target.type === null
      ? UNIT_TYPES
      : [target.type]
  const unfiltered: StatisticsScope = {
    from: window.from,
    to: window.to,
    types,
    capability: request.position.capability,
    unitId: null,
    attribute: null,
    revision: null,
    viewer: request.viewer,
  }
  return { unfiltered, filtered: { ...unfiltered, attribute: request.attribute } }
}
