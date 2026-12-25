// RFC-739 (design §2.2): which settings the distillation goes by used to be read in the assembly root. The policy decides
// what is distilled at all and falls back to a fresh installation's when the configuration cannot be read; one round of the
// background job does nothing while the distiller is off, and hands the worker the settings of this moment.
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_DISTILL_POLICY,
  resolveDistillPolicy,
  resolveSourceContextBudget,
  type Config,
} from '@agent-workflow/shared'
import { createMemoryDistillRound } from '@/modules/memory/application/distill/distillRound'
import { createDistillPolicySource } from '@/modules/memory/application/distill/schedule'

describe('what is distilled', () => {
  test('the policy follows the configuration of this moment', async () => {
    let settings: Partial<Config> = { memoryDistillSources: { agentRun: false } }
    const policy = createDistillPolicySource({ read: async () => settings as Config })
    expect(await policy()).toEqual(resolveDistillPolicy(settings))
    expect((await policy()).sources['agent-run']).toBe(false)
    settings = { memoryDistillLang: 'zh-CN' }
    expect(await policy()).toEqual({ ...DEFAULT_DISTILL_POLICY, outputLang: 'zh-CN' })
  })

  test("a configuration that cannot be read leaves a fresh installation's policy in force", async () => {
    const policy = createDistillPolicySource({
      read: () => Promise.reject(new Error('config.json is not JSON')),
    })
    expect(await policy()).toEqual(DEFAULT_DISTILL_POLICY)
  })
})

describe('one round of the distiller', () => {
  function round(settings: Partial<Config>) {
    const ticks: unknown[] = []
    const run = createMemoryDistillRound({
      configuration: { read: async () => settings as Config },
      worker: {
        tick: async (options) => {
          ticks.push(options)
          return { picked: 0, succeeded: 0, failed: 0, candidatesCreated: 0 }
        },
      },
    })
    return { run, ticks }
  }

  test('nothing is distilled while the distiller is switched off', async () => {
    const { run, ticks } = round({ memoryDistillerEnabled: false })
    await run(new AbortController().signal)
    expect(ticks).toEqual([])
  })

  test('the worker gets the chosen runtime, model, source size and time limit, and the stop signal', async () => {
    const { signal } = new AbortController()
    const chosen = round({
      memoryDistillRuntime: 'distiller',
      defaultRuntime: 'main',
      memoryDistillModel: 'model-1',
      memoryDistillTimeoutMs: 90_000,
    })
    await chosen.run(signal)
    expect(chosen.ticks).toEqual([
      {
        runtimeName: 'distiller',
        defaultRuntime: 'main',
        model: 'model-1',
        sourceContextBudget: resolveSourceContextBudget(undefined),
        timeoutMs: 90_000,
        signal,
      },
    ])
  })

  test('what is not set is said to be not set, so that the owner of the default decides', async () => {
    const { run, ticks } = round({ memoryDistillerEnabled: true })
    await run(new AbortController().signal)
    expect(ticks).toMatchObject([{ runtimeName: null, defaultRuntime: null, model: null }])
  })

  test('a configuration that cannot be read fails the round', async () => {
    const run = createMemoryDistillRound({
      configuration: { read: () => Promise.reject(new Error('unreadable')) },
      worker: { tick: () => Promise.reject(new Error('not reached')) },
    })
    await expect(run(new AbortController().signal)).rejects.toThrow('unreadable')
  })
})
