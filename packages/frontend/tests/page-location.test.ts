// Regression lock: a page that writes its own URL unasked (/tasks, /memory) must
// recognise that a navigation away is pending. `state.location` is then already
// the destination, and its search keys are not this page's to correct.

import { describe, expect, test } from 'vitest'

import { ownPageHref } from '../src/lib/page-location'

describe('ownPageHref', () => {
  test('returns the href, search and hash included, while the location is the page itself', () => {
    expect(ownPageHref({ pathname: '/tasks', href: '/tasks?bogus=x#row' }, '/tasks')).toBe(
      '/tasks?bogus=x#row',
    )
    expect(ownPageHref({ pathname: '/tasks', href: '/tasks' }, '/tasks')).toBe('/tasks')
  })

  test('returns null for every other page, whatever its search keys are', () => {
    for (const [pathname, href] of [
      ['/memory', '/memory?tab=all'],
      ['/', '/'],
      ['/tasks/t_1', '/tasks/t_1'],
      ['/tasks/new', '/tasks/new?kind=workflow'],
      ['/tasks-archive', '/tasks-archive'],
      ['/code/tasks', '/code/tasks'],
      ['/auth', '/auth?redirect=%2Ftasks'],
    ] as const) {
      expect(ownPageHref({ pathname, href }, '/tasks'), href).toBeNull()
    }
  })

  // A detail page passes its own params, so another entry of the same route is another page.
  test('tells one entry of a detail route from another', () => {
    const own = { pathname: '/tasks/t_1', href: '/tasks/t_1?tab=details' }
    expect(ownPageHref(own, '/tasks/t_1')).toBe('/tasks/t_1?tab=details')
    expect(ownPageHref(own, '/tasks/t_2')).toBeNull()
    expect(ownPageHref({ pathname: '/tasks/t_1/preview', href: '/' }, '/tasks/t_1')).toBeNull()
  })

  test('accepts the spellings the router also routes to the page', () => {
    expect(ownPageHref({ pathname: '/tasks/', href: '/tasks/?q=a' }, '/tasks')).toBe('/tasks/?q=a')
    expect(ownPageHref({ pathname: '/Tasks', href: '/Tasks?q=a' }, '/tasks')).toBe('/Tasks?q=a')
  })
})
