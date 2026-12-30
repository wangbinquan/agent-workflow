// RFC-746 D — an MCP server or a plugin whose description was stored with a NUL before the character was refused.
//
// A change to one of the two names the whole row it was decided on, and a parameter can no longer carry a NUL. With the
// description in that comparison the row would never match itself again: every change would be answered with "somebody
// else changed it", for good. SQLite only, because PostgreSQL never held such a row.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { updateMcpRowInTx } from '@/modules/resource-catalog/infrastructure/mcpPersistence'
import { fullPluginRowWhere } from '@/modules/resource-catalog/infrastructure/pluginPersistence'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'

const TOKEN = 'rfc746-old-nul-token'
const OLD_DESCRIPTION = 'old\0text'
/** Written by the database itself: a parameter would arrive cleaned. */
const oldDescription = sql<string>`'old' || char(0) || 'text'`

interface Listed {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly enabled: boolean
  readonly operationConfigHash: string
}

const opened: { application: ProviderHttpApplication; appHome: string }[] = []

async function openApplication(harness: ProviderHarness): Promise<Hono> {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc746-old-nul-'))
  const application = await createProviderHttpApplication(harness, {
    token: TOKEN,
    configPath: join(appHome, 'config.json'),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    appHome,
  })
  opened.push({ application, appHome })
  return application.app
}

afterEach(async () => {
  for (const { application, appHome } of opened.splice(0)) {
    try {
      await application.dispose()
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  }
})

async function request(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function listed(response: Response, status = 200): Promise<Listed> {
  expect(response.status).toBe(status)
  return (await response.json()) as Listed
}

/** What a person can do with the resource on its page, in one pass: export it, change it, rename it, delete it. */
async function exportChangeRenameDelete(app: Hono, path: string): Promise<void> {
  const before = await listed(await request(app, 'GET', path))
  expect(before.description).toBe(OLD_DESCRIPTION)

  const exported = await request(app, 'GET', `${path}/export-package`)
  expect(exported.status).toBe(200)
  expect((await exported.arrayBuffer()).byteLength).toBeGreaterThan(0)

  const changed = await listed(
    await request(app, 'PUT', path, {
      enabled: false,
      expectedConfigHash: before.operationConfigHash,
    }),
  )
  expect(changed.enabled).toBe(false)

  const renamed = await listed(
    await request(app, 'POST', `${path}/rename`, {
      newName: `${before.name}-renamed`,
      expectedConfigHash: changed.operationConfigHash,
    }),
  )
  expect(renamed.name).toBe(`${before.name}-renamed`)

  const deleted = await request(app, 'DELETE', path, {
    confirm: renamed.name,
    expectedConfigHash: renamed.operationConfigHash,
  })
  expect(deleted.status).toBe(204)
  expect((await request(app, 'GET', path)).status).toBe(404)
}

describeEachProvider(
  'RFC-746: a description stored with a NUL before the character was refused',
  (harness) => {
    async function seedMcp(id: string): Promise<void> {
      const { mcps } = tablesOf(harness.db)
      await insertOne(harness.db, mcps, {
        id,
        name: 'old-server',
        description: '',
        type: 'remote',
        config: JSON.stringify({ url: 'https://mcp.example.test' }),
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      })
      await harness.db.update(mcps).set({ description: oldDescription }).where(eq(mcps.id, id))
    }

    async function seedPlugin(id: string): Promise<void> {
      const { plugins } = tablesOf(harness.db)
      await insertOne(harness.db, plugins, {
        id,
        name: 'old-plugin',
        spec: 'old-plugin@1.0.0',
        optionsJson: '{}',
        description: '',
        enabled: true,
        sourceKind: 'npm',
        cachedPath: '/plugins/old-plugin',
        resolvedVersion: '1.0.0',
        installedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      await harness.db
        .update(plugins)
        .set({ description: oldDescription })
        .where(eq(plugins.id, id))
    }

    test('an MCP server can still be exported, changed, renamed and deleted', async () => {
      await seedMcp('mcp-old-nul')
      await exportChangeRenameDelete(await openApplication(harness), '/api/mcps/mcp-old-nul')
    })

    test('a plugin can still be exported, changed, renamed and deleted', async () => {
      await seedPlugin('plugin-old-nul')
      await exportChangeRenameDelete(await openApplication(harness), '/api/plugins/plugin-old-nul')
    })

    test('a change by somebody else in between is still noticed', async () => {
      await seedMcp('mcp-old-nul')
      await seedPlugin('plugin-old-nul')
      const { mcps, plugins } = tablesOf(harness.db)
      const [mcp] = await harness.db.select().from(mcps).where(eq(mcps.id, 'mcp-old-nul'))
      const [plugin] = await harness.db
        .select()
        .from(plugins)
        .where(eq(plugins.id, 'plugin-old-nul'))
      expect([mcp!.description, plugin!.description]).toEqual([OLD_DESCRIPTION, OLD_DESCRIPTION])

      await harness.db
        .update(mcps)
        .set({ description: 'written by somebody else', updatedAt: 2 })
        .where(eq(mcps.id, mcp!.id))
      await harness.db
        .update(plugins)
        .set({ description: 'written by somebody else', updatedAt: 2 })
        .where(eq(plugins.id, plugin!.id))

      expect(
        await harness.session.transaction((tx) => updateMcpRowInTx(tx, mcp!, { enabled: false })),
      ).toEqual([])
      expect(
        await harness.db
          .select({ id: plugins.id })
          .from(plugins)
          .where(fullPluginRowWhere(harness.db, plugin!)),
      ).toEqual([])
    })
  },
  { providers: ['sqlite'] },
)
