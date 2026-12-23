// LOCKS: RFC-165 T4 — tolerant repair of a scheduled task whose stored launchPayload is unreadable (design §9, §11.15).
//
//   H7 partial PUT keeping the broken field → 422 'scheduled-task-needs-repair'; full-field PUT repairs and clears the
//      rfc165 lastError breadcrumb.
//   H10 renaming or disabling the row needs no repair; enabling it does.
// The rewrite of legacy path payloads itself is the conversion rule `integration/boot-scheduled-payload`, locked by
// rfc395-boot-schedule-conversion.
import { workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { buildActor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { getScheduledTask } from './helpers/integrationTriggerResourceBinding'
import { updateScheduledTaskWithIntegrationTriggerResources as updateScheduledTask } from './helpers/integrationTriggerResourceBinding'

let db: PersistenceDb

async function seedRow(
  payload: unknown,
  overrides: Partial<PersistenceTables['scheduledTasks']['$inferInsert']> = {},
): Promise<string> {
  const id = ulid()
  const { scheduledTasks } = tablesOf(db)
  await insertOne(db, scheduledTasks, {
    id,
    name: 'sched',
    ownerUserId: 'alice',
    launchPayload: JSON.stringify(payload),
    scheduleSpec: JSON.stringify({ kind: 'interval', every: 1, unit: 'hours' }),
    enabled: true,
    nextRunAt: Date.now() + 60_000,
    consecutiveFailures: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  })
  return id
}

describeEachProvider('RFC-165 T4 — tolerant repair of a scheduled payload', (harness) => {
  beforeEach(() => {
    db = harness.db
  })

  test('H7 degraded row: partial PUT 422, full-field PUT repairs + clears breadcrumb', async () => {
    const { users } = tablesOf(db)
    await insertOne(db, users, {
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      role: 'admin',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await workflowFixture(db, {
      id: 'wf1',
      name: 'wf',
      definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
      visibility: 'public',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const id = await seedRow(
      { totally: 'not-a-start-task' },
      { lastError: 'rfc165-local-path-retired: /x', enabled: false, nextRunAt: null },
    )
    const dto = await getScheduledTask(db, id)
    expect(dto!.launchPayload).toBe(null)
    expect(dto!.migrationError?.launchPayload ?? '').toContain('invalid-shape')

    const owner = (await db.select().from(users).where(eq(users.id, 'alice')))[0]!
    const actor = buildActor({
      user: {
        id: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: owner.role,
        status: owner.status,
      },
      source: 'daemon',
    })
    // Partial PUT that does NOT supply the broken field → explicit repair 422.
    await expect(
      updateScheduledTask(
        db,
        id,
        { name: 'renamed-only-is-fine-but-enable-needs-payload', enabled: true },
        { actor },
      ),
    ).rejects.toThrow(/unreadable launchPayload/)

    // Full-field PUT repairs the row and clears the rfc165 breadcrumb.
    const repaired = await updateScheduledTask(
      db,
      id,
      {
        launchPayload: {
          workflowId: 'wf1',
          name: 't',
          inputs: {},
          repoUrl: 'https://example.com/a.git',
        },
      },
      { actor },
    )
    expect(repaired.launchPayload).not.toBe(null)
    expect(repaired.migrationError).toBe(null)
    expect(repaired.lastError).toBe(null)
  })

  test('H10 degraded row: rename + disable pass WITHOUT repair (guard narrowed)', async () => {
    const { users } = tablesOf(db)
    // Implementation-gate P2: only operations that CONSUME the degraded field
    // (the result being enabled) force a full repair — a corrupt schedule must
    // stay stoppable/renamable.
    await insertOne(db, users, {
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      role: 'admin',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const id = await seedRow({ totally: 'not-a-start-task' })
    const owner = (await db.select().from(users).where(eq(users.id, 'alice')))[0]!
    const actor = buildActor({
      user: {
        id: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: owner.role,
        status: owner.status,
      },
      source: 'daemon',
    })
    const renamed = await updateScheduledTask(
      db,
      id,
      { name: 'renamed', enabled: false },
      { actor },
    )
    expect(renamed.name).toBe('renamed')
    expect(renamed.enabled).toBe(false)
    expect(renamed.launchPayload).toBe(null) // still degraded — repair not forced

    // Re-enabling WITHOUT repairing still 422s (the fire path needs a payload).
    await expect(updateScheduledTask(db, id, { enabled: true }, { actor })).rejects.toThrow(
      /unreadable launchPayload/,
    )
  })
})
