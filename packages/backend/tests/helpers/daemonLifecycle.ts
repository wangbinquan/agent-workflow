// RFC-379: complete fake provider records exercise the real lifecycle program.
import { uncheckedSessionJobs } from './jobOutcomes'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  DAEMON_BOOT_STEPS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
  DAEMON_BACKGROUND_JOBS,
  DAEMON_CLOSE_PARTICIPANTS,
  NotApplicable,
  composeDaemonLifecycle,
  type DaemonLifecycleInput,
} from '../../src/bootstrap/daemonLifecycleProgram'
import {
  createDaemonProviderRuntimeSession,
  type CreateDaemonProviderRuntimeSessionInput,
} from '../../src/bootstrap/daemonProviderRuntimeSession'

export function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
export function lifecycleFixture(
  provider: 'sqlite' | 'postgresql' = 'sqlite',
  profile: 'standalone' | 'crewstation' = 'standalone',
) {
  const events: string[] = []
  const lines: Record<string, unknown>[] = []
  const record = (message: string, fields?: Record<string, unknown>) =>
    void lines.push({ message, ...fields })
  const factory = (id: string) => ({
    id,
    start: () => {
      events.push(`start:${id}`)
      return {
        stop: () => {
          events.push(`stop:${id}`)
        },
        drain: () => {
          events.push(`drain:${id}`)
        },
      }
    },
  })
  const input: DaemonLifecycleInput = {
    provider,
    profile,
    steps: Object.fromEntries(
      DAEMON_BOOT_STEPS.map((step) => [
        step.id,
        'providers' in step && !(step.providers as readonly string[]).includes(provider)
          ? NotApplicable
          : () => {
              events.push(step.id)
            },
      ]),
    ) as DaemonLifecycleInput['steps'],
    runtimeJobs: Object.fromEntries(
      DAEMON_RUNTIME_JOBS.map(({ id }) => [id, factory(id)]),
    ) as unknown as DaemonLifecycleInput['runtimeJobs'],
    backgroundJobs: Object.fromEntries(
      DAEMON_BACKGROUND_JOBS.filter((job) => !('profile' in job)).map(({ id }) => [
        id,
        factory(id),
      ]),
    ) as unknown as DaemonLifecycleInput['backgroundJobs'],
    // RFC-633 D9: the every-instance jobs (hint merger, version poller).
    instanceJobs: Object.fromEntries(
      DAEMON_INSTANCE_JOBS.map(({ id }) => [id, factory(id)]),
    ) as unknown as DaemonLifecycleInput['instanceJobs'],
    closeParticipants: Object.fromEntries(
      DAEMON_CLOSE_PARTICIPANTS.map(({ id }) => [
        id,
        {
          id,
          close: () => {
            events.push(`close:${id}`)
          },
        },
      ]),
    ) as unknown as DaemonLifecycleInput['closeParticipants'],
    profileJobs:
      profile === 'crewstation'
        ? DAEMON_BACKGROUND_JOBS.filter((job) => 'profile' in job).map(({ id }) => factory(id))
        : [],
    log: { info: record, warn: record },
  }
  /** `lines`: what the program logged — one line per step, and one more when detached work fails or is abandoned. */
  return { input, events, lines, compose: () => composeDaemonLifecycle(input) }
}
export const lifecycle = {
  provider: 'sqlite' as const,
  generationId: 'fixture',
  operationId: 'boot',
}
export function runtimeSession(input: Partial<CreateDaemonProviderRuntimeSessionInput> = {}) {
  return createDaemonProviderRuntimeSession({
    ...lifecycle,
    runtime: { fetch: () => new Response('ok'), tryUpgrade: () => false, websocketHandlers: {} },
    admission: {
      closeWriterAdmission() {},
      openWriterAdmission() {},
      closeWebSocketAdmission() {},
      openWebSocketAdmission() {},
    },
    shutdownIdentity() {},
    closeProvider() {},
    // RFC-712: the application's work admission (the session's third admission pair).
    applicationWork: input.applicationWork ?? createApplicationWork().control,
    jobOutcomes: uncheckedSessionJobs(),
    ...input,
  })
}
