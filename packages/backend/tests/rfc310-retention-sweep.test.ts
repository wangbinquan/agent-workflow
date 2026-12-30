// RFC-310 T71 —— retention 终于有了消费者。
//
// 在此之前 `AutomationPolicy.retention.*TtlDays` 是一个**零消费者**的策略字段：
// schema 里有、设置页能改、文档写着「按保留期保留」，而终态 Mission 的 attempt
// 台账与证据指针只增不减。零消费者的策略比没有策略更坏——它让人以为清理在发生。
//
// 这组用例锁四条边界，每一条都对应一种「清多了」或「清少了」的真实事故：
//   ①终态 + 过期 ⇒ 已结算 attempt 真删、bundle 指针标 expired；
//   ②终态但**未到期** ⇒ 一个字节都不动（TTL 不是摆设）；
//   ③**非终态** ⇒ 无论多老都不动（在跑的任务的台账是它自己的回退基准）；
//   ④终态过期但 attempt **未结算** ⇒ 不删。终态 Mission 理论上不该还有在途行，
//     真有就是需要有人看的异常，不该被保留期顺手抹掉。
//
// RFC-747：策略读不到的那条原样留下，并报出是哪一条；别的照清。从前它一声不响地被跳过，这一轮照样算成功。
//
// 另锁一条口径：**不删 evidence blob**。这一版只标记，因为本仓没有覆盖全部生产者
// 的引用索引（pipeline bundle 根本没有 DB 指针行），删 blob 等于按猜测删证据。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { ulid } from 'ulid'

import {
  sweepDevelopmentRetention,
  type RetentionPolicyReader,
} from '../src/modules/development-automation/infrastructure/retentionSweeper'
import { defaultAutomationPolicyContent } from '../src/modules/development-automation/domain/automationPolicy'
import { buildPr3Fixture, type ProviderPr3Fixture as Pr3Fixture } from './helpers/rfc310Pr3Fixture'
import { describeEachProvider } from './helpers/eachProvider'

const DAY = 24 * 60 * 60 * 1000
const NOW = 100 * DAY

function readerWith(ttlDays: { bundles: number; attempts: number }): RetentionPolicyReader {
  const base = defaultAutomationPolicyContent()
  return {
    async getPolicyRevisionContent() {
      return {
        ...base,
        retention: {
          ...base.retention,
          requirementBundleTerminalTtlDays: ttlDays.bundles,
          attemptLedgerTtlDays: ttlDays.attempts,
        },
      }
    },
  }
}

interface SeedOptions {
  readonly terminalAt: number | null
  readonly settleAttempt?: boolean
  readonly policyRevision?: number | null
}

async function seedMission(
  fx: Pr3Fixture,
  missionId: string,
  options: SeedOptions,
): Promise<{ attemptId: string; bundleRefId: string }> {
  await fx.store.createMission({
    id: missionId,
    revision: 0,
    epoch: 0,
    status: options.terminalAt === null ? 'watching' : 'merged',
    automationMode: 'active',
    transitionFence: 'none',
    repositoryId: 'repo-1',
    sourceKind: 'direct',
    sourceContentDigest: 'a'.repeat(64),
    requestedSourceKey: null,
    externalId: null,
    resolvedSourceKey: null,
    resolvedAdapterId: null,
    resolvedAdapterRevision: null,
    deliveryKind: 'create-merge-request',
    deliveryTargetRef: null,
    deliverySourceBranch: null,
    adoptedMrRef: null,
    assignmentId: null,
    employeeId: fx.employeeId,
    employeeRevision: 1,
    policyId: fx.policyId,
    policyRevision: options.policyRevision === undefined ? 1 : options.policyRevision,
    requirementBundleRef: null,
    repositoryFactsRef: null,
    uploadPlanRef: null,
    uploadPlacementRef: null,
    uploadPublicationRef: null,
    mrClaimId: null,
    currentActionRunId: null,
    readinessJson: null,
    blockCode: null,
    blockDetail: null,
    terminalKind: options.terminalAt === null ? null : 'merged',
    terminalUploadFulfillment: null,
    terminalAt: options.terminalAt,
    launchIdempotencyKey: `idem-${missionId}`,
    createdBy: null,
    createdAt: 0,
    updatedAt: 0,
  })

  const runId = `run-${missionId}`
  await fx.store.createActionRun({
    id: runId,
    missionId,
    missionRevision: 0,
    decisionId: `dec-${missionId}`,
    capabilityId: 'change.implement',
    capabilityContractVersion: 1,
    templateId: 'tpl',
    templateRevision: 1,
    workSetDigest: null,
    inputFactDigest: 'b'.repeat(64),
    baselineRef: null,
    writable: true,
    now: 0,
  })
  const attemptId = ulid()
  const { developmentAgentAttempts, developmentBundleRefs } = tablesOf(fx.db)
  await insertOne(fx.db, developmentAgentAttempts, {
    id: attemptId,
    actionRunId: runId,
    rerunSeq: 0,
    attemptSeq: 0,
    executionRef: 'exec-1',
    baselineRef: 'base',
    nonceDigest: 'c'.repeat(64),
    inputDigest: 'd'.repeat(64),
    status: options.settleAttempt === false ? 'running' : 'validated',
    createdAt: 0,
    settledAt: options.settleAttempt === false ? null : 1,
  })

  const bundleRefId = ulid()
  await insertOne(fx.db, developmentBundleRefs, {
    id: bundleRefId,
    missionId,
    purpose: 'requirement-bundle',
    evidenceRef: 'bundle-1',
    manifestDigest: 'e'.repeat(64),
    fileCount: 1,
    totalBytes: 10,
    retentionState: 'active',
    createdAt: 0,
  })
  return { attemptId, bundleRefId }
}

