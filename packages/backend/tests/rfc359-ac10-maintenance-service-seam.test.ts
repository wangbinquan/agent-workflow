// RFC-359 AC-10 —— `startMaintenanceService` 的第一批覆盖。
//
// 这个文件之所以到现在才存在，是因为这个服务此前**没有注入接缝**：它直接 `import`
// 监工、自己按 provider 开准入连接，于是既没法替身也没法断言，账本上那两处
// `options.provider === 'postgresql'` 与「零覆盖」是同一件事的两面。
//
// AC-10 把「谁来装」交回装配方（`openAdmissionStore` / `startSupervisor` 两个工厂）之后，
// 分叉消失，接缝也就有了。下面锁的都是**穿过接缝的功能接线**，不是实现细节：
//   · 两个工厂拿到的是同一份 live config（装配方据它开连接 / 起监工）；
//   · 准入真的落在装配方交出的那个 store 上（`runSoon` → `enqueue`）；
//   · 监工的 delta / event 真的接回服务的回调；
//   · `stop()` 会关掉准入连接，而「没有本地连接可关」的形态（外部服务器）不会因此崩。
//
// RFC-740 F6 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, section 8.3) adds the payload cases: what each
// schedulable job stores, field by field, and that it follows the saved settings. The compiler already refuses a job
// key without a payload row; these cases see what it cannot: a misspelled optional field, a wrong source setting, a
// configuration captured once. RFC-746 adds how long the dependency environments of script nodes are kept to `worktreeGc`.
//
// RFC-747 (design §3.6) adds what the runs of the Worker come to in the daemon's counting object, from the records of the
// runs before this start on. What the records say on a real database is locked in rfc359-w8-maintenance-run-store-conformance.
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config, FailingJobKey, MaintenanceJobKey } from '@agent-workflow/shared'

import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { MAINTENANCE_PHASE } from '@/platform/background/daemonCadence'
import { MAINTENANCE_JOB_CATALOG } from '@/platform/background/maintenanceCatalog'
import {
  createMaintenanceService,
  type MaintenancePayloadSources,
  type MaintenanceServiceOptions,
} from '@/platform/background/maintenanceService'
import type { MaintenanceRunStore } from '@/platform/background/maintenanceRunStorePort'
import { createBackgroundJobOutcomes, type JobOutcomes } from '@/platform/background/jobOutcomes'
import {
  MAINTENANCE_PROTOCOL_VERSION,
  type MaintenanceWorkerDelta,
} from '@/platform/background/maintenanceProtocol'
import type { MaintenanceWorkerSupervisor } from '@/platform/background/maintenanceWorkerSupervisor'
import { eventually } from './helpers/eventually'
import {
  createConfigAppliedListeners,
  type ConfigAppliedListeners,
} from '@/platform/configuration/configAppliedListeners'
import { resetLoggerForTest, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { createLiveWriteHorizon } from '@/platform/persistence/liveWriteHorizon'

const scopedSpies = useScopedSpy()

function configFixture(settings: Partial<Config> = {}): { path: string; config: Config } {
  const dir = mkdtempSync(join(tmpdir(), 'rfc359-ac10-maintenance-'))
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(settings))
  return { path, config: loadConfig(path) }
}

interface Admission {
  readonly jobKey: string
  readonly slotKey: string
  readonly payload: Readonly<Record<string, unknown>>
}

interface Harness {
  readonly service: ReturnType<typeof createMaintenanceService>
  readonly enqueued: string[]
  readonly admissions: Admission[]
  readonly configApplied: ConfigAppliedListeners
  readonly closed: { count: number }
  readonly seams: {
    admissionConfigs: Config[]
    supervisorConfigs: Config[]
    handlers: Parameters<MaintenanceServiceOptions['startSupervisor']>[1] | null
  }
  readonly supervisorStops: { count: number }
  readonly outcomes: JobOutcomes<FailingJobKey>
}

