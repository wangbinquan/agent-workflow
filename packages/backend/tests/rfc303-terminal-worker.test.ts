// RFC-303 durable worker locks: the first cancellation receipt remains the
// audit truth across the fixed-point sweep, and unreaped ownership is never
// reported as succeeded.
// RFC-747: a merge request the worker cannot finish is told to the administrator by name until it is finished; the
// others are finished meanwhile. A task that was told to stop and still runs fails without throwing anything.
import { MR_STREAM_KEY_VERSION } from '@/modules/integration/domain/mrTerminalControl'
import type { MrTerminalControlRounds } from '@/modules/integration/application/ports/mrTerminalControl'
import { recordRounds, uncheckedRounds } from './helpers/jobOutcomes'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { MrLaunchGuardCoordinator } from '@/modules/integration/application/mrLaunchGuard'
import { MrTerminalControlWorker } from '@/modules/integration/application/mrTerminalControlWorker'
import { createMrTerminalEffectPersistence } from '@/modules/integration/infrastructure/mrTerminalControlPersistence'
import { mintSourceTerminationEffectCapability } from '@/modules/task-execution/application/sourceTerminationCapability'
import type { TaskSourceTerminationParticipant } from '@/modules/task-execution/public/participants'
import { describeEachProvider } from './helpers/eachProvider'

function guards(): MrLaunchGuardCoordinator {
  return {
    supervisor: { abortAll: () => [] },
    abortRevoked: () => 0,
    hasLaunchBarrier: async () => false,
    reconcileStaleOnBoot: () => {},
  } as unknown as MrLaunchGuardCoordinator
}

async function fixture(
  db: PersistenceDb,
  participant: TaskSourceTerminationParticipant,
  rounds: MrTerminalControlRounds = uncheckedRounds(),
) {
  const now = Date.now()
  const { webhookMrControlEffects } = tablesOf(db)
  await insertOne(db, webhookMrControlEffects, {
    id: 'effect-1',
    deliveryId: 'delivery-1',
    endpointId: 'endpoint-1',
    streamKey: 'gitlab:77:9',
    binding: 'binding-1',
    revision: 2,
    observedEventType: 'mr_closed',
    kind: 'fence-closed',
    status: 'pending',
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  })
  const worker = new MrTerminalControlWorker(
    createMrTerminalEffectPersistence(db),
    guards(),
    participant,
    mintSourceTerminationEffectCapability,
    rounds,
  )
  await worker.reconcileOnBoot()
  await worker.stop()
  return db
}

/** One round to its end: `stop` waits for the drain under way, and no retry timer is armed meanwhile. */
async function oneRound(worker: MrTerminalControlWorker): Promise<void> {
  worker.resume()
  worker.wake()
  await worker.stop()
}

/** What a closed merge request leaves behind: the delivery, and the control effect to work off. */
async function closedMergeRequest(db: PersistenceDb, iid: number): Promise<void> {
  const now = Date.now()
  const streamKey = JSON.stringify([MR_STREAM_KEY_VERSION, '77', String(iid)])
  const { webhookDeliveries, webhookMrControlEffects } = tablesOf(db)
  await insertOne(db, webhookDeliveries, {
    id: `delivery-${iid}`,
    endpointId: 'endpoint-1',
    eventType: 'mr_closed',
    repoPath: 'platform/shop',
    streamHint: `platform/shop|mr:${iid}`,
    mrStreamKey: streamKey,
    mrStreamRevision: 2,
    mrStateAfter: 'closed',
    status: 'matched',
    statusReason: 'terminal-control-accepted',
  })
  await insertOne(db, webhookMrControlEffects, {
    id: `effect-${iid}`,
    deliveryId: `delivery-${iid}`,
    endpointId: 'endpoint-1',
    streamKey,
    binding: `binding-${iid}`,
    revision: 2,
    observedEventType: 'mr_closed',
    kind: 'fence-closed',
    status: 'pending',
    nextAttemptAt: now,
    createdAt: now + iid,
    updatedAt: now,
  })
}

