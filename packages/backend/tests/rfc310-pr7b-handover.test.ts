// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-310 PR-7b T80 —— handoff / attach-MR / resume 三命令。
//
// 锁：①handoff：bump epoch + fence，在途 attempt discarded、prepared effect
// invalidated；dispatched effect 不猜结果——保持 fence 交 settleFence（pending
// 语义），无悬挂时命令内直接收口 tracking-only 且 MR claim 保留；②attach：
// 平台主动 observe 校验（不信入参自述）、唯一 claim 撞后消歧异主才拒、转
// adopt 继续 tracking；所挂 MR 已 merged/closed 同一命令内 authoritative
// terminal + upload fulfillment 如实定格（unfulfilled ≠ success）；未结算
// effect 拒绑；③resume：先把 MR/pipeline facts 标记过期（下轮强制 recollect）
// 再 bump epoch 回 active；admissibility 拒非 tracking。④HTTP 面 permission
// 三新点 + typed 错误码。命令层多断言收单 test 防 --randomize。

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { composeDevelopmentAutomation } from '@/modules/development-automation/composition'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/composition/localVerificationCommands'

import {
  attachMergeRequest,
  handoffMission,
  resumeMission,
} from '../src/modules/development-automation/application/commands/missionHandover'
import type {
  MissionRow,
  MissionPersistence,
} from '../src/modules/development-automation/application/ports/missionStore'
import type { MrEffectsPort } from '../src/modules/development-automation/application/ports/reconcilerPorts'
import { canonicalDigest } from '../src/modules/development-automation/domain/canonicalJson'
import { createSession } from './helpers/auth/sessionStore'
import { createUser } from './helpers/userFixture'
import { buildPr3Fixture, type ProviderPr3Fixture } from './helpers/rfc310Pr3Fixture'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import {
  composeStandaloneDevelopmentAutomationSelections,
  unusedDevelopmentProviders,
} from './helpers/developmentAutomation'
import { missionEffectState } from './helpers/developmentEffects'

async function seedMission(
  store: MissionPersistence,
  overrides: Partial<MissionRow> = {},
): Promise<string> {
  const now = Date.now()
  const missionId = overrides.id ?? ulid()
  await store.createMission({
    id: missionId,
    revision: 0,
    epoch: 0,
    status: 'watching',
    automationMode: 'active',
    transitionFence: 'none',
    repositoryId: 'repo-7b',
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
    employeeId: null,
    employeeRevision: null,
    policyId: null,
    policyRevision: null,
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
    terminalKind: null,
    terminalUploadFulfillment: null,
    terminalAt: null,
    launchIdempotencyKey: `idem-${missionId}`,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  })
  return missionId
}

function observing(state: 'opened' | 'merged' | 'closed', sourceSha: string | null): MrEffectsPort {
  return {
    async observe(_repo, mrRef) {
      return {
        ok: true,
        observation: { mrRef, state, sourceSha, targetBranch: 'main', webUrl: null },
      }
    },
    async ensure() {
      throw new Error('not used')
    },
    async reply() {
      throw new Error('not used')
    },
  }
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e as { code?: string },
  )
  expect(err?.code).toBe(code)
}

/** RFC-603: observing the MR fails the way the code-host binding does when it cannot reach the MR. */
function unobservable(): MrEffectsPort {
  return {
    ...observing('opened', null),
    async observe() {
      return { ok: false, code: 'code-host-unavailable', detail: 'no code-host connection' }
    },
  }
}

/** The key the repository is bound to, and the repositories somebody asked about. */
function boundTo(key: { codeHostEndpointRef: string; stableProjectRef: string } | null) {
  const asked: string[] = []
  return {
    asked,
    repositoryClaimKeys: {
      async resolve(repositoryId: string) {
        asked.push(repositoryId)
        return key
      },
    },
  }
}

function handoverDeps(fx: ProviderPr3Fixture, mrEffects?: MrEffectsPort) {
  return {
    repositoryClaimKeys: boundTo(null).repositoryClaimKeys,
    store: fx.deps().store,
    snapshots: fx.snapshots,
    // RFC-603: the ports are required; a test that does not attach leaves MR effects to the helper's double.
    ports: fx.deps(mrEffects === undefined ? {} : { mrEffects }).ports,
    now: () => Date.now(),
  }
}

