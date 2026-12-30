// Immutable material survives restarts and lost CS replies. RFC-370 v3 V6:
// generation files and manifests are `plugin-generation` publications scoped
// to the generation (registered in one journal transaction, no per-file JSON
// rewrite); retirement releases the scope with the generation row and the
// hosted object maintenance job unpins them.
//
// RFC-746: an update check and an upgrade compare the identity before anything is uploaded; the installer has no check
// of its own any more, so "a file source is never installed by a check" is asked of the plugin application, with this
// installer behind it.
//
// RFC-747: the collector hands back a receipt, so that a generation it could not remove can be named.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createHostedBackupReleaseHorizon } from '@/modules/system-operations/infrastructure/crewstation/backupReleaseHorizon'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import { createHostedPluginGenerations } from '@/modules/resource-catalog/infrastructure/crewstation/pluginGenerations'
import { assertHostedPluginPublicationInTx } from '@/modules/resource-catalog/infrastructure/crewstation/pluginPublication'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { validatePluginMaterialTree } from '@/modules/resource-catalog/infrastructure/crewstation/pluginMaterialTree'
import {
  WorkspaceCommandStoppedError,
  type WorkspaceHelper,
} from '@/platform/crewstation/workspaceProtocol'
import { sha256Hex } from '@/platform/contracts/hash'
import { describeEachProvider } from './helpers/eachProvider'
import {
  checkPluginUpdate,
  composePluginServiceBindingForTest,
  createPlugin,
  reinstallPlugin,
  upgradePlugin,
} from './helpers/pluginServiceBinding'
import { objectFixture } from './helpers/rfc370Objects'

// Wall-clock allowance, not tolerance for a slower implementation: these
// cases take 14–28 ms on SQLite and ~350 ms on PostgreSQL, but CI run
// 39000900443 (shard 6/24) hit a ~15 s runner stall in which the same SQLite
// cases took 1–5.7 s and two crossed bun's default 5000 ms (the PostgreSQL
// variants right after ran at normal speed). See docs/dev-gotchas.md on tests
// that need an explicit budget under shared-runner load.

