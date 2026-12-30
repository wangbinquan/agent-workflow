/**
 * Numeric limits for fields that are actually editable in Settings.
 *
 * This is deliberately independent from the Config schema so the frontend,
 * PATCH validator, and runtime-row validator all consume the same values.
 * It does not inventory hidden config or add new Settings capabilities.
 */

export const JS_TIMER_MAX_MS = 2_147_483_647

export type SettingsNumericUnit = 'ms' | 'bytes' | 'days' | 'hours'

export interface SettingsNumericBound {
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly unit?: SettingsNumericUnit
  /** Zero is valid; non-zero values must be at least this value. */
  readonly positiveMin?: number
  readonly valueKind?: 'integer' | 'decimal'
}

export const SETTINGS_NUMERIC_BOUNDS = {
  defaultPerTaskMaxDurationMs: {
    min: 0,
    max: 31_536_000_000,
    step: 60_000,
    unit: 'ms',
  },
  defaultPerTaskMaxTotalTokens: { min: 0, max: 1_000_000_000 },
  defaultPerNodeTimeoutMs: {
    min: 1_000,
    max: JS_TIMER_MAX_MS,
    step: 1_000,
    unit: 'ms',
  },
  defaultNodeRetries: { min: 0, max: 50 },
  // RFC-313: 上限刻意收在 10 —— 它与 defaultNodeRetries 相乘决定 attempt 硬上限
  // ((1+F)×(1+R))，两个旋钮同时开大会撞上装配骨架的 ASSEMBLY_MAX_ATTEMPTS 保险丝。
  sessionRestartBudget: { min: 0, max: 10 },
  largeOutputThresholdBytes: {
    min: 1_024,
    max: 268_435_456,
    step: 1_024,
    unit: 'bytes',
  },
  maxConcurrentNodes: { min: 1, max: 256 },
  maxConcurrentScriptNodes: { min: 1, max: 256 },
  multiProcessSubprocessConcurrency: { min: 1, max: 256 },
  // RFC-287 T10（G4）：并发/配额六项里此前只有上面三项进过设置页。补齐的三项各有
  // 自己的上界依据，不能照抄 256：
  //   · 代码平台调用是外发 HTTP、不起子进程，可以比进程池宽松，但仍要挡住把远端
  //     打成限流的手滑；
  //   · 同时活跃子任务数每一个都会再撑开一整套节点池占用，256 会让机器直接躺平；
  //   · 嵌套深度是防环护栏，本就该是个小数——它越大，一次环路烧掉的时间越长。
  maxConcurrentCodeHostCalls: { min: 1, max: 256 },
  maxActiveChildTasks: { min: 1, max: 64 },
  maxInvocationDepth: { min: 1, max: 16 },
  heartbeatStallMs: {
    min: 1_000,
    max: JS_TIMER_MAX_MS,
    step: 1_000,
    unit: 'ms',
  },
  maxAutoRecoveriesPerWindow: { min: 1, max: 100 },
  autoRecoveryWindowMs: {
    min: 1_000,
    max: JS_TIMER_MAX_MS,
    step: 1_000,
    unit: 'ms',
  },
  periodicOrphanReconcileMs: {
    min: 0,
    positiveMin: 60_000,
    max: JS_TIMER_MAX_MS,
    step: 60_000,
    unit: 'ms',
  },
  gitSubmoduleJobs: { min: 1, max: 32 },
  'submoduleAutoRefresh.intervalMs': {
    min: 60_000,
    max: 604_800_000,
    step: 60_000,
    unit: 'ms',
  },
  'submoduleAutoRefresh.onlyRecentDays': { min: 1, max: 3_650, unit: 'days' },
  'worktreeAutoGc.olderThanDays': { min: 1, max: 3_650, unit: 'days' },
  'eventsArchiveThresholds.perNodeRunRows': { min: 1_000, max: JS_TIMER_MAX_MS },
  'eventsArchiveThresholds.globalRows': { min: 10_000, max: JS_TIMER_MAX_MS },
  // RFC-311：字节维度水位，0 = 关闭（行数阈值继续兜底）。
  'eventsArchiveThresholds.perNodeRunBytes': { min: 0, max: JS_TIMER_MAX_MS },
  'eventsArchiveThresholds.globalBytes': { min: 0, max: JS_TIMER_MAX_MS },
  // RFC-311 C4(实现门 P1-5):C4 承诺「上限可配」,但此前只能改 config.json——
  // 而它是**会删文件**的旋钮,首次启动就生效。给它一个设置页入口。0 = 不清理。
  backupProtectedKeepCount: { min: 0, max: 1_000 },
  eventStreamRetentionDays: { min: 0, max: 3_650, unit: 'days' },
  // Only what is saved is limited: a file that says 10000 is still read.
  scriptEnvTtlDays: { min: 0, max: 3_650, unit: 'days' },
  // RFC-311 T19:归档保留期。0 与 enabled=false 等价(都不归档),旋钮在设置页
  // 与开关同处一张卡——这是**会把任务从界面上抹掉**的能力,必须显式可见可调。
  'taskArchive.retentionDays': { min: 0, max: 3_650, unit: 'days' },
  // RFC-350：不活跃超时阈值。下界取 1 小时而不是 0/分钟级——比 stuck detector 的
  // 30 分钟尺度更细就会互相打架，也容易把正常长跑任务误杀；「关」由 enabled 表达，
  // 不需要再用 0 表达一次。上界 8760 小时 = 365 天。
  'taskIdleTimeout.idleHours': { min: 1, max: 8_760, unit: 'hours' },
  webhookTriggerFiresRetentionDays: { min: 0, max: 3_650, unit: 'days' },
  webhookDeliveryBodyRetentionDays: { min: 1, max: 3_650, unit: 'days' },
  webhookDeliveryRowRetentionDays: { min: 1, max: 3_650, unit: 'days' },
  bindPort: { min: 0, max: 65_535 },
  commitPushMaxRepairRetries: { min: 0, max: 10 },
  commitPushDiffMaxBytes: { min: 0, max: 262_144, unit: 'bytes' },
  intentBuilderTurnTimeoutMs: {
    min: 30_000,
    max: 3_600_000,
    step: 1_000,
    unit: 'ms',
  },
  intentBuilderMaxGenerateRounds: { min: 1, max: 500 },
  // 记忆蒸馏的单次 LLM 轮次超时。默认 1 小时（见 memoryDistiller DEFAULT_TIMEOUT_MS）——
  // 原先硬编码的 120s 对「一批 clarify/review/feedback 事件合并成一次蒸馏」这种体量明显
  // 偏短，超时即整批失败并退避重试，白烧一次 token。上界 6 小时是用户 2026-09-21 定的：
  // distill loop 有单飞重入保护，一个卡住的蒸馏会把整个蒸馏队列阻塞到超时为止，所以上界
  // 同时也是「最坏队列阻塞时长」。下界 30s 与 intentBuilderTurnTimeoutMs 同源。
  memoryDistillTimeoutMs: {
    min: 30_000,
    max: 21_600_000,
    step: 1_000,
    unit: 'ms',
  },
  // RFC-366：`agent-run` 源专用的去抖窗口。每个 agent node_run 结算各入队一次
  // （loop 每轮 / fanout 每分片 / 每次重试都算），沿用 RFC-041 的 5s 窗口会让一条
  // 长工作流每走一步就烧一次蒸馏器。默认 60s 把「一分钟内陆续收尾的 agent」并成
  // 一次。下界 0 = 不去抖（立即跑，调试用）；上界 10 分钟——再长就不是去抖而是
  // 延迟发布了，而任务本身可能早已结束、worktree 都被回收。
  memoryDistillAgentRunDebounceMs: {
    min: 0,
    max: 600_000,
    step: 1_000,
    unit: 'ms',
  },
  // How much approved memory one agent run gets from each scope, estimated as characters ÷ 4. 0 = nothing from that scope.
  'memoryInjectionBudget.agent': { min: 0, max: 8_000 },
  'memoryInjectionBudget.workflow': { min: 0, max: 8_000 },
  'memoryInjectionBudget.repo': { min: 0, max: 8_000 },
  'memoryInjectionBudget.repoGroup': { min: 0, max: 8_000 },
  'memoryInjectionBudget.global': { min: 0, max: 8_000 },
} as const satisfies Record<string, SettingsNumericBound>

export type SettingsNumericPath = keyof typeof SETTINGS_NUMERIC_BOUNDS

export const RUNTIME_NUMERIC_BOUNDS = {
  temperature: { min: 0, max: 2, step: 0.1, valueKind: 'decimal' },
  steps: { min: 1, max: 1_000 },
  maxSteps: { min: 1, max: 1_000 },
} as const satisfies Record<string, SettingsNumericBound>

export type RuntimeNumericPath = keyof typeof RUNTIME_NUMERIC_BOUNDS

export function isNumericSettingValueWithinBound(
  value: number,
  bound: SettingsNumericBound,
): boolean {
  if (!Number.isFinite(value)) return false
  if ((bound.valueKind ?? 'integer') === 'integer' && !Number.isSafeInteger(value)) return false
  if (value < bound.min || value > bound.max) return false
  return bound.positiveMin === undefined || value === 0 || value >= bound.positiveMin
}
