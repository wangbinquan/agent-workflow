// RFC-282 D2 — the "all grants of a type for a user" SQL exists exactly once
// (resourceAcl.grantsOfUserWhere). importRefs / resourceRefs carried literal
// copies; this locks the convergence two ways:
//   1. behavior: the one query answers by user and by resource type. (It used to be compared with a
//      sync in-transaction twin; RFC-735 deleted that twin, which nothing called.)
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
import { describeEachProvider } from './helpers/eachProvider'
import { listGrantedResourceIds } from '../src/modules/resource-catalog/infrastructure/resourceVisibility'

const SRC = resolve(import.meta.dir, '..', 'src')

function actorOf(id: string): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-6)}`, displayName: 'U', role: 'user', status: 'active' },
    source: 'session',
  })
}

describeEachProvider('RFC-282 D2 — grant-set query single source', (harness) => {
  const userA = ulid()
  const userB = ulid()
  const a1 = ulid()
  const a2 = ulid()

  beforeEach(async () => {
    const db = harness.db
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

  test('the grant set answers by user and by resource type', async () => {
    for (const [actor, type, expected] of [
      [actorOf(userA), 'agent', [a1, a2]],
      [actorOf(userA), 'mcp', [a1]],
      [actorOf(userA), 'workflow', []],
      [actorOf(userB), 'agent', []],
    ] as const) {
      expect(await listGrantedResourceIds(harness.db, actor, type)).toEqual(new Set(expected))
    }
  })
})

describe('RFC-282 D2 — grant-set query single source (source lock)', () => {
  // RFC-401 T6 (proposal G5): `legacy/importRefs.ts` went with the test-only YAML import writer.
  // RFC-454: the `services/resourceRefs.ts` re-export (the file this lock read) is deleted outright.
  test('resourceRefs no longer carries the grant-set SQL', () => {
    expect(existsSync(resolve(SRC, 'services/resourceRefs.ts'))).toBe(false)
  })
})
