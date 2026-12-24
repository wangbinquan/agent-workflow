// RFC-170 §6a — skill_operations / skill_operation_locks primitive layer.
//
// Locks in the two-phase-commit invariants:
//   - acquireOpLocks takes one lock per skill for its holder (a left-over op or the
//     write scene's journal), in the holder's own transaction;
//   - the UNIVERSAL exclusion is the locks table; RFC-279 removed the retired
//     two-id slot, so every current op acquires exactly its primary skill lock;
//   - locks live until finishOperation (done), released same-tx; abandon also
//     releases; boot GCs orphan locks only after active-op recovery.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test, beforeEach } from 'bun:test'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { eq } from 'drizzle-orm'
import {
  acquireOpLocks,
  gcOrphanLocks,
} from '../src/modules/resource-catalog/infrastructure/skills/skillLocks'
import {
  abandonOperation,
  advancePhase,
  finishOperation,
  listActiveOps,
} from '../src/modules/resource-catalog/infrastructure/skills/skillOperationLog'
import {
  activeSkillOperation,
  plantSkillOperation,
  type PlantedSkillOperation,
} from './helpers/skillOperation'
import { ConflictError, ValidationError } from '../src/platform/errors/domainErrors'
import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider('skillOperations primitives', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  async function begin(spec: PlantedSkillOperation): Promise<string> {
    return await databaseSessionFor(db).transaction(
      async (tx) => await plantSkillOperation(tx, spec),
    )
  }
  async function locksFor(skillId: string): Promise<number> {
    const { skillOperationLocks } = tablesOf(db)
    return (await db.select().from(skillOperationLocks)).filter((l) => l.lockedSkillId === skillId)
      .length
  }

  test('acquireOpLocks takes exactly one lock per skill for its holder', async () => {
    const [one, other, holder] = [ulid(), ulid(), ulid()]
    await databaseSessionFor(db).transaction(
      async (tx) => await acquireOpLocks(tx, holder, [one, other, one]),
    )
    const { skillOperationLocks } = tablesOf(db)
    const held = await db.select().from(skillOperationLocks)
    expect(held.map((lock) => `${lock.lockedSkillId}:${lock.opId}`).sort()).toEqual(
      [`${one}:${holder}`, `${other}:${holder}`].sort(),
    )
  })

  test('a second op on a locked skill is rejected as busy (ConflictError)', async () => {
    const skillId = ulid()
    await begin({ skillId, kind: 'delete' })
    await expect(begin({ skillId, kind: 'version-write' })).rejects.toThrow(ConflictError)
    // The failed begin rolled back — still exactly one active op + one lock.
    expect((await listActiveOps(db)).filter((o) => o.skillId === skillId)).toHaveLength(1)
    expect(await locksFor(skillId)).toBe(1)
  })

  test('advancePhase moves the phase + persists a fingerprint patch', async () => {
    const skillId = ulid()
    const opId = await begin({ skillId, kind: 'version-write' })
    await databaseSessionFor(db).transaction(
      async (tx) =>
        await advancePhase(tx, opId, 'fs-versioned', {
          candidateFingerprint: 'sha256:abc',
          targetVersion: 2,
        }),
    )
    const op = await activeSkillOperation(db, skillId)
    expect(op?.phase).toBe('fs-versioned')
    expect(op?.candidateFingerprint).toBe('sha256:abc')
    expect(op?.targetVersion).toBe(2)
  })

  test('advancePhase on an absent/inactive op throws ValidationError', async () => {
    const advance = (opId: string) =>
      databaseSessionFor(db).transaction(async (tx) => await advancePhase(tx, opId, 'fs-staged'))
    await expect(advance(ulid())).rejects.toThrow(ValidationError)

    const skillId = ulid()
    const opId = await begin({ skillId, kind: 'version-write' })
    await databaseSessionFor(db).transaction(async (tx) => await abandonOperation(tx, opId))
    await expect(advance(opId)).rejects.toThrow(ValidationError)
    const { skillOperations } = tablesOf(db)
    expect(await db.select({ phase: skillOperations.phase }).from(skillOperations)).toEqual([
      { phase: 'intent' },
    ])
  })

  test('finishOperation → done + inactive + locks released', async () => {
    const skillId = ulid()
    const opId = await begin({ skillId, kind: 'reserve' })
    await databaseSessionFor(db).transaction(async (tx) => await finishOperation(tx, opId))
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
    // A fresh op on the same skill now succeeds (lock freed).
    await expect(begin({ skillId, kind: 'delete' })).resolves.toBeDefined()
  })

  test('abandonOperation (rollback) → inactive + locks released', async () => {
    const skillId = ulid()
    const opId = await begin({ skillId, kind: 'delete' })
    await databaseSessionFor(db).transaction(async (tx) => await abandonOperation(tx, opId))
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
  })

  test('gcOrphanLocks removes locks whose op is done, keeps active op locks', async () => {
    const liveSkill = ulid()
    const doneSkill = ulid()
    await begin({ skillId: liveSkill, kind: 'delete' })
    const doneOp = await begin({ skillId: doneSkill, kind: 'reserve' })
    const { skillOperations } = tablesOf(db)
    // Simulate a crash that flipped the op inactive but left a stale lock behind
    // (bypassing finishOperation's same-tx release).
    await db
      .update(skillOperations)
      .set({ active: 0, phase: 'done' })
      .where(eq(skillOperations.opId, doneOp))
    expect(await locksFor(doneSkill)).toBe(1) // stale lock still present pre-GC

    const removed = await databaseSessionFor(db).transaction(async (tx) => await gcOrphanLocks(tx))
    expect(removed).toBe(1)
    expect(await locksFor(doneSkill)).toBe(0) // orphan GC'd
    expect(await locksFor(liveSkill)).toBe(1) // active op's lock untouched
  })
})
