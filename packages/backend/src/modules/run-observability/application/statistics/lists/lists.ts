// RFC-633 §8.5–§8.8 — the five list use cases of the observation page over the projection, bound
// together: what `ObservationQueries` serves for `scopes`, `units`, `calls`, `live` and `actual`.

import type { ObservationQueries } from '../../process/observationApi'
import type { ScopeLoader } from '../../process/scopeLoader'
import type { ProcessSources } from '../../process/sources'
import { createProjectedActual } from './actual'
import { createProjectedCalls } from './callTable'
import { EVER_PHASE } from './listCommon'
import { createDeliveryHandlers, createProjectedLive, type DeliveryHandlers } from './live'
import type { ListCoverage, ProjectedListQueries } from './ports'
import { createProjectedScopes } from './scopes'
import { createStageCatalogues, type StageCatalogues } from './stageCatalogues'
import { createProjectedUnits } from './unitList'

export interface ProjectedListsDeps {
  readonly sources: ProcessSources
  /** `createScopeLoader(sources)`: the capability echo (its name, whether it exists). */
  readonly loader: Pick<ScopeLoader, 'capabilityRef'>
  readonly queries: ProjectedListQueries
  readonly coverage: ListCoverage
  /** Actual spend asks for the tasks it cannot place yet to be projected first. */
  readonly markForProjection: (
    taskIds: readonly string[],
    when: 'backfilling' | 'live',
  ) => Promise<void>
  readonly clock: () => number
  /** Stage names; by default from the definitions saved with the units, rosters and manifests. */
  readonly catalogues?: StageCatalogues
  /** Who a workgroup delivery waits on; by default through the workgroup facts. */
  readonly handlers?: DeliveryHandlers
}

export function createProjectedLists(
  deps: ProjectedListsDeps,
): Pick<ObservationQueries, 'scopes' | 'units' | 'calls' | 'live' | 'actual'> {
  const catalogues =
    deps.catalogues ??
    createStageCatalogues({
      sources: deps.sources,
      definitions: deps.queries.definitions,
      ...(deps.queries.workgroupRosters === undefined
        ? {}
        : { workgroupRosters: deps.queries.workgroupRosters }),
      ...(deps.queries.employeeTypes === undefined
        ? {}
        : { employeeTypes: deps.queries.employeeTypes }),
    })
  const common = {
    sources: deps.sources,
    loader: deps.loader,
    catalogues,
    coverage: deps.coverage,
    clock: deps.clock,
  }
  return {
    scopes: createProjectedScopes({
      sources: deps.sources,
      queries: deps.queries.scopes,
      coverage: deps.coverage,
      clock: deps.clock,
    }),
    units: createProjectedUnits({ ...common, queries: deps.queries.units }),
    calls: createProjectedCalls({ ...common, queries: deps.queries.calls }),
    live: createProjectedLive({
      ...common,
      queries: deps.queries.live,
      handlers: deps.handlers ?? createDeliveryHandlers(deps.sources),
    }),
    actual: createProjectedActual({
      sources: deps.sources,
      queries: deps.queries.actual,
      coverage: deps.coverage,
      markForProjection: deps.markForProjection,
      seenEver: (scope) => deps.queries.units.seen(scope, EVER_PHASE),
      clock: deps.clock,
    }),
  }
}