describeEachProvider('RFC-370 durable hosted plugin generations', (harness) => {
  const fixture = () => {
    const f = objectFixture()
    const bytes = Buffer.from('export default 37')
    const calls: string[] = []
    let held = true,
      failRelease = false,
      writer: boolean | string = false
    let retained: readonly string[] = []
    let epoch = 1
    let retentionReads = 0
    let retainAfterScan: string | null = null
    let source = { sourceIdentity: 'npm:immutable-1', resolvedVersion: '1.0.0' }
    let installFailure: Error | null = null
    const helper: WorkspaceHelper = {
      async call<T>(_task: string, operation: string, input: unknown) {
        expect(operation).toBe('plugin-installation')
        const request = input as { method: string; generationId: string }
        calls.push(request.method)
        if (request.method === 'discard') {
          if (writer === true || writer === request.generationId)
            throw new Error('writer-not-settled')
          return null as T
        }
        if (installFailure !== null) throw installFailure
        return {
          sourceKind: 'npm',
          ...source,
          root: '/work/plugins/plugin/generations/' + request.generationId,
          entry: 'node_modules/fixture',
          files: [
            {
              kind: 'file',
              path: 'node_modules/fixture/index.js',
              sha256: sha256Hex(bytes),
              size: bytes.length,
              mode: 0o755,
            },
            { kind: 'symlink', path: 'node_modules/.bin/fixture', target: '../fixture/index.js' },
          ],
        } as T
      },
    }
    const fence = {
      current: () => ({ epoch, leaseId: `lease-${epoch}`, instanceId: 'instance' }),
      assertHeld: async () => {
        if (!held) throw new Error('fence lost')
      },
    }
    const journal = createHostedObjectPublications({
      db: harness.db,
      fence,
      objects: {
        ...f.objects,
        async release(reference, object) {
          await f.objects.release(reference, object)
          if (failRelease) {
            failRelease = false
            throw new Error('release reply lost')
          }
        },
      },
    })
    const create = () =>
      createHostedPluginGenerations({
        db: harness.db,
        fence,
        helper,
        objects: f.objects,
        publications: journal.publications,
        locations: { reference: (_owner, path) => path },
        openFile: async () => new Response(bytes).body!,
        retainedReferences: async () => {
          retentionReads++
          return retainAfterScan && retentionReads > 1 ? [retainAfterScan] : retained
        },
      })
    return {
      ...f,
      create,
      settle: () =>
        journal
          .maintenance({ horizon: createHostedBackupReleaseHorizon({ db: harness.db }) })
          .run(),
      calls,
      loseFence: () => {
        held = false
      },
      loseRelease: () => {
        failRelease = true
      },
      /** Something still writes: into every generation, or into the one named. */
      writer: (value: boolean | string) => {
        writer = value
      },
      retain: (value: readonly string[]) => {
        retained = value
      },
      advanceLease: () => {
        epoch++
      },
      retainAfterScan: (reference: string) => {
        retentionReads = 0
        retainAfterScan = reference
      },
      give: (sourceIdentity: string, resolvedVersion: string) => {
        source = { sourceIdentity, resolvedVersion }
      },
      failInstall: (error: Error | null) => {
        installFailure = error
      },
    }
  }

  /** The plugin application of this deployment: the hosted installer behind the ordinary operations. */
  const application = (f: ReturnType<typeof fixture>) =>
    composePluginServiceBindingForTest(harness.db, { installer: f.create().installer })
  const generationsOf = async () => {
    const { pluginArtifactGenerations } = tablesOf(harness.db)
    return harness.db.select().from(pluginArtifactGenerations)
  }
  const statesOf = async () => (await generationsOf()).map((row) => row.state).sort()
  const pluginRowsOf = () => harness.db.select().from(tablesOf(harness.db).plugins)

  test('lost pin reply retries the same objects and cold reads preserve dependency entry, modes and links', async () => {
    const f = fixture()
    f.losePinReply()
    await expect(f.create().installGeneration('plugin', 'fixture@1', 'gen')).rejects.toThrow(
      'pin reply lost',
    )
    const { pluginArtifactGenerations } = tablesOf(harness.db)
    const { contentPublications } = tablesOf(harness.db)
    const installing = (await harness.db.select().from(pluginArtifactGenerations))[0]!
    expect(installing).toMatchObject({ state: 'installing', objectId: null })
    expect(installing.installedJson).not.toBeNull()
    expect((await harness.db.select().from(contentPublications)).map((row) => row.state)).toEqual([
      'pending',
    ])
    const publication = await f.create().installGeneration('plugin', 'fixture@1', 'gen')
    const manifest = await f.create().read(publication.cachedPath)
    expect(manifest.entry).toBe('node_modules/fixture')
    expect(manifest.files[0]!.kind).toBe('file')
    if (manifest.files[0]!.kind === 'file') expect(manifest.files[0]!.mode).toBe(0o755)
    expect(manifest.files[1]).toEqual({
      kind: 'symlink',
      path: 'node_modules/.bin/fixture',
      target: '../fixture/index.js',
    })
    const installs = f.calls.length
    expect(await f.create().installGeneration('plugin', 'fixture@1', 'gen')).toEqual(publication)
    expect(f.calls.length).toBe(installs)
    expect(f.pins).toHaveLength(2)
    await expect(f.create().installGeneration('plugin', 'fixture@2', 'gen')).rejects.toThrow(
      'request-changed',
    )
    f.tamper('body')
    await expect(f.create().read(publication.cachedPath)).rejects.toThrow()
  }, 15_000)

  test('current and journal-referenced generations survive GC; lost release acknowledgement resumes from the database', async () => {
    const f = fixture()
    const publication = await f.create().installGeneration('plugin', 'fixture@1', 'gen')
    const reference = f.create().generationReference('plugin', 'gen')
    const { plugins, pluginArtifactGenerations } = tablesOf(harness.db)
    const { contentPublications } = tablesOf(harness.db)
    await insertOne(harness.db, plugins, {
      id: 'plugin',
      name: 'Plugin',
      spec: 'fixture@1',
      sourceKind: 'npm',
      cachedPath: publication.cachedPath,
      installedAt: 1,
    })
    await expect(f.create().discard(reference)).rejects.toThrow('in-use')
    expect(f.calls).toEqual(['install'])
    await harness.db.delete(plugins).where(eq(plugins.id, 'plugin'))
    f.retain([reference])
    expect(
      await f
        .create()
        .gc.collect({ referencedCachedPaths: new Set(), graceMs: 0, now: Date.now() + 1 }),
    ).toEqual({ removedGenerationPaths: [] })
    f.retain([])
    f.writer(true)
    await expect(f.create().discard(reference)).rejects.toThrow('writer-not-settled')
    expect(f.releases).toHaveLength(0)
    expect((await harness.db.select().from(pluginArtifactGenerations))[0]!.state).toBe('releasing')
    f.writer(false)
    await f.create().discard(reference)
    expect((await harness.db.select().from(pluginArtifactGenerations))[0]!.state).toBe('retired')
    // Retirement only released the scope; maintenance unpins and a lost reply
    // is retried on a later pass.
    expect(f.releases).toHaveLength(0)
    f.loseRelease()
    expect(await f.settle()).toMatchObject({ failures: 1 })
    await harness.db.update(contentPublications).set({ nextAttemptAt: 0 })
    await f.settle()
    expect(f.releases).toHaveLength(2)
    await expect(f.create().read(publication.cachedPath)).rejects.toThrow('not-ready')
    await expect(f.create().installGeneration('plugin', 'fixture@1', 'gen')).rejects.toThrow(
      'retired',
    )
  }, 15_000)

  test('lost authority prevents generation publication; externally managed plugins are never installed by update checks', async () => {
    const f = fixture()
    const { plugins } = tablesOf(harness.db)
    await insertOne(harness.db, plugins, {
      id: 'plugin',
      name: 'plugin',
      spec: 'file:/work/source',
      sourceKind: 'file',
      cachedPath: 'external',
      installedAt: 1,
    })
    for (const operate of [checkPluginUpdate, upgradePlugin, reinstallPlugin])
      await expect(operate(application(f), 'plugin')).rejects.toThrow('externally managed')
    expect(f.calls).toEqual([])
    f.loseFence()
    await expect(f.create().installGeneration('plugin', 'fixture@1', 'gen')).rejects.toThrow(
      'fence lost',
    )
    const { pluginArtifactGenerations } = tablesOf(harness.db)
    const { contentPublications } = tablesOf(harness.db)
    expect(await harness.db.select().from(pluginArtifactGenerations)).toHaveLength(0)
    expect(await harness.db.select().from(contentPublications)).toHaveLength(0)
    expect(f.pins).toHaveLength(0)
  }, 15_000)

  test('cold GC reconciles pre-index pins without rerunning installation and never reaps the active lease installer', async () => {
    const f = fixture()
    f.losePinReply()
    await expect(f.create().installGeneration('plugin', 'fixture@1', 'gen')).rejects.toThrow(
      'pin reply lost',
    )
    const request = { referencedCachedPaths: new Set<string>(), graceMs: 0, now: Date.now() + 1000 }
    // RFC-747: another daemon still owns the installation, so leaving it alone is no failure.
    expect(await f.create().gc.collect(request)).toEqual({ removedGenerationPaths: [] })
    f.advanceLease()
    expect(await f.create().gc.collect(request)).toEqual({
      removedGenerationPaths: ['cs-plugin:plugin/gen'],
    })
    expect(f.calls).toEqual(['install', 'discard'])
    const { pluginArtifactGenerations } = tablesOf(harness.db)
    expect((await harness.db.select().from(pluginArtifactGenerations))[0]!.state).toBe('retired')
    // The interrupted upload's pin is found by replaying its request without bytes.
    await f.settle()
    expect(f.pins).toHaveLength(1)
    expect(f.releases).toEqual(f.pins)
    await expect(f.create().installGeneration('plugin', 'fixture@1', 'gen')).rejects.toThrow(
      'retired',
    )
  }, 15_000)

  test('RFC-747: a generation that cannot be removed is named, and the others are removed', async () => {
    const f = fixture()
    for (const id of ['gen-a', 'gen-b', 'gen-c'])
      await f.create().installGeneration('plugin', 'fixture@1', id)
    const collect = async () =>
      await f
        .create()
        .gc.collect({ referencedCachedPaths: new Set(), graceMs: 0, now: Date.now() + 1000 })
    f.writer('gen-b')
    const { removedGenerationPaths, failure } = await collect()
    expect(new Set(removedGenerationPaths)).toEqual(
      new Set(['cs-plugin:plugin/gen-a', 'cs-plugin:plugin/gen-c']),
    )
    expect(failure).toMatchObject({
      piece: 'cs-plugin:plugin/gen-b',
      message: 'writer-not-settled',
    })
    f.writer(false)
    expect(await collect()).toEqual({ removedGenerationPaths: ['cs-plugin:plugin/gen-b'] })
  }, 15_000)

  test('GC rechecks journals in its claim transaction and publication rejects a generation after retirement begins', async () => {
    const f = fixture()
    const publication = await f.create().installGeneration('plugin', 'fixture@1', 'gen')
    f.retainAfterScan('cs-plugin:plugin/gen')
    expect(
      await f
        .create()
        .gc.collect({ referencedCachedPaths: new Set(), graceMs: 0, now: Date.now() + 1000 }),
    ).toEqual({ removedGenerationPaths: [] })
    const { pluginArtifactGenerations } = tablesOf(harness.db)
    expect((await harness.db.select().from(pluginArtifactGenerations))[0]!.state).toBe('ready')
    expect(f.releases).toHaveLength(0)
    await databaseSessionFor(harness.db).transaction((tx) =>
      assertHostedPluginPublicationInTx(tx, 'plugin', publication.cachedPath),
    )
    f.writer(true)
    await expect(f.create().discard('cs-plugin:plugin/gen')).rejects.toThrow('writer-not-settled')
    await expect(
      databaseSessionFor(harness.db).transaction((tx) =>
        assertHostedPluginPublicationInTx(tx, 'plugin', publication.cachedPath),
      ),
    ).rejects.toThrow('not-ready')
    await expect(
      databaseSessionFor(harness.db).transaction((tx) =>
        assertHostedPluginPublicationInTx(tx, 'different', publication.cachedPath),
      ),
    ).rejects.toThrow('owner-mismatch')
    expect(f.releases).toHaveLength(0)
  }, 15_000)

  test('a check and an upgrade that find the installed copy upload nothing and retire what they installed', async () => {
    const f = fixture()
    const plugins = application(f)
    const created = await createPlugin(plugins, { name: 'hosted', spec: 'fixture@1' })
    const rows = await pluginRowsOf()
    const pins = [...f.pins]

    expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({
      available: false,
      latest: '1.0.0',
      identityStatus: 'known',
    })
    expect((await upgradePlugin(plugins, created.id)).outcome).toBe('already-current')

    expect(f.pins).toEqual(pins)
    expect(f.calls).toEqual(['install', 'install', 'discard', 'install', 'discard'])
    expect(await statesOf()).toEqual(['ready', 'retired', 'retired'])
    expect(await pluginRowsOf()).toEqual(rows)
  }, 15_000)

  test('an upgrade publishes the generation it compared, and a reinstallation makes a new one of the same copy', async () => {
    const f = fixture()
    const plugins = application(f)
    const created = await createPlugin(plugins, { name: 'hosted', spec: 'fixture@1' })
    f.give('npm:immutable-2', '2.0.0')

    expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({
      available: true,
      current: '1.0.0',
      latest: '2.0.0',
    })
    f.calls.length = 0
    const upgraded = await upgradePlugin(plugins, created.id)
    expect(f.calls).toEqual(['install'])
    expect(upgraded).toMatchObject({ outcome: 'upgraded', resource: { resolvedVersion: '2.0.0' } })
    expect(await f.create().read(upgraded.resource.cachedPath)).toMatchObject({
      pluginId: created.id,
      sourceIdentity: 'npm:immutable-2',
    })

    const reinstalled = await reinstallPlugin(plugins, created.id)
    expect(reinstalled.resolvedVersion).toBe('2.0.0')
    expect(reinstalled.cachedPath).not.toBe(upgraded.resource.cachedPath)
    expect(await f.create().read(reinstalled.cachedPath)).toMatchObject({
      sourceIdentity: 'npm:immutable-2',
    })
  }, 15_000)

  for (const [damage, inflict] of [
    [
      'its manifest is gone from the object store',
      async (f: ReturnType<typeof fixture>, cachedPath: string) => {
        const row = (await generationsOf()).find((one) => cachedPath.startsWith(one.reference))!
        f.remove(row.objectId!)
      },
    ],
    [
      'it was retired',
      async (_f: ReturnType<typeof fixture>, cachedPath: string) => {
        const { pluginArtifactGenerations } = tablesOf(harness.db)
        const row = (await generationsOf()).find((one) => cachedPath.startsWith(one.reference))!
        await harness.db
          .update(pluginArtifactGenerations)
          .set({ state: 'retired' })
          .where(eq(pluginArtifactGenerations.reference, row.reference))
      },
    ],
  ] as const) {
    test(`an installed generation that cannot be read because ${damage} makes no operation fail`, async () => {
      const f = fixture()
      const plugins = application(f)
      const created = await createPlugin(plugins, { name: 'hosted', spec: 'fixture@1' })

      await inflict(f, created.cachedPath)
      expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({
        available: false,
        identityStatus: 'unknown',
      })
      const upgraded = await upgradePlugin(plugins, created.id)
      expect(upgraded.outcome).toBe('upgraded')
      expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({
        available: false,
        identityStatus: 'known',
      })

      await inflict(f, upgraded.resource.cachedPath)
      const reinstalled = await reinstallPlugin(plugins, created.id)
      expect((await f.create().read(reinstalled.cachedPath)).pluginId).toBe(created.id)
    }, 15_000)
  }

  test('a generation installed from another source does not make this plugin count as up to date', async () => {
    const f = fixture()
    const bound = application(f)
    const created = await createPlugin(bound, { name: 'respecified', spec: 'fixture@1' })
    const { plugins } = tablesOf(harness.db)
    await harness.db.update(plugins).set({ spec: 'fixture@2' }).where(eq(plugins.id, created.id))

    expect(await checkPluginUpdate(bound, created.id)).toMatchObject({
      available: false,
      identityStatus: 'unknown',
    })
    expect((await upgradePlugin(bound, created.id)).outcome).toBe('upgraded')
  }, 15_000)

  test('an installation that fails or runs out of time says so and leaves no generation in use, however often it is tried', async () => {
    const f = fixture()
    const plugins = application(f)
    const created = await createPlugin(plugins, { name: 'hosted', spec: 'fixture@1' })
    const rows = await pluginRowsOf()
    for (const [error, expected] of [
      [
        new WorkspaceCommandStoppedError('timeout', null, '', '', false),
        { code: 'plugin-install-timeout' },
      ],
      [new Error('workspace unavailable'), { message: 'workspace unavailable' }],
    ] as const) {
      f.failInstall(error)
      for (const operate of [checkPluginUpdate, upgradePlugin, reinstallPlugin])
        await expect(operate(plugins, created.id)).rejects.toMatchObject(expected)
    }
    expect(await statesOf()).toEqual(['ready', ...Array<'retired'>(6).fill('retired')])
    expect(await pluginRowsOf()).toEqual(rows)
    f.failInstall(null)
    expect((await upgradePlugin(plugins, created.id)).outcome).toBe('already-current')
  }, 15_000)

  test('a trial installation that cannot be removed yet does not spoil the answer; the collection removes it later', async () => {
    const f = fixture()
    const plugins = application(f)
    const created = await createPlugin(plugins, { name: 'hosted', spec: 'fixture@1' })
    f.writer(true)
    expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({ available: false })
    f.give('npm:immutable-2', '2.0.0')
    expect(await checkPluginUpdate(plugins, created.id)).toMatchObject({ available: true })
    expect(await statesOf()).toEqual(['ready', 'releasing', 'releasing'])

    f.writer(false)
    f.retain([created.cachedPath])
    const { removedGenerationPaths, failure } = await f.create().gc.collect({
      referencedCachedPaths: new Set([created.cachedPath]),
      graceMs: 0,
      now: Date.now() + 1000,
    })
    expect(removedGenerationPaths).toHaveLength(2)
    expect(failure).toBeUndefined()
    expect(await statesOf()).toEqual(['ready', 'retired', 'retired'])
  }, 15_000)
})

test('plugin tree rejects link cycles, missing targets, path aliasing and writes through symlink ancestors', () => {
  for (const files of [
    [
      { kind: 'symlink' as const, path: 'a', target: 'b' },
      { kind: 'symlink' as const, path: 'b', target: 'a' },
    ],
    [{ kind: 'symlink' as const, path: 'a', target: '../../outside' }],
    [{ kind: 'symlink' as const, path: 'a', target: 'missing' }],
    [
      { kind: 'symlink' as const, path: 'a', target: 'b' },
      { kind: 'file' as const, path: 'a/child' },
      { kind: 'file' as const, path: 'b' },
    ],
    [{ kind: 'file' as const, path: 'a/../b' }],
  ])
    expect(() => validatePluginMaterialTree(files, '.')).toThrow()
}, 15_000)
