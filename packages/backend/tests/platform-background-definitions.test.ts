// RFC-376 T10: retain platform behavior coverage after removing canonical projections.
import { expect, test } from 'bun:test'
import { defineManagedWorker } from '../src/platform/background/definitions'

test('managed background definitions are frozen run/stop lifecycle contracts', () => {
  const lifecycle = {
    id: 'fixture',
    owner: 'fixture-owner',
    phase: 'after-ready' as const,
    dependencies: ['db'],
    stop: () => undefined,
    run: async () => undefined,
  }
  const worker = defineManagedWorker({ ...lifecycle, kind: 'long-running' })
  expect(Object.isFrozen(worker.dependencies)).toBe(true)
  expect(Object.isFrozen(worker)).toBe(true)
})
