// RFC-379: the sole ordered daemon program. Provider roots supply implementations by id.
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { DaemonProviderKind } from './daemonProviderSession'
import type {
  DaemonProviderRuntimeHandleFactory,
  DaemonProviderCloseParticipant,
} from './daemonProviderRuntimeSession'
import { validateDaemonJobFactories } from './daemonProviderRuntimeSession'
import { startOnExecutionActive } from './executionActivation'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import { createLogger } from '@/platform/logging/logger'
import { runUncountedWrites } from '@/platform/persistence/liveWriteHorizon'

export type DaemonPhase = 'prepare' | 'execution-recovery' | 'post-ready'
export type DaemonFailurePolicy = 'fail-closed' | 'best-effort' | 'tracked-detached'
export interface DaemonBootStepDeclaration {
  readonly id: string
  readonly phase: DaemonPhase
  readonly failure: DaemonFailurePolicy
  readonly providers?: readonly DaemonProviderKind[]
  readonly providerReason?: string
  readonly profile?: 'crewstation'
}
export const DAEMON_BOOT_STEPS = [
  { id: 'runtime-declarations', phase: 'prepare', failure: 'fail-closed' },
  { id: 'transport-projections', phase: 'prepare', failure: 'fail-closed' },
  { id: 'git-credential-lease-cleanup', phase: 'prepare', failure: 'best-effort' },
  {
    id: 'daemon-identity',
    phase: 'prepare',
    failure: 'fail-closed',
    providers: ['postgresql'],
    providerReason:
      'PostgreSQL retains its daemon identity boot check; both providers admit per operation.',
  },
  { id: 'skill-operation-recovery', phase: 'prepare', failure: 'fail-closed' },
  { id: 'skill-availability-gate', phase: 'prepare', failure: 'fail-closed' },
  { id: 'skill-live-files', phase: 'prepare', failure: 'best-effort' },
  { id: 'runtime-registry', phase: 'prepare', failure: 'fail-closed' },
  { id: 'event-catalog', phase: 'prepare', failure: 'fail-closed' },
  { id: 'employee-agent-templates', phase: 'prepare', failure: 'fail-closed' },
  { id: 'employee-tool-catalog', phase: 'prepare', failure: 'fail-closed' },
  { id: 'employee-authoring-ready', phase: 'prepare', failure: 'fail-closed' },
  { id: 'fusion-resource-seed', phase: 'prepare', failure: 'best-effort' },
  { id: 'demo-seed', phase: 'prepare', failure: 'best-effort' },
  { id: 'task-execution-recovery', phase: 'execution-recovery', failure: 'fail-closed' },
  { id: 'observation-interrupt', phase: 'execution-recovery', failure: 'fail-closed' },
  { id: 'change-narrative-interrupt', phase: 'execution-recovery', failure: 'best-effort' },
  { id: 'task-delete-recovery', phase: 'execution-recovery', failure: 'best-effort' },
  { id: 'archive-recovery', phase: 'execution-recovery', failure: 'best-effort' },
  { id: 'workspace-maintenance-recovery', phase: 'execution-recovery', failure: 'best-effort' },
  { id: 'fusion-decision-recovery', phase: 'execution-recovery', failure: 'best-effort' },
  { id: 'mr-terminal-reconcile', phase: 'execution-recovery', failure: 'fail-closed' },
  { id: 'webhook-delivery-recovery', phase: 'execution-recovery', failure: 'fail-closed' },
  { id: 'employee-upgrade-settlement', phase: 'execution-recovery', failure: 'fail-closed' },
  { id: 'maintenance-boot-snapshot', phase: 'execution-recovery', failure: 'fail-closed' },
  {
    id: 'hosted-targeted-resume',
    phase: 'execution-recovery',
    failure: 'fail-closed',
    profile: 'crewstation',
  },
  { id: 'resource-reverify', phase: 'post-ready', failure: 'tracked-detached' },
  { id: 'bootstrap-admin-hint', phase: 'post-ready', failure: 'best-effort' },
] as const satisfies readonly DaemonBootStepDeclaration[]

