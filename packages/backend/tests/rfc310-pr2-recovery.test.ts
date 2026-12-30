// RFC-310/RFC-375 — recovery keeps dispatched effects pending, invalidates stale
// prepared effects, settles empty fences, and preserves durable wake ordinals.
//
// RFC-747 (gate, P-7): a due wake was used up before its mission was driven. When the drive threw, no later tick and no start
// met that mission again: it waited for good, and its failure was counted once and gone with the next tick.

import { expect, test } from 'bun:test'
import { ulid } from 'ulid'

import { recoverMissions as recoverWithDrive } from '../src/modules/development-automation/application/missionRecovery'
import { driveMission } from '../src/modules/development-automation/application/missionDriver'
import { sweepMissionWakes } from '../src/modules/development-automation/application/missionWakeSweep'
import type { ReconcileDeps } from '../src/modules/development-automation/application/missionReconciler'
import { runMissionReconcile } from '../src/modules/development-automation/application/missionReconciler'
import { cancelMission } from '../src/modules/development-automation/application/commands/launchMission'
import {
  listFencedMissionIds,
  listPreparedEffectRows,
  missionEpochsOf,
} from '../src/modules/development-automation/infrastructure/reconcilerReaders'
import { createMissionPersistence } from '../src/modules/development-automation/infrastructure/missionStore'
import {
  createBackgroundJobOutcomes,
  jobOutcomeReporter,
} from '../src/platform/background/jobOutcomes'
import { buildPr2Fixture, JAVA_CELLS, type Pr2Fixture } from './helpers/rfc310Pr2Fixture'
import { fakeAgentActionPorts } from './helpers/rfc310AgentPorts'
import { describeEachProvider } from './helpers/eachProvider'
import { missionEffectState } from './helpers/developmentEffects'
import { rejectionOf } from './helpers/rejectionOf'

// RFC-714: recovery drives through the composition's single-flight drive; these cases drive the bare driver.
const recoverMissions = (deps: ReconcileDeps, readers: Parameters<typeof recoverWithDrive>[1]) =>
  recoverWithDrive(deps, readers, (missionId) => driveMission(deps, missionId))

function readersOf(f: Pr2Fixture) {
  return {
    listFencedMissionIds: async () => listFencedMissionIds(f.db),
    listPreparedEffectRows: async () => listPreparedEffectRows(f.db),
    missionEpochsOf: async (ids: readonly string[]) => missionEpochsOf(f.db, ids),
  }
}

/**
 * RFC-603: every port is wired, so a mission that is driven collects facts and goes on to its action launch (the fake
 * launcher's pending execution is the async boundary).
 */
const wiredDeps = (f: Pr2Fixture): ReconcileDeps =>
  f.deps({
    repositoryFacts: {
      async collect() {
        return { cells: { ...JAVA_CELLS }, factsRef: 'probe-1' }
      },
    },
    ...fakeAgentActionPorts({ db: f.db }),
  })

