import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { render, type RenderOptions, type RenderResult } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { vi, type Mock } from 'vitest'

export interface TestMemoryRouterOptions {
  initialPath?: string
  routePaths?: readonly string[]
  navigateSpy?: Mock
  allowNavigation?: boolean
}

export function createTestMemoryRouter(options: TestMemoryRouterOptions = {}) {
  const rootRoute = createRootRoute()
  const childRoutes = (options.routePaths ?? []).map((routePath) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path: routePath,
    }),
  )
  const catchAllRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '$',
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([...childRoutes, catchAllRoute]),
    history: createMemoryHistory({
      initialEntries: [options.initialPath ?? '/'],
    }),
  })
  const navigateSpy = options.navigateSpy ?? vi.fn()
  const originalNavigate = router.navigate.bind(router)
  vi.spyOn(router, 'navigate').mockImplementation((navOptions) => {
    const normalized =
      navOptions !== null && typeof navOptions === 'object'
        ? { ...(navOptions as Record<string, unknown>) }
        : navOptions
    if (
      normalized !== null &&
      typeof normalized === 'object' &&
      'from' in normalized &&
      normalized.from === undefined
    ) {
      delete normalized.from
    }
    navigateSpy(normalized)
    if (options.allowNavigation) {
      return originalNavigate(navOptions)
    }
    return Promise.resolve()
  })
  return { router, navigateSpy }
}

export interface RenderWithMemoryRouterOptions extends RenderOptions, TestMemoryRouterOptions {
  queryClient?: QueryClient
}

export function renderWithMemoryRouter(
  ui: ReactElement,
  options: RenderWithMemoryRouterOptions = {},
): RenderResult & {
  router: ReturnType<typeof createTestMemoryRouter>['router']
  navigateSpy: Mock
} {
  const {
    initialPath,
    routePaths,
    navigateSpy: providedNavigateSpy,
    allowNavigation,
    queryClient,
    wrapper: InnerWrapper,
    ...renderOptions
  } = options
  const { router, navigateSpy } = createTestMemoryRouter({
    initialPath,
    routePaths,
    navigateSpy: providedNavigateSpy,
    allowNavigation,
  })
  function Wrapper({ children }: { children: ReactNode }) {
    const inner = InnerWrapper ? <InnerWrapper>{children}</InnerWrapper> : children
    const routed = <RouterContextProvider router={router as never}>{inner}</RouterContextProvider>
    return queryClient ? (
      <QueryClientProvider client={queryClient}>{routed}</QueryClientProvider>
    ) : (
      routed
    )
  }
  const result = render(ui, { ...renderOptions, wrapper: Wrapper })
  return { ...result, router, navigateSpy }
}

export function createMemoryRouterRender(defaults: TestMemoryRouterOptions = {}) {
  return function renderInMemoryRouter(
    ui: ReactElement,
    options: RenderWithMemoryRouterOptions = {},
  ) {
    return renderWithMemoryRouter(ui, { ...defaults, ...options })
  }
}