describe('rfc310 pr7b — handoff command', () => {
  describeEachProvider('provider', (harness) => {
    test('RFC-370: malformed handoff input returns mission-input-invalid', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      await expect(
        handoffMission(handoverDeps(fx), { missionId: 'missing', reason: 5 }),
      ).rejects.toMatchObject({
        category: 'validation',
        code: 'mission-input-invalid',
        message: 'reason: Invalid input: expected string, received number',
      })
    }, 120_000)

    test('fences, revokes in-flight action, invalidates prepared effects; dispatched effects keep the fence pending', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      const now = Date.now()

      // A) 干净 mission：直接收口 tracking-only（epoch+1、fence 清、claim 保留）。
      const clean = await seedMission(fx.store, { mrClaimId: 'claim-keep' })
      const done = await handoffMission(handoverDeps(fx), { missionId: clean, reason: 'manual' })
      expect(done).toEqual({ automationMode: 'tracking-only', status: 'watching', pending: false })
      const cleanRow = (await fx.store.getMission(clean))!
      expect(cleanRow.epoch).toBe(1)
      expect(cleanRow.transitionFence).toBe('none')
      expect(cleanRow.mrClaimId).toBe('claim-keep')

      // B) 在途 action + prepared/dispatched effect 的处置矩阵。
      const busy = await seedMission(fx.store, { status: 'working' })
      const runId = `run-${busy}`
      await fx.store.createActionRun({
        id: runId,
        missionId: busy,
        missionRevision: 0,
        decisionId: `dec-${busy}`,
        capabilityId: 'change.implement',
        capabilityContractVersion: 1,
        templateId: null,
        templateRevision: null,
        workSetDigest: null,
        inputFactDigest: 'e'.repeat(64),
        baselineRef: 'base',
        writable: true,
        now,
      })
      await fx.store.claimAttempt({
        id: `att-${busy}`,
        actionRunId: runId,
        rerunSeq: 0,
        attemptSeq: 0,
        executionRef: null,
        baselineRef: 'base',
        nonceDigest: 'n'.repeat(64),
        inputDigest: 'i'.repeat(64),
        now,
      })
      {
        const m = (await fx.store.getMission(busy))!
        await fx.store.occUpdate(m.id, m.revision, m.epoch, { currentActionRunId: runId })
      }
      const prepared = await fx.store.prepareEffect({
        id: ulid(),
        missionId: busy,
        actionRunId: null,
        effectKind: 'candidate-push',
        intentDigest: canonicalDigest({ a: 1 }),
        idempotencyKey: `p:${busy}`,
        epoch: 0,
        now,
      })
      const dispatched = await fx.store.prepareEffect({
        id: ulid(),
        missionId: busy,
        actionRunId: null,
        effectKind: 'mr-ensure',
        intentDigest: canonicalDigest({ b: 2 }),
        idempotencyKey: `d:${busy}`,
        epoch: 0,
        now,
      })
      await fx.store.markEffectDispatched(dispatched.effect.id, now)

      const pending = await handoffMission(handoverDeps(fx), { missionId: busy })
      expect(pending.pending).toBe(true)
      const busyRow = (await fx.store.getMission(busy))!
      expect(busyRow.transitionFence).toBe('handoff-pending')
      expect(busyRow.epoch).toBe(1)
      expect(busyRow.currentActionRunId).toBeNull()
      // 在途 attempt discarded、run failed。
      expect((await fx.store.listAttempts(runId))[0]!.status).toBe('discarded')
      expect((await fx.store.getActionRun(runId))!.status).toBe('failed')
      // prepared 作废、dispatched 保留（settleFence 按外部真相结算）。
      expect(await missionEffectState(fx.db, busy, prepared.effect.id)).toBe('invalidated')
      expect(await missionEffectState(fx.db, busy, dispatched.effect.id)).toBe('dispatched')

      // 二次 handoff：fence 已挂 → mission-command-transition-pending。
      await expect(handoffMission(handoverDeps(fx), { missionId: busy })).rejects.toThrow(
        'transition-pending',
      )
    }, 120_000)
  })
})

