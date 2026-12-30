// RFC-201 T10.2 — immutable Plugin generations and full-row publication CAS.
//
// RFC-746: a check is a trial installation compared with the installed identity, so the check cases go through the
// check operation (the installer no longer has a check of its own). "Upgrade" publishes only something new; installing
// the same version again is "Reinstall".
//
// RFC-747: the collector hands back a receipt, so that a generation it could not remove can be named.

import { nodeRunFixture, patchNodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { composePluginGenerationGcCommand } from '../src/modules/resource-catalog/composition/pluginGenerationGc'
import {
  checkPluginUpdate,
  composePluginServiceBindingForTest,
  createPlugin,
  getPlugin,
  reinstallPlugin,
  type PluginServiceBinding,
  updatePlugin,
  upgradePlugin,
} from './helpers/pluginServiceBinding'
import {
  createPluginGenerationFilesystemGcPort,
  runPluginGenerationGc,
} from '../src/modules/resource-catalog/composition/pluginGenerationGc'
import {
  garbageCollectPluginGenerations,
  PLUGIN_GENERATION_MANIFEST,
  readGenerationManifestForCachedPath,
  resetNpmProbeCacheForTests,
} from '../src/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { pluginOperationConfigHashOf } from '../src/modules/resource-catalog/domain/pluginOperationRevision'
import { ConflictError } from '../src/platform/errors/domainErrors'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const FAKE_NPM = resolve(import.meta.dir, 'fixtures', 'fake-npm.ts')

let db: PersistenceDb
let pluginsDir = ''
let binding: PluginServiceBinding

const deps = () => ({ pluginsDir, npmBin: FAKE_NPM })

/** 只要插件存储目录与 fake-npm 环境的那一档：整块不碰库的用例用它，别白建一个库。 */
async function setupPluginsDirFixture(): Promise<void> {
  pluginsDir = await mkdtemp(join(tmpdir(), 'rfc201-plugin-'))
  scopedEnv.set('FAKE_NPM_MODE', 'success')
  scopedEnv.set('FAKE_NPM_VERSION', '1.0.0')
  scopedEnv.unset('FAKE_NPM_COMMIT')
  scopedEnv.unset('FAKE_NPM_COUNTER_FILE')
  resetNpmProbeCacheForTests()
}

async function setupProviderFixture(database: PersistenceDb): Promise<void> {
  db = database
  await setupPluginsDirFixture()
  binding = composePluginServiceBindingForTest(db, deps())
}

afterEach(async () => {
  await rm(pluginsDir, { recursive: true, force: true })
  scopedEnv.unset('FAKE_NPM_MODE')
  scopedEnv.unset('FAKE_NPM_VERSION')
  scopedEnv.unset('FAKE_NPM_COMMIT')
  scopedEnv.unset('FAKE_NPM_COUNTER_FILE')
})

describeEachProvider('immutable generation publication', (harness) => {
  beforeEach(() => setupProviderFixture(harness.db))

  test('explicit same-version reinstall publishes a fresh immutable generation', async () => {
    const created = await createPlugin(binding, { name: 'same-version', spec: 'same-version@1' })
    resetNpmProbeCacheForTests()
    const reinstalled = await reinstallPlugin(binding, created.id)

    expect(reinstalled.resolvedVersion).toBe(created.resolvedVersion)
    expect(reinstalled.cachedPath).not.toBe(created.cachedPath)
    expect(pluginOperationConfigHashOf(reinstalled)).not.toBe(pluginOperationConfigHashOf(created))
    expect(existsSync(created.cachedPath)).toBe(true)
    expect(existsSync(reinstalled.cachedPath)).toBe(true)
  })

  test('successive available upgrades publish distinct cached paths and exact hashes', async () => {
    const created = await createPlugin(binding, { name: 'same', spec: 'same@1' })
    scopedEnv.set('FAKE_NPM_VERSION', '2.0.0')
    resetNpmProbeCacheForTests()
    const first = (await upgradePlugin(binding, created.id)).resource
    scopedEnv.set('FAKE_NPM_VERSION', '3.0.0')
    resetNpmProbeCacheForTests()
    const second = (await upgradePlugin(binding, created.id)).resource
    expect(first.resolvedVersion).toBe('2.0.0')
    expect(second.resolvedVersion).toBe('3.0.0')
    expect(first.cachedPath).not.toBe(second.cachedPath)
    expect(pluginOperationConfigHashOf(first)).not.toBe(pluginOperationConfigHashOf(second))
    expect(existsSync(first.cachedPath)).toBe(true)
    expect(existsSync(second.cachedPath)).toBe(true)
  })

  test('failed install never changes the current DB/cache generation', async () => {
    const created = await createPlugin(binding, { name: 'safe', spec: 'safe@1' })
    scopedEnv.set('FAKE_NPM_MODE', 'fail')
    await expect(updatePlugin(binding, created.id, { spec: 'safe@2' })).rejects.toThrow()
    const current = await getPlugin(binding, created.id)
    expect(current?.cachedPath).toBe(created.cachedPath)
    expect(current?.spec).toBe(created.spec)
    expect(existsSync(created.cachedPath)).toBe(true)
  })

  test('full-row null-safe CAS rejects a bypass writer before publication', async () => {
    const created = await createPlugin(binding, { name: 'cas', spec: 'cas@1' })
    let preparedPath = ''
    const staleBinding = composePluginServiceBindingForTest(db, {
      ...deps(),
      beforePublish: async (_captured, prepared) => {
        preparedPath = prepared.cachedPath
        const { plugins } = tablesOf(db)
        await db
          .update(plugins)
          .set({
            name: 'foreign-name',
            spec: 'foreign@9',
            description: 'foreign',
            cachedPath: '/foreign/current',
          })
          .where(eq(plugins.id, created.id))
      },
    })
    try {
      await updatePlugin(staleBinding, created.id, { spec: 'cas@2' })
      throw new Error('expected stale CAS')
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictError)
      expect((error as ConflictError).code).toBe('resource-operation-stale')
    }
    const current = await getPlugin(binding, created.id)
    expect(current?.name).toBe('foreign-name')
    expect(current?.spec).toBe('foreign@9')
    expect(current?.description).toBe('foreign')
    expect(current?.cachedPath).toBe('/foreign/current')
    expect(existsSync(preparedPath)).toBe(false)
    expect(existsSync(created.cachedPath)).toBe(true)
  })
})

