// RFC-746 C — what the command line and `PUT /api/config` do with the settings of this part.
//
// What these cases catch: a memory budget with one number stored as it is (the other three would silently go back to their
// defaults, and an older program refuses to start on such a file); `config get` calling a setting unknown whose numbers are
// in use; a cleared setting that stays in the file.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeConfigCommandPersistence } from '@/bootstrap/commandBootstraps'
import { configGetCommand, configSetCommand } from '@/cli/config-cli'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { useScopedEnv } from './helpers/scopedEnv'

const FOUR = '{"agent":11,"workflow":22,"repo":33,"global":44}'
const DEFAULTS = '{"agent":1500,"workflow":800,"repo":800,"repoGroup":800,"global":500}'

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

  test('a budget with a number missing is refused and the file stays as it was', async () => {
    await set('memoryInjectionBudget', FOUR)
    const before = file()
    await expect(set('memoryInjectionBudget', '{"agent":100}')).rejects.toThrow(
      'config patch failed validation',
    )
    expect(file()).toBe(before)
    expect(await get('memoryInjectionBudget')).toBe(`${FOUR}\n`)
  })

  test('null takes the budget out of the file; the receipt names the numbers that apply from now on', async () => {
    expect(await set('memoryInjectionBudget', FOUR)).toBe(`memoryInjectionBudget = ${FOUR}\n`)
    expect(await set('memoryInjectionBudget', 'null')).toBe(`memoryInjectionBudget = ${DEFAULTS}\n`)
    expect(JSON.parse(file())).not.toHaveProperty('memoryInjectionBudget')
    expect(await get('memoryInjectionBudget')).toBe(`${DEFAULTS}\n`)
  })
})

const TOKEN = 'c'.repeat(64)

describeEachProviderHttpApplication(
  'PUT /api/config',
  { token: TOKEN, dbVersion: 1, opencodeVersion: '1.15.0', tempPrefix: 'aw-rfc746-config-http-' },
  (scope) => {
    async function open() {
      const { app, appHome } = await scope.open()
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
  },
)
