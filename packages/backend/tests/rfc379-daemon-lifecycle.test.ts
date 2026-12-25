// RFC-379: canonical order, provider parity, failure policies and authority timing.
import { describe, expect, test } from 'bun:test'
import {
  DAEMON_BOOT_STEPS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
  DAEMON_BACKGROUND_JOBS,
  DAEMON_CLOSE_PARTICIPANTS,
  NotApplicable,
  composeDaemonLifecycle,
} from '../src/bootstrap/daemonLifecycleProgram'
import { selectExecutionInitialization } from '../src/bootstrap/executionInitialization'
import type {
  ExecutionFence,
  ExecutionAuthorityPort,
} from '../src/modules/system-operations/public/participants'
import { deferred, lifecycleFixture, runtimeSession, lifecycle } from './helpers/daemonLifecycle'

const expectedSteps = [
  'runtime-declarations',
  'transport-projections',
  'git-credential-lease-cleanup',
  'daemon-identity',
  'skill-operation-recovery',
  'skill-availability-gate',
  'skill-live-files',
  'runtime-registry',
  'event-catalog',
  'employee-agent-templates',
  'employee-tool-catalog',
  'employee-authoring-ready',
  'fusion-resource-seed',
  'demo-seed',
  'task-execution-recovery',
  'observation-interrupt',
  'change-narrative-interrupt',
  'task-delete-recovery',
  'archive-recovery',
  'workspace-maintenance-recovery',
  'fusion-decision-recovery',
  'mr-terminal-reconcile',
  'webhook-delivery-recovery',
  'employee-upgrade-settlement',
  'maintenance-boot-snapshot',
  'hosted-targeted-resume',
  'resource-reverify',
  'bootstrap-admin-hint',
] as const

test('the canonical program declares every step, phase, failure policy and profile slot', () => {
  expect(DAEMON_BOOT_STEPS.map(({ id }) => id)).toEqual([...expectedSteps])
  expect(DAEMON_RUNTIME_JOBS.map(({ id }) => id)).toEqual([
    'intent-queued-resumption',
    'task-execution',
    // RFC-737: the periodic task work; it stops before the task drivers do.
    'task-auto-repair',
    'task-heartbeat-kill',
    'task-orphan-reconcile',
    'scheduled-tasks',
    'workgroup-room-continuation',
    'maintenance',
    'mcp-runtime-tests',
  ])
  expect(DAEMON_BACKGROUND_JOBS.map(({ id }) => id)).toEqual([
    'webhook-terminal-control',
    'after-commit-event-pump',
    'human-gate-continuation',
    'committed-event-dispatcher',
    'memory-distill',
    'digital-employee-os',
    'event-center',
    // RFC-712: the webhook spool's replay (the deliveries a provider switch's freeze deferred).
    'webhook-spool-replay',
    'fusion-reconcile',
    'resource-limits',
    'task-idle-timeout',
    'scheduled-backup',
    'submodule-refresh',
    'batch-import-gc',
    'review-experiments',
    'process-insight',
    // RFC-714: the durable mission wake.
    'development-wake',
    // RFC-633: the run statistics projection's execution-authority writers.
    'observation-projection',
    'observation-backfill',
    'observation-retention',
    'observation-statistic-jobs',
    'hosted-execution-settlement',
    'hosted-workspace-command-reconciliation',
    'hosted-workspace-lifecycle',
    // RFC-737: the tasks the hosted platform asks to be recovered.
    'hosted-recovery-requests',
  ])
  // RFC-633 D6 / D9: the every-instance jobs, the only ones not gated by execution authority.
  expect(DAEMON_INSTANCE_JOBS.map(({ id }) => id)).toEqual([
    'observation-statistics-readers',
    'observation-hint-merger',
    'observation-version-poller',
  ])
  for (const job of DAEMON_INSTANCE_JOBS) expect(job.requiresExecution).toBe(false)
  for (const job of [...DAEMON_RUNTIME_JOBS, ...DAEMON_BACKGROUND_JOBS])
    expect(job.requiresExecution).toBe(true)
  expect(DAEMON_CLOSE_PARTICIPANTS.map(({ id }) => id)).toEqual([
    'task-execution-final-close',
    'maintenance-final-close',
    'mcp-runtime-tests-final-close',
    'observation-statistics-readers-final-close',
    'task-execution-graceful-shutdown',
    'webhook-terminal-control',
  ])
  for (const step of DAEMON_BOOT_STEPS)
    if ('providers' in step) expect(step.providerReason.length).toBeGreaterThan(30)
})