async function startHarness(
  overrides: {
    readonly passive?: boolean
    readonly provider?: MaintenanceServiceOptions['provider']
    /** 外部服务器形态没有本地连接可关，`close` 省略。 */
    readonly withClose?: boolean
    readonly onLifecycleDelta?: MaintenanceServiceOptions['onLifecycleDelta']
    readonly onIntentQueued?: MaintenanceServiceOptions['onIntentQueued']
    /** Saved settings the service starts with; everything else keeps its default. */
    readonly settings?: Partial<Config>
    readonly payloadSources?: Partial<MaintenancePayloadSources>
    /** What the records of earlier runs answer; without it they hold no failure. */
    readonly recordedFailures?: MaintenanceRunStore['failuresSinceLastSuccess']
    readonly rollbackWindow?: MaintenanceServiceOptions['rollbackWindow']
  } = {},
): Promise<Harness> {
  const { path, config } = configFixture(overrides.settings)
  const enqueued: string[] = []
  const admissions: Admission[] = []
  const configApplied = createConfigAppliedListeners(path)
  const closed = { count: 0 }
  const supervisorStops = { count: 0 }
  const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now: Date.now })
  const seams: Harness['seams'] = {
    admissionConfigs: [],
    supervisorConfigs: [],
    handlers: null,
  }

  const store = {
    async enqueue(input: Admission) {
      enqueued.push(input.jobKey)
      admissions.push({
        jobKey: input.jobKey,
        slotKey: input.slotKey,
        payload: input.payload,
      })
      return {
        row: null as never,
        inserted: true,
        coalesced: false,
      }
    },
    async readProjection() {
      return { active: null, last: null, backlog: [] }
    },
    failuresSinceLastSuccess: overrides.recordedFailures ?? (async () => []),
  } as unknown as MaintenanceRunStore

  const supervisor: MaintenanceWorkerSupervisor = {
    wake() {},
    live: () => ({ state: 'ready', lastHeartbeatAt: null, error: null, active: null }),
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => {
      supervisorStops.count += 1
    },
  }

  const service = createMaintenanceService({
    provider: overrides.provider ?? 'sqlite',
    appHome: join(path, '..'),
    // RFC-536: the application configuration's applied listeners (a case saves settings by notifying them).
    configApplied,
    loadConfig: () => loadConfig(path),
    fileSnapshotInFlight: () => false,
    jobOutcomes: outcomes,
    payloadSources: Object.freeze({
      activeTaskIds: () => [],
      activeIntentApplyJournalIds: () => [],
      activeResourceBundleApplyIds: () => [],
      bootIntentTurnIds: () => [],
      ...overrides.payloadSources,
    }),
    openAdmissionStore: (liveConfig) => {
      seams.admissionConfigs.push(liveConfig)
      return overrides.withClose === false
        ? { store }
        : {
            store,
            close: () => {
              closed.count += 1
            },
          }
    },
    startSupervisor: (liveConfig, handlers) => {
      seams.supervisorConfigs.push(liveConfig)
      seams.handlers = handlers
      return supervisor
    },
    ...(overrides.onLifecycleDelta === undefined
      ? {}
      : { onLifecycleDelta: overrides.onLifecycleDelta }),
    ...(overrides.onIntentQueued === undefined ? {} : { onIntentQueued: overrides.onIntentQueued }),
    ...(overrides.rollbackWindow === undefined ? {} : { rollbackWindow: overrides.rollbackWindow }),
  })
  if (!overrides.passive) {
    await service.captureBootSnapshot()
    await service.start()
  }
  void config
  return { service, enqueued, admissions, configApplied, closed, seams, supervisorStops, outcomes }
}

test('两个接缝各被调用一次，并且拿到的是同一份 live config', async () => {
  const harness = await startHarness()
  try {
    expect(harness.seams.admissionConfigs).toHaveLength(1)
    expect(harness.seams.supervisorConfigs).toHaveLength(1)
    // 装配方据这份 config 开准入连接（pragma）与起监工（同一批 sqlite 参数）——
    // 两边看到的必须是**同一个对象**，不是「值相等的另一次读取」：后者在 config 于两次读取
    // 之间被改写时会让连接和 Worker 按不同参数跑。用 `toBe` 而不是 `toEqual`，因为
    // `loadConfig()` 重读一次也会得到值相等的对象——那正是这条要挡住的形态。
    expect(harness.seams.supervisorConfigs[0]).toBe(harness.seams.admissionConfigs[0]!)
    expect(harness.seams.admissionConfigs[0]!.maintenanceSchedule).toBeDefined()
  } finally {
    await harness.service.stop()
  }
})

