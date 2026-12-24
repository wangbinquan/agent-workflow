import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-170 §6a / T-BOOT — boot recovery driver orchestration.
//
// Plants crashed ops at chosen (kind, phase) states (the shared fixture, then the
// real advancePhase) and asserts the driver dispatches each to
// the right terminal via recoveryDirection: pre-db-committed → rollbackFs +
// abandon (lock freed); ≥ db-committed → rollForwardFs + finish (lock freed);
// impossible phase → quarantine (skill version_state) + retire; missing handler
// → lock freed + counted; orphan locks GC'd last.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { expect, test, beforeEach } from 'bun:test'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { advancePhase } from '../src/modules/resource-catalog/infrastructure/skills/skillOperationLog'
import { type SkillOpKind } from '../src/modules/resource-catalog/domain/skills/skillOperationRecovery'
import { activeSkillOperation, plantSkillOperation } from './helpers/skillOperation'
import {
  recoverSkillOperations,
  type OpRecoveryRegistry,
  type SkillOperationContent,
} from '../src/modules/resource-catalog/infrastructure/skills/skillOperationRecovery'
import { describeEachProvider } from './helpers/eachProvider'

/** The handlers here are spies: none of them touches a store. */
const noContent = {} as SkillOperationContent

describeEachProvider('recoverSkillOperations — boot driver', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  async function seedSkill(name: string): Promise<string> {
    const id = ulid()
    const { skills } = tablesOf(db)
    await insertOne(db, skills, {
      id,
      name,
      ...contentRowColumns(legacyContentRef('skill-path', 'local-file', `skills/${name}/files`)),
    })
    return id
  }
  async function locksFor(skillId: string): Promise<number> {
    const { skillOperationLocks } = tablesOf(db)
    return (await db.select().from(skillOperationLocks)).filter((l) => l.lockedSkillId === skillId)
      .length
  }
  async function plant(skillId: string, kind: SkillOpKind, phase: string) {
    const opId = await databaseSessionFor(db).transaction(
      async (tx) => await plantSkillOperation(tx, { skillId, kind }),
    )
    if (phase !== 'intent')
      await databaseSessionFor(db).transaction(
        async (tx) => await advancePhase(tx, opId, phase as never),
      )
    return opId
  }

  test('pre-db-committed op → rollbackFs called, op abandoned, lock freed', async () => {
    const skillId = await seedSkill('rb')
    const opId = await plant(skillId, 'version-write', 'fs-staged')
    const calls: string[] = []
    const registry: OpRecoveryRegistry = {
      'version-write': {
        rollbackFs: (_f, op) => {
          calls.push(`rb:${op.opId}`)
        },
      },
    }
    const rep = await recoverSkillOperations(db, noContent, registry)
    expect(calls).toEqual([`rb:${opId}`])
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
    expect(rep.rolledBack).toBe(1)
  })

  test('≥ db-committed op → rollForwardFs called, op finished (done), lock freed', async () => {
    const skillId = await seedSkill('rf')
    const opId = await plant(skillId, 'version-write', 'db-committed')
    const calls: string[] = []
    const registry: OpRecoveryRegistry = {
      'version-write': {
        rollForwardFs: (_f, op) => {
          calls.push(`rf:${op.opId}`)
        },
      },
    }
    const rep = await recoverSkillOperations(db, noContent, registry)
    expect(calls).toEqual([`rf:${opId}`])
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
    expect(rep.rolledForward).toBe(1)
  })

  test('an op that says it is done but is still active → only retired, its lock freed', async () => {
    const skillId = await seedSkill('done')
    await plant(skillId, 'version-write', 'done')
    // No handler: nothing of the skill is touched for it.
    const rep = await recoverSkillOperations(db, noContent, {})
    expect(rep).toMatchObject({ total: 1, rolledBack: 0, rolledForward: 0, quarantined: 0 })
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
  })

  test('impossible (phase ∉ kind spine) → skill quarantined + op retired', async () => {
    const skillId = await seedSkill('qn')
    // delete's spine is intent/fs-staged/db-committed/done — fs-versioned is impossible.
    await plant(skillId, 'delete', 'fs-versioned')
    const rep = await recoverSkillOperations(db, noContent, {})
    expect(rep.quarantined).toBe(1)
    const { skills } = tablesOf(db)
    const skill = await first(db.select().from(skills).where(eq(skills.id, skillId)))
    expect(skill?.versionState).toBe('quarantined')
    expect(await activeSkillOperation(db, skillId)).toBeNull()
    expect(await locksFor(skillId)).toBe(0)
  })

  test('recoverDb contributes writes to the terminal tx', async () => {
    const skillId = await seedSkill('dbwrite')
    await plant(skillId, 'version-write', 'db-committed')
    const dbCalls: string[] = []
    const registry: OpRecoveryRegistry = {
      'version-write': {
        rollForwardFs: () => {},
        recoverDb: async (tx, op, dir) => {
          dbCalls.push(dir)
          const { skills } = tablesOf(tx)
          await tx
            .update(skills)
            .set({ description: `recovered:${op.opId}` })
            .where(eq(skills.id, skillId))
        },
      },
    }
    await recoverSkillOperations(db, noContent, registry)
    expect(dbCalls).toEqual(['rollforward'])
    const { skills } = tablesOf(db)
    expect(
      (await first(db.select().from(skills).where(eq(skills.id, skillId))))?.description,
    ).toContain('recovered:')
  })

  test('no handler for a kind → fail closed with active row + lock preserved', async () => {
    const skillId = await seedSkill('nohand')
    await plant(skillId, 'reserve', 'fs-staged')
    await expect(recoverSkillOperations(db, noContent, {})).rejects.toThrow(
      /handler-missing.*active row and lock preserved/,
    )
    expect(await locksFor(skillId)).toBe(1)
    expect((await activeSkillOperation(db, skillId))?.phase).toBe('fs-staged')
  })

  test('orphan locks (op already done) are GC-cleared after active recovery', async () => {
    const skillId = await seedSkill('orphan')
    const { skillOperationLocks } = tablesOf(db)
    // A lock whose op is inactive — simulate a crash that left it behind.
    await insertOne(db, skillOperationLocks, { lockedSkillId: skillId, opId: ulid() })
    const rep = await recoverSkillOperations(db, noContent, {})
    expect(rep.orphanLocksCleared).toBe(1)
    expect(await locksFor(skillId)).toBe(0)
  })

  test('empty (no active ops) → clean no-op report', async () => {
    const rep = await recoverSkillOperations(db, noContent, {})
    expect(rep).toMatchObject({ total: 0, rolledBack: 0, rolledForward: 0, quarantined: 0 })
  })
})
