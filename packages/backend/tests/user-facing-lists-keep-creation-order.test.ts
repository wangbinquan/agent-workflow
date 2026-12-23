// Regression (RFC-733 implementation gate): lists a user sees must come back in the same order every time.
// These queries had no ORDER BY. SQLite happened to answer in insertion order; PostgreSQL moves a row to the end whenever
// it is edited (a schedule is written each time it fires), so the rows of a page changed places by themselves.
// Every list below states creation order. The rows are inserted out of that order, so a list that loses its ORDER BY
// fails here on both engines.
import { beforeEach, expect, test } from 'bun:test'

import type { PersistenceDb } from '../src/platform/persistence/persistenceDb'
import { tablesOf } from '../src/platform/persistence/sessionTables'
import { insertOne } from '../src/platform/persistence/singleInsert'
import { createSession } from './helpers/auth/sessionStore'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const TOKEN = 'a'.repeat(64)
/**
 * Insertion order. `second-*` share a creation time, as the resources of one import do: then the name decides, or the id
 * where a list has no name of its own. Lists decided by name get ids that say the opposite.
 */
const INSERTED = [
  { key: 'third', at: 3_000 },
  { key: 'second-b', at: 2_000 },
  { key: 'second-a', at: 2_000 },
  { key: 'first', at: 1_000 },
] as const
const EXPECTED = ['first', 'second-a', 'second-b', 'third']

type Tables = ReturnType<typeof tablesOf>
interface ListCase {
  readonly path: string
  readonly table: (tables: Tables) => unknown
  /** Columns besides id, name and the two times. */
  readonly row: (key: string, owner: string) => Record<string, unknown>
  /** The field of the answer that holds the rows; default: the answer is the list. */
  readonly within?: string
  /** The field that says which row it is; default `name`. */
  readonly named?: string
  /** What decides between rows of the same creation time. */
  readonly tie: 'name' | 'id'
}

const owned = (owner: string) => ({ ownerUserId: owner, visibility: 'private' })
const LISTS: readonly ListCase[] = [
  { path: '/api/agents', table: (t) => t.agents, row: (_, owner) => owned(owner), tie: 'name' },
  {
    path: '/api/skills',
    tie: 'name',
    table: (t) => t.skills,
    row: (_, owner) => ({ ...owned(owner), versionState: 'snapshot-authoritative' }),
  },
  {
    path: '/api/mcps',
    tie: 'name',
    table: (t) => t.mcps,
    row: (_, owner) => ({ ...owned(owner), type: 'local', config: '{"command":["x"]}' }),
  },
  {
    path: '/api/plugins',
    tie: 'name',
    table: (t) => t.plugins,
    row: (key, owner) => ({
      ...owned(owner),
      spec: key,
      sourceKind: 'npm',
      cachedPath: `/nowhere/${key}`,
      installedAt: 1,
    }),
  },
  {
    path: '/api/workflows',
    tie: 'name',
    table: (t) => t.workflows,
    row: (_, owner) => ({
      ...owned(owner),
      definition: '{"$schema_version":4,"nodes":[],"edges":[],"inputs":[],"outputs":[]}',
      version: 1,
    }),
  },
  {
    path: '/api/workgroups',
    tie: 'name',
    table: (t) => t.workgroups,
    row: (_, owner) => ({ ...owned(owner), mode: 'leader_worker' }),
  },
  {
    path: '/api/scheduled-tasks',
    tie: 'id',
    table: (t) => t.scheduledTasks,
    row: (key, owner) => ({
      ownerUserId: owner,
      launchPayload: JSON.stringify({
        workflowId: 'wf',
        name: key,
        repoPath: '/r',
        baseBranch: 'main',
      }),
      scheduleSpec: JSON.stringify({ kind: 'daily', at: '09:00', timezone: 'UTC' }),
      enabled: false,
      consecutiveFailures: 0,
    }),
  },
  {
    path: '/api/webhook-endpoints',
    tie: 'id',
    table: (t) => t.webhookEndpoints,
    row: (key) => ({ provider: 'gitlab', urlToken: `token-${key}`, secretEnc: 'x' }),
  },
  {
    path: '/api/runtimes',
    tie: 'name',
    table: (t) => t.runtimes,
    row: () => ({ protocol: 'opencode' }),
    within: 'runtimes',
  },
  {
    path: '/api/integrations/development-adapters',
    tie: 'id',
    table: (t) => t.developmentAdapterDefinitions,
    row: (_, owner) => ({ ...owned(owner), purpose: 'requirement-source', draftJson: '{}' }),
    within: 'items',
  },
  {
    path: '/api/oidc/providers',
    tie: 'id',
    table: (t) => t.oidcProviders,
    row: (key) => ({
      slug: key,
      displayName: key,
      issuerUrl: `https://${key}.example.test`,
      clientId: 'c',
      clientSecretEnc: 'x',
    }),
    named: 'slug',
  },
  {
    path: '/api/auth/pats',
    tie: 'id',
    table: (t) => t.userPats,
    row: (key, owner) => ({ userId: owner, tokenHash: key }),
  },
]

describeEachProviderHttpApplication(
  'lists a user sees keep creation order',
  { token: TOKEN, opencodeVersion: '1.15.0', dbVersion: 1, tempPrefix: 'aw-list-order-' },
  (scope) => {
    let db: PersistenceDb
    let owner: string
    let session: string
    let app: { request(path: string, init?: RequestInit): Response | Promise<Response> }

    beforeEach(async () => {
      db = scope.harness.db
      app = (await scope.open()).app
      const user = await createUser(db, {
        username: 'owner',
        displayName: 'Owner',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      owner = user.id
      session = (await createSession({ db, userId: user.id })).token
    })

    test.each(LISTS)('GET $path', async ({ path, table, row, within, named = 'name', tie }) => {
      for (const [index, { key, at }] of INSERTED.entries())
        await insertOne(
          db,
          table(tablesOf(db)) as never,
          {
            id: tie === 'name' ? `id-${index}` : key,
            name: key,
            createdAt: at,
            updatedAt: at,
            ...row(key, owner),
          } as never,
        )
      const response = await app.request(path, { headers: { Authorization: `Bearer ${session}` } })
      expect(response.status).toBe(200)
      const body = (await response.json()) as Record<string, unknown>
      const rows = (within === undefined ? body : body[within]) as Record<string, unknown>[]
      const listed = rows.map((item) => item[named] as string)
      expect(listed.filter((name) => EXPECTED.includes(name))).toEqual(EXPECTED)
    })

    // The two runtimes of a fresh installation are written together; SQLite stamps them with the same second. The settings
    // page has always shown the default one, opencode, first (its visual baseline says so); by name it would be second.
    test('GET /api/runtimes keeps the preseeded runtimes in the order they are seeded in', async () => {
      const { runtimes } = tablesOf(db)
      await db.delete(runtimes)
      for (const [name, protocol] of [
        ['another', 'opencode'],
        ['claude-code', 'claude-code'],
        ['opencode', 'opencode'],
      ])
        await insertOne(db, runtimes, {
          id: `id-${name}`,
          name,
          protocol,
          createdAt: 1_000,
          updatedAt: 1_000,
        } as never)
      const response = await app.request('/api/runtimes', {
        headers: { Authorization: `Bearer ${session}` },
      })
      const body = (await response.json()) as { runtimes: { name: string }[] }
      expect(body.runtimes.map((runtime) => runtime.name)).toEqual([
        'opencode',
        'claude-code',
        'another',
      ])
    })
  },
)
