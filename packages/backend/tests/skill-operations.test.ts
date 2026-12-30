// RFC-170 §6a — `skill_operation_locks`: one writer per skill.
//
// Every write of a skill's content takes one lock per skill for its holder, in the holder's own transaction, and releases
// it in the transaction that settles the holder. A second writer runs into the lock and is refused as busy.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test, beforeEach } from 'bun:test'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  acquireOpLocks,
  releaseOpLocks,
} from '../src/modules/resource-catalog/infrastructure/skills/skillLocks'
import { ConflictError } from '../src/platform/errors/domainErrors'
import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider('skill operation locks', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  const hold = (holder: string, skillIds: readonly string[]) =>
    databaseSessionFor(db).transaction(async (tx) => await acquireOpLocks(tx, holder, skillIds))
  async function held(): Promise<string[]> {
    const { skillOperationLocks } = tablesOf(db)
    return (await db.select().from(skillOperationLocks))
      .map((lock) => `${lock.lockedSkillId}:${lock.opId}`)
      .sort()
  }

  test('a holder gets exactly one lock per skill, however often the skill is named', async () => {
    const [one, other, holder] = [ulid(), ulid(), ulid()]
    await hold(holder, [one, other, one])
    expect(await held()).toEqual([`${one}:${holder}`, `${other}:${holder}`].sort())
  })

  test('a second writer of a locked skill is refused as busy and leaves no lock behind', async () => {
    const [locked, free, holder] = [ulid(), ulid(), ulid()]
    await hold(holder, [locked])
    await expect(hold(ulid(), [free, locked])).rejects.toThrow(ConflictError)
    expect(await held()).toEqual([`${locked}:${holder}`])
  })

  test('releasing frees every skill of that holder and no skill of another', async () => {
    const [one, two, other] = [ulid(), ulid(), ulid()]
    const [holder, stranger] = [ulid(), ulid()]
    await hold(holder, [one, two])
    await hold(stranger, [other])
    await databaseSessionFor(db).transaction(async (tx) => await releaseOpLocks(tx, holder))
    expect(await held()).toEqual([`${other}:${stranger}`])
    await hold(ulid(), [one])
    expect(await held()).toHaveLength(2)
  })
})
