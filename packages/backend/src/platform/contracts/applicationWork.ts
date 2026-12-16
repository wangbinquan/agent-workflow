// RFC-712 (RFC-294 P1, review-2026-12-16 R43) — the application's work admission: the contract its consumers hold.
//
// A provider switch freezes the source database and then proves nothing writes it. Some work a request starts keeps
// writing after the HTTP response is handed back — an MCP tool executing on its own response stream, a webhook
// delivery's recording, the event notification an ingress fires and forgets, a task's workspace finalisation. Each
// application builds one admission (`platform/background/applicationWork.ts`, composed per application by
// `composeDaemonApplication`); that work runs through it, so the freeze can close it, wait for what it admitted within
// the switch's drain deadline, and refuse the rest. It is an instance, never module state: a provider switch's source
// and candidate applications each own one, and the freeze closes the source's.
//
// RFC-713 (the second batch) adds `launch`: the admission answers synchronously, so a request that launches detached
// work (an intent turn it reserved, a design-assist action it recorded as running) learns of a refusal before it
// answers and settles its own reservation inside the same request.

/** What the work is, for counting and for the drain-timeout detail (each owner names its own). */
export type ApplicationWorkKind = string

/** `admitted: false` — the admission was closed, `work` never ran. */
export type ApplicationWorkOutcome<T> =
  | { readonly admitted: true; readonly value: T }
  | { readonly admitted: false }

/**
 * RFC-713: the synchronous answer of `launch`. `admitted: true` — the work has started and counts until `settled`
 * settles (with the work's value or its rejection); `admitted: false` — the admission was closed (for `reason`), `work`
 * never ran.
 */
export type ApplicationWorkLaunch<T> =
  | { readonly admitted: true; readonly settled: Promise<T> }
  | { readonly admitted: false; readonly reason: ApplicationWorkCloseReason }

export interface ApplicationWorkOptions {
  /**
   * Abort the work's signal when the admission closes; the drain still waits for the work to settle (abort, then
   * settle). For work that can stop early and record a settled outcome on its own — a read-only long poll, a model
   * run, a clone. Everything else is drained, never aborted.
   */
  readonly abortOnClose?: boolean
}

/** The consumer half: admit one piece of work, or learn that the admission is closed. */
export interface ApplicationWork {
  /**
   * RFC-713: admit `work` and start it before returning, or refuse it — synchronously. While admitted, the work
   * counts until `settled` settles. A detached caller must attach its own handler to `settled`.
   */
  launch<T>(
    kind: ApplicationWorkKind,
    work: (signal: AbortSignal) => Promise<T>,
    options?: ApplicationWorkOptions,
  ): ApplicationWorkLaunch<T>
  /**
   * Run `work` while the admission is open and resolve with its value; a rejection of `work` propagates unchanged. A
   * detached caller (`void work.run(…)`) must attach its own `.catch`. Built on `launch`.
   */
  run<T>(
    kind: ApplicationWorkKind,
    work: (signal: AbortSignal) => Promise<T>,
    options?: ApplicationWorkOptions,
  ): Promise<ApplicationWorkOutcome<T>>
}

export type ApplicationWorkDrain =
  | { readonly drained: true }
  | { readonly drained: false; readonly inFlight: Readonly<Record<string, number>> }

/**
 * RFC-713: why the admission closed — a provider switch's freeze or pause (the default), or the daemon's shutdown. The
 * `abortOnClose` work's signal carries the matching reason, so an owner can tell a switch from a shutdown.
 */
export type ApplicationWorkCloseReason = 'provider-switch' | 'daemon-shutdown'

/** The lifecycle half, held by the application's runtime session and reached by the provider-switch freeze. */
export interface ApplicationWorkControl {
  /** Refuse new work and abort the `abortOnClose` work. Idempotent (a second close keeps the first reason). */
  close(reason?: ApplicationWorkCloseReason): void
  /** Wait until the admitted work has settled, or until `deadline` (epoch milliseconds). */
  drain(deadline: number): Promise<ApplicationWorkDrain>
  /** Admit work again. */
  reopen(): void
  isOpen(): boolean
  /** In-flight work by kind (kinds with none are absent). */
  inFlight(): Readonly<Record<string, number>>
}

/** The abort reason an `abortOnClose` work's signal carries when a provider switch closes the admission. */
export const APPLICATION_WORK_CLOSED_REASON = 'application-work-closed'
/** RFC-713: the abort reason an `abortOnClose` work's signal carries when the daemon's shutdown closes the admission. */
export const APPLICATION_WORK_SHUTDOWN_REASON = 'application-work-shutdown'

/**
 * RFC-713: whether `signal` was aborted by the admission closing, and why — `null` when it was not (or not aborted).
 */
export function applicationWorkAbortCause(
  signal: AbortSignal | undefined,
): ApplicationWorkCloseReason | null {
  if (signal === undefined || !signal.aborted) return null
  if (signal.reason === APPLICATION_WORK_CLOSED_REASON) return 'provider-switch'
  if (signal.reason === APPLICATION_WORK_SHUTDOWN_REASON) return 'daemon-shutdown'
  return null
}
