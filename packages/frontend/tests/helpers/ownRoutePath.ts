import type { AnyRoute } from '@tanstack/react-router'

/**
 * Gives a page's own route object (`Route` in src/routes) the path the app's route tree gives it.
 *
 * A page that calls `Route.useNavigate()` navigates relative to that object, not to the route the
 * test mounted its component on. Outside the app's tree the object has no path, and a page that
 * writes its own address while the user is leaving would then write to whatever page is current:
 * `/settings?tab=all` instead of the `/memory?tab=all` the app produces.
 */
export function giveOwnRoutePath(route: AnyRoute): void {
  const parent: AnyRoute = route.options.getParentRoute()
  parent.init({ originalIndex: 0 })
  route.init({ originalIndex: 0 })
}
