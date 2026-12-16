// RFC-712 (RFC-294 P1, review-2026-12-16 R43) — the application's work admission: the contract its consumers hold.
//
// A provider switch freezes the source database and then proves nothing writes it. Some work a request starts keeps
// writing after the HTTP response is handed back — an MCP tool executing on its own response stream, a webhook
// delivery's recording, the event notification an ingress fires and forgets, a task's workspace finalisation. Each
// application builds one admission (`platform/background/applicationWork.ts`, composed per application by
// `composeDaemonApplication`); that work runs through it, so the freeze can close it, wait for what it admitted within
// the switch's drain deadline, and refuse the rest. It is an instance, never module state: a provider switch's source
// and candidate applications each own one, and the freeze closes the source's.

/** What the work is, for counting and for the drain-timeout detail (each owner names its own). */
export type ApplicationWorkKind = string

/** `admitted: false` — the admission was closed, `work` never ran. */
export type ApplicationWorkOutcome<T> =
  | { readonly admitted: true; readonly value: T }
  | { readonly admitted: false }

export interface ApplicationWorkOptions {
  /**
   * Abort the work's signal when the admission closes. Only for work that may stop early without leaving a half
   * written state (a read-only long poll); everything else is drained, never aborted.
   */
  readonly abortOnClose?: boolean
}

/** The consumer half: admit one piece of work, or learn that the admission is closed. */
export interface ApplicationWork {
  /**
   * Run `work` while the admission is open and resolve with its value; a rejection of `work` propagates unchanged. A
   * detached caller (`void work.run(…)`) must attach its own `.catch`.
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

/** The lifecycle half, held by the application's runtime session and reached by the provider-switch freeze. */
export interface ApplicationWorkControl {
  /** Refuse new work and abort the `abortOnClose` work. Idempotent. */
  close(): void
  /** Wait until the admitted work has settled, or until `deadline` (epoch milliseconds). */
  drain(deadline: number): Promise<ApplicationWorkDrain>
  /** Admit work again. */
  reopen(): void
  isOpen(): boolean
  /** In-flight work by kind (kinds with none are absent). */
  inFlight(): Readonly<Record<string, number>>
}

/** The abort reason an `abortOnClose` work's signal carries when the admission closes. */
export const APPLICATION_WORK_CLOSED_REASON = 'application-work-closed'
