// RFC-630 §9.1 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the route of
// "运行观测与统计". The address is validated by `observationSearch.ts` (every field on its own; the
// parameters of the old page are not read) and the page is `ObservationPage`. A new aspect, scope or
// filter starts at the top of the page; a new page of a table does not (`scrollResets`).
import { createRoute, type SearchSchemaInput, type ValidatorFn } from '@tanstack/react-router'
import { ObservationPage } from '@/components/observability/ObservationPage'
import {
  scrollResets,
  validateObservationSearch,
  type ObservationSearch,
} from '@/components/observability/observationSearch'
import { Route as RootRoute } from './__root'

export { validateObservationSearch }

export const Route = createRoute({
  getParentRoute: () => RootRoute,
  path: '/observability',
  validateSearch: ((raw: Record<string, unknown>) => validateObservationSearch(raw)) as ValidatorFn<
    Partial<ObservationSearch> & SearchSchemaInput,
    ObservationSearch
  >,
  component: Page,
})

function Page() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ObservationPage
      search={search}
      onSearch={(next, options) =>
        void navigate({
          search: next,
          replace: options?.replace === true,
          resetScroll: scrollResets(search, next),
        })
      }
    />
  )
}
