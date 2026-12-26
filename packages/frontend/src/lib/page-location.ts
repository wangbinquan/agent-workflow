// A page component stays mounted while a navigation away from it is pending, and
// from the first moment of that navigation the router's `state.location` is the
// destination. Whatever a page writes to its own URL without being asked (an
// effect that canonicalizes the search part, a debounce timer) must therefore
// ask first whether the URL is still its own; otherwise it reads the
// destination's search as its own, or navigates back to itself, and the user's
// click is undone.
//
// `state.resolvedLocation` does not answer that question: it is undefined until
// the first load has settled, and afterwards it names this page for as long as
// the navigation away is pending.

/**
 * The href of `location` while it belongs to the page mounted at `pagePath`,
 * otherwise null. Path and href come from the one location object, so they can
 * never describe two different navigations.
 *
 * `pagePath` is the path the page is mounted at. A detail page fills in the
 * params of its own match (`Route.useParams()`), which stay those of the page on
 * screen until the destination has loaded; `/tasks/A` going to `/tasks/B` has
 * therefore left its page. The comparison is the router's own: static segments
 * match in any letter case and a trailing slash does not matter (ids are ULIDs,
 * so ignoring case never makes two of them equal).
 */
export function ownPageHref(
  location: { pathname: string; href: string },
  pagePath: string,
): string | null {
  return comparablePath(location.pathname) === comparablePath(pagePath) ? location.href : null
}

function comparablePath(path: string): string {
  return path.replace(/\/+$/, '').toLowerCase()
}
