// RFC-713 design §0 第 2 条 (RFC-294 P1, review-2026-12-16 R43) — the application work admission's `launch`.
//
// A detached launcher (an Intent turn a request reserved, a design-assist action it recorded as running) must learn
// whether the admission took the work before the request answers, so it can settle its own reservation inside that
// same request: `launch` answers synchronously and has started the work by the time it returns. `run` is built on it.
// `abortOnClose` means abort-then-settle: the drain still waits for the aborted work. The close reason tells a provider
// switch from the daemon's shutdown (the abortable work settles differently on each).
import { describe, expect, test } from 'bun:test'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  APPLICATION_WORK_CLOSED_REASON,
  APPLICATION_WORK_SHUTDOWN_REASON,
  applicationWorkAbortCause,
} from '@/platform/contracts/applicationWork'
import { workInFlight } from './helpers/applicationWorkFixture'

describe('RFC-713 application work launch', () => {
  test('launch admits synchronously: the work started before launch returned and counts until it settles', async () => {
    const { work, control } = createApplicationWork()
    const order: string[] = []
    const release = Promise.withResolvers<string>()
    const launched = work.launch('intent-turn', async () => {
      order.push('work-started')
      return await release.promise
    })
    order.push('launch-returned')
    expect(order).toEqual(['work-started', 'launch-returned'])
    expect(launched.admitted).toBe(true)
    expect(await workInFlight(control)).toEqual({ 'intent-turn': 1 })
    release.resolve('done')
    if (!launched.admitted) throw new Error('unreachable')
    expect(await launched.settled).toBe('done')
    expect(await workInFlight(control)).toEqual({})
  })

  test('the count is down by the time the caller sees the outcome', async () => {
    const { work, control } = createApplicationWork()
    const launched = work.launch('kind', async () => 1)
    if (!launched.admitted) throw new Error('unreachable')
    await launched.settled
    // Only a drain that finds nothing to wait for answers within one microtask.
    let answer: unknown
    void control.drain(Date.now()).then((drained) => {
      answer = drained
    })
    await Promise.resolve()
    expect(answer).toEqual({ drained: true })
  })

  test('a closed admission refuses synchronously, never runs the work, and names why', async () => {
    const { work, control } = createApplicationWork()
    control.close()
    let ran = false
    const refused = work.launch('intent-turn', async () => {
      ran = true
    })
    expect(refused).toEqual({ admitted: false, reason: 'provider-switch' })
    expect(ran).toBe(false)
    expect(await workInFlight(control)).toEqual({})
    control.reopen()
    control.close('daemon-shutdown')
    expect(work.launch('intent-turn', async () => {})).toEqual({
      admitted: false,
      reason: 'daemon-shutdown',
    })
  })

  test('a rejection reaches `settled` unchanged and still leaves the count; a synchronous throw too', async () => {
    const { work, control } = createApplicationWork()
    const failure = new Error('boom')
    const rejected = work.launch('kind', async () => {
      throw failure
    })
    if (!rejected.admitted) throw new Error('unreachable')
    await expect(rejected.settled).rejects.toBe(failure)
    expect(await workInFlight(control)).toEqual({})
    const thrown = work.launch('kind', (() => {
      throw failure
    }) as unknown as () => Promise<void>)
    if (!thrown.admitted) throw new Error('unreachable')
    await expect(thrown.settled).rejects.toBe(failure)
    expect(await workInFlight(control)).toEqual({})
  })

  test('run is launch plus the value: admitted with the value, refused without running', async () => {
    const { work, control } = createApplicationWork()
    expect(await work.run('kind', async () => 7)).toEqual({ admitted: true, value: 7 })
    await expect(
      work.run('kind', async () => {
        throw new Error('run-failed')
      }),
    ).rejects.toThrow('run-failed')
    control.close()
    let ran = false
    expect(
      await work.run('kind', async () => {
        ran = true
      }),
    ).toEqual({ admitted: false })
    expect(ran).toBe(false)
  })

  test('abortOnClose: close aborts with the switch reason and the drain waits for the aborted work to settle', async () => {
    const { work, control } = createApplicationWork()
    const settledAfterAbort = Promise.withResolvers<void>()
    let seen: unknown = null
    const launched = work.launch(
      'intent-turn',
      async (signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
        seen = signal.reason
        // The abort path still writes its settlement before the work ends.
        await settledAfterAbort.promise
      },
      { abortOnClose: true },
    )
    expect(launched.admitted).toBe(true)
    const plain = work.launch('workspace-finalization', async (signal) => {
      await Bun.sleep(30)
      return signal.aborted
    })
    control.close()
    expect(seen).toBeNull()
    await Bun.sleep(5)
    expect(seen).toBe(APPLICATION_WORK_CLOSED_REASON)
    const drained = control.drain(Date.now() + 2_000)
    let drainedYet = false
    void drained.then(() => {
      drainedYet = true
    })
    await Bun.sleep(60)
    expect(drainedYet).toBe(false)
    expect(await workInFlight(control)).toEqual({ 'intent-turn': 1 })
    settledAfterAbort.resolve()
    expect(await drained).toEqual({ drained: true })
    if (!plain.admitted) throw new Error('unreachable')
    expect(await plain.settled).toBe(false)
  })

  test('a shutdown close carries its own reason; abort cause tells the two apart', () => {
    const { work, control } = createApplicationWork()
    const signals: AbortSignal[] = []
    work.launch('a', async (signal) => void signals.push(signal), { abortOnClose: true })
    const held = work.launch(
      'b',
      async (signal) => {
        signals.push(signal)
        await new Promise(() => {})
      },
      { abortOnClose: true },
    )
    expect(held.admitted).toBe(true)
    control.close('daemon-shutdown')
    // The held work is aborted with the shutdown reason (not the switch's).
    expect(signals[1]!.reason).toBe(APPLICATION_WORK_SHUTDOWN_REASON)
    expect(applicationWorkAbortCause(signals[1])).toBe('daemon-shutdown')
    // A second close keeps the first reason and aborts nothing again.
    control.close()
    expect(work.launch('c', async () => {})).toEqual({ admitted: false, reason: 'daemon-shutdown' })
    const switched = new AbortController()
    switched.abort(APPLICATION_WORK_CLOSED_REASON)
    expect(applicationWorkAbortCause(switched.signal)).toBe('provider-switch')
    const user = new AbortController()
    user.abort()
    expect(applicationWorkAbortCause(user.signal)).toBeNull()
    expect(applicationWorkAbortCause(new AbortController().signal)).toBeNull()
    expect(applicationWorkAbortCause(undefined)).toBeNull()
  })

  test('drain times out with the in-flight kinds when aborted work does not settle in time', async () => {
    const { work, control } = createApplicationWork()
    work.launch('intent-turn', async () => await new Promise(() => {}), { abortOnClose: true })
    control.close()
    expect(await control.drain(Date.now() + 30)).toEqual({
      drained: false,
      inFlight: { 'intent-turn': 1 },
    })
  })
})