describe('rfc310 pr7b — attach command', () => {
  describeEachProvider('provider', (harness) => {
    test('RFC-370: malformed attach input returns mission-input-invalid', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      await expect(
        attachMergeRequest(handoverDeps(fx), { missionId: 'missing', mrIid: '' }),
      ).rejects.toMatchObject({ category: 'validation', code: 'mission-input-invalid' })
    }, 120_000)

    test('binds an open MR (adopt + claim + cells); merged MR settles terminal with honest fulfillment; typed refusals', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })

      // 拒：非 tracking-only。
      const active = await seedMission(fx.store)
      await expect(
        attachMergeRequest(handoverDeps(fx, observing('opened', 'aa'.repeat(20))), {
          missionId: active,
          mrIid: '7',
          codeHostEndpointRef: 'gitlab',
          stableProjectRef: 'grp/repo',
        }),
      ).rejects.toThrow('attach-requires-tracking-only')

      // 拒：未结算 effect。
      const withEffect = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const eff = await fx.store.prepareEffect({
        id: ulid(),
        missionId: withEffect,
        actionRunId: null,
        effectKind: 'mr-ensure',
        intentDigest: canonicalDigest({ x: 1 }),
        idempotencyKey: `k:${withEffect}`,
        epoch: 0,
        now: Date.now(),
      })
      await fx.store.markEffectDispatched(eff.effect.id, Date.now())
      await expectCode(
        attachMergeRequest(handoverDeps(fx, observing('opened', null)), {
          missionId: withEffect,
          mrIid: '8',
          codeHostEndpointRef: 'gitlab',
          stableProjectRef: 'grp/repo',
        }),
        'mission-effects-unsettled',
      )

      // 拒：observe 失败 / claim 键推不出。
      const bare = await seedMission(fx.store, { automationMode: 'tracking-only' })
      await expectCode(
        attachMergeRequest(handoverDeps(fx, unobservable()), { missionId: bare, mrIid: '9' }),
        'mr-observe-unavailable',
      )
      await expectCode(
        attachMergeRequest(handoverDeps(fx, observing('opened', null)), {
          missionId: bare,
          mrIid: '9',
        }),
        'mr-binding-unresolved',
      )

      // 拒：claim 已归他人。
      const rival = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const rivalOwner = await seedMission(fx.store)
      await fx.store.claimMr({
        id: 'claim-rival',
        codeHostEndpointRef: 'gitlab',
        stableProjectRef: 'grp/repo',
        mrIid: '10',
        missionId: rivalOwner,
        epoch: 0,
        headSha: null,
        now: Date.now(),
      })
      await expectCode(
        attachMergeRequest(handoverDeps(fx, observing('opened', null)), {
          missionId: rival,
          mrIid: '10',
          codeHostEndpointRef: 'gitlab',
          stableProjectRef: 'grp/repo',
        }),
        'mr-owned-by-another-mission',
      )

      // 成：opened → adopt 绑定 + cells + tracking 继续。
      const attach = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const bound = await attachMergeRequest(
        handoverDeps(fx, observing('opened', 'ab'.repeat(20))),
        {
          missionId: attach,
          mrIid: '11',
          codeHostEndpointRef: 'gitlab',
          stableProjectRef: 'grp/repo',
        },
      )
      expect(bound.terminal).toBeNull()
      expect(bound.deliveryKind).toBe('adopt-merge-request')
      const attachRow = (await fx.store.getMission(attach))!
      expect(attachRow.deliveryKind).toBe('adopt-merge-request')
      expect(attachRow.adoptedMrRef).toBe('11')
      expect(attachRow.mrClaimId).toBe(bound.mrClaimId)
      const cells = (await fx.snapshots.getCells(attachRow.requirementBundleRef!))!
      expect(cells['__mr.ref']).toMatchObject({ value: '11' })

      // 成：merged → 同一命令内 authoritative terminal + fulfillment 如实定格。
      const mergedM = await seedMission(fx.store, {
        automationMode: 'tracking-only',
        uploadPlanRef: 'plan-x',
      })
      const settled = await attachMergeRequest(
        handoverDeps(fx, observing('merged', 'cd'.repeat(20))),
        {
          missionId: mergedM,
          mrIid: '12',
          codeHostEndpointRef: 'gitlab',
          stableProjectRef: 'grp/repo',
        },
      )
      expect(settled.terminal).toBe('merged')
      const mergedRow = (await fx.store.getMission(mergedM))!
      expect(mergedRow.status).toBe('merged')
      expect(mergedRow.terminalKind).toBe('merged')
      // plan 在、无 publication receipt → unfulfilled（不是 success，只是被外部合入截断）。
      expect(mergedRow.terminalUploadFulfillment).toBe('unfulfilled')
    }, 120_000)
  })
})

