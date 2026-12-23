// RFC-508 — 流水线证据端口与 MR 事实采集（RFC-294 S10）。
//
// 行为（端口用内存替身）：暂存工厂的核对、collect / trigger / rerun 的暂存生命周期与返回字段、MR 事实读取的映射、MR 事实采集的四条错误与
// 成功时的摘要、投影和线程摘要。位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import {
  createDevelopmentMrFacts,
  createDevelopmentMrFactsCollector,
} from '@/modules/development-automation/application/developmentMrFacts'
import type {
  DevelopmentMrFactsSnapshot,
  DevelopmentMrFactsSourcePort,
} from '@/modules/development-automation/application/ports/developmentDelivery'
import type {
  EvidenceStagingFactory,
  EvidenceStagingLease,
  PipelineStagingFactories,
} from '@/modules/development-automation/application/ports/evidenceStaging'
import type { SelectedPipelineEvidenceRunnerPort } from '@/modules/development-automation/application/ports/reconcilerPorts'
import { createSelectedPipelineEvidence } from '@/modules/development-automation/application/selectedPipelineEvidence'
import { canonicalDigest } from '@/modules/development-automation/domain/canonicalJson'
import { projectMrCells } from '@/modules/development-automation/domain/mrFacts'
import { sha256Hex } from '@/platform/contracts/hash'
import { mintOpaqueIdentity } from '@/platform/contracts/opaqueIdentity'

// ④ Behaviour, through the new locations with in-memory ports.

type Lease = EvidenceStagingLease & { readonly name: string }

/** RFC-605: staging tokens carry no data, so the fixtures name each lease's token here for the runner's log. */
const leaseNames = new WeakMap<object, string>()

function stagingFixture(
  options: {
    readonly asyncCreate?: boolean
    readonly asyncClose?: boolean
    readonly foreign?: 'collect' | 'trigger' | 'rerun'
  } = {},
) {
  const log: string[] = []
  const factory = (name: 'collect' | 'trigger' | 'rerun'): EvidenceStagingFactory => {
    // RFC-605: distinct identities per factory (the former `{ name }` objects were never read).
    const namespace = {
      kind: 'evidence-staging-namespace' as const,
      reference: mintOpaqueIdentity<'evidence-staging-namespace'>(),
    }
    const leaseNamespace =
      options.foreign === name
        ? {
            kind: 'evidence-staging-namespace' as const,
            reference: mintOpaqueIdentity<'evidence-staging-namespace'>(),
          }
        : namespace
    const lease = (): Lease => {
      const token = mintOpaqueIdentity<'evidence-staging'>()
      leaseNames.set(token, name)
      return {
        name,
        reference: {
          kind: 'evidence-staging',
          namespace: leaseNamespace,
          reference: token,
        },
        writeText: () => undefined,
        importTree: () => ({}) as never,
        putDocument: () => ({ sha256: 'a'.repeat(64), bytes: 0 }),
        close: () => {
          log.push(`close ${name}`)
          if (!options.asyncClose) return undefined
          return Promise.resolve().then(() => {
            log.push(`closed ${name}`)
          })
        },
      }
    }
    return {
      namespace,
      create: () => {
        log.push(`create ${name}`)
        return (options.asyncCreate ? Promise.resolve(lease()) : lease()) as never
      },
    } as EvidenceStagingFactory
  }
  const staging: PipelineStagingFactories = {
    collect: factory('collect'),
    trigger: factory('trigger'),
    rerun: factory('rerun'),
  }
  return { staging, log }
}

const FAILURE = { code: 'adapter-failed' } as never
const ENVELOPE = { providerKey: 'ci' } as never
const BUDGET = { maxFiles: 1, maxFileBytes: 2, maxTotalBytes: 3 }
const COLLECT_INPUT = {
  adapterBindingRef: 'binding@1',
  headSha: 'a'.repeat(40),
  targetSha: 'b'.repeat(40),
  gateKeys: ['build'],
}
const TRIGGER_INPUT = {
  adapterBindingRef: 'binding@1',
  headSha: 'a'.repeat(40),
  gateKeys: ['build'],
  idempotencyKey: 'key-1',
}
const RERUN_INPUT = {
  adapterBindingRef: 'binding@1',
  runRef: 'run-1',
  gateKey: 'build',
  headSha: 'a'.repeat(40),
  idempotencyKey: 'key-2',
}

