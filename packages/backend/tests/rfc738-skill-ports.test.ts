// RFC-738 — the ports of the skill use cases over a real database and, for a standalone deployment, a real directory.
//
// `rfc738-skill-use-cases` runs the use cases over stand-ins; this file holds the stand-ins to what the implementations
// do: which rows each read answers and in which order, when a live tree has a path, when a path is SKILL.md under another
// name, and what the write store answers when a transaction runs twice or an agent has come to refer to the skill.
//
// Since RFC-746 a store has no rule of its own for a path, and no refusal either: names are settled before it is asked,
// and `has` answers whether there is something of exactly this name.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { eq } from 'drizzle-orm'

import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import { attachSkillBootAvailability } from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import { createDatabaseSkillContent } from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'
import {
  skillTreeColumns,
  versionTree,
} from '@/modules/resource-catalog/infrastructure/skills/databaseSkillTrees'
import { createSkillRowReads } from '@/modules/resource-catalog/infrastructure/skills/skillRowReads'
import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

import { describeEachProvider } from './helpers/eachProvider'
import { agentFixture } from './helpers/model'
import {
  createManagedSkillWithFiles,
  getSkillById,
  listSkillVersions,
  skillWriteStoreOf,
  type SkillTestContent,
} from './helpers/skillUseCases'

const bytes = (content: string) => new TextEncoder().encode(content)