// The page offers "derive from the repository" and starts with it. The command had an optional function for that which
// nobody passed, so every attach that left the key open ended in `mr-binding-unresolved`.
describe('attach — the key somebody leaves open comes from the repository', () => {
  describeEachProvider('provider', (harness) => {
    test('nothing given, only the project given, both given', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      const claimed = async (
        codeHostEndpointRef: string,
        stableProjectRef: string,
        mrIid: string,
      ) => (await fx.store.findMrClaim({ codeHostEndpointRef, stableProjectRef, mrIid }))?.missionId
      const attach = async (mrIid: string, given: Record<string, string>) => {
        const missionId = await seedMission(fx.store, { automationMode: 'tracking-only' })
        const bound = boundTo({ codeHostEndpointRef: 'gitlab', stableProjectRef: 'grp/repo' })
        await attachMergeRequest(
          {
            ...handoverDeps(fx, observing('opened', 'ab'.repeat(20))),
            repositoryClaimKeys: bound.repositoryClaimKeys,
          },
          { missionId, mrIid, ...given },
        )
        return { missionId, asked: bound.asked }
      }

      const open = await attach('21', {})
      expect(open.asked).toEqual([(await fx.store.getMission(open.missionId))!.repositoryId])
      expect(await claimed('gitlab', 'grp/repo', '21')).toBe(open.missionId)

      const project = await attach('22', { stableProjectRef: 'grp/fork' })
      expect(await claimed('gitlab', 'grp/fork', '22')).toBe(project.missionId)

      const both = await attach('23', { codeHostEndpointRef: 'github', stableProjectRef: 'o/r' })
      expect(both.asked).toEqual([])
      expect(await claimed('github', 'o/r', '23')).toBe(both.missionId)
    }, 120_000)

    test('the composed module asks the resolver it was given', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      const missionId = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const appHome = mkdtempSync(join(tmpdir(), 'aw-attach-'))
      try {
        const module = composeDevelopmentAutomation({
          ...composeStandaloneDevelopmentAutomationSelections({ db: harness.db, appHome }),
          ...unusedDevelopmentProviders(),
          mrEffects: observing('opened', 'ab'.repeat(20)),
          repositoryClaimKeys: boundTo({
            codeHostEndpointRef: 'gitlab',
            stableProjectRef: 'grp/composed',
          }).repositoryClaimKeys,
          verificationCommands: createLocalVerificationCommandEffectsFactory(),
          db: harness.db,
          appHome,
        })
        await module.attachMr({ missionId, mrIid: '24' })
      } finally {
        rmSync(appHome, { recursive: true, force: true })
      }
      expect(
        (
          await fx.store.findMrClaim({
            codeHostEndpointRef: 'gitlab',
            stableProjectRef: 'grp/composed',
            mrIid: '24',
          })
        )?.missionId,
      ).toBe(missionId)
    }, 120_000)
  })
})

describe('rfc310 pr7b — resume command', () => {
  describeEachProvider('provider', (harness) => {
    test('RFC-370: malformed resume input returns mission-input-invalid', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      await expect(resumeMission(handoverDeps(fx), {})).rejects.toMatchObject({
        category: 'validation',
        code: 'mission-input-invalid',
      })
    }, 120_000)

    test('marks facts stale, bumps epoch, returns to active; refuses non-tracking missions', async () => {
      const fx = await buildPr3Fixture({ db: harness.db })
      const tracked = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const out = await resumeMission(handoverDeps(fx), { missionId: tracked })
      expect(out).toEqual({ automationMode: 'active', status: 'watching' })
      const row = (await fx.store.getMission(tracked))!
      expect(row.automationMode).toBe('active')
      expect(row.epoch).toBe(1)
      const cells = (await fx.snapshots.getCells(row.requirementBundleRef!))!
      expect(cells['__mr.factsCollectedAt']).toMatchObject({ value: '0' })
      expect(cells['__pipeline.collectedAt']).toMatchObject({ value: '0' })

      const active = await seedMission(fx.store)
      await expect(resumeMission(handoverDeps(fx), { missionId: active })).rejects.toThrow(
        'not-tracking-only',
      )
    }, 120_000)
  })
})