function runnerFixture(
  log: string[],
  outcome: 'ok' | 'failed' | 'throws',
): SelectedPipelineEvidenceRunnerPort {
  const answer = async <T>(name: string, input: { readonly staging: unknown }, ok: T) => {
    const token = (input.staging as { readonly reference: object }).reference
    log.push(`${name} ${JSON.stringify({ lease: leaseNames.get(token) })}`)
    if (outcome === 'throws') throw new Error(`${name}-boom`)
    return outcome === 'ok' ? ok : { ok: false as const, failure: FAILURE }
  }
  return {
    collect: (input) =>
      answer('collect', input, { ok: true as const, envelope: ENVELOPE, outputBudget: BUDGET }),
    trigger: (input) =>
      answer('trigger', input, {
        ok: true as const,
        envelope: { runRef: 'run-9', providerReceiptRef: 'receipt-9', adopted: true },
      }),
    rerun: (input) =>
      answer('rerun', input, {
        ok: true as const,
        envelope: { runRef: 'run-1', attempt: 2, providerReceiptRef: 'receipt-2' },
      }),
  }
}

describe('RFC-508 ④ 流水线证据端口（选定实现）', () => {
  test('三个暂存工厂在创建时逐个核对，任一不合格就抛', () => {
    const { staging, log } = stagingFixture()
    expect(() => createSelectedPipelineEvidence(runnerFixture(log, 'ok'), staging)).not.toThrow()
    for (const name of ['collect', 'trigger', 'rerun'] as const)
      expect(() =>
        createSelectedPipelineEvidence(runnerFixture(log, 'ok'), {
          ...staging,
          [name]: { namespace: staging[name].namespace } as never,
        }),
      ).toThrow('evidence-staging-factory-incomplete')
    expect(log).toEqual([])
  })

  test('collect 成功时交出原 envelope、暂存与输出预算，不关闭暂存；cleanup 关闭它', async () => {
    const { staging, log } = stagingFixture({ asyncCreate: true })
    const port = createSelectedPipelineEvidence(runnerFixture(log, 'ok'), staging)
    const out = await port.collect(COLLECT_INPUT)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.envelope).toBe(ENVELOPE)
    expect(out.outputBudget).toBe(BUDGET)
    expect((out.staging as Lease).name).toBe('collect')
    expect(log).toEqual(['create collect', 'collect {"lease":"collect"}'])
    await out.cleanup()
    expect(log).toEqual(['create collect', 'collect {"lease":"collect"}', 'close collect'])
  })

  test('collect 失败时先关闭暂存（等异步关闭完成）再返回原失败', async () => {
    const { staging, log } = stagingFixture({ asyncClose: true })
    const port = createSelectedPipelineEvidence(runnerFixture(log, 'failed'), staging)
    const out = await port.collect(COLLECT_INPUT)
    log.push('returned')
    expect(out).toEqual({ ok: false, failure: FAILURE })
    expect(log).toEqual([
      'create collect',
      'collect {"lease":"collect"}',
      'close collect',
      'closed collect',
      'returned',
    ])
  })

  test('暂存不属于该工厂的命名空间时抛错，不调用执行面', async () => {
    for (const name of ['collect', 'trigger', 'rerun'] as const) {
      const { staging, log } = stagingFixture({ foreign: name })
      const port = createSelectedPipelineEvidence(runnerFixture(log, 'ok'), staging)
      const call =
        name === 'collect'
          ? port.collect(COLLECT_INPUT)
          : name === 'trigger'
            ? port.trigger(TRIGGER_INPUT)
            : port.rerun(RERUN_INPUT)
      await expect(call).rejects.toThrow('evidence-staging-namespace-mismatch')
      expect(log).toEqual([`create ${name}`])
    }
  })

  test('trigger 与 rerun 成功时返回 envelope 对应的字段，并关闭暂存一次', async () => {
    const { staging, log } = stagingFixture({ asyncCreate: true, asyncClose: true })
    const port = createSelectedPipelineEvidence(runnerFixture(log, 'ok'), staging)
    expect(await port.trigger(TRIGGER_INPUT)).toEqual({
      ok: true,
      runRef: 'run-9',
      providerReceiptRef: 'receipt-9',
      adopted: true,
    })
    expect(await port.rerun(RERUN_INPUT)).toEqual({
      ok: true,
      runRef: 'run-1',
      attempt: 2,
      providerReceiptRef: 'receipt-2',
    })
    expect(log).toEqual([
      'create trigger',
      'trigger {"lease":"trigger"}',
      'close trigger',
      'closed trigger',
      'create rerun',
      'rerun {"lease":"rerun"}',
      'close rerun',
      'closed rerun',
    ])
  })

  test('trigger 与 rerun 失败时返回原失败，执行面抛错时原样抛出；两种情况都关闭暂存一次', async () => {
    const failed = stagingFixture()
    const port = createSelectedPipelineEvidence(runnerFixture(failed.log, 'failed'), failed.staging)
    expect(await port.trigger(TRIGGER_INPUT)).toEqual({ ok: false, failure: FAILURE })
    expect(await port.rerun(RERUN_INPUT)).toEqual({ ok: false, failure: FAILURE })
    expect(failed.log.filter((line) => line.startsWith('close'))).toEqual([
      'close trigger',
      'close rerun',
    ])
    const thrown = stagingFixture({ asyncClose: true })
    const throwing = createSelectedPipelineEvidence(
      runnerFixture(thrown.log, 'throws'),
      thrown.staging,
    )
    await expect(throwing.trigger(TRIGGER_INPUT)).rejects.toThrow('trigger-boom')
    await expect(throwing.rerun(RERUN_INPUT)).rejects.toThrow('rerun-boom')
    expect(thrown.log.filter((line) => line.startsWith('close'))).toEqual([
      'close trigger',
      'closed trigger',
      'close rerun',
      'closed rerun',
    ])
  })
})