describeEachProvider('source identity update checks', (harness) => {
  beforeEach(() => setupProviderFixture(harness.db))

  test('same package version at a new Git commit is update-ready', async () => {
    scopedEnv.set('FAKE_NPM_COMMIT', '1111111111111111111111111111111111111111')
    const created = await createPlugin(binding, { name: 'git-source', spec: 'github:org/repo' })
    scopedEnv.set('FAKE_NPM_COMMIT', '2222222222222222222222222222222222222222')
    const checked = await checkPluginUpdate(binding, created.id)
    expect(checked.identityStatus).toBe('known')
    expect(checked.available).toBe(true)
    expect(checked.latest).toBe('222222222222')
  })

  test('legacy cachedPath without manifest fails closed as identity unknown', async () => {
    const created = await createPlugin(binding, { name: 'legacy', spec: 'legacy@1' })
    const generationDir = dirname(dirname(created.cachedPath))
    await unlink(join(generationDir, PLUGIN_GENERATION_MANIFEST))
    expect(await readGenerationManifestForCachedPath(created.cachedPath)).toBeNull()
    const checked = await checkPluginUpdate(binding, created.id)
    expect(checked).toMatchObject({
      available: false,
      latest: '1.0.0',
      identityStatus: 'unknown',
    })
  })

  test('incomplete or mismatched generation manifest fails closed as identity unknown', async () => {
    const created = await createPlugin(binding, {
      name: 'corrupt-manifest',
      spec: 'manifest@1',
    })
    const generationDir = dirname(dirname(created.cachedPath))
    const manifestPath = join(generationDir, PLUGIN_GENERATION_MANIFEST)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    delete manifest.integrity
    await writeFile(manifestPath, JSON.stringify(manifest))
    expect(await readGenerationManifestForCachedPath(created.cachedPath)).toBeNull()
    expect(await checkPluginUpdate(binding, created.id)).toMatchObject({
      available: false,
      latest: '1.0.0',
      identityStatus: 'unknown',
    })
  })
})

// 整块的判据就是「**一次库读都不发生**」——它拿的是一个读到就抛的 Proxy，双引擎跑两遍
// 只会把同一条纯文件系统判据抄一份，所以这里只建插件目录、不建库（IDLE-FIXTURE）。
describe('generation GC safety', () => {
  beforeEach(setupPluginsDirFixture)

  test('empty plugin storage bypasses the active-run database scan', async () => {
    const dbThatMustNotBeRead = new Proxy({} as PersistenceDb, {
      get() {
        throw new Error('unexpected-database-read')
      },
    })
    expect(
      await runPluginGenerationGc({
        command: composePluginGenerationGcCommand(
          dbThatMustNotBeRead,
          createPluginGenerationFilesystemGcPort(pluginsDir),
        ),
        executionFence: 'clear',
        graceMs: 1,
        now: Date.now() + 60_000,
      }),
    ).toEqual({ removedGenerationPaths: [] })
  })

  test('fresh filesystem generations bypass the reference scan until grace expires', async () => {
    const fresh = join(pluginsDir, 'fresh-id', 'generations', 'fresh-op')
    await mkdir(fresh, { recursive: true })
    const dbThatMustNotBeRead = new Proxy({} as PersistenceDb, {
      get() {
        throw new Error('unexpected-database-read')
      },
    })
    expect(
      await runPluginGenerationGc({
        command: composePluginGenerationGcCommand(
          dbThatMustNotBeRead,
          createPluginGenerationFilesystemGcPort(pluginsDir),
        ),
        executionFence: 'clear',
        graceMs: 60_000,
        now: Date.now(),
      }),
    ).toEqual({ removedGenerationPaths: [] })
    expect(existsSync(fresh)).toBe(true)
  })
})

