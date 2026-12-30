// RFC-746 A — "Upgrade" publishes only when the source gives something else than what is installed, and then exactly the
// copy it compared; "Reinstall" installs the source again, always.
//
// Before, Upgrade installed and published every time: a plugin that was up to date still changed its revision, its
// directory and its "installed" time, and nothing told the user that there had been nothing to upgrade. Repairing a
// damaged installation worked only through that side effect, and only by deleting the plugin when it was hidden behind
// a check that said "up to date".
//
// The fake npm writes the same lock entry the real one does; the identity comes from there (npm: address and integrity,
// git: commit), never from the version text. `plugins-http.test.ts` has the same operations as HTTP answers, with "no
// npm on this machine"; `rfc370-m2-plugin-generations.test.ts` has them for the hosted installer.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { access, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Plugin } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { pluginOperationConfigHashOf } from '../src/modules/resource-catalog/domain/pluginOperationRevision'
import {
  PLUGIN_GENERATION_MANIFEST,
  resetNpmProbeCacheForTests,
} from '../src/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { describeEachProvider } from './helpers/eachProvider'
import {
  checkPluginUpdate,
  composePluginServiceBindingForTest,
  createPlugin,
  listPlugins,
  reinstallPlugin,
  upgradePlugin,
  type PluginServiceBinding,
  type PluginServiceTestCompositionOptions,
} from './helpers/pluginServiceBinding'
import { stillParkedAfterBarrier } from './helpers/stillParked'
import { useScopedEnv } from './helpers/scopedEnv'

const scopedEnv = useScopedEnv()
const FAKE_NPM = resolve(import.meta.dir, 'fixtures', 'fake-npm.ts')
const OPERATIONS = { check: checkPluginUpdate, upgrade: upgradePlugin, reinstall: reinstallPlugin }

let db: PersistenceDb
let pluginsDir = ''
let npmCalls = ''

function bind(options: Partial<PluginServiceTestCompositionOptions> = {}): PluginServiceBinding {
  return composePluginServiceBindingForTest(db, { pluginsDir, npmBin: FAKE_NPM, ...options })
}

const installsDone = () => readFileSync(npmCalls, 'utf8').split('\n').filter(Boolean).length

/** Every directory an installation could have left, for all plugins. */
const installationsOnDisk = () =>
  readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const generations = join(pluginsDir, entry.name, 'generations')
      return existsSync(generations)
        ? readdirSync(generations).map((name) => `${entry.name}/${name}`)
        : [entry.name]
    })
    .sort()

async function rowOf(id: string) {
  const { plugins } = tablesOf(db)
  return (await db.select().from(plugins).where(eq(plugins.id, id)))[0]!
}

