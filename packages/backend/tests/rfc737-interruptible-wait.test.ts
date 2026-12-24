// RFC-737: the one wait that ends when its time is up or when it is told to stop. Eight loops had written it by hand;
// one of them did not look at a signal that had aborted before the wait began, and went on waiting.
import { describe, expect, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import { waitOrAborted } from '@/platform/background/interruptibleWait'

describe('waitOrAborted', () => {
  test('it ends when the time is up', async () => {
    const { signal } = new AbortController()
    const startedAt = performance.now()
    await waitOrAborted(20, signal)
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(15)
    expect(signal.aborted).toBe(false)
    expect(getEventListeners(signal, 'abort')).toEqual([])
  })

  test('it ends at once when the signal aborts, whatever the reason', async () => {
    const controller = new AbortController()
    const waiting = waitOrAborted(60_000, controller.signal)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    controller.abort('daemon-shutdown')
    await waiting
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })

  test('a signal that aborted before is not waited for', async () => {
    await waitOrAborted(60_000, AbortSignal.abort())
  })
})