export const DAEMON_RUNTIME_JOBS = [
  {
    id: 'intent-queued-resumption',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  { id: 'task-execution', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 30000 },
  // RFC-737: the periodic task work. It stops before `task-execution` does, so a round in progress still finds the task
  // drivers; until 2026-12 these were loops inside that job, whose limit they keep.
  { id: 'task-auto-repair', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 30000 },
  { id: 'task-heartbeat-kill', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 30000 },
  {
    id: 'task-orphan-reconcile',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 30000,
  },
  { id: 'scheduled-tasks', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 30000 },
  {
    id: 'workgroup-room-continuation',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 30000,
  },
  { id: 'maintenance', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'mcp-runtime-tests', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
] as const

export const DAEMON_BACKGROUND_JOBS = [
  {
    id: 'webhook-terminal-control',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'after-commit-event-pump',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'human-gate-continuation',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'committed-event-dispatcher',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  { id: 'memory-distill', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'digital-employee-os', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'event-center', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  // RFC-712: the webhook spool's replay (the deliveries a provider switch's freeze deferred).
  {
    id: 'webhook-spool-replay',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  { id: 'fusion-reconcile', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'resource-limits', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'task-idle-timeout', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'scheduled-backup', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'submodule-refresh', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'batch-import-gc', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'review-experiments', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  { id: 'process-insight', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  // RFC-714: the durable mission wake (recovery at start, then the 30 s sweep).
  { id: 'development-wake', phase: 'pre-listen', requiresExecution: true, stopTimeoutMs: 10000 },
  // RFC-633 §5.2 / §6 / §7.1 / §9: the run statistics projection's writers that need execution
  // authority — the drain loop, the backfill marker, the daily retention and the statistic jobs.
  {
    id: 'observation-projection',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'observation-backfill',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'observation-retention',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'observation-statistic-jobs',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10000,
  },
  {
    id: 'hosted-execution-settlement',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10_000,
    profile: 'crewstation',
  },
  {
    id: 'hosted-workspace-command-reconciliation',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10_000,
    profile: 'crewstation',
  },
  {
    id: 'hosted-workspace-lifecycle',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10_000,
    profile: 'crewstation',
  },
  // RFC-737: the tasks the hosted platform asks to be recovered.
  {
    id: 'hosted-recovery-requests',
    phase: 'pre-listen',
    requiresExecution: true,
    stopTimeoutMs: 10_000,
    profile: 'crewstation',
  },
] as const

/**
 * RFC-633 D9 — jobs of every serving instance. A hosted standby serves the pages and accepts
 * writes too (`executionAvailability.ts`, `databaseWriteBarrier.ts`), so these start with the
 * session instead of waiting for execution authority (`startOnExecutionActive`). They are still
 * session handles: a database migration's freeze stops them like every other writer, and a resume
 * starts them again. They start before the runtime jobs and stop after every other handle, so a
 * hint a stopping writer leaves behind is still merged.
 */
export const DAEMON_INSTANCE_JOBS = [
  {
    id: 'observation-statistics-readers',
    phase: 'pre-listen',
    requiresExecution: false,
    stopTimeoutMs: 10000,
  },
  {
    id: 'observation-hint-merger',
    phase: 'pre-listen',
    requiresExecution: false,
    stopTimeoutMs: 10000,
  },
  {
    id: 'observation-version-poller',
    phase: 'pre-listen',
    requiresExecution: false,
    stopTimeoutMs: 10000,
  },
] as const

export const DAEMON_CLOSE_PARTICIPANTS = [
  { id: 'task-execution-final-close' },
  { id: 'maintenance-final-close' },
  { id: 'mcp-runtime-tests-final-close' },
  { id: 'observation-statistics-readers-final-close' },
  { id: 'task-execution-graceful-shutdown' },
  { id: 'webhook-terminal-control' },
] as const

export type DaemonBootStepId = (typeof DAEMON_BOOT_STEPS)[number]['id']

/** A deployment may run on one database only; it refuses to start on the other before anything is opened. */
export function requireDeploymentProvider(
  required: DatabaseProvider | null,
  selected: DatabaseProvider,
): void {
  if (required !== null && required !== selected)
    throw new Error('hosted-deployment-requires-postgresql')
}
export type DaemonRuntimeJobId = (typeof DAEMON_RUNTIME_JOBS)[number]['id']
export type DaemonInstanceJobId = (typeof DAEMON_INSTANCE_JOBS)[number]['id']
type BackgroundDeclaration = (typeof DAEMON_BACKGROUND_JOBS)[number]
export type DaemonBackgroundJobId = Exclude<
  BackgroundDeclaration,
  { readonly profile: 'crewstation' }
>['id']
export type DaemonCloseParticipantId = (typeof DAEMON_CLOSE_PARTICIPANTS)[number]['id']
export const NotApplicable = Symbol('daemon-step-not-applicable')
/** What a step answers is nobody's: the program waits for it and goes on. */
export type DaemonBootStep = () => void | Promise<unknown>
export type DaemonBootSteps = Record<DaemonBootStepId, DaemonBootStep | typeof NotApplicable>
/** A step the program declares for some databases only is not applicable on the others. */
export function providerBootStep(
  provider: DaemonProviderKind,
  id: DaemonBootStepId,
  run: DaemonBootStep,
): DaemonBootSteps[DaemonBootStepId] {
  const declaration: DaemonBootStepDeclaration = DAEMON_BOOT_STEPS.find((step) => step.id === id)!
  return declaration.providers !== undefined && !declaration.providers.includes(provider)
    ? NotApplicable
    : run
}
export interface DaemonLifecycleInput {
  readonly provider: DaemonProviderKind
  readonly profile?: 'standalone' | 'crewstation'
  readonly steps: DaemonBootSteps
  readonly runtimeJobs: Record<DaemonRuntimeJobId, DaemonProviderRuntimeHandleFactory>
  readonly backgroundJobs: Record<DaemonBackgroundJobId, DaemonProviderRuntimeHandleFactory>
  /** RFC-633 D9: every serving instance runs these, a hosted standby included. */
  readonly instanceJobs: Record<DaemonInstanceJobId, DaemonProviderRuntimeHandleFactory>
  readonly closeParticipants: Record<DaemonCloseParticipantId, DaemonProviderCloseParticipant>
  readonly profileJobs?: readonly DaemonProviderRuntimeHandleFactory[]
  readonly detachedTimeoutMs?: number
  readonly log?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>
}

interface DaemonBootStepReceipt {
  readonly id: string
  readonly phase: DaemonPhase
  readonly outcome: 'ok' | 'failed' | 'skipped' | 'running' | 'abandoned'
  readonly durationMs: number
  readonly error?: string
}

export type DaemonLifecycle = ReturnType<typeof composeDaemonLifecycle>
export function composeDaemonLifecycle(input: DaemonLifecycleInput) {
  const profile = input.profile ?? 'standalone'
  const log = input.log ?? createLogger('daemon-lifecycle')
  const declarations = DAEMON_BOOT_STEPS.filter(
    (step) => !('profile' in step) || step.profile === profile,
  )
  for (const step of DAEMON_BOOT_STEPS) {
    const implementation = input.steps[step.id]
    const applicable =
      !('providers' in step) || (step.providers as readonly string[]).includes(input.provider)
    if (applicable ? typeof implementation !== 'function' : implementation !== NotApplicable) {
      throw new Error(`daemon lifecycle invalid implementation: ${step.id} (${input.provider})`)
    }
  }
  const profileDeclarations = DAEMON_BACKGROUND_JOBS.filter(
    (job) => 'profile' in job && job.profile === profile,
  )
  const profileJobs = input.profileJobs ?? []
  if (
    profileJobs.length !== profileDeclarations.length ||
    profileJobs.some((job, i) => job.id !== profileDeclarations[i]?.id)
  ) {
    throw new Error('daemon lifecycle invalid profile jobs')
  }
  const ordered = <T extends { readonly id: string }>(
    declarations: readonly { readonly id: string }[],
    record: Record<string, T>,
  ): T[] =>
    declarations.map(({ id }) => {
      const implementation = record[id]
      if (implementation === undefined || implementation.id !== id)
        throw new Error(`daemon lifecycle missing or mismatched implementation: ${id}`)
      return implementation
    })
  /** The limit written in the table is the one that holds, whatever the factory brings along. */
  const withDeclaredLimit = (
    declarations: readonly { readonly stopTimeoutMs: number }[],
    factories: readonly DaemonProviderRuntimeHandleFactory[],
  ): DaemonProviderRuntimeHandleFactory[] =>
    factories.map((factory, i) => ({
      ...factory,
      stopTimeoutMs: declarations[i]!.stopTimeoutMs,
    }))
  const instanceFactories = withDeclaredLimit(
    DAEMON_INSTANCE_JOBS,
    ordered(DAEMON_INSTANCE_JOBS, input.instanceJobs),
  )
  const runtimeFactories = withDeclaredLimit(
    DAEMON_RUNTIME_JOBS,
    ordered(DAEMON_RUNTIME_JOBS, input.runtimeJobs),
  )
  const commonDeclarations = DAEMON_BACKGROUND_JOBS.filter((job) => !('profile' in job))
  const backgroundWriterFactories = [
    ...withDeclaredLimit(commonDeclarations, ordered(commonDeclarations, input.backgroundJobs)),
    ...withDeclaredLimit(profileDeclarations, profileJobs),
  ]
  validateDaemonJobFactories([
    ...instanceFactories,
    ...runtimeFactories,
    ...backgroundWriterFactories,
  ])
  const providerCloseParticipants = ordered(DAEMON_CLOSE_PARTICIPANTS, input.closeParticipants)
  const receipts: DaemonBootStepReceipt[] = []
  const stepStarts = new Map<string, number>()
  let initialization: Promise<void> | undefined
  const phases = new Map<DaemonPhase, Promise<void>>()
  const detached = new Set<Promise<void>>()
  /** RFC-712 (I-19): the detached steps whose implementation is running now (past any authority wait). */
  const executingDetached = new Set<Promise<unknown>>()
  let closed = false
  let authority: Pick<ExecutionAuthorityPort, 'current' | 'whenActive'> | undefined
  const record = (
    step: DaemonBootStepDeclaration,
    startedAt: number,
    outcome: DaemonBootStepReceipt['outcome'],
    error?: unknown,
  ) => {
    const receipt: DaemonBootStepReceipt = {
      id: step.id,
      phase: step.phase,
      outcome,
      durationMs: Date.now() - startedAt,
      ...(error === undefined ? {} : { error: String(error) }),
    }
    receipts.push(receipt)
    log[outcome === 'failed' || outcome === 'abandoned' ? 'warn' : 'info']('lifecycle step', {
      ...receipt,
    })
  }
  const runPhase = (phase: DaemonPhase): Promise<void> => {
    const existing = phases.get(phase)
    if (existing !== undefined) return existing
    const run = async () => {
      for (const step of declarations.filter((step) => step.phase === phase)) {
        if (closed) return
        const startedAt = Date.now()
        stepStarts.set(step.id, startedAt)
        const implementation = input.steps[step.id]
        if (implementation === NotApplicable) {
          record(step, startedAt, 'skipped')
          continue
        }
        if (step.failure === 'tracked-detached') {
          // Log admission in canonical order; completion updates this same receipt.
          record(step, startedAt, 'running')
          const index = receipts.length - 1
          const work = Promise.resolve()
            .then(async () => {
              if (step.id === 'resource-reverify') await authority?.whenActive()
              if (closed) return
              const executing = Promise.resolve().then(implementation)
              executingDetached.add(executing)
              try {
                await executing
              } finally {
                executingDetached.delete(executing)
              }
            })
            .then(
              () => {
                if (receipts[index]!.outcome === 'running')
                  receipts[index] = {
                    ...receipts[index]!,
                    outcome: 'ok',
                    durationMs: Date.now() - startedAt,
                  }
              },
              (error: unknown) => {
                if (receipts[index]!.outcome === 'running') {
                  receipts[index] = {
                    ...receipts[index]!,
                    outcome: 'failed',
                    durationMs: Date.now() - startedAt,
                    error: String(error),
                  }
                  log.warn('lifecycle detached failed', { ...receipts[index]! })
                }
              },
            )
            .finally(() => {
              detached.delete(work)
            })
          detached.add(work)
          continue
        }
        try {
          await implementation()
          record(step, startedAt, 'ok')
        } catch (error) {
          record(step, startedAt, 'failed', error)
          if (step.failure === 'fail-closed') throw error
        }
      }
    }
    const pending = run()
    phases.set(phase, pending)
    return pending
  }
  const drain = async (reason: 'provider-switch' | 'daemon-shutdown') => {
    closed = true
    const work = Promise.allSettled([...phases.values(), ...detached]).then(() => undefined)
    if (reason !== 'daemon-shutdown') {
      await work
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, input.detachedTimeoutMs ?? 10_000)
        }),
      ])
      for (let i = 0; i < receipts.length; i++) {
        if (receipts[i]!.outcome === 'running') {
          receipts[i] = {
            ...receipts[i]!,
            outcome: 'abandoned',
            durationMs: Date.now() - stepStarts.get(receipts[i]!.id)!,
          }
          log.warn('lifecycle detached abandoned', { ...receipts[i]! })
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  return Object.freeze({
    declarations,
    instanceFactories,
    runtimeFactories,
    backgroundWriterFactories,
    providerCloseParticipants,
    runPhase,
    /** RFC-431: a null wrapper (standalone) runs execution recovery inline after `prepare`. */
    initialize(initializeExecution: ((work: () => Promise<void>) => Promise<void>) | null = null) {
      return (initialization ??= (async () => {
        await runPhase('prepare')
        if (initializeExecution === null) await runPhase('execution-recovery')
        else
          await initializeExecution(() =>
            closed ? Promise.resolve() : runPhase('execution-recovery'),
          )
      })())
    },
    sessionOptions(execution?: {
      readonly authority: Pick<ExecutionAuthorityPort, 'current' | 'whenActive'>
      readonly onActivationFailure: (error: unknown) => void
    }) {
      authority = execution?.authority
      const gate = (factory: DaemonProviderRuntimeHandleFactory) =>
        execution === undefined
          ? factory
          : startOnExecutionActive(execution.authority, factory, execution.onActivationFailure)
      return {
        // RFC-633 D9: the instance jobs are not gated — they start with the session on a hosted
        // standby too — and come first, so they start first and stop last.
        runtimeFactories: [...instanceFactories, ...runtimeFactories.map(gate)],
        backgroundWriterFactories: backgroundWriterFactories.map(gate),
        providerCloseParticipants,
        // RFC-712 (I-19): a provider-switch pause waits for a running detached step (`resource-reverify` writes
        // `skills.version_state`); it does not close the program, so a resume keeps it.
        beforePause: async () => {
          await Promise.allSettled([...executingDetached])
        },
        beforeClose: drain,
        // RFC-714: the post-ready steps (resource reverify, the admin hint) re-derive what the source derives itself —
        // uncounted, so a candidate's own start never closes its rollback window.
        postReady: () => runUncountedWrites(() => runPhase('post-ready')),
      }
    },
  })
}
