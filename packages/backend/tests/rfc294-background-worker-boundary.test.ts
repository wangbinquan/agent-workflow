// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-294 W9-B/W4-E7 compatibility locks.
//
// These are daemon-lifetime user journeys rather than timer implementation
// tests: a durable webhook effect survives process replacement, a stopped
// worker cannot be revived by a late wakeup, and a schedule slot claimed just
// before a crash is not launched twice by the next daemon.  The final block
// protects the narrow task participant consumed by the integration worker.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first as firstRow } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { StartTask } from '@agent-workflow/shared'

import { buildActor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { MrLaunchGuardCoordinator } from '@/modules/integration/application/mrLaunchGuard'
import { MrTerminalControlWorker } from '@/modules/integration/application/mrTerminalControlWorker'
import { createMrTerminalEffectPersistence } from '@/modules/integration/infrastructure/mrTerminalControlPersistence'
import { mintSourceTerminationEffectCapability } from '@/modules/task-execution/application/sourceTerminationCapability'
import type { TaskSourceTerminationParticipant } from '@/modules/task-execution/public/participants'
import {
  pollAndClaim,
  runDueSchedulesOnce,
} from '@/modules/integration/application/scheduledTaskScheduler'
import type { BuildScheduleLaunch } from '@/modules/integration/application/ports/scheduledLaunch'
import { createUser } from './helpers/userFixture'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import {
  scheduledTaskRuntime,
  withIntegrationTriggerResources,
} from './helpers/integrationTriggerResourceBinding'
import { describeEachProvider } from './helpers/eachProvider'
import { createWorkflow } from './helpers/model/resourceWrites'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
function guards(): MrLaunchGuardCoordinator {
  return {
    supervisor: { abortAll: () => [] },
    abortRevoked: () => 0,
    hasLaunchBarrier: async () => false,
    reconcileStaleOnBoot: () => {},
  } as unknown as MrLaunchGuardCoordinator
}

async function seedEffect(db: PersistenceDb, id: string): Promise<void> {
  const now = Date.now()
  const { webhookMrControlEffects } = tablesOf(db)
  await insertOne(db, webhookMrControlEffects, {
    id,
    deliveryId: `delivery-${id}`,
    endpointId: 'endpoint-rfc294',
    streamKey: `gitlab:294:${id}`,
    binding: `binding-${id}`,
    revision: 2,
    observedEventType: 'mr_closed',
    kind: 'fence-closed',
    status: 'pending',
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  })
}

async function effectRow(db: PersistenceDb, id: string) {
  const { webhookMrControlEffects } = tablesOf(db)
  return await firstRow(
    db.select().from(webhookMrControlEffects).where(eq(webhookMrControlEffects.id, id)),
  )
}

describeEachProvider('RFC-294 托管后台兼容（双引擎）', (harness) => {
  describe('RFC-294 managed background compatibility', () => {
    test('a retryable webhook control effect is reclaimed and completed by the next daemon worker', async () => {
      const db = harness.db
      const effectId = 'effect-restart'
      await seedEffect(db, effectId)

      let firstDaemonCalls = 0
      const first = new MrTerminalControlWorker(
        createMrTerminalEffectPersistence(db),
        guards(),
        {
          async apply() {
            firstDaemonCalls += 1
            throw new Error('transient provider failure')
          },
        },
        mintSourceTerminationEffectCapability,
      )
      await first.reconcileOnBoot()
      await first.stop()

      expect(firstDaemonCalls).toBe(1)
      expect(await effectRow(db, effectId)).toMatchObject({ status: 'retryable', attemptCount: 1 })

      const { webhookMrControlEffects } = tablesOf(db)
      // No wall-clock sleep: advancing the durable due field models the next
      // daemon starting after the retry deadline.
      await db
        .update(webhookMrControlEffects)
        .set({ nextAttemptAt: Date.now() - 1 })
        .where(eq(webhookMrControlEffects.id, effectId))

      let secondDaemonCalls = 0
      const second = new MrTerminalControlWorker(
        createMrTerminalEffectPersistence(db),
        guards(),
        {
          async apply() {
            secondDaemonCalls += 1
            return []
          },
        },
        mintSourceTerminationEffectCapability,
      )
      await second.reconcileOnBoot()
      await second.stop()

      // The worker intentionally performs a fixed-point sweep after its launch
      // guard barrier.  Both calls belong to the same durable attempt.
      expect(secondDaemonCalls).toBe(2)
      expect(await effectRow(db, effectId)).toMatchObject({ status: 'succeeded', attemptCount: 2 })
    })

    test('stop is terminal for the instance: a late wake cannot claim pending work', async () => {
      const db = harness.db
      const effectId = 'effect-after-stop'
      await seedEffect(db, effectId)
      let calls = 0
      const participant: TaskSourceTerminationParticipant = {
        async apply() {
          calls += 1
          return []
        },
      }
      const worker = new MrTerminalControlWorker(
        createMrTerminalEffectPersistence(db),
        guards(),
        participant,
        mintSourceTerminationEffectCapability,
      )

      await worker.stop()
      worker.wake(effectId)
      await Promise.resolve()
      await Promise.resolve()

      expect(calls).toBe(0)
      expect(await effectRow(db, effectId)).toMatchObject({ status: 'pending', attemptCount: 0 })
    })

    test('daemon restart after a schedule claim does not duplicate the already-advanced slot', async () => {
      const db = harness.db
      const owner = await createUser(db, {
        username: `rfc294-schedule-${ulid().toLowerCase()}`,
        displayName: 'RFC-294 Schedule Owner',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const workflow = await createWorkflow(
        db,
        {
          name: 'rfc294-scheduled-workflow',
          description: '',
          definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
        },
        {
          ownerUserId: owner.id,
          actor: buildActor({ user: owner, source: 'session' }),
        },
      )
      const now = Date.now()
      const { scheduledTasks } = tablesOf(db)
      await insertOne(db, scheduledTasks, {
        id: 'schedule-restart',
        name: 'schedule-restart',
        ownerUserId: owner.id,
        launchPayload: JSON.stringify({
          workflowId: workflow.id,
          name: 'scheduled run',
          repoUrl: 'https://git.invalid/repository.git',
          ref: 'main',
          inputs: {},
        }),
        scheduleSpec: JSON.stringify({ kind: 'daily', at: '09:00', timezone: 'UTC' }),
        enabled: true,
        nextRunAt: now - 1_000,
        consecutiveFailures: 0,
        createdAt: now,
        updatedAt: now,
      })

      // Daemon A crashes after the durable claim and before invoking launch.
      const operations = scheduledTaskRuntime(db).operations
      const claimedByA = await pollAndClaim(operations, now, 1)
      expect(claimedByA.map((row) => row.id)).toEqual(['schedule-restart'])

      const launches: StartTask[] = []
      const buildLaunch: BuildScheduleLaunch = () => async (_kind, payload) => {
        launches.push(payload as unknown as StartTask)
        return { id: 'must-not-launch' }
      }
      // Daemon B re-runs the due scan at the same logical time.  The prior slot
      // was at-most-once claimed, so it must not be fired twice.
      const claimedByB = await runDueSchedulesOnce(operations, {
        now,
        buildLaunch,
        identityAccess: withIntegrationTriggerResources(
          db,
          createIdentityAccessRuntime({ runtimeTests: composeDisabledOwnerRuntimeTests(), db }),
        ),
      })
      expect(claimedByB).toEqual([])
      expect(launches).toEqual([])
    })
  })
})

describe('RFC-294 cross-context participant information budget', () => {
  test('integration sees only the exact task termination capability/input/receipt surface', () => {
    const file = resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'public',
      'participants.ts',
    )
    const publicEntrypoint = readFileSync(file, 'utf8')
    const source = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'applySourceTerminationEffect.ts',
      ),
      'utf8',
    )
    const input = source.match(
      /export type TaskSourceTerminationEffectInput = Readonly<\{[\s\S]*?\n\}>/,
    )?.[0]
    const receipt = source.match(
      /export type TaskSourceTerminationReceipt = Readonly<\{[\s\S]*?\n\}>/,
    )?.[0]
    const participant = source.match(
      /export interface TaskSourceTerminationParticipant \{[\s\S]*?\n\}/,
    )?.[0]

    expect(input).toBeDefined()
    expect(receipt).toBeDefined()
    expect(participant).toBeDefined()
    expect(input).not.toMatch(/\btaskId\b/)
    expect(publicEntrypoint).toContain('TaskSourceTerminationParticipant,')
    expect(publicEntrypoint).toContain("from '../application/applySourceTerminationEffect'")

    const publicSurface = [input, receipt, participant].join('\n')
    for (const forbidden of [
      'DbClient',
      'nodeRuns',
      'workerId',
      'ownerId',
      'epoch',
      'leaseUntil',
      'AbortSignal',
      'AbortController',
      'TaskDriverStopTicket',
      'ActiveTaskHandle',
      'worktreePath',
      'repoPath',
    ]) {
      expect(publicSurface).not.toContain(forbidden)
    }
    expect(source).not.toMatch(
      /from ['"]@\/(?:platform\/persistence\/sqlite|services|modules\/task-execution\/(?:engine|infrastructure|ports))\b/,
    )
  })
})
