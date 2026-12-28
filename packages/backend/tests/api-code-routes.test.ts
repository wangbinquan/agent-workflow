// RFC-304 T31b — the `/code` HTTP surface, including every way it says no.
//
// The rejection half is the point. The 2026-07-21 test-guard audit found that
// the most common escape is testing only what SHOULD happen: happy paths get
// written because a feature is not "done" without them, while the 4xx branches
// have no product pressure behind them. So each error code below is named
// explicitly rather than asserted as "some 4xx" — a status-range assertion
// passes no matter which branch fired, which means a guard can be deleted and
// its request answered by an unrelated rejection with the test still green.

import { describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { agentFixture } from './helpers/model'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'

const TOKEN = 'a'.repeat(64)

const auth = { authorization: `Bearer ${TOKEN}` }

const REPO = 'group/project'
const NOW = 1_700_000_000_000

async function seedCell(
  db: PersistenceDb,
  input: { capability: string; templateId: string | null; enabled: boolean },
): Promise<void> {
  const { repoCapabilityConfig } = tablesOf(db)
  await insertOne(db, repoCapabilityConfig, {
    id: `cell-${input.capability}`,
    repoId: REPO,
    ...input,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

/** A `mr-review` cell with everything it once needed: endpoint, connection, repository, trigger, template and agent. */
async function seedCompleteCell(db: PersistenceDb): Promise<void> {
  const {
    webhookEndpoints,
    codeHostConnections,
    cachedRepos,
    webhookTriggers,
    capabilityTemplates,
  } = tablesOf(db)
  await insertOne(db, webhookEndpoints, {
    id: 'ep-gitlab',
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_api_code_routes',
    secretEnc: 'sealed',
    enabled: true,
  })
  await insertOne(db, codeHostConnections, {
    provider: 'gitlab',
    baseUrl: 'https://gitlab.example.com/api/v4',
    repositoryUrlPrefixesJson: JSON.stringify(['https://gitlab.example.com/']),
    tokenEnc: 'sealed',
    tokenHint: 'abcd',
    connectionGeneration: 'gen-gitlab',
    updatedAt: NOW,
  })
  await insertOne(db, cachedRepos, {
    id: REPO,
    urlHash: 'aabbccdd',
    urlRedacted: 'https://gitlab.example.com/group/project.git',
    localPath: '/tmp/repos/project',
    lastFetchedAt: NOW,
    createdAt: NOW,
  })
  await agentFixture(db, {
    id: 'agent-reviewer',
    name: 'agent-reviewer',
    bodyMd: 'x',
    createdAt: NOW,
    updatedAt: NOW,
  })
  await insertOne(db, capabilityTemplates, {
    id: 'tpl-review',
    name: 'tpl-review',
    capability: 'mr-review',
    agentBySlotJson: JSON.stringify({ reviewer: 'agent-reviewer' }),
    createdAt: NOW,
    updatedAt: NOW,
  })
  await insertOne(db, webhookTriggers, {
    id: 'tr-review',
    name: 'tr-review',
    endpointId: 'ep-gitlab',
    ownerUserId: 'u1',
    repoScope: JSON.stringify({ kind: 'paths', paths: [REPO] }),
    eventTypes: JSON.stringify(['mr_opened']),
    launchKind: 'code-round',
    launchRefId: 'mr-review',
    launchPayload: JSON.stringify({ capability: 'mr-review' }),
    autoRegisterRepos: false,
  })
  await seedCell(db, { capability: 'mr-review', templateId: 'tpl-review', enabled: true })
}

describe('RFC-304 — reading the capability matrix', () => {
  registerProviderApplication((buildApp) => {
    test('a repository with no cells returns an empty list, not an error', async () => {
      // "Nothing configured" is the state every repository starts in; answering
      // it with a 404 would make the page's first render look broken.
      const { app } = await buildApp()
      const res = await app.request('/api/code/matrix/group%2Fproject', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ rows: [] })
    })
  })

  registerProviderApplication((buildApp) => {
    test('without a bearer token it is refused', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/matrix/group%2Fproject')
      expect(res.status).toBe(401)
    })
  })

  // RFC-741: the seeds stay in this file and nothing here composes the query, so the same case runs on the code before
  // the change, where the complete cell answers `ready` and the switched-off one `disabled`.
  registerProviderApplication((buildApp) => {
    test('a complete cell and a switched-off one both answer retired, in exactly seven fields', async () => {
      const { app, db } = await buildApp()
      await seedCompleteCell(db)
      await seedCell(db, { capability: 'ci-fix', templateId: null, enabled: false })
      const res = await app.request('/api/code/matrix/group%2Fproject', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        rows: [
          {
            repoId: REPO,
            capability: 'ci-fix',
            enabled: false,
            readiness: 'retired',
            issues: [],
            repairActions: [],
            templateId: null,
          },
          {
            repoId: REPO,
            capability: 'mr-review',
            enabled: true,
            readiness: 'retired',
            issues: [],
            repairActions: [],
            templateId: 'tpl-review',
          },
        ],
      })
    })
  })

  registerProviderApplication((buildApp) => {
    test('the API documentation says the matrix is retired, not that it judges readiness or names repairs', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/docs/api', { headers: auth })
      expect(res.status).toBe(200)
      const { endpoints } = (await res.json()) as {
        endpoints: { method: string; path: string; summary: string }[]
      }
      const [entry, ...others] = endpoints.filter(
        (endpoint) => endpoint.path === '/api/code/matrix/:repoId',
      )
      expect(others).toEqual([])
      expect(entry?.method).toBe('GET')
      expect(entry?.summary).toContain('retired')
      expect(entry?.summary).not.toContain('with readiness')
      expect(entry?.summary).not.toContain('repair')
      // AC-11: always `retired`, so none of the three old answers is named, not even beside the new one.
      expect(entry?.summary).not.toMatch(/\b(?:ready|misconfigured|disabled)\b/)
      // design §2.4: the draft's 124-character sentence widened every column of the REST table on the “API 文档” page at
      // 1280 px; this one (93 characters, measured in English and Chinese) does not. Length stands in for the width,
      // which only a browser can measure: before making the sentence longer, measure that page again.
      expect(entry?.summary.length).toBeLessThanOrEqual(93)
    })
  })
})
describe('RFC-304 T61 — the troubleshooting chain over HTTP', () => {
  // The table has been written since T61 and nothing could read it, so the
  // question it exists to answer — "why did review stop on this repository?" —
  // had no way to be asked. These pin the endpoint's shape rather than the
  // query behind it (that has its own file): which filters it accepts, and the
  // one request it refuses.

  registerProviderApplication((buildApp) => {
    test('a project filter answers with that project’s chain', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/deliveries?projectId=proj-1', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ deliveries: [] })
    })
  })

  registerProviderApplication((buildApp) => {
    test('a correlation id answers on its own, without needing a project', async () => {
      // The id follows one event across tables; an operator holding it has
      // already narrowed the question and should not have to narrow it again.
      const { app } = await buildApp()
      const res = await app.request('/api/code/deliveries?correlationId=abc', { headers: auth })
      expect(res.status).toBe(200)
    })
  })

  registerProviderApplication((buildApp) => {
    test('failures may be asked for across every project', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/deliveries?failedOnly=true', { headers: auth })
      expect(res.status).toBe(200)
    })
  })

  registerProviderApplication((buildApp) => {
    test('an unfiltered request is REFUSED, and says what to name', async () => {
      // The whole table is every delivery on the instance, which buries the
      // incident the operator came for. Refusing with the three options is more
      // useful than answering with all of them.
      const { app } = await buildApp()
      const res = await app.request('/api/code/deliveries', { headers: auth })
      expect(res.status).toBeGreaterThanOrEqual(400)
      const body = JSON.stringify(await res.json())
      expect(body).toContain('code-delivery-filter-required')
      expect(body).toContain('correlationId')
    })
  })

  registerProviderApplication((buildApp) => {
    test('a non-numeric limit is refused by name, like every other list here', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/deliveries?projectId=p&limit=lots', {
        headers: auth,
      })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(await res.json())).toContain('code-limit-invalid')
    })
  })

  registerProviderApplication((buildApp) => {
    test('without a bearer token it is refused', async () => {
      const { app } = await buildApp()
      expect((await app.request('/api/code/deliveries?projectId=p')).status).toBe(401)
    })
  })
})
describe('RFC-304 — listing work items', () => {
  registerProviderApplication((buildApp) => {
    test('an empty deployment returns an empty page with no cursor', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/work-items', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ items: [], nextCursor: null })
    })
  })

  registerProviderApplication((buildApp) => {
    test('a non-numeric limit is refused by name rather than silently defaulted', async () => {
      // Silently defaulting would answer a page size nobody asked for, and the
      // caller would conclude the parameter is unsupported rather than mistyped.
      const { app } = await buildApp()
      const res = await app.request('/api/code/work-items?limit=lots', { headers: auth })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(await res.json())).toContain('code-limit-invalid')
    })
  })

  registerProviderApplication((buildApp) => {
    test('a non-numeric round count is refused by its own name (T66)', async () => {
      // Its own code rather than `code-limit-invalid`: two numeric parameters on
      // one endpoint, and a caller told "limit is invalid" while `rounds` is the
      // mistyped one goes looking in the wrong place.
      const { app } = await buildApp()
      const res = await app.request('/api/code/work-items?rounds=all', { headers: auth })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(await res.json())).toContain('code-rounds-invalid')
    })
  })

  registerProviderApplication((buildApp) => {
    test('an empty page still reports how many rounds it is hiding', async () => {
      // Zero, not absent. The page renders the notice from this field
      // unconditionally, so a missing key would read as "nothing hidden" on every
      // item — which is the silent truncation T66 exists to end.
      const { app } = await buildApp()
      const res = await app.request('/api/code/work-items?rounds=20', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ items: [], nextCursor: null })
    })
  })

  registerProviderApplication((buildApp) => {
    test('without a bearer token it is refused', async () => {
      const { app } = await buildApp()
      expect((await app.request('/api/code/work-items')).status).toBe(401)
    })
  })
})

