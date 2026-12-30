// RFC-746 C — what stored configurations, the command line and `PUT /api/config` do with the settings of this part.
//
// What these cases catch: a memory budget with one number stored as it is (the other three would silently go back to their
// defaults, and an older program refuses to start on such a file); `config get` calling a setting unknown whose numbers are
// in use; a cleared setting that stays in the file; a program that no longer starts, or loses other settings, because the
// file or the hosted record still holds one of the four removed settings; `config set` that takes any key, prints
// `nosuchkey = undefined` and calls it done; and a page opened before the upgrade that can no longer save.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { DEFAULT_CONFIG, type Config, type DatabaseConfig } from '@agent-workflow/shared'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeConfigCommandPersistence } from '@/bootstrap/commandBootstraps'
import { configGetCommand, configSetCommand } from '@/cli/config-cli'
import { createDatabaseApplicationConfiguration } from '@/modules/system-operations/infrastructure/databaseApplicationConfiguration'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { useScopedEnv } from './helpers/scopedEnv'

const FOUR = '{"agent":11,"workflow":22,"repo":33,"global":44}'
const FOUR_IN_USE = '{"agent":11,"workflow":22,"repo":33,"repoGroup":800,"global":44}'
const DEFAULTS = '{"agent":1500,"workflow":800,"repo":800,"repoGroup":800,"global":500}'

/** The four settings nothing read, with values nobody would take for a default. */
const REMOVED = {
  gitFetchOnReuse: false,
  largeOutputThresholdBytes: 65_536,
  defaultPerTaskMaxDurationMs: 7_200_000,
  defaultPerTaskMaxTotalTokens: 500_000,
}
/** What stood beside them in the same file. */
const KEPT: Config = {
  ...DEFAULT_CONFIG,
  maxConcurrentNodes: 9,
  defaultPerNodeTimeoutMs: 2_700_000,
  scriptEnvTtlDays: 10_000,
  memoryInjectionBudget: { agent: 11, workflow: 22, repo: 33, global: 44 },
  worktreeAutoGc: { enabled: true, olderThanDays: 14, onlyMerged: true },
}

describe('agent-workflow config', () => {
  const scopedEnv = useScopedEnv()
  let home: string
  const file = () => readFileSync(join(home, 'config.json'), 'utf8')
  const get = async (...args: string[]) =>
    (await configGetCommand(args, composeConfigCommandPersistence())).output
  const set = async (...args: string[]) =>
    (await configSetCommand(args, composeConfigCommandPersistence())).output

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-rfc746-config-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
    loadConfig(join(home, 'config.json'))
  })
  afterEach(() => {
    scopedEnv.restore()
    rmSync(home, { recursive: true, force: true })
  })

  test('get memoryInjectionBudget without one being set prints the five numbers in use and writes nothing', async () => {
    const before = file()
    expect(await get('memoryInjectionBudget')).toBe(`${DEFAULTS}\n`)
    expect(file()).toBe(before)
    expect(JSON.parse(before)).not.toHaveProperty('memoryInjectionBudget')
  })

  test('a budget with a number missing is refused, with the names of those, and the file stays as it was', async () => {
    await set('memoryInjectionBudget', FOUR)
    const before = file()
    const refusal = set('memoryInjectionBudget', '{"agent":100}')
    await expect(refusal).rejects.toThrow(/^config patch failed validation: .+/)
    for (const missing of ['workflow', 'repo', 'global'])
      await expect(refusal).rejects.toThrow(`memoryInjectionBudget.${missing}: `)
    await expect(refusal).rejects.not.toThrow('repoGroup')
    expect(file()).toBe(before)
    expect(await get('memoryInjectionBudget')).toBe(`${FOUR_IN_USE}\n`)
  })

  test('four numbers, as they were stored before there were repository groups: get and set name the fifth one too', async () => {
    expect(await set('memoryInjectionBudget', FOUR)).toBe(
      `memoryInjectionBudget = ${FOUR_IN_USE}\n`,
    )
    expect(JSON.parse(file()).memoryInjectionBudget).toEqual(JSON.parse(FOUR))
    expect(await get('memoryInjectionBudget')).toBe(`${FOUR_IN_USE}\n`)
  })

  test('null takes the budget out of the file; the receipt names the numbers that apply from now on', async () => {
    await set('memoryInjectionBudget', FOUR)
    expect(await set('memoryInjectionBudget', 'null')).toBe(`memoryInjectionBudget = ${DEFAULTS}\n`)
    expect(JSON.parse(file())).not.toHaveProperty('memoryInjectionBudget')
    expect(await get('memoryInjectionBudget')).toBe(`${DEFAULTS}\n`)
  })

  test('a setting nobody has set reads as null instead of being called unknown, and taking one out says the same', async () => {
    expect(await get('publicBaseUrl')).toBe('null\n')
    expect(await set('publicBaseUrl', 'https://flow.example')).toBe(
      'publicBaseUrl = https://flow.example\n',
    )
    expect(await get('publicBaseUrl')).toBe('https://flow.example\n')
    expect(await set('memoryDistillModel', 'null')).toBe('memoryDistillModel = null\n')
    await expect(get('publicBaseURL')).rejects.toThrow('unknown config key: publicBaseURL')
  })

  test('a file that still holds the four removed settings is read as if they were not there, and loses them with the next save', async () => {
    const written = JSON.stringify({ ...KEPT, ...REMOVED }, null, 2)
    writeFileSync(join(home, 'config.json'), written)
    expect(loadConfig(join(home, 'config.json'))).toEqual(KEPT)
    expect(JSON.parse(await get())).toEqual(KEPT)
    for (const key of Object.keys(REMOVED))
      await expect(get(key)).rejects.toThrow(`unknown config key: ${key}`)
    expect(file()).toBe(written)

    expect(await set('theme', 'dark')).toBe('theme = dark\n')
    expect(JSON.parse(file())).toEqual({ ...KEPT, theme: 'dark' })
  })

  test('set refuses a key that does not exist, a removed one too, and leaves the file as it was', async () => {
    const before = file()
    for (const [key, value] of [
      ...Object.entries(REMOVED).map(([key, value]) => [key, String(value)] as const),
      ['maxConcurentNodes', '8'],
      // Only the whole object can be set; until now this looked done and changed nothing.
      ['worktreeAutoGc.enabled', 'true'],
      ['toString', '1'],
    ] as const)
      await expect(set(key, value)).rejects.toThrow(`unknown config key: ${key}`)
    // One that can be read is not unknown.
    expect(await get('$schema_version')).toBe('1\n')
    await expect(set('$schema_version', '1')).rejects.toThrow(
      'config key $schema_version is kept by the program and cannot be set',
    )
    expect(file()).toBe(before)
  })
})