test('准入落在装配方交出的那个 store 上：runSoon 的作业进它的 enqueue', async () => {
  const harness = await startHarness()
  try {
    harness.service.runSoon('backupPrune')
    // 只断言「它到了注入的那个 store」——同一批里还会有开机延迟作业
    // （`FIXED_MAINTENANCE_JOB_SPECS` 的 `bootDelayMs` 那几条，本身也穿这条接缝），
    // 锁死整个集合等于把作业目录抄进这个文件。
    expect(
      await eventually(
        async () => harness.enqueued,
        (jobs) => jobs.includes('backupPrune'),
        { what: 'maintenance admission reaching the injected store' },
      ),
    ).toContain('backupPrune')
  } finally {
    await harness.service.stop()
  }
})

test('监工交回的 delta / event 接到服务的回调上', async () => {
  const alerts: MaintenanceWorkerDelta[] = []
  const intentSessions: string[][] = []
  const harness = await startHarness({
    onLifecycleDelta: (delta) => alerts.push(delta),
    onIntentQueued: (sessionIds) => intentSessions.push([...sessionIds]),
  })
  try {
    const handlers = harness.seams.handlers
    expect(handlers).not.toBeNull()
    handlers!.onDelta('run-1', 'lifecycleInvariants', {
      kind: 'lifecycle-alerts',
      alerts: [],
      resolvedTaskIds: [],
    } as unknown as MaintenanceWorkerDelta)
    handlers!.onDelta('run-2', 'intentRecovery', {
      kind: 'intent-queued',
      sessionIds: ['ses-1', 'ses-2'],
    } as unknown as MaintenanceWorkerDelta)
    expect(alerts).toHaveLength(1)
    expect(intentSessions).toEqual([['ses-1', 'ses-2']])
  } finally {
    await harness.service.stop()
  }
})

test('stop() 关掉准入连接并停掉监工；没有本地连接可关的形态照样停得下来', async () => {
  const local = await startHarness()
  await local.service.stop()
  expect(local.closed.count).toBe(1)
  expect(local.supervisorStops.count).toBe(1)

  // 外部服务器形态：store 组在已验证代上，没有本地连接，`close` 整个省略。
  // 这一条锁的就是「省略不等于崩」——`admissionStore.close?.()` 的那个可选调用。
  const remote = await startHarness({ provider: 'postgresql', withClose: false })
  await remote.service.stop()
  expect(remote.closed.count).toBe(0)
  expect(remote.supervisorStops.count).toBe(1)
})

test('stop() 幂等：重复调用只停一次监工、只关一次连接', async () => {
  const harness = await startHarness()
  await harness.service.stop()
  await harness.service.stop()
  expect(harness.closed.count).toBe(1)
  expect(harness.supervisorStops.count).toBe(1)
})

// RFC-379: frozen construction must not open a connection, create a Worker or arm timers.
test('passive maintenance is idle until snapshot and explicit start', async () => {
  const intervals = scopedSpies.spy(globalThis, 'setInterval')
  const timers = scopedSpies.spy(globalThis, 'setTimeout')
  const harness = await startHarness({ passive: true })
  expect(intervals).not.toHaveBeenCalled()
  expect(timers).not.toHaveBeenCalled()
  intervals.mockRestore()
  timers.mockRestore()
  const service = harness.service as ReturnType<typeof createMaintenanceService>
  expect(harness.seams.admissionConfigs).toEqual([])
  expect(harness.seams.supervisorConfigs).toEqual([])
  expect(service.status().worker.state).toBe('stopped')
  expect(service.status().eventLoop?.sampleCount).toBe(0)
  expect(harness.enqueued).toEqual([])
  await expect(service.start()).rejects.toThrow('maintenance-boot-snapshot-missing')
  await service.captureBootSnapshot()
  expect(harness.seams.supervisorConfigs).toEqual([])
  try {
    await service.start()
    await service.start()
    expect(harness.seams.supervisorConfigs).toHaveLength(1)
    expect(service.status().worker.state).toBe('ready')
  } finally {
    await service.stop()
  }
})