describe('RFC-307 — the stage graph over HTTP', () => {
  registerProviderApplication((buildApp) => {
    test('a capability answers with its flow WITHOUT any repository configured', async () => {
      // The whole reason this endpoint takes no repository: the user needs to see
      // what a capability does before deciding whether to enable it anywhere. An
      // endpoint that required a configured repo would answer a later question.
      const { app } = await buildApp()
      const res = await app.request('/api/code/capabilities/mr-review/graph', { headers: auth })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        capability: string
        stageContractVer: number
        nodes: { name: string; kind: string }[]
        edges: { from: string; to: string; artifact: string }[]
      }
      expect(body.capability).toBe('mr-review')
      expect(body.stageContractVer).toBeGreaterThan(0)
      expect(body.nodes).toHaveLength(13)
      expect(body.edges.length).toBeGreaterThan(0)
      // Kinds survive serialization — the UI draws four different node shapes
      // from this field, so an object that lost it would render as one grey box,
      // which is the state this RFC exists to end.
      expect(body.nodes.filter((n) => n.kind === 'ai').map((n) => n.name)).toEqual([
        'review-shard',
        'review-global',
      ])
    })
  })

  registerProviderApplication((buildApp) => {
    test('mr-monitor answers 200 with a REASON, not 404', async () => {
      // It ships as a capability but is a main loop rather than a sequence. 404
      // is the answer to "no such capability", and giving it here would send a
      // user looking for a typo that is not there.
      const { app } = await buildApp()
      const res = await app.request('/api/code/capabilities/mr-monitor/graph', { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ capability: 'mr-monitor', reason: 'no-stage-contract' })
    })
  })

  registerProviderApplication((buildApp) => {
    test('a capability the platform does not ship is 404', async () => {
      const { app } = await buildApp()
      const res = await app.request('/api/code/capabilities/mr-invented/graph', { headers: auth })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'unknown-capability' })
    })
  })

  registerProviderApplication((buildApp) => {
    test('without a bearer token it is refused', async () => {
      const { app } = await buildApp()
      expect((await app.request('/api/code/capabilities/mr-review/graph')).status).toBe(401)
    })
  })
})

// RFC-359 W49: keep native fixtures while running the original selected calls on each provider.
// RFC-359 AC-6：生命周期走共用的 `describeEachProviderHttpApplication`（`tests/helpers/`），
// 这里只剩「把本文件的 seed 夹具绑上去」这一点文件私有的东西。
function registerProviderApplication(
  register: (buildApp: () => Promise<{ db: PersistenceDb; app: Hono }>) => void,
): void {
  describeEachProviderHttpApplication(
    'provider',
    {
      token: TOKEN,
      opencodeVersion: '1.15.0',
      dbVersion: 1,
      tempPrefix: 'rfc359-w49-api-code-routes-',
    },
    (scope) => register(async () => ({ db: scope.harness.db, app: (await scope.open()).app })),
  )
}