describeEachProvider('RFC-738 the rows of the skill use cases', (harness) => {
  const reads = () => createSkillRowReads(harness.db)
  const row = (id: string, values: Record<string, unknown> = {}) =>
    insertOne(harness.db, tablesOf(harness.db).skills, {
      id,
      name: id,
      ownerUserId: 'u_owner',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 1,
      versionState: 'snapshot-authoritative',
      ...values,
    })
  const ids = (rows: readonly { readonly id: string }[]) => rows.map(({ id }) => id)

  let detach: () => void = () => undefined
  /** From now on this process may hand out only these. */
  function verifiedThisBoot(...skills: string[]) {
    const availability = createSkillBootAvailability()
    availability.activate()
    for (const id of skills) availability.markVerified(id)
    detach = attachSkillBootAvailability(harness.db, availability)
  }
  afterEach(() => {
    detach()
    detach = () => undefined
  })

  test('list: the published ones, oldest first, then by name and id', async () => {
    await row('sk_4', { name: 'b', createdAt: 5 })
    await row('sk_3', { name: 'a', createdAt: 5, ownerUserId: 'u_z' })
    await row('sk_2', { name: 'a', createdAt: 5, ownerUserId: null })
    await row('sk_9', { name: 'z', createdAt: 1 })
    await row('sk_1', { name: 'c', createdAt: 0, reservationState: 'reserving' })
    expect(ids(await reads().list())).toEqual(['sk_9', 'sk_2', 'sk_3', 'sk_4'])
  })

  test('list and get leave out what this start has not verified; a copy put aside stays out', async () => {
    await row('sk_seen')
    await row('sk_unseen')
    await row('sk_aside', { versionState: 'quarantined' })
    expect(ids(await reads().list())).toEqual(['sk_aside', 'sk_seen', 'sk_unseen'])
    verifiedThisBoot('sk_seen', 'sk_aside')
    expect(ids(await reads().list())).toEqual(['sk_seen'])
    expect(await reads().get('sk_seen')).toMatchObject({ id: 'sk_seen', name: 'sk_seen' })
    expect(await reads().get('sk_unseen')).toBeNull()
    expect(await reads().get('sk_aside')).toBeNull()
  })

  test('get: a published skill, or none', async () => {
    await row('sk_ready', { description: 'd', contentVersion: 4, metaRevision: 2, aclRevision: 3 })
    await row('sk_unfinished', { reservationState: 'reserving' })
    expect(await reads().get('sk_ready')).toMatchObject({
      id: 'sk_ready',
      name: 'sk_ready',
      description: 'd',
      ownerUserId: 'u_owner',
      visibility: 'private',
      sourceKind: 'managed',
      contentVersion: 4,
      metaRevision: 2,
      aclRevision: 3,
    })
    expect(await reads().get('sk_unfinished')).toBeNull()
    expect(await reads().get('nothing')).toBeNull()
  })

  test('snapshot: seven values, whatever state the row is in', async () => {
    await row('sk_1', {
      description: 'd',
      contentVersion: 4,
      metaRevision: 2,
      aclRevision: 3,
      ownerUserId: null,
      visibility: 'public',
      reservationState: 'reserving',
      versionState: 'quarantined',
    })
    verifiedThisBoot()
    expect(await reads().snapshot('sk_1')).toEqual({
      id: 'sk_1',
      contentVersion: 4,
      metaRevision: 2,
      ownerUserId: null,
      aclRevision: 3,
      visibility: 'public',
      description: 'd',
    })
    expect(await reads().snapshot('nothing')).toBeNull()
  })

  test('nameTaken: within one owner, published or not, usable or not; nobody is an owner too', async () => {
    await row('sk_1', { name: 'mine', reservationState: 'reserving' })
    await row('sk_2', { name: 'nobodys', ownerUserId: null })
    verifiedThisBoot()
    expect(await reads().nameTaken('u_owner', 'mine')).toBe(true)
    expect(await reads().nameTaken('u_other', 'mine')).toBe(false)
    expect(await reads().nameTaken(null, 'mine')).toBe(false)
    expect(await reads().nameTaken(null, 'nobodys')).toBe(true)
    expect(await reads().nameTaken('u_owner', 'nobodys')).toBe(false)
    expect(await reads().nameTaken('u_owner', 'Mine')).toBe(false)
  })

  test('versions: all of this skill’s and none of another’s, under the name handed in', async () => {
    const { skillVersions } = tablesOf(harness.db)
    const version = (skillId: string, versionIndex: number, values: Record<string, unknown> = {}) =>
      insertOne(harness.db, skillVersions, {
        id: `${skillId}_v${versionIndex}`,
        skillId,
        versionIndex,
        source: 'editor',
        createdAt: versionIndex,
        ...skillTreeColumns(skillId, versionTree(versionIndex), 'database-bytes'),
        ...values,
      })
    await row('sk_1')
    await row('sk_2')
    await version('sk_1', 2, {
      source: 'restore',
      summary: 'back',
      restoredFromVersion: 1,
      authorUserId: 'u_1',
      contentHash: 'h',
    })
    await version('sk_1', 1, { source: 'fusion', fusionId: 'f' })
    await version('sk_2', 1)
    const versions = [...(await reads().versions({ id: 'sk_1', name: 'shown' }))]
    expect(versions.sort((a, b) => a.versionIndex - b.versionIndex)).toEqual([
      {
        id: 'sk_1_v1',
        skillName: 'shown',
        versionIndex: 1,
        source: 'fusion',
        summary: null,
        fusionId: 'f',
        restoredFromVersion: null,
        authorUserId: null,
        contentHash: null,
        createdAt: 1,
      },
      {
        id: 'sk_1_v2',
        skillName: 'shown',
        versionIndex: 2,
        source: 'restore',
        summary: 'back',
        fusionId: null,
        restoredFromVersion: 1,
        authorUserId: 'u_1',
        contentHash: 'h',
        createdAt: 2,
      },
    ])
    expect(await reads().versions({ id: 'nothing', name: 'x' })).toEqual([])
  })

  test('import targets: everybody’s of these names, and whether each can be used now', async () => {
    await row('sk_1', { name: 'a', aclRevision: 1, contentVersion: 2, metaRevision: 3 })
    await row('sk_2', { name: 'a', ownerUserId: null, visibility: 'public' })
    await row('sk_3', { name: 'b', reservationState: 'reserving' })
    await row('sk_4', { name: 'b', ownerUserId: 'u_other', versionState: 'quarantined' })
    await row('sk_5', { name: 'c' })
    verifiedThisBoot('sk_1', 'sk_3', 'sk_4', 'sk_5')

    const targets = [...(await reads().importTargets(['a', 'b', 'a', 'nobody']))].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    )
    expect(targets.map(({ id, available }) => [id, available])).toEqual([
      ['sk_1', true],
      ['sk_2', false],
      ['sk_3', false],
      ['sk_4', false],
    ])
    expect(targets[0]).toEqual({
      id: 'sk_1',
      name: 'a',
      ownerUserId: 'u_owner',
      visibility: 'private',
      aclRevision: 1,
      contentVersion: 2,
      metaRevision: 3,
      available: true,
    })
    for (const target of targets) expect(await reads().importTarget(target.id)).toEqual(target)
    expect(await reads().importTarget('nothing')).toBeNull()
  })

  test('every read is one statement; no names, no statement', async () => {
    await row('sk_1')
    const asked: [string, () => Promise<unknown>][] = [
      ['list', () => reads().list()],
      ['get', () => reads().get('sk_1')],
      ['snapshot', () => reads().snapshot('sk_1')],
      ['nameTaken', () => reads().nameTaken('u_owner', 'x')],
      ['versions', () => reads().versions({ id: 'sk_1', name: 'x' })],
      ['importTargets', () => reads().importTargets(['x', 'y'])],
      ['importTarget', () => reads().importTarget('sk_1')],
      ['importTargets of nothing', () => reads().importTargets([])],
    ]
    const counted: [string, number][] = []
    for (const [name, ask] of asked) {
      const recording = harness.recordStatements()
      try {
        await ask()
        counted.push([name, recording.statements.length])
      } finally {
        recording.stop()
      }
    }
    expect(counted).toEqual(
      asked.map(([name]) => [name, name === 'importTargets of nothing' ? 0 : 1]),
    )
  })
})

