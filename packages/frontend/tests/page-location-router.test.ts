// ownPageHref answers "is this address still my page's" without asking the router. This file asks
// the router: for every spelling of an address the two must agree on whether /tasks is the page,
// and the answer must change at the first moment of a navigation away, not when it is over.

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from '@tanstack/react-router'
import { describe, expect, test } from 'vitest'

import { ownPageHref } from '../src/lib/page-location'

function openAt(initial: string, gate: Promise<void> = Promise.resolve()) {
  const root = createRootRoute()
  const at = (path: string, beforeLoad?: () => unknown) =>
    createRoute({
      getParentRoute: () => root,
      path,
      ...(beforeLoad === undefined ? {} : { beforeLoad: async () => void (await beforeLoad()) }),
    })
  const router = createRouter({
    routeTree: root.addChildren([
      at('/'),
      at('/tasks'),
      at('/tasks/new'),
      at('/tasks/$id'),
      at('/memory', () => gate),
      at('/old-tasks', async () => {
        await gate
        throw redirect({ to: '/tasks', search: { q: 'moved' } as never })
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  router.history.subscribe(() => void router.load())
  const own = (page = '/tasks') => ownPageHref(router.state.location, page)
  return { router, own }
}

describe('ownPageHref against the router', () => {
  test.each([
    ['/tasks', true],
    ['/tasks/', true],
    ['/Tasks', true],
    ['/TASKS/?q=a', true],
    ['/tasks?bogus=x', true],
    ['/tasks#row', true],
    ['/tasks?q=a#row', true],
    ['/', false],
    ['/memory?tab=all', false],
    ['/tasks/new', false],
    ['/tasks/t_1?tab=details', false],
    ['/tasks-archive', false],
    ['/?next=/tasks', false],
  ])('%s: the router and the helper agree', async (href, isTasks) => {
    const { router, own } = openAt(href)
    await router.load()
    expect(router.state.matches.at(-1)?.routeId === '/tasks').toBe(isTasks)
    expect(own() !== null).toBe(isTasks)
    if (isTasks) expect(own()).toBe(router.state.location.href)
  })

  test("the params of the page's own match name the page, whatever the letter case of the address", async () => {
    for (const href of ['/tasks/01JABC', '/tasks/01JABC/', '/TASKS/01jabc?tab=x#y']) {
      const { router, own } = openAt(href)
      await router.load()
      const { id } = router.state.matches.at(-1)!.params as { id: string }
      expect(own(`/tasks/${id}`), href).toBe(router.state.location.href)
      expect(own('/tasks/01JABD'), href).toBeNull()
    }
  })

  test('another search or hash of the same page is staying, also while it is pending', async () => {
    const { router, own } = openAt('/tasks?q=a')
    await router.load()
    router.history.push('/tasks?q=b')
    expect(router.state.status).toBe('pending')
    expect(own()).toBe('/tasks?q=b')
    router.history.push('/tasks?q=b#row')
    expect(own()).toBe('/tasks?q=b#row')
  })

  test('null from the first moment of a navigation away, and the page again when it is turned back', async () => {
    const { router, own } = openAt('/tasks?q=a', new Promise(() => {}))
    await router.load()
    router.history.push('/memory?tab=all')
    expect(router.state.matches.at(-1)?.routeId).toBe('/tasks')
    expect(router.state.status).toBe('pending')
    expect(own()).toBeNull()
    router.history.back()
    expect(own()).toBe('/tasks?q=a')
  })

  test('a destination that redirects back here is away until the redirect has been followed', async () => {
    let open = () => {}
    const { router, own } = openAt('/tasks', new Promise<void>((resolve) => (open = resolve)))
    await router.load()
    router.history.push('/old-tasks')
    expect(own()).toBeNull()
    open()
    await expect.poll(() => own()).toBe('/tasks?q=moved')
  })
})