describeEachProvider('RFC-303 terminal control worker', (harness) => {
  test('fixed-point observation cannot rewrite canceled into already-terminal', async () => {
    let calls = 0
    const db = await fixture(harness.db, {
      async apply() {
        calls += 1
        return [
          {
            taskId: 'task-1',
            priorStatus: calls === 1 ? 'running' : 'canceled',
            fenceOutcome: calls === 1 ? 'fenced-closed' : 'unchanged',
            cancelOutcome: calls === 1 ? 'canceled' : 'already-terminal',
            releaseOutcome: 'released',
            errorCode: null,
          },
        ]
      },
    })
    expect(calls).toBe(2)
    const { webhookMrControlTargets, webhookMrControlEffects } = tablesOf(db)
    expect(
      (
        await db
          .select()
          .from(webhookMrControlTargets)
          .where(eq(webhookMrControlTargets.effectId, 'effect-1'))
      )[0],
    ).toMatchObject({
      priorStatus: 'running',
      fenceOutcome: 'fenced-closed',
      cancelOutcome: 'canceled',
      releaseOutcome: 'released',
    })
    expect(
      (
        await db
          .select()
          .from(webhookMrControlEffects)
          .where(eq(webhookMrControlEffects.id, 'effect-1'))
      )[0]?.status,
    ).toBe('succeeded')
  })

  test('unreaped driver remains retryable with an honest error', async () => {
    const db = await fixture(harness.db, {
      async apply() {
        return [
          {
            taskId: 'task-1',
            priorStatus: 'running',
            fenceOutcome: 'fenced-closed',
            cancelOutcome: 'canceled',
            releaseOutcome: 'unreaped',
            errorCode: 'child-unkillable',
          },
        ]
      },
    })
    const { webhookMrControlEffects } = tablesOf(db)
    expect(
      (
        await db
          .select()
          .from(webhookMrControlEffects)
          .where(eq(webhookMrControlEffects.id, 'effect-1'))
      )[0],
    ).toMatchObject({ status: 'retryable', lastError: 'task-driver-unreaped' })
  })

  test('shutdown aborts launch owners and waits for the active effect attempt to settle', async () => {
    const db = harness.db
    const now = Date.now()
    const { webhookMrControlEffects } = tablesOf(db)
    await insertOne(db, webhookMrControlEffects, {
      id: 'effect-stop',
      deliveryId: 'delivery-stop',
      endpointId: 'endpoint-1',
      streamKey: 'gitlab:77:10',
      binding: 'binding-stop',
      revision: 2,
      observedEventType: 'mr_closed',
      kind: 'fence-closed',
      status: 'pending',
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    })
    let allowApply!: () => void
    const applyGate = new Promise<void>((resolve) => {
      allowApply = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let calls = 0
    let abortedOwners = 0
    const launchGuards = guards()
    launchGuards.supervisor.abortAll = () => {
      abortedOwners += 1
      return []
    }
    const worker = new MrTerminalControlWorker(
      createMrTerminalEffectPersistence(db),
      launchGuards,
      {
        async apply() {
          calls += 1
          markStarted()
          await applyGate
          return []
        },
      },
      mintSourceTerminationEffectCapability,
      uncheckedRounds(),
    )
    worker.wake()
    await started

    let stopped = false
    const stop = worker.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(abortedOwners).toBe(1)
    allowApply()
    await stop
    expect(stopped).toBe(true)
    expect(calls).toBe(2)
  })

  test('a merge request whose task does not stop is named every round until it is finished, the others are finished', async () => {
    const db = harness.db
    const { webhookMrControlEffects } = tablesOf(db)
    for (const iid of [1, 2, 3]) await closedMergeRequest(db, iid)
    const stuck = new Set(['effect-2'])
    const rounds = recordRounds()
    const worker = new MrTerminalControlWorker(
      createMrTerminalEffectPersistence(db),
      guards(),
      {
        // As the real one does: a task it was told to stop once is answered for in every later round as well.
        async apply(_capability, input) {
          if (input.effectId !== 'effect-2') return []
          return stuck.has(input.effectId)
            ? [
                {
                  taskId: 'task-1',
                  priorStatus: 'running',
                  fenceOutcome: 'fenced-closed',
                  cancelOutcome: 'canceled',
                  releaseOutcome: 'unreaped',
                  errorCode: 'child-unkillable',
                },
              ]
            : [
                {
                  taskId: 'task-1',
                  priorStatus: 'canceled',
                  fenceOutcome: 'unchanged',
                  cancelOutcome: 'already-terminal',
                  releaseOutcome: 'no-active-owner',
                  errorCode: null,
                },
              ]
        },
      },
      mintSourceTerminationEffectCapability,
      rounds,
    )
    const statuses = async () =>
      new Map((await db.select().from(webhookMrControlEffects)).map((row) => [row.id, row.status]))
    const nextAttempt = async (at: number) =>
      await db
        .update(webhookMrControlEffects)
        .set({ nextAttemptAt: at })
        .where(eq(webhookMrControlEffects.id, 'effect-2'))
    const notStopped =
      'platform/shop|mr:2 failed: a task of this merge request was told to stop and is still running'

    await oneRound(worker)
    expect(rounds.reports).toEqual([notStopped, 'ended'])
    expect(await statuses()).toEqual(
      new Map([
        ['effect-1', 'succeeded'],
        ['effect-2', 'retryable'],
        ['effect-3', 'succeeded'],
      ]),
    )

    // Its next try has not come: nothing is known about it, and it stays named.
    await nextAttempt(Date.now() + 3_600_000)
    await oneRound(worker)
    expect(rounds.reports.slice(2)).toEqual(['ended, open: platform/shop|mr:2'])

    await nextAttempt(Date.now() - 1)
    await oneRound(worker)
    expect(rounds.reports.slice(3)).toEqual([notStopped, 'ended'])

    stuck.clear()
    await nextAttempt(Date.now() - 1)
    await oneRound(worker)
    expect(rounds.reports.slice(5)).toEqual(['ended'])
    expect((await statuses()).get('effect-2')).toBe('succeeded')
  })

  test('a merge request whose control throws is named with what was thrown, until another worker has finished it', async () => {
    const db = harness.db
    await closedMergeRequest(db, 4)
    const rounds = recordRounds()
    const worker = new MrTerminalControlWorker(
      createMrTerminalEffectPersistence(db),
      guards(),
      {
        async apply() {
          throw new Error('task directory unavailable')
        },
      },
      mintSourceTerminationEffectCapability,
      rounds,
    )
    await oneRound(worker)
    expect(rounds.reports).toEqual([
      'platform/shop|mr:4 failed: task directory unavailable',
      'ended',
    ])

    const { webhookMrControlEffects } = tablesOf(db)
    await db.update(webhookMrControlEffects).set({ status: 'succeeded' })
    await oneRound(worker)
    expect(rounds.reports.slice(2)).toEqual(['ended'])
  })

  // What failed is read from the database, so a daemon that just started, or the next one of a hosted deployment, does not
  // report a merge request as done only because it has not tried it itself yet (gate, small finding 15).
  test('a worker that takes over names what the one before it could not finish', async () => {
    const db = harness.db
    const { webhookMrControlEffects } = tablesOf(db)
    await closedMergeRequest(db, 5)
    let broken = true
    const start = () => {
      const rounds = recordRounds()
      const worker = new MrTerminalControlWorker(
        createMrTerminalEffectPersistence(db),
        guards(),
        {
          async apply() {
            if (broken) throw new Error('task directory unavailable')
            return []
          },
        },
        mintSourceTerminationEffectCapability,
        rounds,
      )
      return { rounds, worker }
    }
    await oneRound(start().worker)
    await db.update(webhookMrControlEffects).set({ nextAttemptAt: Date.now() + 3_600_000 })

    const next = start()
    await oneRound(next.worker)
    expect(next.rounds.reports).toEqual(['ended, open: platform/shop|mr:5'])

    broken = false
    await db.update(webhookMrControlEffects).set({ nextAttemptAt: Date.now() - 1 })
    await oneRound(next.worker)
    expect(next.rounds.reports.slice(1)).toEqual(['ended'])
  })
})
