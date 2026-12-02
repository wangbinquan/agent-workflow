// RFC-633 D6 / §12 — the main thread's side of one statistics read Worker. It starts the Worker
// (`statisticsReadWorker.ts`), sends it calls, matches the answers by id, and replaces the Worker
// when it ends.
//
// - Calls made while the Worker opens its connection wait for it. Calls made while there is no
//   Worker (it ended and the next one has not started), while paused or after close fail at once
//   with "统计暂不可用" (503, `unavailable.ts`): the same fail-fast the daemon's HTTP fence answers
//   business requests with while the database is frozen.
// - A Worker that ends or misbehaves fails the calls it had not answered the same way, and the next
//   one starts after a backoff: `restartBaseMs`, doubling up to `restartMaxMs`, and back to
//   `restartBaseMs` once a Worker has served for `stableMs`. Restarts never give up.
// - `pause()` stops taking calls and lets the Worker answer the ones it has before it closes its
//   connection, and resolves once it has ended (a database migration may then freeze or replace the
//   file); `resume()` starts a fresh Worker; `close()` does what `pause()` does, for good. A Worker
//   that does not end within `closeTimeoutMs` is terminated (and reported).
//
// Every answer is fenced to the Worker it came from: a late answer of a replaced Worker never
// reaches a caller of the next one.

import { DomainError } from '@/platform/errors/domainErrors'
import {
  STATISTICS_READ_PROTOCOL_VERSION,
  StatisticsReadEventSchema,
  type StatisticsReadErrorEvent,
  type StatisticsReadRequest,
  type StatisticsReadWorkerDatabase,
} from './protocol'
import { statisticsUnavailable, type StatisticsUnavailableReason } from './unavailable'

declare const AW_COMPILED_BUILD: boolean | undefined

/**
 * The Worker's entry. `new Worker(...)` is not followed by the bundler, so the entry is an extra
 * entry of the single binary, registered in four places that must name the same file
 * (docs/dev-gotchas.md "四处同改"): `scripts/build-binary.ts` `WORKER_ENTRIES`, the compiled path
 * here (relative to the entries' common root `src/`), the source URL here (relative to this file),
 * and `tests/architecture/rfc294Gates.ts` `BINARY_ENTRIES`.
 */
const STATISTICS_READ_WORKER_ENTRY =
  typeof AW_COMPILED_BUILD === 'boolean' && AW_COMPILED_BUILD
    ? './modules/run-observability/infrastructure/statistics/readWorker/statisticsReadWorker.ts'
    : new URL('./statisticsReadWorker.ts', import.meta.url).href

export interface StatisticsReadWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  onerror: ((event: ErrorEvent) => unknown) | null
  addEventListener?(type: 'close', listener: (event: { readonly code?: number }) => void): void
  postMessage(message: unknown): void
  terminate(): void
}

/** `down`: the Worker ended and the next one has not started yet. */
export type StatisticsReaderState = 'starting' | 'ready' | 'down' | 'paused' | 'closed'

export interface StatisticsReadSupervisorOptions {
  /** Which reader this is (`page`, `jobs`): named in reports. */
  readonly name: string
  readonly database: StatisticsReadWorkerDatabase
  /**
   * Told of every Worker that failed, ended unexpectedly or had to be terminated; the supervisor
   * replaces a failed Worker either way.
   */
  readonly report?: (error: unknown) => void
  /** Test seam: the Worker's constructor. */
  readonly workerFactory?: () => StatisticsReadWorkerLike
  /** How long a starting Worker may take to open its connection (default 30 s). */
  readonly handshakeTimeoutMs?: number
  /** How long a closing Worker may take to end before it is terminated (default 10 s). */
  readonly closeTimeoutMs?: number
  /** The first restart delay (default 250 ms), doubled after every failed start. */
  readonly restartBaseMs?: number
  /** The longest restart delay (default 30 s). */
  readonly restartMaxMs?: number
  /** A Worker that served this long restarts from `restartBaseMs` again (default 30 s). */
  readonly stableMs?: number
  /** Start paused without spawning a Worker until `resume()` (passive composition). */
  readonly startPaused?: boolean
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface StatisticsReadSupervisor {
  /** `port.method(...args)` of the Worker's ports. */
  call(port: string, method: string, args: readonly unknown[]): Promise<unknown>
  state(): StatisticsReaderState
  /** Takes no more calls; resolves once every Worker has answered what it was sent and ended. */
  pause(): Promise<void>
  resume(): void
  /** `pause()`, for good. */
  close(): Promise<void>
}

interface PendingCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
}

/** One Worker, from its start to its end. */
interface Generation {
  readonly worker: StatisticsReadWorkerLike
  state: 'starting' | 'ready' | 'retiring' | 'ended'
  /** The calls sent to it and not answered yet. */
  readonly calls: Map<number, PendingCall>
  readyAt: number | null
  handshakeTimer: unknown
  closeTimer: unknown
  readonly ended: Promise<void>
  readonly markEnded: () => void
}