// --- RFC-740 F6: what each job stores -------------------------------------------------------------------------------

/** `runSoon` admissions only: the service admits an `intentRecovery` of its own right after it starts (`boot:`). */
function immediateAdmissions(harness: Harness): Admission[] {
  return harness.admissions.filter(({ slotKey }) => slotKey.startsWith('immediate:'))
}

/** A failed admission reaches no store and leaves no run record: the log line is the only place it shows. */
function captureAdmissionFailures(): string[] {
  const failures: string[] = []
  resetLoggerForTest()
  setLoggerStdoutWriterForTest((line) => {
    if (line.includes('maintenance admission failed')) failures.push(line)
  })
  return failures
}

/** Waits for `count` admissions that `select` picks, or for the first failure, so a refused payload is named at once. */
async function admitted(
  select: () => Admission[],
  count: number,
  failures: readonly string[],
): Promise<Admission[]> {
  const { rows } = await eventually(
    async () => ({ rows: select(), failed: [...failures] }),
    ({ rows, failed }) => rows.length >= count || failed.length > 0,
    { what: `${String(count)} maintenance admission(s)` },
  )
  expect(failures).toEqual([])
  return rows
}

function payloadOf(rows: readonly Admission[], job: MaintenanceJobKey): Admission['payload'] {
  const found = rows.filter(({ jobKey }) => jobKey === job)
  expect(found.map(({ jobKey }) => jobKey)).toEqual([job])
  return found[0]!.payload
}

const TWO_HOURS_MS = 7_200_000

/** Every value differs from its default and from every other value, so a swapped source shows. */
const DISTINCT_SETTINGS: Partial<Config> = {
  worktreeAutoGc: { enabled: true, olderThanDays: 11, onlyMerged: true },
  gitCloneTimeoutMs: 120_012,
  webhookDeliveryBodyRetentionDays: 13,
  webhookDeliveryRowRetentionDays: 14,
  eventsArchiveThresholds: {
    perNodeRunRows: 15_015,
    globalRows: 16_016,
    perNodeRunBytes: 17_017,
    globalBytes: 18_018,
  },
  eventStreamRetentionDays: 19,
  webhookTriggerFiresRetentionDays: 20,
  taskArchive: { enabled: true, retentionDays: 21, maxTreesPerSweep: 22 },
  backupRetentionCount: 23,
  backupRetentionDays: 24,
  backupMaxTotalBytes: 25_025,
  backupProtectedKeepCount: 26,
  intentBuilderScratchRetentionHours: 27,
  tokenAuditRetentionDays: 28,
  scriptEnvTtlDays: 29,
  scriptDepsInstallTimeoutMs: 30_030,
}

const DISTINCT_SOURCES: MaintenancePayloadSources = {
  activeTaskIds: async () => ['task-b', 'task-a'],
  activeIntentApplyJournalIds: () => ['journal-1'],
  activeResourceBundleApplyIds: async () => ['bundle-1', 'bundle-2'],
  bootIntentTurnIds: () => ['turn-1', 'turn-2'],
}

/**
 * Written by hand from the settings above, never derived from the implementation. `lifecycleInvariants` depends on the
 * clock and is asserted apart; `humanGateRecovery` is in no catalog and cannot be admitted, only the compiler holds it.
 */
const EXPECTED_PAYLOADS: Record<
  Exclude<MaintenanceJobKey, 'humanGateRecovery' | 'lifecycleInvariants'>,
  Readonly<Record<string, unknown>>