describeEachProvider('generation GC safety', (harness) => {
  beforeEach(() => setupProviderFixture(harness.db))

  test('keeps referenced generation, removes only aged orphan and crashed check dir', async () => {
    const created = await createPlugin(binding, { name: 'kept', spec: 'kept@1' })
    const orphan = join(pluginsDir, 'orphan-id', 'generations', 'orphan-op')
    const crashedCheck = join(pluginsDir, '.check-crashed')
    await mkdir(orphan, { recursive: true })
    await mkdir(crashedCheck, { recursive: true })
    await writeFile(join(orphan, 'partial'), 'x')
    const now = Date.now() + 60_000
    const { removedGenerationPaths: removed, failure } = await garbageCollectPluginGenerations({
      pluginsDir,
      referencedCachedPaths: new Set([created.cachedPath]),
      graceMs: 1,
      now,
    })
    expect(removed).toContain(orphan)
    expect(removed).toContain(crashedCheck)
    expect(failure).toBeUndefined()
    expect(existsSync(created.cachedPath)).toBe(true)
  })

  test('periodic GC retains every aged orphan while any node run is non-terminal', async () => {
    const orphan = join(pluginsDir, 'orphan-id', 'generations', 'orphan-op')
    await mkdir(orphan, { recursive: true })
    const workflowId = ulid()
    const taskId = ulid()
    const nodeRunId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'gc-active-workflow',
      definition: '{}',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await taskFixture(db, {
      id: taskId,
      name: 'gc-active-task',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/repo',
      worktreePath: '/worktree',
      baseBranch: 'main',
      branch: 'task/gc-active',
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),

      executionLineageId: taskId,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
      ]),
    })
    await nodeRunFixture(db, { id: nodeRunId, taskId, nodeId: 'agent', status: 'running' })

    const now = Date.now() + 60_000
    const command = composePluginGenerationGcCommand(
      db,
      createPluginGenerationFilesystemGcPort(pluginsDir),
    )
    expect(
      await runPluginGenerationGc({ command, executionFence: 'busy', graceMs: 1, now }),
    ).toEqual({ removedGenerationPaths: [] })
    expect(existsSync(orphan)).toBe(true)

    await patchNodeRunFixture(db, { id: nodeRunId }, { status: 'done' })
    const collected = await runPluginGenerationGc({
      command,
      executionFence: 'clear',
      graceMs: 1,
      now,
    })
    expect(collected.removedGenerationPaths).toContain(orphan)
    expect(existsSync(orphan)).toBe(false)
  })

  test('generation manifest is complete and ties entry to source identity', async () => {
    const created = await createPlugin(binding, { name: 'manifest', spec: 'manifest@1' })
    const manifest = await readGenerationManifestForCachedPath(created.cachedPath)
    expect(manifest).toEqual(
      expect.objectContaining({
        pluginId: created.id,
        sourceKind: 'npm',
        requestedSpec: 'manifest@1',
        completed: true,
        sourceIdentity: expect.stringContaining('npm:https://registry.example.test/'),
      }),
    )
    const generationDir = dirname(dirname(created.cachedPath))
    expect(
      JSON.parse(await readFile(join(generationDir, PLUGIN_GENERATION_MANIFEST), 'utf-8')),
    ).toEqual(manifest)
  })
})

// 纯源码 ratchet：整块不碰任何夹具产物（db / binding / pluginsDir 都不用），所以一行
// beforeEach 都不挂——挂了就是白建一个库 + 一个临时目录。判据见 pre-flight 的 IDLE-FIXTURE。
describe('production coordinator callsite ratchet', () => {
  test('Plugin mutations, Check/Upgrade/Reinstall, create, and generic ACL use the stable id fence', async () => {
    const route = await readFile(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'resource-catalog',
        'inbound',
        'http',
        'pluginRoutes.ts',
      ),
      'utf8',
    )
    const retiredFacade = resolve(import.meta.dir, '..', 'src', 'services', 'plugin.ts')
    const application = await readFile(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'resource-catalog',
        'application',
        'plugins',
        'pluginApplication.ts',
      ),
      'utf8',
    )
    expect(application.match(/coordinator\.runExclusive/g)?.length).toBeGreaterThanOrEqual(6)
    expect(application).toContain('coordinator.runDeduplicatedOperation(')
    expect(application).toContain('requireResourceEdit(')
    expect(application).toContain('requireResourceGovern(')
    expect(application).toContain('staleConflictError(')
    expect(route).toContain('descriptor: operations.checkUpdate')
    expect(route).toContain('descriptor: operations.upgrade')
    expect(route).toContain('descriptor: operations.reinstall')
    expect(route).toContain('queries.get(module.authorityFor(actor), { id })')
    expect(route).toContain('context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c))')
    expect(route).not.toContain('DbClient')
    expect(existsSync(retiredFacade)).toBe(false)
  })
})