// RFC-359 AC-6（plan §5gj）：这一格原来用 `createApp({ db: createInMemoryDb(...) })`
// ——那是 SQLite 组合根的大门，于是 HTTP 面只在一个引擎上验过。
// 本文件上半部**早就有四处 `describeEachProvider`**，所以这一格是残留而不是「挡住了」。
// 改用仓里既有的双引擎应用作用域（全仓 113 个文件在用），两个引擎各装一个真应用各跑一遍。
// 于是本文件再无直接建库调用点，`rfc359-w5-t19f` 的两张账本（逐文件调用点数、
// `OPEN_MIGRATION_DEBT`）各退役一行。
describeEachProviderHttpApplication(
  'rfc310 pr7b — HTTP face',
  {
    token: 'a'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-rfc310-pr7b-',
  } as const,
  (scope) => {
    test('three endpoints enforce their permission points and surface typed codes', async () => {
      const db = scope.harness.db
      const opened = await scope.open()
      const fx = await buildPr3Fixture({ db })
      const app = opened.app
      const admin = await createUser(db, {
        username: `admin-pr7b-${ulid().toLowerCase()}`,
        displayName: 'Admin',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      const token = (await createSession({ db, userId: admin.id })).token
      const post = async (path: string, body: unknown = {}): Promise<Response> =>
        app.request(path, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })

      // handoff：happy path（干净 mission 直接 tracking-only）。
      const m1 = await seedMission(fx.store)
      const handedOff = await post(`/api/code/missions/${m1}/handoff`, { reason: 'take over' })
      expect(handedOff.status).toBe(200)
      expect((await handedOff.json()) as object).toMatchObject({
        automationMode: 'tracking-only',
        pending: false,
      })

      // RFC-370 CI：handoff 路由还会异步 drive 本 mission。此夹具没有 policy，
      // drive 在 blocked 后最后写 readiness，再停止；先观察这次真实写入，
      // 避免 resume 的 OCC 与它交错。保留同一 mission 的原 handoff → resume。
      const handoffReadinessDeadline = Date.now() + 10_000
      while ((await fx.store.getMission(m1))?.readinessJson == null) {
        if (Date.now() >= handoffReadinessDeadline) {
          throw new Error(`handoff readiness did not settle for mission ${m1}`)
        }
        await Bun.sleep(10)
      }

      // resume：happy path（刚交接的 mission 拉回 active）。
      const resumed = await post(`/api/code/missions/${m1}/resume`)
      expect(resumed.status).toBe(200)
      expect((await resumed.json()) as object).toMatchObject({ automationMode: 'active' })

      // attach：真 binder 无 code-host connection → typed 409 mr-observe-unavailable。
      const m2 = await seedMission(fx.store, { automationMode: 'tracking-only' })
      const attach = await post(`/api/code/missions/${m2}/attach-mr`, { mrIid: '7' })
      expect(attach.status).toBe(409)
      expect(((await attach.json()) as { code: string }).code).toBe('mr-observe-unavailable')

      // 命令准入失败也是 typed 409（route-error-code coverage 点名）：
      // mission-command-not-tracking-only / mission-command-already-tracking-only /
      // mission-command-attach-requires-tracking-only / mission-command-mr-already-bound /
      // mission-effects-unsettled / mr-binding-unresolved / mr-owned-by-another-mission。
      const m3 = await seedMission(fx.store)
      const refuse = await post(`/api/code/missions/${m3}/resume`)
      expect(refuse.status).toBe(409)
      expect(((await refuse.json()) as { code: string }).code).toBe(
        'mission-command-not-tracking-only',
      )

      // 404：不存在的 mission。
      const missing = await post(`/api/code/missions/does-not-exist/handoff`)
      expect(missing.status).toBe(404)
      expect(((await missing.json()) as { code: string }).code).toBe('mission-not-found')
    }, 120_000)
  },
)
