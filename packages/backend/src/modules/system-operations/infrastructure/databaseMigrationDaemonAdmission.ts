import { supportsProviderMove } from '@/platform/persistence/migrationSupport'
// RFC-349 — daemon-local request/writer admission used by the one-click
// migration composition root. It does not know either database client. The
// bootstrap supplies provider-composition and background-writer callbacks,
// while this state machine owns the no-new-work + bounded-drain invariant.

import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { ApplicationWorkDrain } from '@/platform/contracts/applicationWork'
import type { DatabaseMigrationAdmissionPort } from '../application/databaseMigrationRunner'
import { isDatabaseMaintenanceControlRequest } from '../domain/maintenanceControlRequest'

export type DatabaseAdmissionProvider = DatabaseProvider
export type DatabaseAdmissionPhase =
  | 'open'
  | 'draining'
  | 'frozen'
  | 'switching'
  | 'recovering'
  | 'stopped'

export interface DatabaseMigrationDaemonAdmissionLiveState {
  readonly phase: DatabaseAdmissionPhase
  readonly provider: DatabaseAdmissionProvider
  readonly generationId: string
  readonly operationId: string | null
  readonly activeBusinessRequests: number
}

export interface DatabaseAdmissionLifecycleInput {
  readonly operationId: string
  readonly provider: DatabaseAdmissionProvider
  readonly generationId: string
}

export interface DatabaseMigrationDaemonAdmissionOptions {
  readonly initialProvider: DatabaseAdmissionProvider
  readonly initialGenerationId: string
  /**
   * RFC-712: refuse new work on the serving application's work admission and abort its abortable kinds (read-only
   * long polls). Called right after new business requests are refused, before anything drains.
   */
  readonly closeApplicationWork: (input: DatabaseAdmissionLifecycleInput) => void | Promise<void>
  /** RFC-712: wait for the work that admission admitted, until the freeze's one drain deadline. */
  readonly drainApplicationWork: (
    input: DatabaseAdmissionLifecycleInput & { readonly deadline: number },
  ) => Promise<ApplicationWorkDrain>
  /** RFC-712: admit application work again — a freeze that failed before any background writer was paused. */
  readonly reopenApplicationWork: (input: DatabaseAdmissionLifecycleInput) => void | Promise<void>
  /** Fence and drain scheduler/worker/outbox/apply/WS writers. */
  readonly pauseBackgroundWriters: (input: {
    readonly operationId: string
    readonly provider: DatabaseAdmissionProvider
    readonly generationId: string
  }) => Promise<void>
  /** Rebuild provider-owned adapters before admission is opened. */
  readonly switchProviderComposition: (input: {
    readonly operationId: string
    readonly provider: DatabaseAdmissionProvider
    readonly generationId: string
  }) => Promise<void>
  /** Restart only after the selected provider composition is ready. */
  readonly resumeBackgroundWriters: (input: {
    readonly operationId: string
    readonly provider: DatabaseAdmissionProvider
    readonly generationId: string
  }) => Promise<void>
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  /** Epoch milliseconds; the freeze's drain deadline is `now() + timeoutMs`. */
  readonly now?: () => number
}

/** RFC-712: what was still in flight when the freeze's drain deadline passed. */
export interface DatabaseAdmissionDrainTimeoutDetails {
  readonly activeBusinessRequests: number
  readonly applicationWork: Readonly<Record<string, number>>
}

export interface DatabaseMigrationDaemonAdmission {
  readonly migration: DatabaseMigrationAdmissionPort
  runBusinessRequest(request: Request, next: () => Promise<Response>): Promise<Response>
  live(): DatabaseMigrationDaemonAdmissionLiveState
  stop(): void
}

export class DatabaseMigrationDaemonAdmissionError extends Error {
  constructor(
    public readonly code:
      | 'database-admission-operation-conflict'
      | 'database-admission-state'
      | 'database-admission-drain-timeout'
      | 'database-admission-stopped',
    message: string,
    /** RFC-712: present on `database-admission-drain-timeout`. */
    public readonly details?: DatabaseAdmissionDrainTimeoutDetails,
  ) {
    super(message)
    this.name = 'DatabaseMigrationDaemonAdmissionError'
  }
}

function describeInFlight(details: DatabaseAdmissionDrainTimeoutDetails): string {
  const work = Object.entries(details.applicationWork)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(', ')
  return `${details.activeBusinessRequests} business request(s), application work {${work}}`
}

function maintenanceResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      code: 'database-maintenance',
      message: 'database migration maintenance is in progress',
    }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  )
}

export function createDatabaseMigrationDaemonAdmission(
  options: DatabaseMigrationDaemonAdmissionOptions,
): DatabaseMigrationDaemonAdmission {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const now = options.now ?? Date.now

  let phase: DatabaseAdmissionPhase = 'open'
  let stopped = false
  let provider = options.initialProvider
  let generationId = options.initialGenerationId
  let operationId: string | null = null
  let activeBusinessRequests = 0
  let freezePromise: Promise<void> | null = null
  let drainResolve: (() => void) | null = null
  let drainAbort: ((error: Error) => void) | null = null

  const live = (): DatabaseMigrationDaemonAdmissionLiveState =>
    Object.freeze({ phase, provider, generationId, operationId, activeBusinessRequests })

  const assertLive = (): void => {
    if (stopped) {
      throw new DatabaseMigrationDaemonAdmissionError(
        'database-admission-stopped',
        'database migration admission is stopped',
      )
    }
  }

  const assertOperation = (candidate: string): void => {
    if (operationId !== candidate) {
      throw new DatabaseMigrationDaemonAdmissionError(
        'database-admission-operation-conflict',
        `database admission belongs to ${operationId ?? 'no operation'}`,
      )
    }
  }

  /** Resolves `true` once no admitted business request is in flight, `false` at the deadline. */
  const waitForBusinessDrain = async (deadline: number): Promise<boolean> => {
    if (activeBusinessRequests === 0) return true
    return await new Promise<boolean>((resolve, reject) => {
      const timer = setTimer(
        () => {
          if (drainResolve === finish) drainResolve = null
          drainAbort = null
          resolve(activeBusinessRequests === 0)
        },
        Math.max(0, deadline - now()),
      )
      const finish = (): void => {
        clearTimer(timer)
        if (drainResolve === finish) drainResolve = null
        drainAbort = null
        resolve(true)
      }
      drainAbort = (error) => {
        clearTimer(timer)
        if (drainResolve === finish) drainResolve = null
        drainAbort = null
        reject(error)
      }
      drainResolve = finish
    })
  }

  const restoreOpenAfterFailedFreeze = async (candidateOperationId: string): Promise<void> => {
    phase = 'recovering'
    try {
      await options.resumeBackgroundWriters({
        operationId: candidateOperationId,
        provider,
        generationId,
      })
    } finally {
      phase = 'open'
      operationId = null
    }
  }

  /**
   * RFC-712: the drain failed before any background writer was paused. Nothing stopped, so nothing is resumed (a
   * session `resume` would restart handles that are still running); only the application work admission reopens.
   */
  const reopenAfterFailedDrain = async (candidateOperationId: string): Promise<void> => {
    phase = 'recovering'
    try {
      await options.reopenApplicationWork({
        operationId: candidateOperationId,
        provider,
        generationId,
      })
    } finally {
      phase = 'open'
      operationId = null
    }
  }

  const freezeAndDrain: DatabaseMigrationAdmissionPort['freezeAndDrain'] = async (input) => {
    assertLive()
    if (phase === 'frozen') {
      assertOperation(input.operationId)
      return
    }
    if (phase === 'draining') {
      assertOperation(input.operationId)
      if (freezePromise === null) {
        throw new DatabaseMigrationDaemonAdmissionError(
          'database-admission-state',
          'database admission is draining without an owner promise',
        )
      }
      return await freezePromise
    }
    if (phase !== 'open') {
      throw new DatabaseMigrationDaemonAdmissionError(
        'database-admission-state',
        `database admission cannot freeze from ${phase}`,
      )
    }

    // RFC-712 (design §2.2): refuse new business requests (phase `draining`), close the application's work admission,
    // wait for the admitted requests and work within ONE deadline, and only then pause the background handles. The
    // old order paused first, so a launch request still in flight hit the paused claim gate after committing its task.
    phase = 'draining'
    operationId = input.operationId
    const lifecycle: DatabaseAdmissionLifecycleInput = Object.freeze({
      operationId: input.operationId,
      provider,
      generationId,
    })
    const perform = (async (): Promise<void> => {
      let pausing = false
      try {
        await options.closeApplicationWork(lifecycle)
        const deadline = now() + input.timeoutMs
        const [businessDrained, work] = await Promise.all([
          waitForBusinessDrain(deadline),
          options.drainApplicationWork({ ...lifecycle, deadline }),
        ])
        if (!businessDrained || !work.drained) {
          const details: DatabaseAdmissionDrainTimeoutDetails = Object.freeze({
            activeBusinessRequests,
            applicationWork: work.drained ? Object.freeze({}) : work.inFlight,
          })
          throw new DatabaseMigrationDaemonAdmissionError(
            'database-admission-drain-timeout',
            `database drain exceeded ${input.timeoutMs}ms: ${describeInFlight(details)}`,
            details,
          )
        }
        assertOperation(input.operationId)
        // From here a failure may have paused some handles: recovery resumes the session.
        pausing = true
        await options.pauseBackgroundWriters(lifecycle)
        assertOperation(input.operationId)
        phase = 'frozen'
      } catch (error) {
        if (stopped) throw error
        if (pausing) await restoreOpenAfterFailedFreeze(input.operationId)
        else await reopenAfterFailedDrain(input.operationId)
        throw error
      }
    })()
    freezePromise = perform
    try {
      await perform
    } finally {
      if (freezePromise === perform) freezePromise = null
    }
  }

  const migration: DatabaseMigrationAdmissionPort = {
    freezeAndDrain,
    async reopenSqlite(input) {
      assertLive()
      // Already open on the migration source ⇒ nothing to reopen.
      if (phase === 'open' && supportsProviderMove(provider, 'postgresql')) return
      assertOperation(input.operationId)
      if (phase !== 'frozen' && phase !== 'switching' && phase !== 'recovering') {
        throw new DatabaseMigrationDaemonAdmissionError(
          'database-admission-state',
          `database admission cannot reopen SQLite from ${phase}`,
        )
      }
      phase = 'switching'
      // The migration support matrix owns the same-epoch source/target roles.
      if (
        !supportsProviderMove(provider, 'postgresql') ||
        generationId !== input.sourceGenerationId
      ) {
        await options.switchProviderComposition({
          operationId: input.operationId,
          provider: 'sqlite',
          generationId: input.sourceGenerationId,
        })
        provider = 'sqlite'
        generationId = input.sourceGenerationId
      }
      await options.resumeBackgroundWriters({
        operationId: input.operationId,
        provider,
        generationId,
      })
      phase = 'open'
      operationId = null
    },
    async activatePostgresql(input) {
      assertLive()
      assertOperation(input.operationId)
      if (phase !== 'frozen') {
        throw new DatabaseMigrationDaemonAdmissionError(
          'database-admission-state',
          `database admission cannot activate PostgreSQL from ${phase}`,
        )
      }
      phase = 'switching'
      // Composition replacement can complete before its callback reports an
      // error. Record the intended provider first so recovery always performs
      // an explicit SQLite rebuild instead of trusting stale local state.
      provider = 'postgresql'
      generationId = input.generationId
      await options.switchProviderComposition({
        operationId: input.operationId,
        provider: 'postgresql',
        generationId: input.generationId,
      })
    },
    async openPostgresqlAdmission(input) {
      assertLive()
      assertOperation(input.operationId)
      if (!supportsProviderMove('sqlite', provider) || generationId !== input.generationId) {
        throw new DatabaseMigrationDaemonAdmissionError(
          'database-admission-state',
          'database admission PostgreSQL generation does not match the activated composition',
        )
      }
      if (phase !== 'switching' && phase !== 'frozen') {
        throw new DatabaseMigrationDaemonAdmissionError(
          'database-admission-state',
          `database admission cannot open PostgreSQL from ${phase}`,
        )
      }
      await options.resumeBackgroundWriters({
        operationId: input.operationId,
        provider,
        generationId,
      })
      phase = 'open'
      operationId = null
    },
  }

  return Object.freeze({
    migration,
    async runBusinessRequest(request: Request, next: () => Promise<Response>) {
      if (isDatabaseMaintenanceControlRequest(request)) return await next()
      if (phase !== 'open') return maintenanceResponse()
      activeBusinessRequests += 1
      try {
        return await next()
      } finally {
        activeBusinessRequests -= 1
        if (activeBusinessRequests === 0) drainResolve?.()
      }
    },
    live,
    stop() {
      stopped = true
      phase = 'stopped'
      operationId = null
      drainAbort?.(
        new DatabaseMigrationDaemonAdmissionError(
          'database-admission-stopped',
          'database migration admission stopped during drain',
        ),
      )
      drainResolve = null
      drainAbort = null
    },
  })
}