test('G12: full provider records yield identical standalone lists and only the declared hosted additions', () => {
  const lists = (provider: 'sqlite' | 'postgresql', profile: 'standalone' | 'crewstation') => {
    const program = lifecycleFixture(provider, profile).compose()
    return [
      program.declarations,
      program.runtimeFactories,
      program.backgroundWriterFactories,
      program.providerCloseParticipants,
      program.instanceFactories,
    ].map((list) => list.map(({ id }) => id))
  }
  expect(lists('sqlite', 'standalone')).toEqual(lists('postgresql', 'standalone'))
  const hosted = lists('postgresql', 'crewstation'),
    local = lists('postgresql', 'standalone')
  expect(hosted[0]!.filter((id) => id !== 'hosted-targeted-resume')).toEqual(local[0]!)
  expect(hosted[1]).toEqual(local[1])
  expect(hosted[2]!.slice(0, -4)).toEqual(local[2]!)
  expect(hosted[3]).toEqual(local[3])
  // RFC-633 D6 / D9: both deployments run the same every-instance jobs.
  expect(hosted[4]).toEqual(local[4])
  expect(local[4]).toEqual([
    'observation-statistics-readers',
    'observation-hint-merger',
    'observation-version-poller',
  ])
})

// RFC-633 D6 / D9 —— 「每个提供服务的实例」类作业：不等执行权（托管的备用实例也提供页面、接受写入），
// 但仍是会话的句柄（数据库迁移冻结时随其它写手一起停）。它们排在最前：最先启动、最后停下。
describe('RFC-633 D9 every-instance jobs', () => {
  test('the session options put them first and leave them ungated', () => {
    const program = lifecycleFixture('postgresql', 'crewstation').compose()
    const options = program.sessionOptions({
      authority: {
        current: () => ({ kind: 'standby', reason: 'test' }),
        whenActive: () => new Promise<ExecutionFence>(() => {}),
      },
      onActivationFailure: (error) => {
        throw error
      },
    })
    expect(options.runtimeFactories.map(({ id }) => id)).toEqual([
      'observation-statistics-readers',
      'observation-hint-merger',
      'observation-version-poller',
      ...DAEMON_RUNTIME_JOBS.map(({ id }) => id),
    ])
    // The very factory objects: no activation wrapper around them.
    expect(options.runtimeFactories.slice(0, 3)).toEqual([...program.instanceFactories])
    expect(options.backgroundWriterFactories.map(({ id }) => id)).not.toContain(
      'observation-hint-merger',
    )
  })

  test('a standby starts them at once; a pause stops them after every other handle and a resume starts them again', async () => {
    const fixture = lifecycleFixture('postgresql', 'crewstation')
    const program = fixture.compose()
    const session = await runtimeSession({
      provider: 'postgresql',
      ...program.sessionOptions({
        authority: {
          current: () => ({ kind: 'standby', reason: 'test' }),
          whenActive: () => new Promise<ExecutionFence>(() => {}),
        },
        onActivationFailure: (error) => {
          throw error
        },
      }),
    })
    await session.resume({ ...lifecycle, provider: 'postgresql' })
    expect(fixture.events.filter((event) => event.startsWith('start:'))).toEqual([
      'start:observation-statistics-readers',
      'start:observation-hint-merger',
      'start:observation-version-poller',
    ])
    await session.pause({ ...lifecycle, provider: 'postgresql' })
    const stops = fixture.events.filter((event) => event.startsWith('stop:'))
    expect(stops.slice(-3)).toEqual([
      'stop:observation-version-poller',
      'stop:observation-hint-merger',
      'stop:observation-statistics-readers',
    ])
    await session.resume({ ...lifecycle, provider: 'postgresql' })
    expect(
      fixture.events.filter((event) => event === 'start:observation-hint-merger'),
    ).toHaveLength(2)
    await session.close({ reason: 'daemon-shutdown' })
  })

  test('a standalone session starts them before the runtime jobs and stops them last', async () => {
    const fixture = lifecycleFixture('sqlite')
    const program = fixture.compose()
    const session = await runtimeSession({ provider: 'sqlite', ...program.sessionOptions() })
    await session.resume({ ...lifecycle, provider: 'sqlite' })
    const starts = fixture.events.filter((event) => event.startsWith('start:'))
    expect(starts.slice(0, 4)).toEqual([
      'start:observation-statistics-readers',
      'start:observation-hint-merger',
      'start:observation-version-poller',
      'start:intent-queued-resumption',
    ])
    await session.close({ reason: 'provider-switch' })
    const stops = fixture.events.filter((event) => event.startsWith('stop:'))
    expect(stops.slice(-3)).toEqual([
      'stop:observation-version-poller',
      'stop:observation-hint-merger',
      'stop:observation-statistics-readers',
    ])
  })

  test('a missing every-instance job fails construction', () => {
    const absent = lifecycleFixture()
    delete (absent.input.instanceJobs as Partial<typeof absent.input.instanceJobs>)[
      'observation-hint-merger'
    ]
    expect(absent.compose).toThrow('observation-hint-merger')
  })
})

