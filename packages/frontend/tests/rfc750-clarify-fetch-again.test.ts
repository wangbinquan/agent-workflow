// RFC-750 §4 — "fetch the round again" really asks the server.
//
// The page does so after a refusal, to learn what the round is now. The query client of the product counts what it has
// as new for five seconds, so a request that does not say otherwise returns the round from before the refusal. The page
// cases cannot notice that: their client counts nothing as new.
import { afterEach, expect, test, vi } from 'vitest'
import { api } from '../src/api/client'
import { fetchClarifyRoundAgain } from '../src/lib/clarify/fetchRound'
import { createQueryClient } from '../src/lib/query-client'
import { clarifyRound } from './helpers/clarifyDraftServer'

afterEach(() => vi.restoreAllMocks())

test('the round is asked for again, however new the one in the cache is', async () => {
  const client = createQueryClient()
  const before = clarifyRound()
  const now = clarifyRound({ status: 'canceled' })
  client.setQueryData(['clarify', 'detail', before.intermediaryNodeRunId], before)
  const get = vi.spyOn(api, 'get').mockResolvedValue(now)
  expect(await fetchClarifyRoundAgain(client, before.intermediaryNodeRunId)).toEqual(now)
  expect(get).toHaveBeenCalledTimes(1)
})
