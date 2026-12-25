import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// 记忆蒸馏旋钮的守卫：两条部署路径都必须**每 tick 重读配置**并把超时透下去。
//
// 背景（2026-09-21）：`config.memoryDistillTimeoutMs` 是本次新增的用户可调旋钮
// （默认 1 小时，行为覆盖见 memory-distill-timeout-config.test.ts）。start.ts 里有
// **两个** id='memory-distill' 的轮询工厂——PostgreSQL 一条、SQLite 一条——历史上两条
// 语义不一样：PostgreSQL 侧每 tick `loadConfig(Paths.config)`，SQLite 侧（零配置默认
// 部署）读的是引导期快照 `distillBootConfig`，于是同一个设置在一种部署上改完立刻生效、
// 在另一种上要重启 daemon。用户 2026-09-21 定：拉齐成热生效。
//
// 这条守卫锁的就是「别再退回去」：
//   - 快照变量不得复活；
//   - 每条路径都要在 run() 里重读配置（RFC-739 起由那一轮自己读，见 `application/distill/distillRound.ts`）；
//   - 每条路径都要把 memoryDistillTimeoutMs 透给 worker。
// 工厂个数一起钉住：新增第三条部署路径时这里会红，逼着新路径也把旋钮接上——
// 「起点面全不全」正是 docs/dev-gotchas.md 对守卫的自检第一问。
//
// 注释先剥再判（docs/dev-gotchas.md：源码文本判据必须先去注释）——上面那段说明
// 「distillBootConfig 曾经存在」的注释就写在 start.ts 里，不剥的话这条守卫会绿在
// 「解释它为什么不在了的那句话」上。

import { describe, expect, test } from 'bun:test'
import { resolveSourceContextBudget, type Config } from '@agent-workflow/shared'
import ts from 'typescript'

import { createMemoryDistillRound } from '@/modules/memory/application/distill/distillRound'
import { DAEMON_BACKGROUND_JOBS } from '../src/bootstrap/daemonLifecycleProgram'
import { propertyBodies } from './helpers/daemonProgramSource'

const START = readDaemonGraphSource()
const parsed = ts.createSourceFile('start.ts', START, ts.ScriptTarget.Latest, true)
const CODE = ts.createPrinter({ removeComments: true }).printFile(parsed)

/**
 * The body of each `id: 'memory-distill'` polling factory.
 *
 * Scoped rather than file-wide on purpose: other jobs' `run` callbacks do not
 * establish that THIS factory runs the distiller's round.
 */
function distillFactoryBodies(): string[] {
  const bodies: string[] = []
  let from = 0
  for (;;) {
    const at = CODE.indexOf(`id: 'memory-distill'`, from)
    if (at === -1) break
    const next = CODE.indexOf('createPollingDaemonRuntimeHandleFactory(', at)
    bodies.push(CODE.slice(at, next === -1 ? CODE.length : next))
    from = at + 1
  }
  return bodies
}

describe('memory distill worker wiring (start.ts)', () => {
  test('both deployment paths exist and are the only ones', () => {
    expect(DAEMON_BACKGROUND_JOBS.filter((job) => job.id === 'memory-distill')).toHaveLength(1)
    const records = propertyBodies(START, 'backgroundJobs')
    expect(records).toHaveLength(1)
    for (const record of records) expect(propertyBodies(record, 'memory-distill')).toHaveLength(1)
  })

  test('neither path snapshots config at boot', () => {
    expect(CODE).not.toContain('distillBootConfig')
  })

  // RFC-739: reading the settings and handing them to the worker is the round itself, tested below; what only the text can
  // show is that the job runs that round, over the application's live settings.
  test('the job runs the round that reads the live settings', () => {
    const bodies = distillFactoryBodies()
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('run: (_lifecycle, signal) => memoryDistillRound(signal)')
    expect(CODE).toMatch(
      /const memoryDistillRound = createMemoryDistillRound\(\{\s*configuration: input\.configuration,\s*worker: runtime\.memory\.distillWorker,?\s*\}\)/,
    )
  })

  test('every setting of the distiller that is changed between two rounds holds for the next one', async () => {
    const ticks: unknown[] = []
    const { signal } = new AbortController()
    const sources = { clarifyTranscriptMaxBytes: 1_111, reviewBodyMaxBytes: 2_222 }
    let settings: Partial<Config> = {
      memoryDistillRuntime: 'first',
      defaultRuntime: 'main',
      memoryDistillModel: 'model-1',
      memoryDistillTimeoutMs: 60_000,
    }
    const round = createMemoryDistillRound({
      configuration: { read: async () => settings as Config },
      worker: {
        tick: async (options) => {
          ticks.push(options)
          return { picked: 0, succeeded: 0, failed: 0, candidatesCreated: 0 }
        },
      },
    })
    await round(signal)
    settings = {
      memoryDistillRuntime: 'second',
      defaultRuntime: 'other',
      memoryDistillModel: 'model-2',
      memoryDistillTimeoutMs: 120_000,
      memoryDistillSourceContext: sources,
    }
    await round(signal)
    settings = { ...settings, memoryDistillerEnabled: false }
    await round(signal)
    expect(ticks).toEqual([
      {
        runtimeName: 'first',
        defaultRuntime: 'main',
        model: 'model-1',
        sourceContextBudget: resolveSourceContextBudget(undefined),
        timeoutMs: 60_000,
        signal,
      },
      {
        runtimeName: 'second',
        defaultRuntime: 'other',
        model: 'model-2',
        sourceContextBudget: resolveSourceContextBudget(sources),
        timeoutMs: 120_000,
        signal,
      },
    ])
  })
})