for (const provider of ['sqlite', 'postgresql'] as const)
  describe(provider, () => {
    test('composition is passive; prepare/recovery run once per session and a resume re-runs nothing', async () => {
      const fixture = lifecycleFixture(provider),
        program = fixture.compose()
      expect(fixture.events).toEqual([])
      await program.initialize()
      const first = [...fixture.events]
      await program.initialize()
      expect(fixture.events).toEqual(first)
      const session = await runtimeSession({ provider, ...program.sessionOptions() })
      await session.resume({ ...lifecycle, provider })
      await session.pause({ ...lifecycle, provider })
      await session.resume({ ...lifecycle, provider })
      // RFC-534: the policies are assembled with the session (no process registration to restore), so a resume re-runs
      // no boot step — each ran exactly once across resume / pause / resume (the runtime jobs do start and stop per resume).
      expect(fixture.events).not.toContain('process-registrations')
      const bootStepIds = new Set<string>(DAEMON_BOOT_STEPS.map(({ id }) => id))
      const ranSteps = fixture.events.filter((id) => bootStepIds.has(id))
      expect(ranSteps.length).toBeGreaterThan(0)
      expect(new Set(ranSteps).size).toBe(ranSteps.length)
      expect(fixture.events.indexOf('task-execution-recovery')).toBeLessThan(
        fixture.events.indexOf('mr-terminal-reconcile'),
      )
      expect(fixture.events.indexOf('task-execution-recovery')).toBeLessThan(
        fixture.events.indexOf('webhook-delivery-recovery'),
      )
      expect(fixture.events.indexOf('employee-agent-templates')).toBeLessThan(
        fixture.events.indexOf('employee-tool-catalog'),
      )
      expect(fixture.events).not.toContain('bootstrap-admin-hint')
      await session.postReady()
      await session.close({ reason: 'provider-switch' })
      expect(fixture.lines.map(({ id }) => id)).toEqual(
        expectedSteps.filter((id) => id !== 'hosted-targeted-resume'),
      )
      const target = fixture.compose()
      await target.initialize()
      expect(fixture.events.filter((id) => id === 'task-execution-recovery')).toHaveLength(2)
    })
  })

test('NotApplicable, missing records, id mismatches and invalid profile jobs fail construction', () => {
  for (const id of ['runtime-declarations', 'skill-operation-recovery'] as const) {
    const fixture = lifecycleFixture()
    fixture.input.steps[id] = NotApplicable
    expect(fixture.compose).toThrow(id)
  }
  const wrongProvider = lifecycleFixture('sqlite')
  wrongProvider.input.steps['daemon-identity'] = () => {}
  expect(wrongProvider.compose).toThrow('daemon-identity')
  const dependency = lifecycleFixture()
  dependency.input.runtimeJobs['intent-queued-resumption'] = {
    ...dependency.input.runtimeJobs['intent-queued-resumption'],
    dependsOn: ['task-execution'],
  }
  expect(dependency.compose).toThrow('non-earlier')
  const absent = lifecycleFixture()
  delete (absent.input.runtimeJobs as Partial<typeof absent.input.runtimeJobs>)['maintenance']
  expect(absent.compose).toThrow('maintenance')
  expect(() =>
    composeDaemonLifecycle({
      ...lifecycleFixture().input,
      profileJobs: [{ id: 'unknown', start: () => ({ stop() {}, drain() {} }) }],
    }),
  ).toThrow('profile')
  expect(() =>
    composeDaemonLifecycle({
      ...lifecycleFixture('postgresql', 'crewstation').input,
      profileJobs: [],
    }),
  ).toThrow('profile')
})

test('fail-closed aborts its phase; best-effort records error and continues', async () => {
  const fatal = lifecycleFixture()
  fatal.input.steps['skill-operation-recovery'] = () => {
    throw new Error('identity failed')
  }
  const program = fatal.compose()
  await expect(program.runPhase('prepare')).rejects.toThrow('identity failed')
  expect(fatal.events).not.toContain('employee-tool-catalog')
  expect(fatal.lines.find(({ id }) => id === 'skill-operation-recovery')).toMatchObject({
    outcome: 'failed',
    error: 'Error: identity failed',
  })
  const best = lifecycleFixture()
  best.input.steps['skill-live-files'] = () => {
    throw new Error('files failed')
  }
  const continuing = best.compose()
  await continuing.initialize()
  expect(best.events).toContain('task-execution-recovery')
  expect(best.lines.find(({ id }) => id === 'skill-live-files')).toMatchObject({
    outcome: 'failed',
  })
})