const generationDirOf = (plugin: Pick<Plugin, 'cachedPath'>) => dirname(dirname(plugin.cachedPath))
const entryOf = (plugin: Pick<Plugin, 'cachedPath'>) => join(plugin.cachedPath, 'index.js')
const installedVersionOf = (plugin: Pick<Plugin, 'cachedPath'>): string =>
  (JSON.parse(readFileSync(join(plugin.cachedPath, 'package.json'), 'utf8')) as { version: string })
    .version

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      await access(path)
      return
    } catch {
      await new Promise((again) => setTimeout(again, 5))
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

describeEachProvider('RFC-746 A plugin upgrade and reinstallation', (harness) => {
  let binding: PluginServiceBinding

  beforeEach(async () => {
    db = harness.db
    pluginsDir = await mkdtemp(join(tmpdir(), 'rfc746-plugin-'))
    npmCalls = join(pluginsDir, 'npm-calls.log')
    await writeFile(npmCalls, '')
    scopedEnv.apply({
      FAKE_NPM_MODE: 'success',
      FAKE_NPM_VERSION: '1.0.0',
      FAKE_NPM_COUNTER_FILE: npmCalls,
      FAKE_NPM_VERSIONS: undefined,
      FAKE_NPM_INTEGRITY: undefined,
      FAKE_NPM_COMMIT: undefined,
    })
    resetNpmProbeCacheForTests()
    binding = bind()
  })

  afterEach(async () => {
    await rm(pluginsDir, { recursive: true, force: true })
  })

  test('an upgrade with nothing new says so and changes neither the row nor the installed files', async () => {
    const created = await createPlugin(binding, { name: 'current', spec: 'current@1' })
    const before = await rowOf(created.id)
    const onDisk = installationsOnDisk()

    const receipt = await upgradePlugin(binding, created.id)

    expect(receipt.outcome).toBe('already-current')
    expect(receipt.resource).toEqual(
      (await binding.catalog.queries.get(binding.authority, { id: created.id }))!,
    )
    expect(receipt.configHashUsed).toBe(receipt.resource.operationConfigHash)
    expect(await rowOf(created.id)).toEqual(before)
    expect(installationsOnDisk()).toEqual(onDisk)
    expect(installsDone()).toBe(2)
    expect(existsSync(entryOf(created))).toBe(true)
  })

  test('an upgrade publishes the very copy it compared, although the source changes again right after', async () => {
    scopedEnv.set('FAKE_NPM_VERSIONS', '1.0.0,2.0.0,3.0.0')
    const created = await createPlugin(binding, { name: 'moving', spec: 'moving@latest' })
    expect(created.resolvedVersion).toBe('1.0.0')

    const receipt = await upgradePlugin(binding, created.id)

    // A second installation for the publication would have brought 3.0.0.
    expect(installsDone()).toBe(2)
    expect(receipt.outcome).toBe('upgraded')
    expect(receipt.configHashUsed).not.toBe(receipt.resource.operationConfigHash)
    expect(receipt.resource.resolvedVersion).toBe('2.0.0')
    expect(installedVersionOf(receipt.resource)).toBe('2.0.0')
    expect((await rowOf(created.id)).cachedPath).toBe(receipt.resource.cachedPath)
    // Runs that started before still read the old files; the periodic collection takes them later.
    expect(installedVersionOf(created)).toBe('1.0.0')
    expect(installationsOnDisk()).toHaveLength(2)

    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      available: true,
      current: '2.0.0',
      latest: '3.0.0',
      identityStatus: 'known',
    })
    expect(installationsOnDisk()).toHaveLength(2)
  })

  test('the same version text of another commit or with other files is something new', async () => {
    scopedEnv.set('FAKE_NPM_COMMIT', '1'.repeat(40))
    const git = await createPlugin(binding, { name: 'git', spec: 'github:org/repo' })
    scopedEnv.set('FAKE_NPM_COMMIT', '2'.repeat(40))
    const upgradedGit = await upgradePlugin(binding, git.id)
    expect(upgradedGit.outcome).toBe('upgraded')
    expect(upgradedGit.resource.resolvedVersion).toBe('2'.repeat(12))
    expect((await upgradePlugin(binding, git.id)).outcome).toBe('already-current')

    scopedEnv.set('FAKE_NPM_INTEGRITY', 'sha512-first-files')
    const npm = await createPlugin(binding, { name: 'npm', spec: 'npm-source@1' })
    scopedEnv.set('FAKE_NPM_INTEGRITY', 'sha512-other-files')
    expect(await checkPluginUpdate(binding, npm.id)).toMatchObject({
      available: true,
      current: '1.0.0',
      latest: '1.0.0',
    })
    const upgradedNpm = await upgradePlugin(binding, npm.id)
    expect(upgradedNpm.outcome).toBe('upgraded')
    expect(upgradedNpm.resource.resolvedVersion).toBe('1.0.0')
    expect(upgradedNpm.resource.cachedPath).not.toBe(npm.cachedPath)
  })

  test('an installation whose identity is lost is upgraded by installing, and the next check knows it again', async () => {
    const created = await createPlugin(binding, { name: 'legacy', spec: 'legacy@1' })
    await unlink(join(generationDirOf(created), PLUGIN_GENERATION_MANIFEST))
    const onDisk = installationsOnDisk()

    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      available: false,
      identityStatus: 'unknown',
    })
    expect(installationsOnDisk()).toEqual(onDisk)

    const receipt = await upgradePlugin(binding, created.id)
    expect(receipt.outcome).toBe('upgraded')
    expect(receipt.resource.cachedPath).not.toBe(created.cachedPath)
    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      available: false,
      identityStatus: 'known',
    })
  })

  test('a manifest written for another source does not make this plugin count as up to date', async () => {
    const created = await createPlugin(binding, { name: 'respecified', spec: 'pkg@1' })
    const { plugins } = tablesOf(db)
    await db.update(plugins).set({ spec: 'pkg@2' }).where(eq(plugins.id, created.id))
    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      identityStatus: 'unknown',
    })
    expect((await upgradePlugin(binding, created.id)).outcome).toBe('upgraded')
  })

  test('a reinstallation brings a deleted file back where an upgrade finds nothing to do', async () => {
    const created = await createPlugin(binding, { name: 'damaged', spec: 'damaged@1' })
    await unlink(entryOf(created))

    // The record of what was installed is intact, so the source has nothing newer to offer.
    expect((await upgradePlugin(binding, created.id)).outcome).toBe('already-current')
    expect(existsSync(entryOf(created))).toBe(false)

    const reinstalled = await reinstallPlugin(binding, created.id)
    expect(reinstalled.resolvedVersion).toBe(created.resolvedVersion)
    expect(reinstalled.cachedPath).not.toBe(created.cachedPath)
    expect(reinstalled.installedAt).toBeGreaterThan(created.installedAt)
    expect(existsSync(entryOf(reinstalled))).toBe(true)
    expect((await rowOf(created.id)).cachedPath).toBe(reinstalled.cachedPath)
    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      available: false,
      identityStatus: 'known',
    })
  })

  test('a reinstallation takes what the source gives now, also when that is another version', async () => {
    const created = await createPlugin(binding, { name: 'moved-on', spec: 'moved-on@latest' })
    scopedEnv.set('FAKE_NPM_VERSION', '2.0.0')
    const reinstalled = await reinstallPlugin(binding, created.id)
    expect(reinstalled.resolvedVersion).toBe('2.0.0')
    expect(installedVersionOf(reinstalled)).toBe('2.0.0')
    expect(installsDone()).toBe(2)
  })

  for (const [name, operate] of Object.entries(OPERATIONS)) {
    test(`${name}: an unreachable source changes nothing and leaves no directory behind, however often it is tried`, async () => {
      const created = await createPlugin(binding, { name: 'offline', spec: 'offline@1' })
      const before = await rowOf(created.id)
      const onDisk = installationsOnDisk()
      scopedEnv.set('FAKE_NPM_MODE', 'fail')
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(operate(binding, created.id)).rejects.toMatchObject({
          code: 'plugin-install-failed',
        })
        expect(installationsOnDisk()).toEqual(onDisk)
      }
      expect(await rowOf(created.id)).toEqual(before)
      expect(installsDone()).toBe(4)

      scopedEnv.set('FAKE_NPM_MODE', 'success')
      await operate(binding, created.id)
    })

    test(`${name}: an installation that takes too long leaves nothing behind either`, async () => {
      const created = await createPlugin(binding, { name: 'slow', spec: 'slow@1' })
      const before = await rowOf(created.id)
      const onDisk = installationsOnDisk()
      scopedEnv.set('FAKE_NPM_MODE', 'timeout')
      await expect(operate(bind({ installTimeoutMs: 250 }), created.id)).rejects.toMatchObject({
        code: 'plugin-install-timeout',
      })
      expect(installationsOnDisk()).toEqual(onDisk)
      expect(await rowOf(created.id)).toEqual(before)
    })

    test(`${name}: a request made for an older revision is refused before anything is installed`, async () => {
      const created = await createPlugin(binding, { name: 'stale', spec: 'stale@1' })
      const { checkUpdate, upgrade, reinstall } = binding.catalog.operations
      const descriptor = { check: checkUpdate, upgrade, reinstall }[name as keyof typeof OPERATIONS]
      await expect(
        descriptor.invoke(binding.authority, {
          id: created.id,
          operation: { expectedConfigHash: '0'.repeat(64) },
        }),
      ).rejects.toMatchObject({ code: 'resource-operation-stale' })
      expect(installsDone()).toBe(1)
    })

    test(`${name}: a file source is managed outside and is refused before anything is installed`, async () => {
      const external = join(pluginsDir, 'external-source')
      await writeFile(external, 'export default {}\n')
      const plugin = await createPlugin(binding, { name: 'external', spec: external })
      await expect(operate(binding, plugin.id)).rejects.toMatchObject({
        code: 'plugin-operation-unsupported',
      })
      expect(installsDone()).toBe(0)
    })
  }

  for (const operation of ['upgrade', 'reinstall'] as const) {
    test(`${operation}: new files whose publication is refused are removed again`, async () => {
      const created = await createPlugin(binding, { name: 'raced', spec: 'raced@1' })
      const onDisk = installationsOnDisk()
      scopedEnv.set('FAKE_NPM_VERSION', '2.0.0')
      let prepared = ''
      const raced = bind({
        async beforePublish(_captured, next) {
          prepared = next.cachedPath
          expect(existsSync(prepared)).toBe(true)
          const { plugins } = tablesOf(db)
          await db
            .update(plugins)
            .set({ description: 'changed meanwhile' })
            .where(eq(plugins.id, created.id))
        },
      })
      await expect(OPERATIONS[operation](raced, created.id)).rejects.toMatchObject({
        code: 'resource-operation-stale',
      })
      expect(prepared).not.toBe('')
      expect(installationsOnDisk()).toEqual(onDisk)
      expect(await rowOf(created.id)).toMatchObject({
        cachedPath: created.cachedPath,
        description: 'changed meanwhile',
      })
    })
  }

  test('an upgrade that finds nothing new is refused when the plugin was changed meanwhile', async () => {
    const created = await createPlugin(binding, { name: 'imported', spec: 'imported@1' })
    const started = join(pluginsDir, 'started')
    const release = join(pluginsDir, 'release')
    scopedEnv.apply({
      FAKE_NPM_MODE: 'pause',
      FAKE_NPM_PAUSE_STARTED: started,
      FAKE_NPM_PAUSE_RELEASE: release,
    })
    const upgrading = upgradePlugin(binding, created.id).then(
      (receipt) => receipt.outcome,
      (error: { code?: string }) => error.code,
    )
    try {
      await waitForFile(started)
      // An imported package writes the row without waiting for the running operation.
      const { plugins } = tablesOf(db)
      await db.update(plugins).set({ enabled: false }).where(eq(plugins.id, created.id))
    } finally {
      await writeFile(release, '')
    }
    expect(await upgrading).toBe('resource-operation-stale')
  })

  test('an upgrade and a reinstallation at the same time: the second waits and is refused once the first has published', async () => {
    const created = await createPlugin(binding, { name: 'both', spec: 'both@latest' })
    const started = join(pluginsDir, 'started')
    const release = join(pluginsDir, 'release')
    scopedEnv.apply({
      FAKE_NPM_MODE: 'pause',
      FAKE_NPM_VERSION: '2.0.0',
      FAKE_NPM_PAUSE_STARTED: started,
      FAKE_NPM_PAUSE_RELEASE: release,
    })
    // Both were started from the same page: they name the same revision.
    const request = {
      id: created.id,
      operation: { expectedConfigHash: pluginOperationConfigHashOf(created) },
    }
    const { upgrade, reinstall } = binding.catalog.operations
    const upgrading = upgrade.invoke(binding.authority, request)
    let settled = false
    let waited = false
    let reinstalling: Promise<unknown> | undefined
    try {
      await waitForFile(started)
      reinstalling = Promise.resolve(reinstall.invoke(binding.authority, request))
        .then(
          () => 'published',
          (error: { code?: string }) => error.code,
        )
        .finally(() => {
          settled = true
        })
      waited = await stillParkedAfterBarrier({
        settled: () => settled,
        drive: async () => {
          await listPlugins(binding)
          return { status: 200 }
        },
        what: 'reinstallation behind a running upgrade',
      })
    } finally {
      await writeFile(release, '')
    }
    expect((await upgrading).outcome).toBe('upgraded')
    expect(await reinstalling).toBe('resource-operation-stale')
    expect(waited).toBe(true)
    // The refused one never reached npm.
    expect(installsDone()).toBe(2)
  })
})