async function attemptExists(fx: Pr3Fixture, id: string): Promise<boolean> {
  const { developmentAgentAttempts } = tablesOf(fx.db)
  const rows = await fx.db.select().from(developmentAgentAttempts)
  return rows.some((row) => row.id === id)
}

async function bundleState(fx: Pr3Fixture, id: string): Promise<string | undefined> {
  const { developmentBundleRefs } = tablesOf(fx.db)
  const rows = await fx.db.select().from(developmentBundleRefs)
  return rows.find((row) => row.id === id)?.retentionState
}

describeEachProvider('RFC-310 T71 —— 终态 Mission 的 retention 执行', (harness) => {
  test('terminal + expired: settled attempts are pruned and bundle pointers marked', async () => {
    const fx = await buildPr3Fixture({ db: harness.db })
    const seeded = await seedMission(fx, 'm-expired', { terminalAt: NOW - 40 * DAY })
    const result = await sweepDevelopmentRetention(
      fx.db,
      readerWith({ bundles: 30, attempts: 30 }),
      NOW,
    )
    expect({
      pruned: result.prunedAttempts,
      marked: result.markedBundleRefs,
      pending: result.expiredBundleRefsPending,
    }).toEqual({ pruned: 1, marked: 1, pending: 1 })
    expect(await attemptExists(fx, seeded.attemptId)).toBe(false)
    // 标记而非删除：可逆、可见，等引用索引到位才谈得上清 blob。
    expect(await bundleState(fx, seeded.bundleRefId)).toBe('expired')
  })

  test('terminal but inside the TTL: nothing is touched', async () => {
    const fx = await buildPr3Fixture({ db: harness.db })
    const seeded = await seedMission(fx, 'm-fresh', { terminalAt: NOW - 5 * DAY })
    const result = await sweepDevelopmentRetention(
      fx.db,
      readerWith({ bundles: 30, attempts: 30 }),
      NOW,
    )
    expect({ pruned: result.prunedAttempts, marked: result.markedBundleRefs }).toEqual({
      pruned: 0,
      marked: 0,
    })
    expect(await attemptExists(fx, seeded.attemptId)).toBe(true)
    expect(await bundleState(fx, seeded.bundleRefId)).toBe('active')
  })

  test('a live mission is never swept, however old', async () => {
    const fx = await buildPr3Fixture({ db: harness.db })
    const seeded = await seedMission(fx, 'm-live', { terminalAt: null })
    const result = await sweepDevelopmentRetention(
      fx.db,
      readerWith({ bundles: 1, attempts: 1 }),
      NOW,
    )
    // 在跑任务的 attempt 台账是它自己的回退基准，保留期与它无关。
    expect({ scanned: result.missionsScanned, pruned: result.prunedAttempts }).toEqual({
      scanned: 0,
      pruned: 0,
    })
    expect(await attemptExists(fx, seeded.attemptId)).toBe(true)
  })

  const UNREADABLE: readonly (readonly [string, () => Promise<unknown>, RegExp])[] = [
    ['cannot be read', () => Promise.reject(new Error('the policy table is locked')), /locked/],
    ['is gone', () => Promise.resolve(null), /^revision 2 of policy \S+ is missing or not valid$/],
    ['is not valid', () => Promise.resolve({ retention: 'for ever' }), /missing or not valid$/],
  ]
  test.each(UNREADABLE)(
    'RFC-747: a mission whose policy %s stays as it is and is named, the others are swept',
    async (_what, unreadable, message) => {
      const fx = await buildPr3Fixture({ db: harness.db })
      const expired = { terminalAt: NOW - 40 * DAY }
      // The one that ended first comes first; the mission without a policy is no failure.
      await seedMission(fx, 'm-without', { terminalAt: NOW - 43 * DAY, policyRevision: null })
      const stuck = await seedMission(fx, 'm-stuck', {
        terminalAt: NOW - 42 * DAY,
        policyRevision: 2,
      })
      const same = await seedMission(fx, 'm-same', {
        terminalAt: NOW - 41 * DAY,
        policyRevision: 2,
      })
      const other = await seedMission(fx, 'm-other', expired)
      const readable = readerWith({ bundles: 30, attempts: 30 })
      const result = await sweepDevelopmentRetention(
        fx.db,
        {
          async getPolicyRevisionContent(policyId, revision): Promise<unknown> {
            if (revision === 2) return await unreadable()
            return await readable.getPolicyRevisionContent(policyId, revision)
          },
        },
        NOW,
      )
      expect(result).toMatchObject({
        missionsScanned: 4,
        prunedAttempts: 1,
        markedBundleRefs: 1,
        failure: { piece: 'm-stuck', message: expect.stringMatching(message) },
      })
      for (const left of [stuck, same]) {
        expect(await attemptExists(fx, left.attemptId)).toBe(true)
        expect(await bundleState(fx, left.bundleRefId)).toBe('active')
      }
      expect(await attemptExists(fx, other.attemptId)).toBe(false)
    },
  )

  test('an unsettled attempt on a terminal mission survives the sweep', async () => {
    const fx = await buildPr3Fixture({ db: harness.db })
    const seeded = await seedMission(fx, 'm-unsettled', {
      terminalAt: NOW - 40 * DAY,
      settleAttempt: false,
    })
    const result = await sweepDevelopmentRetention(
      fx.db,
      readerWith({ bundles: 30, attempts: 30 }),
      NOW,
    )
    // 终态 Mission 上还有在途 attempt 是需要有人看的异常，不该被保留期抹掉。
    expect(result.prunedAttempts).toBe(0)
    expect(await attemptExists(fx, seeded.attemptId)).toBe(true)
    expect(await bundleState(fx, seeded.bundleRefId)).toBe('expired')
  })
})