type DomainStatus = NonNullable<ConstructorParameters<typeof DomainError>[2]>

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The error a call failed with in the Worker: a domain error keeps its code, status and details. */
function callError(event: StatisticsReadErrorEvent): Error {
  if (event.status !== null)
    return new DomainError(event.code, event.message, event.status as DomainStatus, event.details)
  const error = new Error(event.message) as Error & { code?: string }
  error.name = event.name
  error.code = event.code
  return error
}

export function startStatisticsReadSupervisor(
  options: StatisticsReadSupervisorOptions,
): StatisticsReadSupervisor {
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const factory =
    options.workerFactory ??
    (() => new Worker(STATISTICS_READ_WORKER_ENTRY) as unknown as StatisticsReadWorkerLike)
  const report = options.report ?? (() => {})
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 30_000
  const closeTimeoutMs = options.closeTimeoutMs ?? 10_000
  const restartBaseMs = options.restartBaseMs ?? 250
  const restartMaxMs = options.restartMaxMs ?? 30_000
  const stableMs = options.stableMs ?? 30_000
  const version = STATISTICS_READ_PROTOCOL_VERSION

  let current: Generation | null = null
  /** Workers asked to end (paused, closed or replaced) that have not ended yet. */
  const retiring = new Set<Generation>()
  let paused = options.startPaused ?? false
  let closed = false
  let attempt = 0
  let restartTimer: unknown = null
  let nextCallId = 1

  const startTimer = (fn: () => void, ms: number): unknown => {
    const handle = setTimer(fn, ms)
    ;(handle as { unref?: () => void } | null)?.unref?.()
    return handle
  }
  const stopTimer = (handle: unknown): void => {
    if (handle !== null && handle !== undefined) clearTimer(handle)
  }
  const downReason = (): StatisticsUnavailableReason =>
    closed ? 'closed' : paused ? 'paused' : 'restarting'

  function warn(reason: string): void {
    try {
      report(new Error(`statistics read Worker '${options.name}' ${reason}`))
    } catch {
      // A failing report never stops the replacement.
    }
  }

  function rejectCalls(gen: Generation): void {
    const pending = [...gen.calls.values()]
    gen.calls.clear()
    for (const call of pending) call.reject(statisticsUnavailable(downReason()))
  }

  function scheduleRestart(): void {
    if (closed || paused || current !== null || restartTimer !== null) return
    const delay = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(attempt, 20))
    attempt += 1
    restartTimer = startTimer(() => {
      restartTimer = null
      spawn()
    }, delay)
  }

  /** The current Worker is gone or cannot be trusted: its calls fail and the next one starts later. */
  function lose(gen: Generation, reason: string): void {
    if (current !== gen) return
    current = null
    if (gen.readyAt !== null && now() - gen.readyAt >= stableMs) attempt = 0
    rejectCalls(gen)
    warn(reason)
    scheduleRestart()
  }

  /** The Worker has ended: whatever it had not answered fails. */
  function finish(gen: Generation, reason: string): void {
    if (gen.state === 'ended') return
    lose(gen, reason)
    gen.state = 'ended'
    stopTimer(gen.handshakeTimer)
    stopTimer(gen.closeTimer)
    gen.handshakeTimer = null
    gen.closeTimer = null
    rejectCalls(gen)
    retiring.delete(gen)
    gen.markEnded()
  }

  function terminate(gen: Generation, reason: string): void {
    try {
      gen.worker.terminate()
    } catch {
      // It has ended already.
    }
    finish(gen, reason)
  }

  /** Asks a Worker to close its connection and end; it is terminated when it does not in time. */
  function retire(gen: Generation, force: boolean): void {
    if (gen.state === 'ended') return
    stopTimer(gen.handshakeTimer)
    gen.handshakeTimer = null
    if (force) {
      terminate(gen, 'was terminated')
      return
    }
    if (gen.state === 'retiring') return
    gen.state = 'retiring'
    retiring.add(gen)
    try {
      gen.worker.postMessage({ type: 'close', version } satisfies StatisticsReadRequest)
    } catch {
      terminate(gen, 'could not be asked to close')
      return
    }
    gen.closeTimer = startTimer(() => {
      gen.closeTimer = null
      // A Worker that hangs on close is worth knowing of, even when nobody waits for it.
      warn('did not end in time and was terminated')
      terminate(gen, 'did not end in time and was terminated')
    }, closeTimeoutMs)
  }

  /** A Worker misbehaved: it answers nothing more and is replaced. */
  function fail(gen: Generation, reason: string, force = false): void {
    if (gen.state === 'ended') return
    if (current === gen) lose(gen, reason)
    else rejectCalls(gen)
    retire(gen, force)
  }

  function receive(gen: Generation, raw: unknown): void {
    if (gen.state === 'ended') return
    const parsed = StatisticsReadEventSchema.safeParse(raw)
    if (!parsed.success) {
      fail(gen, 'sent a message that is not a statistics read event')
      return
    }
    const event = parsed.data
    switch (event.type) {
      case 'ready':
        if (gen.state !== 'starting') return
        gen.state = 'ready'
        gen.readyAt = now()
        stopTimer(gen.handshakeTimer)
        gen.handshakeTimer = null
        return
      case 'result': {
        const pending = gen.calls.get(event.id)
        if (pending === undefined) {
          if (gen.state !== 'retiring')
            fail(gen, `answered call ${event.id}, which it was not sent`)
          return
        }
        gen.calls.delete(event.id)
        pending.resolve(event.value)
        return
      }
      case 'error': {
        if (event.id === null) {
          fail(gen, `failed: ${event.code}: ${event.message}`)
          return
        }
        const pending = gen.calls.get(event.id)
        if (pending === undefined) {
          if (gen.state !== 'retiring')
            fail(gen, `answered call ${event.id}, which it was not sent`)
          return
        }
        gen.calls.delete(event.id)
        pending.reject(callError(event))
        return
      }
      case 'closed':
        finish(gen, 'closed its connection')
    }
  }

  function spawn(): void {
    if (closed || paused || current !== null) return
    let worker: StatisticsReadWorkerLike
    try {
      worker = factory()
    } catch (error) {
      warn(`could not be started: ${messageOf(error)}`)
      scheduleRestart()
      return
    }
    let markEnded: () => void = () => {}
    const ended = new Promise<void>((resolve) => {
      markEnded = resolve
    })
    const gen: Generation = {
      worker,
      state: 'starting',
      calls: new Map(),
      readyAt: null,
      handshakeTimer: null,
      closeTimer: null,
      ended,
      markEnded,
    }
    current = gen
    worker.onmessage = (event) => receive(gen, event.data)
    worker.onerror = (event) => {
      // A Worker's ErrorEvent is cancelable, and Bun can otherwise carry it into the daemon.
      event.preventDefault?.()
      if (gen.state === 'ended') return true
      const reason =
        event.message || (event.error instanceof Error ? event.error.message : '') || 'error'
      // Let the cancelable event finish before this Worker is replaced.
      startTimer(() => fail(gen, `raised an error: ${reason}`), 0)
      return true
    }
    worker.addEventListener?.('close', (event) => {
      const code = typeof event.code === 'number' ? ` (code ${event.code})` : ''
      finish(gen, `ended unexpectedly${code}`)
    })
    try {
      worker.postMessage({
        type: 'init',
        version,
        database: options.database,
      } satisfies StatisticsReadRequest)
    } catch (error) {
      fail(gen, `could not be initialized: ${messageOf(error)}`, true)
      return
    }
    gen.handshakeTimer = startTimer(() => {
      gen.handshakeTimer = null
      if (gen.state === 'starting') fail(gen, 'did not open its connection in time', true)
    }, handshakeTimeoutMs)
  }

  /** Every Worker asked to end has ended. */
  function allEnded(): Promise<void> {
    return Promise.all([...retiring].map((gen) => gen.ended)).then(() => undefined)
  }

  if (!paused) spawn()

  return Object.freeze({
    call(port: string, method: string, args: readonly unknown[]): Promise<unknown> {
      const gen = current
      if (closed || paused || gen === null)
        return Promise.reject(statisticsUnavailable(downReason()))
      const id = nextCallId++
      return new Promise<unknown>((resolve, reject) => {
        gen.calls.set(id, { resolve, reject })
        try {
          gen.worker.postMessage({
            type: 'call',
            version,
            id,
            port,
            method,
            args: [...args],
          } satisfies StatisticsReadRequest)
        } catch (error) {
          // The arguments cannot be cloned: this call fails, the Worker serves on.
          gen.calls.delete(id)
          reject(error)
        }
      })
    },
    state(): StatisticsReaderState {
      if (closed) return 'closed'
      if (paused) return 'paused'
      if (current === null) return 'down'
      return current.state === 'ready' ? 'ready' : 'starting'
    },
    pause(): Promise<void> {
      if (!closed && !paused) {
        paused = true
        stopTimer(restartTimer)
        restartTimer = null
        const gen = current
        current = null
        // Its calls stay: the Worker answers them before it closes.
        if (gen !== null) retire(gen, false)
      }
      return allEnded()
    },
    resume(): void {
      if (closed || !paused) return
      paused = false
      attempt = 0
      spawn()
    },
    close(): Promise<void> {
      if (!closed) {
        closed = true
        paused = false
        stopTimer(restartTimer)
        restartTimer = null
        const gen = current
        current = null
        if (gen !== null) retire(gen, false)
      }
      return allEnded()
    },
  })
}