const thread = (
  threadRef: string,
  authorClass: 'human' | 'bot' | 'self',
  resolved: boolean,
  lastBody: string,
) => ({
  threadRef,
  revision: `${threadRef}@1`,
  authorClass,
  resolved,
  lastBody,
  path: resolved ? null : 'src/a.ts',
  messages: [
    {
      messageRef: `${threadRef}-m1`,
      parentMessageRef: null,
      authorClass,
      body: lastBody,
      path: null,
      createdAt: null,
    },
  ],
})
const SNAPSHOT: DevelopmentMrFactsSnapshot = {
  mrRef: '7',
  headSha: 'c'.repeat(40),
  targetSha: 'd'.repeat(40),
  targetBranch: 'main',
  state: 'opened',
  draft: false,
  mergeableState: 'mergeable',
  approvalHold: null,
  mergedCommitSha: null,
  mergedAt: null,
  threads: [
    thread('t1', 'human', false, 'please rename'),
    thread('t2', 'human', true, 'done'),
    thread('t3', 'self', false, 'bot reply'),
    thread('t4', 'bot', false, 'lint'),
  ],
}

function sourceFixture(
  answer: Awaited<ReturnType<DevelopmentMrFactsSourcePort['collect']>>,
): DevelopmentMrFactsSourcePort & { readonly calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    collect: async (repositoryId, mrRef, options) => {
      calls.push(`${repositoryId} ${mrRef} ${options.selfMarker}`)
      return answer
    },
  }
}

describe('RFC-508 ④ MR 事实读取', () => {
  test('失败原样返回', async () => {
    const failure = { ok: false as const, code: 'code-host-connection-missing', detail: 'none' }
    const source = sourceFixture(failure)
    expect(await createDevelopmentMrFacts({ mrFacts: source }).collect('repo-1', '7', 'm1')).toBe(
      failure,
    )
    expect(source.calls).toEqual(['repo-1 7 m1'])
  })

  test('成功时映射快照，未解决计数不含已解决与自己的线程，线程正文取最后一条', async () => {
    const source = sourceFixture({ ok: true, snapshot: SNAPSHOT })
    const out = await createDevelopmentMrFacts({ mrFacts: source }).collect('repo-1', '7', 'm1')
    expect(out).toEqual({
      ok: true,
      snapshot: {
        state: 'opened',
        headSha: SNAPSHOT.headSha,
        targetSha: SNAPSHOT.targetSha,
        targetBranch: 'main',
        draft: false,
        mergeableState: 'mergeable',
        approvalHold: null,
        mergedCommitSha: null,
        unresolvedReviewCount: 2,
        reviewThreads: SNAPSHOT.threads.map((item) => ({
          threadRef: item.threadRef,
          revision: item.revision,
          authorClass: item.authorClass,
          resolved: item.resolved,
          body: item.lastBody,
          path: item.path,
          messages: item.messages,
        })),
      },
    })
  })
})