describeEachProvider('RFC-738 the live files of the skill use cases', (harness) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-skill-live-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const FILES = { 'SKILL.md': '---\nname: a\n---\nbody', 'docs/a.md': 'a', 'notes.md': 'n' }
  const local = () => createFileSkillContentBinding(harness.db, home)
  const hosted = () => createDatabaseSkillContent({ db: harness.db })
  const seed = async (content: SkillTestContent) =>
    (
      await createManagedSkillWithFiles(
        harness.db,
        content,
        { name: 'a', description: '', ownerUserId: 'u_owner' },
        {
          kind: 'files',
          files: Object.entries(FILES).map(([path, text]) => ({ path, content: bytes(text) })),
          mainContent: bytes(FILES['SKILL.md']),
        },
      )
    ).id
  const root = (id: string) => join(home, 'skills', id, 'files')
  const put = (id: string, path: string, text = 'x') => {
    mkdirSync(dirname(join(root(id), path)), { recursive: true })
    writeFileSync(join(root(id), path), text)
  }

  // Where a deployment's content lies, and the binding that reads it there.
  const worlds = {
    'on the disk of a standalone deployment': { written: local, read: local },
    'in the rows a converted standalone database keeps': { written: hosted, read: local },
    'in the rows of a hosted deployment': { written: hosted, read: hosted },
  }
  for (const [where, { written, read }] of Object.entries(worlds)) {
    test(`has: files and directories, ${where}`, async () => {
      const id = await seed(written())
      const { liveFiles } = read()
      const found: Record<string, boolean> = {}
      for (const path of ['SKILL.md', 'notes.md', 'docs', 'docs/a.md', 'docs/b.md', 'doc', 'none'])
        found[path] = await liveFiles.has(id, path)
      // Another spelling is another name, on a disk that ignores case too.
      for (const path of ['Notes.md', 'DOCS', 'docs/A.md', 'Docs/a.md', './notes.md', 'docs/'])
        expect([path, await liveFiles.has(id, path)]).toEqual([path, false])
      expect(found).toEqual({
        'SKILL.md': true,
        'notes.md': true,
        docs: true,
        'docs/a.md': true,
        'docs/b.md': false,
        doc: false,
        none: false,
      })
      expect(await liveFiles.has('nothing', 'SKILL.md')).toBe(false)
    })

    test(`a path out of the tree is no file of it, and is not SKILL.md, ${where}`, async () => {
      const id = await seed(written())
      const { liveFiles } = read()
      for (const path of ['../SKILL.md', '/SKILL.md', '../../another/files/SKILL.md']) {
        expect(await liveFiles.has(id, path)).toBe(false)
        expect(await liveFiles.isMain(id, path)).toBe(false)
      }
    })

    test(`other files are not SKILL.md, ${where}`, async () => {
      const id = await seed(written())
      const { liveFiles } = read()
      for (const path of ['notes.md', 'docs', 'docs/a.md', 'docs/SKILL.md', 'none'])
        expect(await liveFiles.isMain(id, path)).toBe(false)
    })
  }

  test('has: looks where the skill’s row says its files lie', async () => {
    const id = await seed(local())
    const elsewhere = skillTreeColumns(id, 'live', 'local-file', 'skills/elsewhere/files')
    const { skills } = tablesOf(harness.db)
    await harness.db.update(skills).set(elsewhere).where(eq(skills.id, id))
    expect(await local().liveFiles.has(id, 'notes.md')).toBe(false)
    renameSync(join(home, 'skills', id), join(home, 'skills', 'elsewhere'))
    expect(await local().liveFiles.has(id, 'notes.md')).toBe(true)
  })

  test('on the disk SKILL.md is found behind every name the file system leads to it', async () => {
    const id = await seed(local())
    const { liveFiles } = local()
    symlinkSync('SKILL.md', join(root(id), 'link.md'))
    symlinkSync('../SKILL.md', join(root(id), 'docs', 'up.md'))
    linkSync(join(root(id), 'SKILL.md'), join(root(id), 'same-file.md'))
    symlinkSync('notes.md', join(root(id), 'other.md'))
    symlinkSync('gone.md', join(root(id), 'dangling.md'))
    const met: Record<string, boolean> = {}
    for (const path of ['link.md', 'docs/up.md', 'same-file.md', 'other.md', 'dangling.md'])
      met[path] = await liveFiles.isMain(id, path)
    expect(met).toEqual({
      'link.md': true,
      'docs/up.md': true,
      'same-file.md': true,
      'other.md': false,
      'dangling.md': false,
    })
    // Out of the tree and back into it.
    expect(await liveFiles.isMain(id, `../../${id}/files/SKILL.md`)).toBe(true)
    // A name that differs only in case, or by U+017F, is SKILL.md exactly where the file system folds it.
    for (const path of ['skill.md', 'ſKILL.md'])
      expect(await liveFiles.isMain(id, path)).toBe(existsSync(join(root(id), path)))
  })

  test('without a SKILL.md on the disk nothing is another name of it', async () => {
    const id = await seed(local())
    rmSync(join(root(id), 'SKILL.md'))
    put(id, 'other.md')
    const { liveFiles } = local()
    for (const path of ['SKILL.md', 'other.md', 'none'])
      expect(await liveFiles.isMain(id, path)).toBe(false)
    expect(await liveFiles.has(id, 'other.md')).toBe(true)
  })
})