describeEachProvider('the settings document of a hosted installation', (harness) => {
  test('a record that still holds the four removed settings is read as if they were not there, and loses them with the next save', async () => {
    const managed = { provider: 'postgresql', urlEnv: 'CS_DATABASE_URL' } as DatabaseConfig
    const { database: _managed, ...kept } = KEPT
    const { applicationConfiguration } = tablesOf(harness.db)
    await harness.db.insert(applicationConfiguration).values({
      id: 'global',
      document: JSON.stringify({ ...kept, ...REMOVED }),
      revision: 3,
      updatedAt: 1,
    })
    const settings = createDatabaseApplicationConfiguration({
      db: harness.db,
      managed: { database: managed },
      now: () => 7,
    })
    expect(await settings.load()).toEqual({ ...kept, database: managed })

    await settings.applyPatch({ theme: 'dark' })
    const [record] = await harness.db.select().from(applicationConfiguration)
    expect(record).toMatchObject({ revision: 4, updatedAt: 7 })
    expect(JSON.parse(record!.document)).toEqual({ ...kept, theme: 'dark' })
  })
})

const TOKEN = 'c'.repeat(64)

describeEachProviderHttpApplication(
  'PUT /api/config',
  { token: TOKEN, dbVersion: 1, opencodeVersion: '1.15.0', tempPrefix: 'aw-rfc746-config-http-' },
  (scope) => {
    async function open(config: Readonly<Record<string, unknown>> = {}) {
      const { app, appHome } = await scope.open({ config })
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
      return {
        read: async () =>
          (await (await app.request('/api/config', { headers })).json()) as Record<string, unknown>,
        put: async (patch: unknown) =>
          await app.request('/api/config', { method: 'PUT', headers, body: JSON.stringify(patch) }),
        stored: () =>
          JSON.parse(readFileSync(join(appHome, 'config.json'), 'utf8')) as Record<string, unknown>,
      }
    }

    test('a memory budget with a number missing is refused with 422; the whole one is stored, and null removes it', async () => {
      const { put, read, stored } = await open()
      const refused = await put({ memoryInjectionBudget: { agent: 100 } })
      expect(refused.status).toBe(422)
      expect(await refused.json()).toMatchObject({ code: 'config-invalid' })
      expect(stored()).not.toHaveProperty('memoryInjectionBudget')

      const budget = { agent: 1, workflow: 2, repo: 3, repoGroup: 4, global: 5 }
      expect((await put({ memoryInjectionBudget: budget })).status).toBe(200)
      expect((await read()).memoryInjectionBudget).toEqual(budget)

      expect((await put({ memoryInjectionBudget: null })).status).toBe(200)
      expect(await read()).not.toHaveProperty('memoryInjectionBudget')
      expect(stored()).not.toHaveProperty('memoryInjectionBudget')
    })

    test('the four removed settings are not in the answer; a page that still sends them can save, and what it sends of them is dropped', async () => {
      const { put, read, stored } = await open({ ...REMOVED, maxConcurrentNodes: 9 })
      expect(stored()).toMatchObject(REMOVED)
      const before = await read()
      expect(before.maxConcurrentNodes).toBe(9)
      for (const key of Object.keys(REMOVED)) expect(before).not.toHaveProperty(key)

      for (const sent of [REMOVED, { largeOutputThresholdBytes: 1, gitFetchOnReuse: 'maybe' }]) {
        const answer = await put({ ...sent, theme: 'dark' })
        expect(answer.status).toBe(200)
        const saved = (await answer.json()) as Record<string, unknown>
        for (const config of [saved, stored(), await read()]) {
          expect(config).toMatchObject({ theme: 'dark', maxConcurrentNodes: 9 })
          for (const key of Object.keys(REMOVED)) expect(config).not.toHaveProperty(key)
        }
      }
    })
  },
)