describe('RFC-508 ④ MR 事实采集', () => {
  const NOW = 1_700_000_000_000
  const collector = (
    source: DevelopmentMrFactsSourcePort,
    target: { readonly repositoryId: string; readonly mrIid: string } | null = {
      repositoryId: 'repo-1',
      mrIid: '7',
    },
  ) => {
    const reads: string[] = []
    let clock = 0
    const port = createDevelopmentMrFactsCollector({
      provider: {
        readMrFactTarget: async (input) => {
          reads.push(`${input.missionId} ${input.mrClaimId}`)
          return target
        },
      },
      mrFacts: source,
      now: () => {
        clock += 1
        return NOW
      },
    })
    return { port, reads, clockReads: () => clock }
  }

  test('四条错误文案逐字不变', async () => {
    const ok = sourceFixture({ ok: true, snapshot: SNAPSHOT })
    await expect(collector(ok).port.collect({ missionId: 'm1', mrClaimId: null })).rejects.toThrow(
      /^mission m1 has no MR claim to collect facts for$/,
    )
    await expect(
      collector(ok, null).port.collect({ missionId: 'm1', mrClaimId: 'c1' }),
    ).rejects.toThrow(/^mr claim c1 or mission not found$/)
    const missing = sourceFixture({ ok: false, code: 'code-host-connection-missing', detail: 'x' })
    await expect(
      collector(missing).port.collect({ missionId: 'm1', mrClaimId: 'c1' }),
    ).rejects.toThrow(/^no code-host binding for repository repo-1$/)
    const other = sourceFixture({ ok: false, code: 'rate-limited', detail: 'retry later' })
    await expect(
      collector(other).port.collect({ missionId: 'm1', mrClaimId: 'c1' }),
    ).rejects.toThrow(/^mr facts collect failed: rate-limited: retry later$/)
  })

  test('成功时快照摘要、按同一时钟投影的事实格与线程摘要和此前相同', async () => {
    const source = sourceFixture({ ok: true, snapshot: SNAPSHOT })
    const { port, reads, clockReads } = collector(source)
    const out = await port.collect({ missionId: 'm1', mrClaimId: 'c1' })
    const snapshotRef = canonicalDigest(SNAPSHOT)
    expect(reads).toEqual(['m1 c1'])
    expect(source.calls).toEqual(['repo-1 7 m1'])
    expect(clockReads()).toBe(1)
    expect(out).toEqual({
      cells: projectMrCells({ ...SNAPSHOT, headSha: SNAPSHOT.headSha! }, 0, snapshotRef, NOW),
      snapshotRef,
      headSha: SNAPSHOT.headSha,
      targetSha: SNAPSHOT.targetSha,
      threads: SNAPSHOT.threads.map((item) => ({
        threadRef: item.threadRef,
        revision: item.revision,
        authorClass: item.authorClass,
        resolved: item.resolved,
        bodyDigest: sha256Hex(item.lastBody),
        body: item.lastBody,
        path: item.path,
      })),
    })
    expect(Object.keys(out.cells).length).toBeGreaterThan(0)
  })

  test('没有头提交时事实格为空，摘要仍取整个快照', async () => {
    const headless = { ...SNAPSHOT, headSha: null }
    const out = await collector(sourceFixture({ ok: true, snapshot: headless })).port.collect({
      missionId: 'm1',
      mrClaimId: 'c1',
    })
    expect(out.cells).toEqual({})
    expect(out.snapshotRef).toBe(canonicalDigest(headless))
    expect(out.headSha).toBeNull()
  })
})
