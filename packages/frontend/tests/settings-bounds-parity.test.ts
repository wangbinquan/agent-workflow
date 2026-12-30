// Locks the Settings numeric contract in both directions: every editable
// numeric field must use the shared adapter, and every shared bound must be
// enforced by the Config PATCH schema. Full Config remains legacy-compatible;
// only new writes are constrained.
import {
  ConfigPatchSchema,
  DEFAULT_MEMORY_INJECTION_BUDGET,
  RUNTIME_NUMERIC_BOUNDS,
  SETTINGS_NUMERIC_BOUNDS,
  type SettingsNumericPath,
} from '@agent-workflow/shared'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

const SETTINGS_SOURCE = readFileSync(
  resolve(import.meta.dirname, '..', 'src', 'routes', 'settings.tsx'),
  'utf8',
)
const RUNTIME_SOURCE = readFileSync(
  resolve(import.meta.dirname, '..', 'src', 'components', 'RuntimeList.tsx'),
  'utf8',
)

function patchFor(path: SettingsNumericPath, value: number): unknown {
  switch (path) {
    case 'submoduleAutoRefresh.intervalMs':
      return { submoduleAutoRefresh: { enabled: true, intervalMs: value } }
    case 'submoduleAutoRefresh.onlyRecentDays':
      return { submoduleAutoRefresh: { enabled: true, onlyRecentDays: value } }
    case 'worktreeAutoGc.olderThanDays':
      return { worktreeAutoGc: { enabled: false, olderThanDays: value } }
    case 'eventsArchiveThresholds.perNodeRunRows':
      return { eventsArchiveThresholds: { perNodeRunRows: value, globalRows: 1_000_000 } }
    case 'eventsArchiveThresholds.globalRows':
      return { eventsArchiveThresholds: { perNodeRunRows: 50_000, globalRows: value } }
    // RFC-311 T17 — 嵌套路径必须显式构造 patch:default 分支的扁平带点 key 是
    // 未知字段,会被非 strict 的 ConfigPatchSchema 直接剥掉,断言退化为恒 true。
    case 'eventsArchiveThresholds.perNodeRunBytes':
      return {
        eventsArchiveThresholds: {
          perNodeRunRows: 50_000,
          globalRows: 1_000_000,
          perNodeRunBytes: value,
        },
      }
    case 'memoryInjectionBudget.agent':
    case 'memoryInjectionBudget.workflow':
    case 'memoryInjectionBudget.repo':
    case 'memoryInjectionBudget.repoGroup':
    case 'memoryInjectionBudget.global':
      return {
        memoryInjectionBudget: {
          ...DEFAULT_MEMORY_INJECTION_BUDGET,
          [path.slice('memoryInjectionBudget.'.length)]: value,
        },
      }
    case 'taskArchive.retentionDays':
      return { taskArchive: { enabled: false, retentionDays: value } }
    case 'taskIdleTimeout.idleHours':
      return { taskIdleTimeout: { enabled: false, idleHours: value } }
    case 'eventsArchiveThresholds.globalBytes':
      return {
        eventsArchiveThresholds: {
          perNodeRunRows: 50_000,
          globalRows: 1_000_000,
          globalBytes: value,
        },
      }
    default:
      return { [path]: value }
  }
}

describe('Settings numeric bounds parity', () => {
  test('every Config-backed numeric control uses the shared adapter exactly once', () => {
    expect(SETTINGS_SOURCE).not.toMatch(/<NumberInput\b/)
    // RFC-287 T10：25 → 28，补齐 maxConcurrentCodeHostCalls / maxActiveChildTasks /
    // maxInvocationDepth 三项配额（此前只能改配置文件）。
    // RFC-311 T17：28 → 30，事件归档字节水位 perNodeRunBytes / globalBytes。
    // RFC-311 实现门 P1-5：30 → 33，三个**会删文件/删行**的保留旋钮
    // (backupProtectedKeepCount / eventStreamRetentionDays /
    // webhookTriggerFiresRetentionDays)从「只能改 config.json」提到设置页
    // ——C4/C6 承诺的缓解是「可配」，而它们首次启动就生效。
    // RFC-311 T19：33 → 34，归档保留期(会让任务从界面消失,必须显式可调)。
    // RFC-313：34 → 35，会话重启预算。它与 defaultNodeRetries **相乘**决定单节点
    // 最坏 attempt 数（默认 8），是直接的成本旋钮，必须在界面上可调、可关。
    // RFC-350：35 → 36，任务不活跃超时阈值（开启后会**自动取消**没人管的任务，
    // 必须在界面上可见可调，不能只藏在 config.json）。
    // 2026-09-21：36 → 37，记忆蒸馏超时。默认从 120s 提到 1 小时的同时把它提到设置页
    // ——这是直接决定「一批蒸馏能不能跑完」的成本/成败旋钮，不能只藏在 config.json。
    // RFC-366：37 → 38，agent 结束去抖窗口。每个 agent node_run 结算各入队一次
    // （loop 每轮 / fanout 每分片 / 每次重试都算），这个窗口直接决定一次任务烧几次
    // 蒸馏——同样是成本旋钮，同样必须在界面上可调。
    // RFC-746 C1：38 → 43，每次运行给代理多少记忆，五个范围各一个数。它在配置里存了很久没有人读，
    // 接上之后直接决定代理看到哪些记忆。
    // RFC-746 C2：43 → 44，脚本依赖环境保留几天。它同样存了很久没有人读，接上之后会删目录。
    // RFC-746 C3：44 → 41，去掉三个没有任何代码读的：单任务最长时长、单任务 token 上限、大输出阈值。
    expect(Object.keys(SETTINGS_NUMERIC_BOUNDS)).toHaveLength(41)
    for (const path of Object.keys(SETTINGS_NUMERIC_BOUNDS) as SettingsNumericPath[]) {
      const matches = SETTINGS_SOURCE.match(
        new RegExp(`setting="${path.replaceAll('.', '\\.')}"`, 'g'),
      )
      expect(matches, `${path} must own exactly one SettingsNumberInput`).toHaveLength(1)
    }
  })

  test('all three runtime numeric controls use the same adapter', () => {
    expect(RUNTIME_SOURCE).not.toMatch(/<NumberInput\b/)
    for (const path of Object.keys(RUNTIME_NUMERIC_BOUNDS)) {
      expect(RUNTIME_SOURCE.match(new RegExp(`setting="${path}"`, 'g'))).toHaveLength(1)
    }
  })

  test.each(
    Object.entries(SETTINGS_NUMERIC_BOUNDS) as Array<
      [SettingsNumericPath, (typeof SETTINGS_NUMERIC_BOUNDS)[SettingsNumericPath]]
    >,
  )('%s accepts its edges and rejects values outside them', (path, bound) => {
    expect(ConfigPatchSchema.safeParse(patchFor(path, bound.min)).success).toBe(true)
    expect(ConfigPatchSchema.safeParse(patchFor(path, bound.max)).success).toBe(true)
    expect(ConfigPatchSchema.safeParse(patchFor(path, bound.max + 1)).success).toBe(false)
    if ('positiveMin' in bound) {
      expect(ConfigPatchSchema.safeParse(patchFor(path, bound.positiveMin)).success).toBe(true)
      expect(ConfigPatchSchema.safeParse(patchFor(path, bound.positiveMin - 1)).success).toBe(false)
    } else {
      expect(ConfigPatchSchema.safeParse(patchFor(path, bound.min - 1)).success).toBe(false)
    }
  })
})