> = {
  worktreeGc: {
    worktreeAutoGc: { enabled: true, olderThanDays: 11, onlyMerged: true },
    gitCloneTimeoutMs: 120_012,
    scriptEnvironments: { ttlDays: 29, installTimeoutMs: 30_030 },
    activeTaskIds: ['task-b', 'task-a'],
  },
  webhookDeliveryGc: { bodyRetentionDays: 13, rowRetentionDays: 14 },
  eventsArchive: {
    eventsArchiveThresholds: {
      perNodeRunRows: 15_015,
      globalRows: 16_016,
      perNodeRunBytes: 17_017,
      globalBytes: 18_018,
    },
  },
  retentionSweep: { eventStreamRetentionDays: 19, webhookTriggerFiresRetentionDays: 20 },
  taskArchive: { enabled: true, retentionDays: 21, maxTreesPerSweep: 22 },
  backupPrune: {
    retentionCount: 23,
    retentionDays: 24,
    maxTotalBytes: 25_025,
    protectedKeepCount: 26,
  },
  pluginGenerationGc: {},
  developmentUploadGc: {},
  developmentRetentionSweep: {},
  employeeInputGc: {},
  intentScratchGc: { retentionHours: 27 },
  tokenAuditGc: { retentionDays: 28 },
  workspaceRecovery: { activeTaskIds: ['task-b', 'task-a'] },
  intentRecovery: {
    activeIntentApplyJournalIds: ['journal-1'],
    activeBundleApplyIds: ['bundle-1', 'bundle-2'],
    recoverTurnIds: [],
    recoverTurns: false,
  },
  stuckTaskDetector: {},
  hostedObjectRecovery: {},
  walCheckpoint: {},
}