describeEachProvider('RFC-738 the writes of the skill use cases', (harness) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-skill-writes-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const main = (text: string) => ({ kind: 'main' as const, content: bytes(text) })
  const create = async () =>
    (
      await createManagedSkillWithFiles(
        harness.db,
        { appHome: home },
        { name: 'a', description: 'first', ownerUserId: 'u_owner' },
        main('one'),
      )
    ).id
  const current = async (id: string) => (await getSkillById(harness.db, id))!
  const advance = (
    id: string,
    text: string,
    given: { readonly description?: string; readonly expectedVersion?: number } = {},
  ) => {
    const { expectedVersion, ...description } = given
    return skillWriteStoreOf(harness.db, { appHome: home }).advance({
      skillId: id,
      change: { kind: 'write-main', content: bytes(text) },
      authorUserId: 'u_editor',
      fence: { expectedSkillId: id, ...(expectedVersion === undefined ? {} : { expectedVersion }) },
      ...description,
    })
  }

  test('a restore whose transaction runs twice names each memory once', async () => {
    const id = await create()
    await advance(id, 'two')
    let asked = 0
    const store = skillWriteStoreOf(
      harness.db,
      { appHome: home },
      {
        async unfuseForRestore(tx, request) {
          asked += 1
          expect(request).toEqual({ skillId: id, targetVersion: 1 })
          if (asked === 2) return ['m1', 'm2']
          // What a competing writer does to a transaction on SQLite: a later statement of it finds the database locked,
          // and the whole of it runs again. What was answered here the first time counts for nothing.
          const update = Object.getOwnPropertyDescriptor(tx, 'update')
          Object.defineProperty(tx, 'update', {
            configurable: true,
            value: () => {
              if (update === undefined) Reflect.deleteProperty(tx, 'update')
              else Object.defineProperty(tx, 'update', update)
              throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
            },
          })
          return ['m1', 'taken back']
        },
      },
    )
    const restore = () =>
      store.restore({
        skillId: id,
        version: 1,
        summary: 'Restored from v1',
        description: '',
        authorUserId: 'u_editor',
        fence: { expectedSkillId: id },
      })
    if (harness.capabilities.isolation !== 'exclusive') {
      // Here the session runs a transaction once; the caller asks again.
      await expect(restore()).rejects.toThrow('database is locked')
      expect((await current(id)).contentVersion).toBe(2)
    }
    expect(await restore()).toEqual({ versionIndex: 3, unfusedMemoryIds: ['m1', 'm2'] })
    expect(asked).toBe(2)
    const versions = await listSkillVersions(harness.db, { appHome: home }, id)
    expect(versions.map(({ versionIndex, source }) => [versionIndex, source])).toEqual([
      [3, 'restore'],
      [2, 'editor'],
      [1, 'initial'],
    ])
  })

  test('advance writes nothing for the content the live tree already holds, but still compares the fence', async () => {
    const id = await create()
    await advance(id, 'one', { description: 'second' })
    expect(await current(id)).toMatchObject({
      contentVersion: 1,
      metaRevision: 0,
      description: 'first',
    })
    await expect(advance(id, 'one', { expectedVersion: 2 })).rejects.toMatchObject({
      code: 'resource-operation-stale',
    })
    await advance(id, 'two', { description: 'second', expectedVersion: 1 })
    expect(await current(id)).toMatchObject({
      contentVersion: 2,
      metaRevision: 1,
      description: 'second',
    })
    // Without a description the skill keeps the one it has.
    await advance(id, 'three')
    expect(await current(id)).toMatchObject({
      contentVersion: 3,
      metaRevision: 1,
      description: 'second',
    })
  })

  test('delete answers the agents that refer to the skill, and leaves everything as it was', async () => {
    const id = await create()
    await agentFixture(harness.db, {
      id: 'agent_1',
      name: 'reviewer',
      ownerUserId: 'u_owner',
      visibility: 'private',
      skills: JSON.stringify([{ kind: 'managed', skillId: id }]),
    })
    const store = skillWriteStoreOf(harness.db, { appHome: home })
    const request = { skillId: id, fence: { expectedSkillId: id } }
    // Twice: the refused one has put the content back and let the lock go.
    for (let time = 0; time < 2; time += 1)
      expect(await store.delete(request)).toEqual([
        expect.objectContaining({ id: 'agent_1', name: 'reviewer', ownerUserId: 'u_owner' }),
      ])
    expect(await current(id)).toMatchObject({ contentVersion: 1 })
    expect(existsSync(join(home, 'skills', id, 'files', 'SKILL.md'))).toBe(true)

    await databaseSessionFor(harness.db).transaction(async (tx) => {
      await tx.delete(tablesOf(tx).agentSkillRefs)
    })
    expect(await store.delete(request)).toEqual([])
    expect(await getSkillById(harness.db, id)).toBeNull()
    expect(existsSync(join(home, 'skills', id))).toBe(false)
  })
})
