// Locks the short unref'd interval in tests/setup.ts.
//
// Defect class: on Bun 1.4.3 `await expect(work).rejects` waits in a nested event loop. When `work` yielded through
// `setImmediate` and something is alive in the process (a server, a thread), that loop sleeps until the next live timer, and
// without one until Bun's garbage collection timer: a second at a time, after about thirty seconds thirty seconds at a time.
// Cases then hit their time limit although the code under test took milliseconds.
//
// It made cases time out in CI: a statistics read Worker that never ended slowed every later file of its shared process (the
// Worker is fixed in e8ee446a6), and a file that runs its own Git server slept past its limit (both files were rewritten
// assertion by assertion in 60f5ebd9c). About three thousand assertions of the same form remain; the interval covers them all.
//
// Without the interval each wait below takes seconds (every turn sleeps on its own); with it, about sixty milliseconds.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

const SLEPT_MS = 1_000

async function rejectAfterYielding(): Promise<never> {
  for (let turn = 0; turn < 5; turn++) await nextTurn()
  throw new Error('refused')
}

/** The median of three waits: one stall of a busy machine must not decide the result. */
async function medianWaitMs(): Promise<number> {
  const waits: number[] = []
  for (let round = 0; round < 3; round++) {
    const startedAt = performance.now()
    await expect(rejectAfterYielding()).rejects.toThrow('refused')
    waits.push(performance.now() - startedAt)
  }
  return waits.sort((a, b) => a - b)[1]!
}

describe('an awaited `.rejects` does not oversleep while something else is alive in the process', () => {
  test('a listening server', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('') })
    try {
      // The event loop has to have been idle once with the server in it: before that only some of the waits oversleep.
      await Bun.sleep(30)
      expect(await medianWaitMs()).toBeLessThan(SLEPT_MS)
    } finally {
      await server.stop(true)
    }
  }, 60_000)

  test('an idle Worker thread', async () => {
    const url = URL.createObjectURL(new Blob(['self.onmessage = () => {}; postMessage("up")']))
    const worker = new Worker(url)
    try {
      await new Promise((resolve) => worker.addEventListener('message', resolve, { once: true }))
      expect(await medianWaitMs()).toBeLessThan(SLEPT_MS)
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }, 60_000)

  test('tests/setup.ts keeps the short interval and does not make waits longer when nothing else is alive', () => {
    const setup = readFileSync(join(import.meta.dir, 'setup.ts'), 'utf8')
    expect(setup.split('\n').filter((line) => line.startsWith('setInterval('))).toEqual([
      'setInterval(() => {}, 10).unref()',
    ])
  })
})
