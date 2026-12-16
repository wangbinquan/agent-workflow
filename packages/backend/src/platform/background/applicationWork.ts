// RFC-712 — the application work admission's mechanism (the contract is `platform/contracts/applicationWork.ts`).
//
// One per application, built by its composition: a counter per kind, an open flag and the abort controllers of the
// work that asked to be aborted on close. `drain` waits for the work admitted before `close` (nothing is admitted
// after it); the deadline is the provider switch's one drain deadline, shared with the business-request drain.
//
// RFC-713: `launch` is the primitive — it decides admission synchronously, starts the work before it returns and counts
// it until the work settles; `run` is `launch` plus waiting for the value.

import {
  APPLICATION_WORK_CLOSED_REASON,
  APPLICATION_WORK_SHUTDOWN_REASON,
  type ApplicationWork,
  type ApplicationWorkCloseReason,
  type ApplicationWorkControl,
  type ApplicationWorkDrain,
  type ApplicationWorkLaunch,
  type ApplicationWorkOutcome,
} from '@/platform/contracts/applicationWork'

const NOT_ADMITTED: ApplicationWorkOutcome<never> = Object.freeze({ admitted: false })
const NOT_LAUNCHED: Readonly<Record<ApplicationWorkCloseReason, ApplicationWorkLaunch<never>>> =
  Object.freeze({
    'provider-switch': Object.freeze({ admitted: false, reason: 'provider-switch' }),
    'daemon-shutdown': Object.freeze({ admitted: false, reason: 'daemon-shutdown' }),
  })

export interface ApplicationWorkAdmission {
  readonly work: ApplicationWork
  readonly control: ApplicationWorkControl
}

export function createApplicationWork(): ApplicationWorkAdmission {
  let open = true
  let closedFor: ApplicationWorkCloseReason = 'provider-switch'
  let total = 0
  const byKind = new Map<string, number>()
  const abortOnClose = new Set<AbortController>()
  let idleWaiters: Array<() => void> = []

  const snapshot = (): Readonly<Record<string, number>> =>
    Object.freeze(Object.fromEntries([...byKind.entries()].sort(([a], [b]) => a.localeCompare(b))))

  const settled = (kind: string): void => {
    const left = (byKind.get(kind) ?? 1) - 1
    if (left <= 0) byKind.delete(kind)
    else byKind.set(kind, left)
    total -= 1
    if (total !== 0) return
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  const launch = <T>(
    kind: string,
    run: (signal: AbortSignal) => Promise<T>,
    options?: { readonly abortOnClose?: boolean },
  ): ApplicationWorkLaunch<T> => {
    if (!open) return NOT_LAUNCHED[closedFor]
    total += 1
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
    const controller = new AbortController()
    if (options?.abortOnClose === true) abortOnClose.add(controller)
    let result: Promise<T>
    try {
      result = Promise.resolve(run(controller.signal))
    } catch (error) {
      result = Promise.reject(error)
    }
    // Registered before the caller can observe `settled`: the count is down by the time anyone sees the outcome.
    const release = (): void => {
      abortOnClose.delete(controller)
      settled(kind)
    }
    void result.then(release, release)
    return { admitted: true, settled: result }
  }

  const work: ApplicationWork = Object.freeze({
    launch,
    async run<T>(
      kind: string,
      run: (signal: AbortSignal) => Promise<T>,
      options?: { readonly abortOnClose?: boolean },
    ): Promise<ApplicationWorkOutcome<T>> {
      const launched = launch(kind, run, options)
      if (!launched.admitted) return NOT_ADMITTED
      return { admitted: true, value: await launched.settled }
    },
  })

  const control: ApplicationWorkControl = Object.freeze({
    close(reason: ApplicationWorkCloseReason = 'provider-switch') {
      if (!open) return
      open = false
      closedFor = reason
      const abortReason =
        reason === 'daemon-shutdown'
          ? APPLICATION_WORK_SHUTDOWN_REASON
          : APPLICATION_WORK_CLOSED_REASON
      for (const controller of [...abortOnClose]) controller.abort(abortReason)
    },
    async drain(deadline: number): Promise<ApplicationWorkDrain> {
      if (total === 0) return { drained: true }
      let onIdle: () => void = () => {}
      const idle = new Promise<void>((resolve) => {
        onIdle = resolve
        idleWaiters.push(resolve)
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          idle,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        idleWaiters = idleWaiters.filter((waiter) => waiter !== onIdle)
      }
      return total === 0 ? { drained: true } : { drained: false, inFlight: snapshot() }
    },
    reopen() {
      open = true
    },
    isOpen: () => open,
    inFlight: snapshot,
  })

  return Object.freeze({ work, control })
}