describeEachProvider('rfc310 pr2 recovery', (harness) => {
  test('cancel with a dispatched effect remains fence-pending', async () => {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch('idem-cancel-1')
    const mission = (await f.store.getMission(missionId))!
    const claim = ulid()
    await f.store.claimMr({
      id: claim,
      codeHostEndpointRef: 'ep',
      stableProjectRef: 'p',
      mrIid: '7',
      missionId,
      epoch: mission.epoch,
      headSha: null,
      now: Date.now(),
    })
    await f.store.occUpdate(mission.id, mission.revision, mission.epoch, { mrClaimId: claim })
    const withClaim = (await f.store.getMission(missionId))!
    const effect = await f.store.prepareEffect({
      id: ulid(),
      missionId,
      actionRunId: null,
      effectKind: 'mr.comment.create',
      intentDigest: 'a'.repeat(64),
      idempotencyKey: `cancel-test-${missionId}`,
      epoch: withClaim.epoch,
      now: Date.now(),
    })
    await f.store.markEffectDispatched(effect.effect.id, Date.now())

    const cancelResult = await cancelMission(
      {
        store: createMissionPersistence(f.db),
        lookup: f.lookup,
        now: () => Date.now(),
      },
      { missionId },
    )
    expect(cancelResult.pending).toBe(true)
    expect((await f.store.getMission(missionId))!.transitionFence).toBe('cancel-pending')

    // executor 缺席 ⇒ 保持 pending，不伪造外部结果。
    const withoutExecutor = await recoverMissions(f.deps({}), readersOf(f))
    expect(withoutExecutor.pendingFences).toBe(1)
    expect((await f.store.getMission(missionId))!.status).not.toBe('canceled')
  })

  test('handoff-pending settles into tracking-only with automation writes fenced off', async () => {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch('idem-handoff-1')
    const mission = (await f.store.getMission(missionId))!
    expect(
      (
        await f.store.bumpEpoch(mission.id, mission.revision, {
          transitionFence: 'handoff-pending',
        })
      ).ok,
    ).toBe(true)

    const report = await recoverMissions(f.deps({}), readersOf(f))
    expect(report.settledFences).toBe(1)
    const settled = (await f.store.getMission(missionId))!
    expect(settled.automationMode).toBe('tracking-only')
    expect(settled.transitionFence).toBe('none')
    expect(settled.status).not.toBe('canceled')
  })

  test('prepared effects from an older epoch are invalidated, current-epoch ones survive', async () => {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch('idem-epoch-1')
    const mission = (await f.store.getMission(missionId))!
    const stale = await f.store.prepareEffect({
      id: ulid(),
      missionId,
      actionRunId: null,
      effectKind: 'mr.ensure',
      intentDigest: 'b'.repeat(64),
      idempotencyKey: `stale-${missionId}`,
      epoch: mission.epoch,
      now: Date.now(),
    })
    expect((await f.store.bumpEpoch(mission.id, mission.revision, {})).ok).toBe(true)
    const bumped = (await f.store.getMission(missionId))!
    const current = await f.store.prepareEffect({
      id: ulid(),
      missionId,
      actionRunId: null,
      effectKind: 'mr.ensure',
      intentDigest: 'c'.repeat(64),
      idempotencyKey: `current-${missionId}`,
      epoch: bumped.epoch,
      now: Date.now(),
    })

    const report = await recoverMissions(f.deps({}), readersOf(f))
    expect(report.invalidatedEffects).toBe(1)
    expect(await missionEffectState(harness.db, missionId, stale.effect.id)).toBe('invalidated')
    expect(await missionEffectState(harness.db, missionId, current.effect.id)).toBe('prepared')
  })

  test('due wakes fire (ordinal preserved) and drive an ordinary reconcile', async () => {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch('idem-wake-1')
    const due = ulid()
    const later = ulid()
    const external = ulid()
    for (const [decisionId, resumeAt] of [
      [due, Date.now() - 1_000],
      [later, Date.now() + 600_000],
      [external, null],
    ] as const)
      await f.store.armWake({
        id: ulid(),
        missionId,
        decisionId,
        reason: 'test-backoff',
        resumeAt,
        wakeSources: ['timer'],
        attemptOrdinal: 4,
        now: Date.now(),
      })

    const report = await recoverMissions(wiredDeps(f), readersOf(f))
    expect(report.firedWakes).toBe(1)
    expect(await f.store.listDueWakes(Date.now())).toHaveLength(0)
    // Fired once, with the ordinal it was armed with; a wait that is not due yet and one without a time stay armed.
    for (const [decisionId, state] of [
      [due, 'fired'],
      [later, 'armed'],
      [external, 'armed'],
    ] as const)
      expect(await f.store.getWake(missionId, decisionId)).toMatchObject({
        state,
        attemptOrdinal: 4,
      })
    // reconcile 正常跑过（decision 落库、事实已采集）。
    const mission = (await f.store.getMission(missionId))!
    expect(mission.readinessJson).not.toBeNull()
  })

  /** A mission with waits that are due, and a tick every 30 seconds that counts what it could not do. */
  async function wokenMission(key: string, waits: number) {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch(key)
    let now = Date.now() + 60_000
    const deps = { ...wiredDeps(f), now: () => now }
    const decisions = Array.from({ length: waits }, () => ulid())
    for (const decisionId of decisions)
      await f.store.armWake({
        id: ulid(),
        missionId,
        decisionId,
        reason: 'test-backoff',
        resumeAt: now,
        wakeSources: ['timer'],
        attemptOrdinal: 1,
        now,
      })
    const outcomes = createBackgroundJobOutcomes<'development-wake'>({ now: () => now })
    const rounds = jobOutcomeReporter(outcomes, 'development-wake')
    const driven: string[] = []
    const mission = { drives: true }
    const drive = async (id: string) => {
      driven.push(id)
      if (!mission.drives) throw new Error('this mission cannot be driven')
      return await driveMission(deps, id)
    }
    return {
      f,
      missionId,
      deps,
      driven,
      drive,
      mission,
      wakes: async () =>
        await Promise.all(
          decisions.map(async (id) => (await f.store.getWake(missionId, id))!.state),
        ),
      /** Answers with the failures counted in a row. */
      async tick(): Promise<number> {
        now += 30_000
        const none = async () => []
        await sweepMissionWakes(
          deps,
          { listUnconsumedWakeHintMissionIds: none, listInFlightAttempts: none },
          { drive },
        ).then(
          () => rounds.ended(),
          (error: unknown) => rounds.failed(error),
        )
        return outcomes.failing()[0]?.failures ?? 0
      },
    }
  }

  test('RFC-747: a mission whose drive throws is tried at every tick and at the next start, until one goes through', async () => {
    const w = await wokenMission('idem-wake-again-1', 2)
    w.mission.drives = false
    // It has two waits that are due, and is tried once in a tick.
    expect([await w.tick(), await w.tick(), await w.tick()]).toEqual([1, 2, 3])
    expect(w.driven).toEqual([w.missionId, w.missionId, w.missionId])
    expect(await w.wakes()).toEqual(['armed', 'armed'])

    const recovery = recoverWithDrive(w.deps, readersOf(w.f), w.drive)
    expect(await rejectionOf(recovery)).toMatchObject({
      message: `mission recovery: 1 mission(s) failed (${w.missionId}: this mission cannot be driven)`,
    })
    expect(w.driven).toHaveLength(4)
    expect(await w.wakes()).toEqual(['armed', 'armed'])

    w.mission.drives = true
    expect(await w.tick()).toBe(0)
    expect(await w.wakes()).toEqual(['fired', 'fired'])
    const { length } = w.driven
    await w.tick()
    expect(w.driven).toHaveLength(length)
  })

  test('RFC-747: a mission canceled after its drive threw is left as it is, and its wake is used up', async () => {
    const w = await wokenMission('idem-wake-canceled-1', 1)
    w.mission.drives = false
    expect(await w.tick()).toBe(1)
    await cancelMission(
      { store: createMissionPersistence(w.f.db), lookup: w.f.lookup, now: w.deps.now },
      { missionId: w.missionId },
    )
    const canceled = await w.f.store.getMission(w.missionId)
    expect(canceled).toMatchObject({ status: 'canceled' })

    w.mission.drives = true
    expect(await w.tick()).toBe(0)
    expect(await w.f.store.getMission(w.missionId)).toEqual(canceled)
    expect(await w.wakes()).toEqual(['fired'])
  })

  test('reconcile on a fenced mission goes through the same settle path as recovery', async () => {
    const f = await buildPr2Fixture(harness.db)
    const missionId = await f.launch('idem-fence-direct-1')
    const mission = (await f.store.getMission(missionId))!
    await f.store.bumpEpoch(mission.id, mission.revision, { transitionFence: 'cancel-pending' })
    const outcome = await runMissionReconcile(f.deps({}), missionId)
    expect(outcome).toMatchObject({ kind: 'fence-settled', result: 'canceled' })
  })
})
