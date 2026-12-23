// RFC-282 D2 — the "all grants of a type for a user" SQL exists exactly once
// (resourceAcl.grantsOfUserWhere). importRefs / resourceRefs carried literal
// copies; this locks the convergence two ways:
//   1. behavior: the sync in-tx variant returns byte-identical sets to the
//      async variant on the same DB state (the对拍 for the swap);
//   2. source: no file outside resourceAcl.ts selects from resource_grants
//      with the type+userId pair again (grep lock, scoped to the two files
//      D2 converged — the global lock arrives with A2).

import { agentFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { dbTxSync } from '../src/platform/persistence/sqlite/txSync'
import { listGrantedResourceIdsInTx } from '../src/modules/resource-catalog/infrastructure/sqliteResourceGrantRepository'
import { listGrantedResourceIds } from '../src/modules/resource-catalog/infrastructure/sqliteResourceGrantRepository'

const SRC = resolve(import.meta.dir, '..', 'src')

function actorOf(id: string): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-6)}`, displayName: 'U', role: 'user', status: 'active' },
    source: 'session',
  })
}

describe('RFC-282 D2 — grant-set query single source', () => {
  let db: DbClient
  const userA = ulid()
  const userB = ulid()

  beforeEach(async () => {
    db = createInMemoryDb()
    for (const id of [userA, userB]) {
      const { users } = tablesOf(db)
      await insertOne(db, users, {
        id,
        username: `u-${id.slice(-6)}`,
        displayName: 'U',
        role: 'user',
        status: 'active',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
    const a1 = ulid()
    const a2 = ulid()
    const { resourceGrants } = tablesOf(db)
    await agentFixture(db, [
      { id: a1, name: `a-${a1.toLowerCase()}`, ownerUserId: userB, visibility: 'private' },
      { id: a2, name: `a-${a2.toLowerCase()}`, ownerUserId: userB, visibility: 'private' },
    ])
    await db.insert(resourceGrants).values([
      { resourceType: 'agent', resourceId: a1, userId: userA, addedBy: userB, addedAt: 1 },
      { resourceType: 'agent', resourceId: a2, userId: userA, addedBy: userB, addedAt: 1 },
      // different type, same user — must NOT leak into the 'agent' set
      { resourceType: 'mcp', resourceId: a1, userId: userA, addedBy: userB, addedAt: 1 },
    ])
  })

  test('sync in-tx variant equals the async variant on the same state (对拍)', async () => {
    for (const [actor, type] of [
      [actorOf(userA), 'agent'],
      [actorOf(userA), 'mcp'],
      [actorOf(userA), 'workflow'],
      [actorOf(userB), 'agent'],
    ] as const) {
      const asyncSet = await listGrantedResourceIds(db, actor, type)
      const syncSet = dbTxSync(db, (tx) => listGrantedResourceIdsInTx(tx, actor, type))
      expect([...syncSet].sort()).toEqual([...asyncSet].sort())
    }
  })

  // RFC-401 T6 (proposal G5): `legacy/importRefs.ts` went with the test-only YAML import writer.
  // RFC-454: the `services/resourceRefs.ts` re-export (the file this lock read) is deleted outright.
  test('resourceRefs no longer carries the grant-set SQL', () => {
    expect(existsSync(resolve(SRC, 'services/resourceRefs.ts'))).toBe(false)
  })
})
