// RFC-031 T6 / RFC-223 — agent save-time guard: every canonical plugin id in
// `plugins[]` must exist (plugin-not-found) and be enabled (plugin-disabled)
// at create / update time.
//
// Without this guard, agents save fine but the scheduler fails to load the
// missing plugin at runtime (or worse, silently drops it), turning "agent X
// needs plugin Y" into a non-actionable mystery.
//
// RFC-401 T6 (proposal G5): the fixtures write through the one agent write participant
// (`helpers/model/resourceWrites.ts`), whose codes the RFC-401 error matrix locks
// (`rfc401-agent-error-matrix.test.ts`): a NEW reference to a disabled plugin fails its
// existence check (`plugin-not-found`); a reference the agent already had when the plugin
// was disabled later fails `plugin-disabled`.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composePluginServiceBindingForTest,
  createPlugin,
  type PluginServiceBinding,
} from './helpers/pluginServiceBinding'
import { resetNpmProbeCacheForTests } from '../src/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { ValidationError } from '../src/platform/errors/domainErrors'
import { createAgent, updateAgent } from './helpers/model/resourceWrites'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const FAKE_NPM = resolve(import.meta.dir, 'fixtures', 'fake-npm.ts')

let pluginsDir = ''

beforeEach(async () => {
  pluginsDir = await mkdtemp(join(tmpdir(), 'rfc031-guard-'))
  resetNpmProbeCacheForTests()
  scopedEnv.set('FAKE_NPM_MODE', 'success')
})

afterEach(async () => {
  await rm(pluginsDir, { recursive: true, force: true }).catch(() => undefined)
  scopedEnv.unset('FAKE_NPM_MODE')
})

const opts = () => ({ pluginsDir, npmBin: FAKE_NPM })

function agentInput(name: string, plugins: string[] = []): Parameters<typeof createAgent>[1] {
  return {
    name,
    description: '',
    outputs: [],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins,
    frontmatterExtra: {},
    bodyMd: '',
  }
}

describeEachProvider('agent.plugins save-time guard', (harness) => {
  let db: PersistenceDb
  let binding: PluginServiceBinding
  beforeEach(() => {
    db = harness.db
    binding = composePluginServiceBindingForTest(db, opts())
  })

  test('create succeeds when every plugin resolves + enabled (stored by id)', async () => {
    const p1 = await createPlugin(binding, { name: 'p1', spec: 'p1@1' })
    const a = await createAgent(db, agentInput('consumer', [p1.id]))
    // RFC-223: the service boundary accepts and persists canonical plugin ids.
    expect(a.plugins).toEqual([p1.id])
  })

  test('create fails 422 plugin-not-found when a plugin is missing', async () => {
    try {
      await createAgent(db, agentInput('a', ['nope']))
      throw new Error('expected ValidationError')
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError)
      const e = err as ValidationError
      expect(e.code).toBe('plugin-not-found')
      expect(e.details).toEqual(expect.objectContaining({ notFound: ['nope'] }))
    }
  })

  test('create fails 422 plugin-not-found when the newly referenced plugin has enabled=false', async () => {
    const p = await createPlugin(binding, { name: 'off', spec: 'p@1' })
    // Flip enabled off via direct service call.
    await (
      await import('./helpers/pluginServiceBinding')
    ).updatePlugin(binding, p.id, { enabled: false })
    try {
      await createAgent(db, agentInput('a', [p.id]))
      throw new Error('expected ValidationError')
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError)
      const e = err as ValidationError
      expect(e.code).toBe('plugin-not-found')
      expect(e.details).toEqual(expect.objectContaining({ notFound: [p.id] }))
    }
  })

  test('update fails 422 plugin-not-found when patched id is unknown', async () => {
    const p1 = await createPlugin(binding, { name: 'p1', spec: 'p@1' })
    const agent = await createAgent(db, agentInput('a', [p1.id]))
    try {
      await updateAgent(db, agent.id, { plugins: ['nope'] })
      throw new Error('expected ValidationError')
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError)
      expect((err as ValidationError).code).toBe('plugin-not-found')
    }
  })

  test('update without `plugins` rejects a disabled final Agent closure', async () => {
    const p1 = await createPlugin(binding, { name: 'p1', spec: 'p@1' })
    const agent = await createAgent(db, agentInput('a', [p1.id]))
    // Disable the plugin from under the Agent, then patch an unrelated field.
    const { updatePlugin } = await import('./helpers/pluginServiceBinding')
    await updatePlugin(binding, p1.id, { enabled: false })
    await expect(updateAgent(db, agent.id, { description: 'unrelated' })).rejects.toMatchObject({
      code: 'plugin-disabled',
      details: { disabled: [p1.id] },
    })
  })
})