// RFC-731: a narrative left `running` can still be canceled by hand, so failing to mark it must not keep the daemon down.
test('a failing change-narrative interrupt is recorded and every later recovery step still runs', async () => {
  const fixture = lifecycleFixture()
  fixture.input.steps['change-narrative-interrupt'] = async () => {
    throw new Error('narrative rows unavailable')
  }
  await fixture.compose().initialize()
  const recovery = DAEMON_BOOT_STEPS.filter(
    (step) => step.phase === 'execution-recovery' && !('profile' in step),
  ).map(({ id }) => id)
  expect(fixture.events.filter((id) => (recovery as string[]).includes(id))).toEqual(
    recovery.filter((id) => id !== 'change-narrative-interrupt'),
  )
  expect(fixture.lines.find(({ id }) => id === 'change-narrative-interrupt')).toMatchObject({
    outcome: 'failed',
    error: 'Error: narrative rows unavailable',
  })
})

test('tracked post-ready work is drained, rejected work is observed, and shutdown abandons stuck work', async () => {
  for (const outcome of ['ok', 'failed', 'abandoned'] as const) {
    const work = deferred(),
      fixture = lifecycleFixture()
    fixture.input.steps['resource-reverify'] = () => work.promise
    const program = composeDaemonLifecycle({ ...fixture.input, detachedTimeoutMs: 10 })
    await program.runPhase('post-ready')
    expect(fixture.events).toContain('bootstrap-admin-hint')
    if (outcome === 'ok') work.resolve()
    if (outcome === 'failed') work.reject(new Error('verification failed'))
    await program.sessionOptions().beforeClose('daemon-shutdown')
    // The step's own line says it runs; what became of it follows when it failed or was left behind.
    expect(fixture.lines.filter(({ id }) => id === 'resource-reverify')).toMatchObject([
      { message: 'lifecycle step', outcome: 'running' },
      ...(outcome === 'ok' ? [] : [{ message: `lifecycle detached ${outcome}`, outcome }]),
    ])
    work.resolve()
  }
})

test('hosted standby starts authority only after prepare, and recovers before any job or targeted resume', async () => {
  const active = deferred<ExecutionFence>(),
    fixture = lifecycleFixture('postgresql', 'crewstation')
  let state: ReturnType<ExecutionAuthorityPort['current']> = { kind: 'standby', reason: 'test' }
  const raw = {
    mode: 'crewstation' as const,
    current: () => state,
    whenActive: () => active.promise,
    onLost: () => () => {},
    close: async () => {},
    start: () => {
      fixture.events.push('authority-start')
    },
  }
  const selected = selectExecutionInitialization(raw)
  const program = fixture.compose()
  await program.initialize(selected.initialize)
  await program.initialize(selected.initialize)
  expect(fixture.events.filter((id) => id === 'authority-start')).toHaveLength(1)
  expect(fixture.events.indexOf('runtime-registry')).toBeLessThan(
    fixture.events.indexOf('authority-start'),
  )
  for (const id of [
    'task-execution-recovery',
    'mr-terminal-reconcile',
    'webhook-delivery-recovery',
    'employee-upgrade-settlement',
    'hosted-targeted-resume',
  ])
    expect(fixture.events).not.toContain(id)
  const session = await runtimeSession({
    provider: 'postgresql',
    ...program.sessionOptions({
      authority: selected.authority,
      onActivationFailure: (error) => {
        throw error
      },
    }),
  })
  await session.resume({ ...lifecycle, provider: 'postgresql' })
  // RFC-633 D6 / D9: only the every-instance jobs start on a standby; everything else waits for authority.
  expect(fixture.events.filter((event) => event.startsWith('start:'))).toEqual([
    'start:observation-statistics-readers',
    'start:observation-hint-merger',
    'start:observation-version-poller',
  ])
  const fence = { epoch: 1 } as ExecutionFence
  state = { kind: 'active', fence }
  active.resolve(fence)
  await selected.authority.whenActive()
  await new Promise<void>((resolve) => setImmediate(resolve))
  for (const id of [
    'mr-terminal-reconcile',
    'webhook-delivery-recovery',
    'employee-upgrade-settlement',
    'hosted-targeted-resume',
  ])
    expect(fixture.events.indexOf(id)).toBeGreaterThan(
      fixture.events.indexOf('task-execution-recovery'),
    )
  expect(fixture.events.indexOf('hosted-targeted-resume')).toBeLessThan(
    fixture.events.indexOf('start:task-execution'),
  )
  await session.close({ reason: 'daemon-shutdown' })
})