test('RFC-740: every schedulable job stores the payload its settings and live lists say, field by field', async () => {
  const failures = captureAdmissionFailures()
  const harness = await startHarness({
    settings: DISTINCT_SETTINGS,
    payloadSources: DISTINCT_SOURCES,
  })
  try {
    const before = Date.now()
    for (const { key } of MAINTENANCE_JOB_CATALOG) harness.service.runSoon(key)
    const rows = await admitted(() => immediateAdmissions(harness), 18, failures)
    const after = Date.now()

    expect(rows.map(({ jobKey }) => jobKey).sort()).toEqual(
      [...Object.keys(EXPECTED_PAYLOADS), 'lifecycleInvariants'].sort(),
    )
    const stored = Object.fromEntries(rows.map(({ jobKey, payload }) => [jobKey, payload]))
    const { lifecycleInvariants, ...others } = stored
    expect(others).toEqual(EXPECTED_PAYLOADS)

    // Without a scope of its own the scan covers the last two hours, counted from the moment of the admission.
    const { scope, ...rest } = lifecycleInvariants as { scope: { since: number } }
    expect(rest).toEqual({})
    expect(Object.keys(scope)).toEqual(['since'])
    expect(scope.since).toBeGreaterThanOrEqual(before - TWO_HOURS_MS)
    expect(scope.since).toBeLessThanOrEqual(after - TWO_HOURS_MS)
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

test('RFC-740: an optional setting nobody set leaves its field out or takes the documented default', async () => {
  const failures = captureAdmissionFailures()
  const harness = await startHarness()
  try {
    for (const job of ['worktreeGc', 'intentScratchGc', 'tokenAuditGc'] as const) {
      harness.service.runSoon(job)
    }
    const rows = await admitted(() => immediateAdmissions(harness), 3, failures)
    const worktreeGc = payloadOf(rows, 'worktreeGc')
    // `toEqual` treats a field that is `undefined` as absent; the stored row must not have the field at all.
    expect(Object.hasOwn(worktreeGc, 'gitCloneTimeoutMs')).toBe(false)
    expect(worktreeGc).toEqual({
      worktreeAutoGc: { enabled: false },
      scriptEnvironments: { ttlDays: 30, installTimeoutMs: 600_000 },
      activeTaskIds: [],
    })
    expect(payloadOf(rows, 'intentScratchGc')).toEqual({ retentionHours: 24 })
    expect(payloadOf(rows, 'tokenAuditGc')).toEqual({ retentionDays: 90 })
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

test('RFC-746: a configuration that keeps script environments longer than the page allows, or for ever, still gets its cleanup', async () => {
  // Written by hand into the file, 10000 has always been read. Refused in the payload, it would stop the whole cleanup of
  // workspaces, not only this step.
  for (const scriptEnvTtlDays of [10_000, 0]) {
    const failures = captureAdmissionFailures()
    const harness = await startHarness({ settings: { scriptEnvTtlDays } })
    try {
      harness.service.runSoon('worktreeGc')
      const rows = await admitted(() => immediateAdmissions(harness), 1, failures)
      expect(payloadOf(rows, 'worktreeGc').scriptEnvironments).toEqual({
        ttlDays: scriptEnvTtlDays,
        installTimeoutMs: 600_000,
      })
    } finally {
      await harness.service.stop()
      resetLoggerForTest()
    }
  }
})

test('RFC-740: after the settings are saved the next admission uses the new values', async () => {
  const failures = captureAdmissionFailures()
  const harness = await startHarness({ settings: DISTINCT_SETTINGS })
  try {
    harness.service.runSoon('backupPrune')
    await admitted(() => immediateAdmissions(harness), 1, failures)
    await harness.configApplied.notify({
      ...harness.seams.supervisorConfigs[0]!,
      backupRetentionCount: 31,
      backupProtectedKeepCount: 32,
    })
    harness.service.runSoon('backupPrune')
    const rows = await admitted(() => immediateAdmissions(harness), 2, failures)
    expect(rows.map(({ payload }) => payload)).toEqual([
      { retentionCount: 23, retentionDays: 24, maxTotalBytes: 25_025, protectedKeepCount: 26 },
      { retentionCount: 31, retentionDays: 24, maxTotalBytes: 25_025, protectedKeepCount: 32 },
    ])
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

interface ArmedTimer {
  readonly fire: () => void
  readonly delayMs: number | undefined
}

/**
 * Starts a passive service with every timer recorded and armed without its callback: no boot job and no periodic tick
 * runs by itself, a case fires the one it is about, and `stop()` still gets real handles to clear.
 */
async function startRecordingTimers(harness: Harness): Promise<readonly ArmedTimer[]> {
  const armed: ArmedTimer[] = []
  const realSetTimeout = globalThis.setTimeout
  const timers = scopedSpies.spy(globalThis, 'setTimeout')
  timers.mockImplementation(((fire: () => void, delayMs?: number) => {
    armed.push({ fire, delayMs })
    return realSetTimeout(() => undefined, delayMs)
  }) as unknown as typeof setTimeout)
  await harness.service.start()
  timers.mockRestore()
  return armed
}

test('RFC-740: the boot pass scans every invariant and recovers the intent turns of the boot snapshot', async () => {
  const failures = captureAdmissionFailures()
  const harness = await startHarness({ passive: true, payloadSources: DISTINCT_SOURCES })
  try {
    await harness.service.captureBootSnapshot()
    const armed = await startRecordingTimers(harness)
    expect(harness.admissions).toEqual([])

    // The boot jobs are armed after the cleanup schedule, whose delays follow the clock: take the last of each delay.
    for (const delayMs of [0, 5_000]) {
      const boot = armed.filter((timer) => timer.delayMs === delayMs).at(-1)
      expect(boot).toBeDefined()
      boot!.fire()
    }
    const rows = await admitted(() => harness.admissions, 2, failures)
    expect(rows).toHaveLength(2)
    expect(rows.every(({ slotKey }) => slotKey.startsWith('boot:'))).toBe(true)
    expect(payloadOf(rows, 'intentRecovery')).toEqual({
      activeIntentApplyJournalIds: ['journal-1'],
      activeBundleApplyIds: ['bundle-1', 'bundle-2'],
      recoverTurnIds: ['turn-1', 'turn-2'],
      recoverTurns: false,
    })
    expect(payloadOf(rows, 'lifecycleInvariants')).toEqual({ scope: { all: true } })
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

test('RFC-740: the hourly invariant scan covers the last two hours, counted from its own tick', async () => {
  const failures = captureAdmissionFailures()
  const harness = await startHarness({ passive: true })
  try {
    await harness.service.captureBootSnapshot()
    const armed = await startRecordingTimers(harness)
    // The hourly tick hands its own scope to the admission, so the `runSoon` case above does not see this window.
    // The fixed jobs are armed after the cleanup schedule, whose delays follow the clock: take the last of the delay.
    const hourly = armed
      .filter((timer) => timer.delayMs === MAINTENANCE_PHASE.lifecycleInvariants)
      .at(-1)
    expect(hourly).toBeDefined()
    const before = Date.now()
    hourly!.fire()
    const after = Date.now()
    const rows = await admitted(() => harness.admissions, 1, failures)
    expect(rows.map(({ jobKey }) => jobKey)).toEqual(['lifecycleInvariants'])
    expect(rows[0]!.slotKey.startsWith('fixed:')).toBe(true)
    const { scope, ...rest } = rows[0]!.payload as { scope: { since: number } }
    expect(rest).toEqual({})
    expect(Object.keys(scope)).toEqual(['since'])
    expect(scope.since).toBeGreaterThanOrEqual(before - TWO_HOURS_MS)
    expect(scope.since).toBeLessThanOrEqual(after - TWO_HOURS_MS)
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

test('RFC-740: a live list that cannot be read fails that one admission and no other', async () => {
  const failures = captureAdmissionFailures()
  let reads = 0
  const harness = await startHarness({
    payloadSources: {
      activeTaskIds: () => {
        reads += 1
        if (reads === 1) throw new Error('active-tasks-unreadable')
        return ['task-c']
      },
    },
  })
  try {
    expect(() => harness.service.runSoon('worktreeGc')).not.toThrow()
    await eventually(
      async () => [...failures],
      (lines) => lines.length > 0,
      { what: 'the failed maintenance admission' },
    )
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('job=worktreeGc')
    expect(failures[0]).toContain('active-tasks-unreadable')
    expect(immediateAdmissions(harness)).toEqual([])

    // The same job is admitted as soon as the list can be read again, and the others never noticed.
    harness.service.runSoon('backupPrune')
    harness.service.runSoon('worktreeGc')
    const rows = await eventually(
      async () => immediateAdmissions(harness),
      (admissions) => admissions.length >= 2,
      { what: 'the admissions after the failed one' },
    )
    expect(rows.map(({ jobKey }) => jobKey).sort()).toEqual(['backupPrune', 'worktreeGc'])
    expect(payloadOf(rows, 'worktreeGc').activeTaskIds).toEqual(['task-c'])
    expect(failures).toHaveLength(1)
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

// --- RFC-747: what the runs come to ---------------------------------------------------------------------------------

/** What the records say about a job whose last runs failed. */
const recorded = (jobKey: MaintenanceJobKey, failures: number) => ({
  jobKey,
  failures,
  firstFailedAt: 1_000,
  lastFailedAt: 1_000 * failures,
  reason: { code: 'job-failed', message: 'as the record has it' },
})

/** The Worker tells of a run that has ended. */
function runEnded(
  harness: Harness,
  job: MaintenanceJobKey,
  outcome: 'succeeded' | 'failed' | 'deferred',
): void {
  harness.seams.handlers!.onEvent({
    type: 'completed',
    version: MAINTENANCE_PROTOCOL_VERSION,
    runId: `a run of ${job}`,
    job,
    outcome,
    counters: {},
    delta: { kind: 'none' },
    finishedAt: Date.now(),
    ...(outcome === 'failed' ? { errorCode: 'EACCES', errorMessage: 'permission denied' } : {}),
  })
}

/** How often each job has failed. All that lies between the stand-ins and the count are promises: one turn settles them. */
async function counted(harness: Harness): Promise<Record<string, number>> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  return Object.fromEntries(harness.outcomes.failing().map(({ job, failures }) => [job, failures]))
}

test('RFC-747: counting goes on from the records of the runs before this start, each job for itself', async () => {
  const harness = await startHarness({
    recordedFailures: async () => [recorded('taskArchive', 2), recorded('backupPrune', 1)],
  })
  try {
    expect(await counted(harness)).toEqual({ taskArchive: 2, backupPrune: 1 })

    runEnded(harness, 'taskArchive', 'failed')
    // A job that works says nothing about the others, and a run that goes on in its next slice has not ended.
    runEnded(harness, 'eventsArchive', 'succeeded')
    runEnded(harness, 'taskArchive', 'deferred')
    expect(await counted(harness)).toEqual({ taskArchive: 3, backupPrune: 1 })
    expect(harness.outcomes.failing().find(({ job }) => job === 'taskArchive')).toMatchObject({
      firstFailedAt: 1_000,
      reason: { code: 'EACCES', message: 'permission denied' },
    })

    runEnded(harness, 'taskArchive', 'succeeded')
    expect(await counted(harness)).toEqual({ backupPrune: 1 })
  } finally {
    await harness.service.stop()
  }
})

test('RFC-747: a run that ends while the records are being read is added to them', async () => {
  let answer!: (rows: ReturnType<typeof recorded>[]) => void
  const harness = await startHarness({
    recordedFailures: () => new Promise((resolve) => (answer = resolve)),
  })
  try {
    runEnded(harness, 'taskArchive', 'failed')
    runEnded(harness, 'backupPrune', 'succeeded')
    expect(await counted(harness)).toEqual({})
    answer([recorded('taskArchive', 2), recorded('backupPrune', 5)])
    expect(await counted(harness)).toEqual({ taskArchive: 3 })
  } finally {
    await harness.service.stop()
  }
})

test('RFC-747: records that cannot be read stop nothing; the log says so and counting starts at zero', async () => {
  const lines: string[] = []
  resetLoggerForTest()
  setLoggerStdoutWriterForTest((line) => {
    if (line.includes('counting starts now')) lines.push(line)
  })
  const harness = await startHarness({
    recordedFailures: async () => {
      throw new Error('no such table')
    },
  })
  try {
    expect(await counted(harness)).toEqual({})
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('no such table')
    expect(harness.service.status().worker.state).toBe('ready')
    runEnded(harness, 'taskArchive', 'failed')
    expect(await counted(harness)).toEqual({ taskArchive: 1 })
  } finally {
    await harness.service.stop()
    resetLoggerForTest()
  }
})

test('RFC-747: a checkpoint that is switched off fails at nothing, whatever its records or its last run say', async () => {
  const recordedFailures = async () => [recorded('walCheckpoint', 4)]
  const off = await startHarness({ settings: { walCheckpointIntervalMs: 0 }, recordedFailures })
  try {
    runEnded(off, 'walCheckpoint', 'failed')
    expect(await counted(off)).toEqual({})
  } finally {
    await off.service.stop()
  }

  const on = await startHarness({ recordedFailures })
  try {
    expect(await counted(on)).toEqual({ walCheckpoint: 4 })
    await on.configApplied.notify({
      ...on.seams.supervisorConfigs[0]!,
      walCheckpointIntervalMs: 0,
    })
    expect(await counted(on)).toEqual({})
  } finally {
    await on.service.stop()
  }
})

test('RFC-747: a service that resumes counts from the records again', async () => {
  let rows = [recorded('taskArchive', 2)]
  const harness = await startHarness({ recordedFailures: async () => rows })
  try {
    expect(await counted(harness)).toEqual({ taskArchive: 2 })
    // Two runs ended while the service was being paused; nobody was told.
    await harness.service.pause()
    rows = [recorded('backupPrune', 1)]
    await harness.service.resume()
    expect(await counted(harness)).toEqual({ backupPrune: 1 })
  } finally {
    await harness.service.stop()
  }
})

test('RFC-747: while a database change can still be undone, what was counted before it stands', async () => {
  const rollbackWindow = createLiveWriteHorizon({ rollbackWindow: true })
  const harness = await startHarness({
    rollbackWindow,
    recordedFailures: async () => [recorded('backupPrune', 1)],
  })
  try {
    // By the service on the database before.
    harness.outcomes.seed('taskArchive', recorded('taskArchive', 2))
    expect(await counted(harness)).toEqual({ taskArchive: 2 })
    rollbackWindow.closeWindow('finalized')
    expect(await counted(harness)).toEqual({ backupPrune: 1 })
  } finally {
    await harness.service.stop()
  }
})
