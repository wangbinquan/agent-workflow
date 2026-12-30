import {
  MaintenanceJobKeySchema,
  type Config,
  type MaintenanceJobClass,
  type MaintenanceJobKey,
  type MaintenanceStatus,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'

import { retryableSqliteWriteErrorCode } from '@/platform/persistence/sqliteWriteRetry'
import type { MaintenanceRunStore } from './maintenanceRunStorePort'
import type { ConfigAppliedListeners } from '@/platform/configuration/configAppliedListeners'
import {
  startMaintenanceTicker,
  type MaintenanceTickerHandle,
} from '@/platform/background/maintenanceTicker'
import { createLogger } from '@/platform/logging/logger'
import { FIXED_MAINTENANCE_JOB_SPECS, maintenanceJobSpec } from './maintenanceCatalog'
import { parseMaintenanceJobPayload, type MaintenanceJobPayload } from './maintenanceJobPayload'
import type { MaintenanceWorkerDelta, MaintenanceWorkerEvent } from './maintenanceProtocol'
import { startMaintenanceScheduleCoordinator, type CleanupSlot } from './maintenanceSchedule'
import type { MaintenanceWorkerSupervisor } from './maintenanceWorkerSupervisor'
import { databaseProviderTraits } from '@/platform/persistence/providerTraits'
import type { LiveWriteHorizon } from '@/platform/persistence/liveWriteHorizon'
import type { DatabaseProvider } from '@/platform/persistence/schemaContract'
import type { JobOutcomeReports } from './jobOutcomes'

const log = createLogger('maintenance-service')
const CHECKPOINT_SUPERVISOR_MS = 60_000
const ADMISSION_MAX_RETRY_DELAY_MS = 30_000
const EVENT_LOOP_SAMPLE_MS = 50
const EVENT_LOOP_WINDOW_MS = 30_000
/**
 * 只记真正的冻结：正常运行的间隔是采样周期上下几毫秒，一秒是三个数量级之外。
 *
 * 做归因时可以用 `AGENT_WORKFLOW_EVENT_LOOP_STALL_LOG_MS` 临时调低——一次大迁移里的
 * 亚秒级停顿默认不会留下任何痕迹，而 `/api/maintenance/status` 只给滚动窗口的最大值，
 * 事后无从对齐。取值被夹在 [采样周期×2, 60s]，写错也不会把日志刷成噪声。
 */
const EVENT_LOOP_STALL_LOG_MS = eventLoopStallLogThreshold(process.env)

export function eventLoopStallLogThreshold(
  env: Readonly<Record<string, string | undefined>>,
): number {
  const raw = Number(env.AGENT_WORKFLOW_EVENT_LOOP_STALL_LOG_MS)
  if (!Number.isFinite(raw)) return 1_000
  return Math.min(60_000, Math.max(EVENT_LOOP_SAMPLE_MS * 2, Math.round(raw)))
}

/** Nothing runs `humanGateRecovery` any more: rows of an older version may hold it, and it has nothing to count. */
type CountedMaintenanceJobKey = Exclude<MaintenanceJobKey, 'humanGateRecovery'>
const COUNTED_MAINTENANCE_JOBS = MaintenanceJobKeySchema.exclude(['humanGateRecovery']).options
const isCounted = (job: MaintenanceJobKey): job is CountedMaintenanceJobKey =>
  job !== 'humanGateRecovery'

interface MaintenanceServiceCommonOptions {
  readonly appHome: string
  /** RFC-536: the application configuration's applied listeners (the schedule follows saved settings). */
  readonly configApplied: Pick<ConfigAppliedListeners, 'register'>
  readonly loadConfig: () => Config
  /**
   * 「此刻是否正在对这个库做**文件级**快照」——正在做就别发 WAL checkpoint，两者会抢同一份文件。
   *
   * RFC-359 AC-10：原来写成 `options.provider !== 'postgresql' && isDbSnapshotInProgress()`，
   * 并且让这个中立的后台服务直接 import 了 `platform/persistence/sqlite/systemProviderBackup`。
   * 答案由**装配方**给（它本来就知道自己在装哪个 provider）：
   * SQLite 侧给会话库的快照计数器（RFC-539：`fileSnapshotTrackerOf(db).inFlight`；此前是进程级的
   * `isDbSnapshotInProgress`），外部服务器侧给 `() => false`——它的存储在服务端，
   * 根本没有「本地文件快照」这回事，所以恒为 false 与原行为逐字一致（PG 原本就从不因此跳过）。
   */
  readonly fileSnapshotInFlight: () => boolean
  readonly onLifecycleDelta?: (
    delta: Extract<MaintenanceWorkerDelta, { kind: 'lifecycle-alerts' }>,
  ) => void
  readonly onIntentQueued?: (sessionIds: readonly string[]) => void
  /** RFC-747: the daemon's counting object; every job of the Worker is counted in it under its own name. */
  readonly jobOutcomes: Omit<JobOutcomeReports<CountedMaintenanceJobKey>, 'pieceFailed'>
  /**
   * RFC-714: the serving provider runtime's rollback window (a moved-in generation before its first counted write,
   * finalize or rollback). While it is open the service does not start at all — no admission, no Worker, no run record,
   * no file touched: maintenance deletes worktrees, backups and plugin generation directories and archives events and
   * tasks to files the source still references after a rollback. It starts when the window closes (its boot passes
   * and cadence count from then); a window closed by a rollback never starts it (that composition is being retired).
   */
  readonly rollbackWindow?: Pick<LiveWriteHorizon, 'rollbackWindowOpen' | 'onWindowClosed'>
}

export interface MaintenancePayloadSources {
  readonly activeTaskIds: () => Promise<readonly string[]> | readonly string[]
  readonly activeIntentApplyJournalIds: () => Promise<readonly string[]> | readonly string[]
  readonly activeResourceBundleApplyIds: () => Promise<readonly string[]> | readonly string[]
  /** Capture before HTTP admission opens; later scans would misclassify fresh turns as boot orphans. */
  readonly bootIntentTurnIds: () => Promise<readonly string[]> | readonly string[]
}

/**
 * 装配方交出的「准入存储从哪来」。SQLite 侧自带一条**短等待**本地连接（见调用点）并负责
 * 关闭；外部服务器侧直接给已验证代上组好的 store，没有本地连接可关，`close` 省略。
 */
export interface MaintenanceAdmissionStore {
  readonly store: MaintenanceRunStore
  readonly close?: () => void
}

/**
 * RFC-359 AC-10：这里原来是一个**按 provider 字面量判别的联合**，服务体内因此问了两次
 * `options.provider === 'postgresql'`——一次决定准入存储怎么来，一次决定 Worker 监工怎么起。
 * 判别联合确实能把字段收窄出来，但「谁来装」这件事本来就该由**装配方**回答一次，而不是
 * 把两套装配参数一起塞进来、让服务自己挑。
 *
 * 改成交答案：`openAdmissionStore` / `startSupervisor` 两个工厂由装配方给（两个调用点本来
 * 就各自知道自己在装哪个 provider）。`provider` 字段保留，但只作 traits 查表用
 * （`databaseProviderTraits(...).classifyRetryable`），不再有任何分支读它。
 *
 * 顺带这是这个服务的**第一个注入接缝**：此前它直接 `import` 监工，既没法替身也没法断言，
 * 这正是它零覆盖的原因——加接缝和消分叉本来就是同一件事。
 */
export type MaintenanceServiceOptions = MaintenanceServiceCommonOptions &
  Readonly<{
    provider: DatabaseProvider
    payloadSources: MaintenancePayloadSources
    openAdmissionStore: (config: Config) => MaintenanceAdmissionStore
    startSupervisor: (
      config: Config,
      handlers: {
        readonly onDelta: (
          runId: string,
          job: MaintenanceJobKey,
          delta: MaintenanceWorkerDelta,
        ) => void
        readonly onEvent: (event: MaintenanceWorkerEvent) => void
      },
    ) => MaintenanceWorkerSupervisor
  }>

export interface MaintenanceService {
  readonly captureBootSnapshot: () => Promise<void>
  readonly start: () => Promise<void>
  readonly status: () => MaintenanceStatus
  readonly reconfigure: () => void
  readonly runSoon: (job: MaintenanceJobKey) => void
  /** Fence new durable admissions and drain the active Worker slice. */
  readonly pause: () => Promise<void>
  /** Start a fresh Worker generation and replay admissions deferred by pause. */
  readonly resume: () => Promise<void>
  readonly stop: () => Promise<void>
}

interface MaintenanceAdmissionInput {
  readonly job: MaintenanceJobKey
  readonly jobClass: MaintenanceJobClass
  readonly slot: CleanupSlot
  readonly payload?: unknown
}

interface MaintenanceAdmissionTimerApi {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

interface MaintenanceAdmissionController {
  admit(input: MaintenanceAdmissionInput): void
  pause(): Promise<void>
  resume(): void
  stop(): Promise<void>
}

/**
 * Keeps a schedule slot alive across transient SQLite writer contention without
 * ever waiting on the request-serving connection. One retry chain exists per
 * exact job/slot and backs off to a 30 second ceiling until admission succeeds
 * or the daemon stops.
 */
export function createMaintenanceAdmissionController(options: {
  readonly store: Pick<MaintenanceRunStore, 'enqueue'>
  readonly payloadFor: (job: MaintenanceJobKey) => Promise<unknown> | unknown
  readonly wake: () => void
  readonly now?: () => number
  readonly makeId?: () => string
  readonly timers?: MaintenanceAdmissionTimerApi
  readonly onDeferred?: (input: {
    job: MaintenanceJobKey
    attempt: number
    delayMs: number
    contentionCode: string
  }) => void
  readonly classifyRetryable?: (error: unknown) => string | undefined
  readonly onAdmitted?: () => void
  readonly onFailed?: (input: { job: MaintenanceJobKey; error: unknown }) => void
}): MaintenanceAdmissionController {
  const now = options.now ?? Date.now
  const makeId = options.makeId ?? ulid
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  }
  interface PendingAdmission {
    readonly input: MaintenanceAdmissionInput
    payload: Readonly<Record<string, unknown>> | null
    attempt: number
    handle: ReturnType<typeof setTimeout> | null
  }
  const pending = new Map<string, PendingAdmission>()
  const inFlight = new Set<Promise<void>>()
  let paused = false
  let stopped = false

  const classifyRetryable =
    options.classifyRetryable ?? ((error: unknown) => retryableSqliteWriteErrorCode(error))

  const track = (promise: Promise<void>): void => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise))
  }

  const tryAdmission = async (key: string, entry: PendingAdmission): Promise<void> => {
    if (stopped || paused || pending.get(key) !== entry || entry.payload === null) return
    try {
      const receipt = await options.store.enqueue({
        id: makeId(),
        jobKey: entry.input.job,
        jobClass: entry.input.jobClass,
        slotKey: entry.input.slot.slotKey,
        cycleKey: entry.input.slot.cycleKey,
        payload: entry.payload,
        scheduledAt: entry.input.slot.scheduledAt,
        now: now(),
      })
      if (pending.get(key) === entry) pending.delete(key)
      options.onAdmitted?.()
      if (!paused && !stopped && (receipt.inserted || receipt.coalesced)) options.wake()
    } catch (error) {
      const contentionCode = classifyRetryable(error)
      if (contentionCode === undefined) {
        if (pending.get(key) === entry) pending.delete(key)
        options.onFailed?.({ job: entry.input.job, error })
        return
      }
      const delayMs = Math.min(ADMISSION_MAX_RETRY_DELAY_MS, 250 * 2 ** Math.min(entry.attempt, 7))
      entry.attempt += 1
      options.onDeferred?.({
        job: entry.input.job,
        attempt: entry.attempt,
        delayMs,
        contentionCode,
      })
      if (paused || stopped || pending.get(key) !== entry) return
      const handle = timers.setTimeout(() => {
        entry.handle = null
        track(tryAdmission(key, entry))
      }, delayMs)
      handle.unref?.()
      entry.handle = handle
    }
  }

  return {
    admit(input) {
      if (stopped) return
      const key = `${input.job}\u0000${input.slot.slotKey}`
      if (pending.has(key)) return
      const entry: PendingAdmission = { input, payload: null, attempt: 0, handle: null }
      pending.set(key, entry)
      const resolution = Promise.resolve(
        input.payload === undefined ? options.payloadFor(input.job) : input.payload,
      )
        .then(
          (value) =>
            parseMaintenanceJobPayload(input.job, value) as Readonly<Record<string, unknown>>,
        )
        .then(async (payload) => {
          if (pending.get(key) !== entry || stopped) return
          entry.payload = payload
          await tryAdmission(key, entry)
        })
        .catch((error: unknown) => {
          if (pending.get(key) === entry) pending.delete(key)
          options.onFailed?.({ job: input.job, error })
        })
      track(resolution)
    },
    async pause() {
      if (stopped || paused) {
        await Promise.allSettled([...inFlight])
        return
      }
      paused = true
      for (const entry of pending.values()) {
        if (entry.handle !== null) timers.clearTimeout(entry.handle)
        entry.handle = null
      }
      await Promise.allSettled([...inFlight])
    },
    resume() {
      if (stopped || !paused) return
      paused = false
      for (const [key, entry] of pending) {
        if (entry.payload !== null && entry.handle === null) track(tryAdmission(key, entry))
      }
    },
    async stop() {
      if (stopped) {
        await Promise.allSettled([...inFlight])
        return
      }
      stopped = true
      paused = false
      for (const entry of pending.values()) {
        if (entry.handle !== null) timers.clearTimeout(entry.handle)
      }
      pending.clear()
      await Promise.allSettled([...inFlight])
    },
  }
}

