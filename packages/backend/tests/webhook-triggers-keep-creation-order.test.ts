// Regression (RFC-733 implementation gate): the read of an endpoint's `code-round` triggers had no ORDER BY. The
// capability matrix takes the first one that covers a repository: with two of them, an edit decided which one it showed.
// The rows are inserted out of creation order, so a read that loses its ORDER BY fails here on both engines.
import { expect, test } from 'bun:test'

import { createCodeHostFactQueries } from '@/modules/integration/infrastructure/codeHostFactQueries'

import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { createUser } from './helpers/userFixture'

/** Insertion order; the two of the same creation time are decided by id. */
const INSERTED = [
  { id: 'third', at: 3_000 },
  { id: 'second-b', at: 2_000 },
  { id: 'second-a', at: 2_000 },
  { id: 'first', at: 1_000 },
] as const

describeEachProvider('the triggers of an endpoint keep creation order', (harness) => {
  test('for the capability matrix', async () => {
    const db = harness.db
    const { webhookEndpoints, webhookTriggers } = tablesOf(db)
    const owner = await createUser(db, {
      username: 'owner',
      displayName: 'Owner',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    await insertOne(db, webhookEndpoints, {
      id: 'endpoint',
      name: 'endpoint',
      provider: 'gitlab',
      urlToken: 'token',
      secretEnc: 'x',
    })
    for (const { id, at } of INSERTED)
      await insertOne(db, webhookTriggers, {
        id,
        name: id,
        endpointId: 'endpoint',
        ownerUserId: owner.id,
        repoScope: JSON.stringify({ paths: ['repo'] }),
        eventTypes: '["merge_request"]',
        launchKind: 'code-round',
        launchRefId: 'mr-review',
        launchPayload: '{}',
        createdAt: at,
        updatedAt: at,
      })
    const expected = ['first', 'second-a', 'second-b', 'third']

    const covering = await createCodeHostFactQueries(db).listCodeRoundTriggers('endpoint')
    expect(covering.map((trigger) => trigger.id)).toEqual(expected)
  })
})