function parseCounters(value: string): Record<string, number> {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === 'number' && Number.isFinite(entry[1]),
      ),
    )
  } catch {
    return {}
  }
}

function fixedSlot(job: MaintenanceJobKey, intervalMs: number, now: number): CleanupSlot {
  const scheduledAt = Math.floor(now / intervalMs) * intervalMs
  return {
    scheduledAt,
    slotKey: `fixed:${Math.floor(scheduledAt / intervalMs)}`,
    cycleKey: `fixed:${job}:${Math.floor(scheduledAt / intervalMs)}`,
  }
}

/** RFC-379: construction owns no timers, connections, snapshots or Workers. */
export function createMaintenanceService(options: MaintenanceServiceOptions): MaintenanceService {
  let running: ReturnType<typeof startMaintenanceService> | undefined
  let snapshot: readonly string[] | undefined
  let stopped = false
  // RFC-714: started while the rollback window was open — the real start waits for the window to close.
  let deferred = false
  let paused = false
  let startWhenResumed = false
  const startNow = (): void => {
    if (snapshot === undefined) throw new Error('maintenance-boot-snapshot-missing')
    running = startMaintenanceService(options, snapshot)
  }
  return {
    async captureBootSnapshot() {
      snapshot ??= await options.payloadSources.bootIntentTurnIds()
    },
    async start() {
      if (stopped) throw new Error('maintenance-service-stopped')
      if (running !== undefined || deferred) return
      if (snapshot === undefined) throw new Error('maintenance-boot-snapshot-missing')
      const window = options.rollbackWindow
      if (window?.rollbackWindowOpen() === true) {
        deferred = true
        log.info('maintenance deferred while the rollback window is open')
        window.onWindowClosed((reason) => {
          deferred = false
          if (stopped || reason === 'rolled-back' || reason === 'stopped') return
          if (paused) {
            startWhenResumed = true
            return
          }
          log.info('maintenance starting: the rollback window closed', { reason })
          try {
            startNow()
          } catch (error) {
            // The window's dispatcher swallows a listener's failure: say it here, or maintenance never starts unnoticed.
            log.error('maintenance failed to start after the rollback window closed', {
              reason,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })
        return
      }
      startNow()
    },
    reconfigure: () => running?.reconfigure(),
    runSoon: (job) => running?.runSoon(job),
    pause: async () => {
      paused = true
      await running?.pause()
    },
    resume: async () => {
      paused = false
      if (running === undefined && startWhenResumed && !stopped) {
        startWhenResumed = false
        startNow()
        return
      }
      await running?.resume()
    },
    stop: async () => {
      stopped = true
      await running?.stop()
    },
    status: () =>
      running?.status() ?? {
        version: 1,
        worker: { state: 'stopped', lastHeartbeatAt: null, error: null },
        eventLoop: {
          samplePeriodMs: EVENT_LOOP_SAMPLE_MS,
          windowMs: EVENT_LOOP_WINDOW_MS,
          sampleCount: 0,
          maxGapMs: 0,
        },
        schedule: options.loadConfig().maintenanceSchedule,
        nextRunAt: null,
        active: null,
        last: null,
        backlog: [],
      },
  }
}

type LifecycleScanScope = { readonly all: true } | { readonly since: number }

interface MaintenancePayloadInput {
  readonly config: Config
  readonly sources: MaintenancePayloadSources
  /** Only `lifecycleInvariants` reads it; undefined means the recent window. */
  readonly lifecycleScope: LifecycleScanScope | undefined
}

type MaintenancePayloadBuilders = {
  readonly [K in MaintenanceJobKey]: (
    input: MaintenancePayloadInput,
  ) => MaintenanceJobPayload<K> | Promise<MaintenanceJobPayload<K>>
}

/** How far back the hourly invariant scan looks; the boot scan covers everything. */
const RECENT_LIFECYCLE_WINDOW_MS = 2 * 60 * 60_000

const emptyPayload = () => ({})

/**
 * Which settings and live facts each job's payload is made of, for every job key: a new key without a row, or a row
 * without a required field, does not compile. The lists are copied because the sources hand out read-only arrays.
 */
const MAINTENANCE_PAYLOAD_BUILDERS: MaintenancePayloadBuilders = {
  worktreeGc: async ({ config, sources }) => ({
    worktreeAutoGc: config.worktreeAutoGc,
    ...(config.gitCloneTimeoutMs === undefined
      ? {}
      : { gitCloneTimeoutMs: config.gitCloneTimeoutMs }),
    scriptEnvironments: {
      ttlDays: config.scriptEnvTtlDays,
      installTimeoutMs: config.scriptDepsInstallTimeoutMs,
    },
    activeTaskIds: [...(await sources.activeTaskIds())],
  }),
  webhookDeliveryGc: ({ config }) => ({
    bodyRetentionDays: config.webhookDeliveryBodyRetentionDays,
    rowRetentionDays: config.webhookDeliveryRowRetentionDays,
  }),
  eventsArchive: ({ config }) => ({ eventsArchiveThresholds: config.eventsArchiveThresholds }),
  retentionSweep: ({ config }) => ({
    eventStreamRetentionDays: config.eventStreamRetentionDays,
    webhookTriggerFiresRetentionDays: config.webhookTriggerFiresRetentionDays,
  }),
  taskArchive: ({ config }) => config.taskArchive,
  backupPrune: ({ config }) => ({
    retentionCount: config.backupRetentionCount,
    retentionDays: config.backupRetentionDays,
    maxTotalBytes: config.backupMaxTotalBytes,
    protectedKeepCount: config.backupProtectedKeepCount,
  }),
  pluginGenerationGc: emptyPayload,
  developmentUploadGc: emptyPayload,
  developmentRetentionSweep: emptyPayload,
  employeeInputGc: emptyPayload,
  intentScratchGc: ({ config }) => ({
    retentionHours: config.intentBuilderScratchRetentionHours ?? 24,
  }),
  tokenAuditGc: ({ config }) => ({ retentionDays: config.tokenAuditRetentionDays ?? 90 }),
  workspaceRecovery: async ({ sources }) => ({
    activeTaskIds: [...(await sources.activeTaskIds())],
  }),
  intentRecovery: async ({ sources }) => ({
    activeIntentApplyJournalIds: [...(await sources.activeIntentApplyJournalIds())],
    activeBundleApplyIds: [...(await sources.activeResourceBundleApplyIds())],
    recoverTurnIds: [],
    recoverTurns: false,
  }),
  lifecycleInvariants: ({ lifecycleScope }) => ({
    scope: lifecycleScope ?? { since: Date.now() - RECENT_LIFECYCLE_WINDOW_MS },
  }),
  stuckTaskDetector: emptyPayload,
  hostedObjectRecovery: emptyPayload,
  // Never admitted any more: the key only keeps rows of an older version readable.
  humanGateRecovery: emptyPayload,
  walCheckpoint: emptyPayload,
}

// Only the passive facade may activate timers, admission and the Worker.
function startMaintenanceService(
  options: MaintenanceServiceOptions,
  snapshot: readonly string[] | Promise<readonly string[]>,
): Omit<MaintenanceService, 'captureBootSnapshot' | 'start'> {
  let currentConfig = options.loadConfig()
  let stopped = false
  let paused = false
  let pausePromise: Promise<void> | null = null
  let stopPromise: Promise<void> | null = null
  let lastCheckpointSucceededAt = Date.now()
  const eventLoopSamples: Array<{ at: number; gapMs: number }> = []
  let previousEventLoopSampleAt = performance.now()
  let previousHeapUsed = process.memoryUsage().heapUsed
  const eventLoopTimer = setInterval(() => {
    const monotonicNow = performance.now()
    const wallNow = Date.now()
    const gapMs = monotonicNow - previousEventLoopSampleAt
    // RFC-349 —— 卡顿要留下时间戳，否则只有一个跨窗口的 max，事后无法与任何日志对齐。
    // 一次大迁移里追一段多秒级冻结，缺的正是「它发生在哪一刻」：`/api/maintenance/status`
    // 只给滚动窗口的最大值，而 daemon 自己一声不吭。超过一秒才记，正常运行一条都不会有。
    // 堆用量一并记：**阻塞式计算**与**一次大 GC** 在延迟上长得一模一样，只有堆的走向
    // 能把它们分开——GC 停顿之后堆会掉一大块，阻塞计算之后不会。
    const heapUsed = process.memoryUsage().heapUsed
    if (gapMs >= EVENT_LOOP_STALL_LOG_MS) {
      log.warn('event loop stalled', {
        gapMs: Math.round(gapMs),
        heapMib: Math.round(heapUsed / 1024 / 1024),
        heapDeltaMib: Math.round((heapUsed - previousHeapUsed) / 1024 / 1024),
      })
    }
    previousHeapUsed = heapUsed
    eventLoopSamples.push({ at: wallNow, gapMs })
    previousEventLoopSampleAt = monotonicNow
    const cutoff = wallNow - EVENT_LOOP_WINDOW_MS
    while (eventLoopSamples[0] !== undefined && eventLoopSamples[0].at < cutoff) {
      eventLoopSamples.shift()
    }
  }, EVENT_LOOP_SAMPLE_MS)
  eventLoopTimer.unref?.()

  // 准入存储由装配方交出：SQLite 侧是一条自带的短等待本地连接（绝不借用前台请求连接），
  // 外部服务器侧是已验证代上组好的 store。服务这边只拿 store 和一个可选的关闭钩子。
  const admissionStore = options.openAdmissionStore(currentConfig)
  const store = admissionStore.store
  const payloadSources = options.payloadSources
  const bootIntentTurnIds = Promise.resolve(snapshot)

  let projection: Awaited<ReturnType<MaintenanceRunStore['readProjection']>> = {
    active: null,
    last: null,
    backlog: [],
  }
  let projectionRefresh: Promise<void> | null = null
  const refreshProjection = (): void => {
    if (projectionRefresh !== null || stopped) return
    const pending = store
      .readProjection()
      .then((value) => {
        projection = value
      })
      .catch((error: unknown) => {
        log.warn('maintenance status projection refresh failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        if (projectionRefresh === pending) projectionRefresh = null
      })
    projectionRefresh = pending
  }
  refreshProjection()

  const switchedOff = (job: MaintenanceJobKey): boolean =>
    job === 'walCheckpoint' && currentConfig.walCheckpointIntervalMs <= 0
  const outcomes = options.jobOutcomes
  // Counting goes on from what the records say, and replaces what an earlier database had counted. The bound leaves out a
  // run the Worker settles while this is read: its own event counts it, and events wait until the records are in.
  const countRecords = (): Promise<void> =>
    store
      .failuresSinceLastSuccess(Date.now())
      .then((rows) => {
        const recorded = new Map(rows.map((row) => [row.jobKey, row]))
        for (const job of COUNTED_MAINTENANCE_JOBS) {
          const failures = switchedOff(job) ? undefined : recorded.get(job)
          if (failures === undefined) outcomes.ended(job)
          else outcomes.seed(job, failures)
        }
      })
      .catch((error: unknown) => {
        log.warn('maintenance failures of earlier runs could not be read; counting starts now', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
  let counted = countRecords()
  const countOutcome = (
    event: Extract<MaintenanceWorkerEvent, { readonly type: 'completed' }>,
  ): void => {
    const { job, outcome } = event
    // A deferred run goes on in its next slice: it has not ended yet.
    if (!isCounted(job) || outcome === 'deferred') return
    counted = counted.then(() => {
      if (outcome === 'succeeded' || switchedOff(job)) outcomes.ended(job)
      else outcomes.failed(job, { code: event.errorCode, message: event.errorMessage })
    })
  }

  const consumeDelta = (
    _runId: string,
    _job: MaintenanceJobKey,
    delta: MaintenanceWorkerDelta,
  ): void => {
    if (delta.kind === 'lifecycle-alerts') options.onLifecycleDelta?.(delta)
    else if (delta.kind === 'intent-queued') options.onIntentQueued?.(delta.sessionIds)
  }
  const observeWorkerEvent = (event: MaintenanceWorkerEvent): void => {
    if (event.type === 'active' || event.type === 'completed') refreshProjection()
    if (event.type === 'completed') countOutcome(event)
    if (
      event.type === 'completed' &&
      event.job === 'walCheckpoint' &&
      event.outcome === 'succeeded'
    ) {
      lastCheckpointSucceededAt = event.finishedAt
    }
    if (event.type === 'degraded') log.error('maintenance worker degraded', { error: event.error })
    if (event.type === 'completed' && event.outcome === 'failed') {
      log.warn('maintenance job failed', {
        job: event.job,
        runId: event.runId,
        errorCode: event.errorCode,
        error: event.errorMessage,
      })
    }
  }

  const supervisor: MaintenanceWorkerSupervisor = options.startSupervisor(currentConfig, {
    onDelta: consumeDelta,
    onEvent: observeWorkerEvent,
  })

  // Reads `currentConfig` at call time, so a saved setting applies to the next admission. `async` only matters
  // for a builder that throws before it returns: the admission is rejected instead of the error escaping from
  // `admit`. No builder does that today.
  const payloadFor = async (
    job: MaintenanceJobKey,
    lifecycleScope?: LifecycleScanScope,
  ): Promise<unknown> =>
    MAINTENANCE_PAYLOAD_BUILDERS[job]({
      config: currentConfig,
      sources: payloadSources,
      lifecycleScope,
    })

  const admission = createMaintenanceAdmissionController({
    store,
    payloadFor,
    wake: supervisor.wake,
    // Per-provider retryable classification lives in the traits table: a new
    // provider must declare its own codes instead of inheriting SQLite's.
    // RFC-359 AC-10：`provider` 现在是必填的，所以这里不再有 `?? 'sqlite'` 兜底——
    // 少写一个 provider 是编译错，不是静默当成 SQLite。
    classifyRetryable: databaseProviderTraits(options.provider).classifyRetryable,
    onAdmitted: refreshProjection,
    onDeferred: ({ job, attempt, delayMs, contentionCode }) => {
      log.warn('maintenance admission deferred', { job, attempt, delayMs, contentionCode })
    },
    onFailed: ({ job, error }) => {
      log.error('maintenance admission failed', {
        job,
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const admit = admission.admit

  const scheduleCoordinator = startMaintenanceScheduleCoordinator({
    schedule: () => currentConfig.maintenanceSchedule,
    admit: ({ job, jobClass, slot }) => admit({ job, jobClass, slot }),
  })

  const fixedTickers: MaintenanceTickerHandle[] = []
  const bootTimers: Array<ReturnType<typeof setTimeout>> = []
  for (const spec of FIXED_MAINTENANCE_JOB_SPECS) {
    const intervalMs = 'intervalMs' in spec ? spec.intervalMs : undefined
    const phaseOffsetMs = 'phaseOffsetMs' in spec ? spec.phaseOffsetMs : undefined
    if ('bootDelayMs' in spec && spec.bootDelayMs !== undefined) {
      const timer = setTimeout(() => {
        const at = Date.now()
        const payload =
          spec.key === 'lifecycleInvariants'
            ? payloadFor(spec.key, { all: true })
            : spec.key === 'intentRecovery'
              ? Promise.all([payloadFor(spec.key), bootIntentTurnIds]).then(
                  ([base, bootIntentTurnIds]) => ({
                    ...(base as Record<string, unknown>),
                    recoverTurnIds: bootIntentTurnIds,
                  }),
                )
              : undefined
        admit({
          job: spec.key,
          jobClass: spec.class,
          slot: {
            scheduledAt: at,
            slotKey: `boot:${at}`,
            cycleKey: `boot:${at}`,
          },
          ...(payload === undefined ? {} : { payload }),
        })
      }, spec.bootDelayMs)
      timer.unref?.()
      bootTimers.push(timer)
    }
    if (intervalMs === undefined || phaseOffsetMs === undefined) continue
    fixedTickers.push(
      startMaintenanceTicker({
        job: spec.key,
        intervalMs,
        phaseOffsetMs,
        onTick: () => {
          const at = Date.now()
          admit({
            job: spec.key,
            jobClass: spec.class,
            slot: fixedSlot(spec.key, intervalMs, at),
            ...(spec.key === 'lifecycleInvariants'
              ? { payload: payloadFor(spec.key, { since: at - RECENT_LIFECYCLE_WINDOW_MS }) }
              : {}),
          })
        },
      }),
    )
  }

  const checkpointTimer = setInterval(() => {
    try {
      const intervalMs = currentConfig.walCheckpointIntervalMs
      if (intervalMs <= 0 || Date.now() - lastCheckpointSucceededAt < intervalMs) return
      if (options.fileSnapshotInFlight()) return
      const at = Date.now()
      admit({
        job: 'walCheckpoint',
        jobClass: 'checkpoint',
        slot: {
          scheduledAt: at,
          slotKey: `checkpoint:${at}`,
          cycleKey: `checkpoint:${Math.floor(at / Math.max(1, intervalMs))}`,
        },
      })
    } catch (error) {
      log.warn('wal checkpoint supervisor failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, CHECKPOINT_SUPERVISOR_MS)
  checkpointTimer.unref?.()

  const unregisterConfig = options.configApplied.register((config) => {
    const previousSchedule = currentConfig.maintenanceSchedule
    currentConfig = config
    const nextSchedule = config.maintenanceSchedule
    const scheduleChanged =
      previousSchedule.kind !== nextSchedule.kind ||
      (previousSchedule.kind === 'daily' &&
        nextSchedule.kind === 'daily' &&
        (previousSchedule.at !== nextSchedule.at ||
          previousSchedule.timezone !== nextSchedule.timezone))
    if (scheduleChanged) scheduleCoordinator.reconfigure()
    if (switchedOff('walCheckpoint')) counted = counted.then(() => outcomes.ended('walCheckpoint'))
  })

  const runSoon = (job: MaintenanceJobKey): void => {
    const spec = maintenanceJobSpec(job)
    const at = Date.now()
    admit({
      job,
      jobClass: spec.class,
      slot: {
        scheduledAt: at,
        slotKey: `immediate:${at}:${ulid()}`,
        cycleKey: `immediate:${job}:${at}`,
      },
    })
  }

  const pause = (): Promise<void> => {
    if (stopped || paused) return pausePromise ?? Promise.resolve()
    paused = true
    const pending = Promise.all([admission.pause(), supervisor.pause()])
      .then(() => undefined)
      .finally(() => {
        if (pausePromise === pending) pausePromise = null
      })
    pausePromise = pending
    return pending
  }

  const resume = async (): Promise<void> => {
    if (stopped || !paused) return
    await pausePromise
    if (stopped || !paused) return
    // The run that ended while the service was being paused was reported to nobody; its record holds it.
    counted = counted.then(countRecords)
    await supervisor.resume()
    admission.resume()
    paused = false
  }

  const stop = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise
    stopped = true
    paused = false
    const pending = (async () => {
      unregisterConfig()
      scheduleCoordinator.stop()
      for (const ticker of fixedTickers) ticker.stop()
      for (const timer of bootTimers) clearTimeout(timer)
      clearInterval(checkpointTimer)
      clearInterval(eventLoopTimer)
      await Promise.all([admission.stop(), supervisor.stop()])
      await Promise.all([projectionRefresh, counted])
      admissionStore.close?.()
    })()
    stopPromise = pending
    return pending
  }

  return {
    reconfigure: scheduleCoordinator.reconfigure,
    runSoon,
    pause,
    resume,
    status() {
      const worker = supervisor.live()
      refreshProjection()
      const activeRow =
        worker.active !== null && projection.active?.id === worker.active.runId
          ? projection.active
          : null
      const lastJob =
        projection.last === null
          ? null
          : MaintenanceJobKeySchema.safeParse(projection.last.jobKey).success
            ? MaintenanceJobKeySchema.parse(projection.last.jobKey)
            : null
      return {
        version: 1,
        worker: {
          state: worker.state,
          lastHeartbeatAt: worker.lastHeartbeatAt,
          error: worker.error,
        },
        eventLoop: {
          samplePeriodMs: EVENT_LOOP_SAMPLE_MS,
          windowMs: EVENT_LOOP_WINDOW_MS,
          sampleCount: eventLoopSamples.length,
          maxGapMs: eventLoopSamples.reduce(
            (maximum, sample) => Math.max(maximum, sample.gapMs),
            0,
          ),
        },
        schedule: currentConfig.maintenanceSchedule,
        nextRunAt: scheduleCoordinator.nextRunAt(),
        active:
          worker.active === null
            ? null
            : {
                runId: worker.active.runId,
                cycleKey: activeRow?.cycleKey ?? null,
                job: worker.active.job,
                startedAt: worker.active.startedAt,
                counters: activeRow === null ? {} : parseCounters(activeRow.countersJson),
              },
        last:
          projection.last === null || lastJob === null || projection.last.finishedAt === null
            ? null
            : {
                runId: projection.last.id,
                job: lastJob,
                outcome: projection.last.state === 'succeeded' ? 'succeeded' : 'failed',
                finishedAt: projection.last.finishedAt,
                counters: parseCounters(projection.last.countersJson),
                ...(projection.last.errorCode === null
                  ? {}
                  : { errorCode: projection.last.errorCode }),
                ...(projection.last.errorMessage === null
                  ? {}
                  : { errorMessage: projection.last.errorMessage }),
              },
        backlog: projection.backlog.flatMap((row) => {
          const parsed = MaintenanceJobKeySchema.safeParse(row.jobKey)
          if (!parsed.success) return []
          return [
            {
              runId: row.id,
              job: parsed.data,
              state: row.state as 'pending' | 'deferred',
              since: row.createdAt,
            },
          ]
        }),
      }
    },
    stop,
  }
}
