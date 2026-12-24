import { createSkillCatalogBootAdapter } from '@/modules/resource-catalog/infrastructure/skillCatalogBootAdapter'
// RFC-370 M0 — skill trees kept in the database for deployments without a
// persistent disk (design/RFC-370-crewstation-hosted-deployment/redesign-v2-20261014.md §5.1).
// Locks: the database tree hash is byte-for-byte the canonical file-tree hash
// recorded in version metadata; every content port keeps its file-store
// semantics; and real HTTP editing plus boot verification work end to end with
// no skill file written to the local disk.
import { skillTextView } from '@/modules/resource-catalog/application/skills/textView'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { eq } from 'drizzle-orm'
import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { selectSkillContentDependencies } from '@/modules/resource-catalog/composition/skillContentBinding'
import type { SkillTreeFiles } from '@/modules/resource-catalog/application/skills/creationContentStore'
import {
  createDatabaseSkillContent,
  type DatabaseSkillContent,
} from '@/modules/resource-catalog/infrastructure/databaseSkillContent'
import {
  hashSkillTree,
  isInsideSkillDirectory,
  liveTreeNames,
  normalizeSkillPath,
} from '@/modules/resource-catalog/infrastructure/databaseSkillTrees'
import {
  hashDir,
  hashRegularFileTree,
} from '@/modules/resource-catalog/infrastructure/legacy/skillHash'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'

const enc = (text: string) => new TextEncoder().encode(text)
const SKILL = '01J0SKDB000000000000000000'
const CREATION = '01J0PB00000000000000000000'
const PUBLICATION = '01J0PB00000000000000000001'
const OPERATION = '01J0QP00000000000000000001'

test('the database tree hash equals the canonical file-tree hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc370-m0-hash-'))
  try {
    const files = [
      { path: 'SKILL.md', bytes: enc('# main\n') },
      { path: 'scripts/run.sh', bytes: enc('echo 中文\n') },
      { path: 'a/b/c.bin', bytes: new Uint8Array([0, 1, 2, 255]) },
      { path: 'Z.txt', bytes: enc('upper sorts before lower') },
    ]
    for (const file of files) {
      mkdirSync(dirname(join(dir, file.path)), { recursive: true })
      writeFileSync(join(dir, file.path), file.bytes)
    }
    expect(hashSkillTree(files)).toBe(hashRegularFileTree(dir))
    // An absent tree hashes to the empty digest, exactly like the file store's hashDir.
    expect(hashSkillTree([])).toBe(hashDir(join(dir, 'missing')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('skill paths stay relative and inside the tree', () => {
  expect(normalizeSkillPath('scripts/run.sh')).toBe('scripts/run.sh')
  expect(normalizeSkillPath('scripts\\win.ps1')).toBe('scripts/win.ps1')
  for (const bad of ['', '/abs', '../up', 'a/../b', 'a//b', './x', 'C:/x']) {
    expect(() => normalizeSkillPath(bad)).toThrow('invalid skill file path')
  }
  expect(isInsideSkillDirectory('docs/guide.md', 'docs')).toBe(true)
  expect(isInsideSkillDirectory('docs/a/b.md', 'docs/a')).toBe(true)
  for (const [path, directory] of [
    ['docs', 'docs'],
    ['docsx/a.md', 'docs'],
    ['doc', 'docs'],
  ] as const) {
    expect(isInsideSkillDirectory(path, directory)).toBe(false)
  }
})

describeEachProvider('RFC-370 M0 database skill content ports', (harness) => {
  const store = () => createDatabaseSkillContent({ db: harness.db, now: () => 1_000 })
  const reference = (contentVersion: number) => ({ id: SKILL, name: 'db-skill', contentVersion })
  /** A new skill's content arrives as version 1 of the version store, the way skill creation writes it. */
  async function createSkill(content: DatabaseSkillContent, files: SkillTreeFiles) {
    const plan = content.versionContent.plan({
      skillId: SKILL,
      version: 1,
      publicationId: CREATION,
    })
    const staged = await content.versionContent.stage(
      plan,
      { kind: 'replace-files', ...files },
      false,
    )
    await content.versionContent.captureVersion(plan)
    await content.versionContent.publish(plan, staged.contentHash)
    return staged.contentHash
  }

  test('creation, snapshot-preferring reads, file errors and discard', async () => {
    const content = store()
    const plan = content.creationContent.plan(SKILL)
    expect(plan).toEqual({ skillId: SKILL, rootRef: `skills/${SKILL}` })
    await createSkill(content, {
      mainContent: Buffer.from('# hello'),
      files: [
        { path: 'SKILL.md', content: enc('ignored: main content wins') },
        { path: 'docs/guide.md', content: enc('guide') },
        { path: 'bin/data', content: new Uint8Array([0, 9]) },
      ],
    })
    expect(skillTextView(await content.content.readMain(reference(1)), content.content)).toBe(
      '# hello',
    )
    expect(await content.content.listFiles(reference(1))).toEqual([
      { path: 'SKILL.md', type: 'file', size: 7, modifiedAt: 1_000 },
      { path: 'bin', type: 'dir' },
      { path: 'bin/data', type: 'file', size: 2, modifiedAt: 1_000 },
      { path: 'docs', type: 'dir' },
      { path: 'docs/guide.md', type: 'file', size: 5, modifiedAt: 1_000 },
    ])
    expect(
      skillTextView(await content.content.readFile(reference(1), 'docs/guide.md'), content.content),
    ).toBe('guide')
    await expect(content.content.readFile(reference(1), 'docs')).rejects.toMatchObject({
      code: 'skill-file-is-dir',
    })
    await expect(content.content.readFile(reference(1), 'nope.md')).rejects.toMatchObject({
      code: 'skill-file-not-found',
    })
    await content.creationContent.discard(plan)
    expect(await liveTreeNames(harness.db, SKILL)).toEqual([])
    await expect(content.content.readMain(reference(1))).rejects.toMatchObject({
      code: 'skill-md-missing',
    })
  })

  test('version funnel: stage changes, capture, publish atomically, abort and recover', async () => {
    const content = store()
    expect(await createSkill(content, { mainContent: Buffer.from('# v1'), files: [] })).toBe(
      hashSkillTree([{ path: 'SKILL.md', bytes: enc('# v1') }]),
    )
    const publication = content.versionContent.plan({
      skillId: SKILL,
      version: 2,
      publicationId: PUBLICATION,
    })
    expect(publication.stagingJournalRef).toBe(`skills/${SKILL}/files.op-${PUBLICATION}.staged`)
    expect(publication.versionJournalRef).toBe(`skills/${SKILL}/versions/v2/files`)

    const unchanged = await content.versionContent.stage(publication, { kind: 'retain' }, true)
    expect(unchanged.matchesLive).toBe(true)
    const staged = await content.versionContent.stage(
      publication,
      { kind: 'write-file', path: 'notes/a.md', content: Buffer.from('A') },
      true,
    )
    expect(staged.matchesLive).toBe(false)
    expect(staged.contentHash).toBe(
      hashSkillTree([
        { path: 'SKILL.md', bytes: enc('# v1') },
        { path: 'notes/a.md', bytes: enc('A') },
      ]),
    )
    // Staging never touches what readers see.
    expect((await content.content.listFiles(reference(1))).map((node) => node.path)).toEqual([
      'SKILL.md',
    ])
    await content.versionContent.captureVersion(publication)
    expect(await content.versionPresence.exists(reference(2))).toBe(true)
    await expect(content.versionContent.publish(publication, 'not-the-hash')).rejects.toThrow(
      'does not match committed content hash',
    )
    await content.versionContent.publish(publication, staged.contentHash)
    expect(
      skillTextView(await content.content.readFile(reference(2), 'notes/a.md'), content.content),
    ).toBe('A')
    expect(
      skillTextView(
        (await content.versionReader.readSnapshot({ skillId: SKILL, version: 2 })).main!,
        content.versionReader,
      ),
    ).toBe('# v1')

    // Deleting a directory path removes its subtree; restore-version copies an old tree.
    const third = content.versionContent.plan({
      skillId: SKILL,
      version: 3,
      publicationId: OPERATION,
    })
    const deleted = await content.versionContent.stage(
      third,
      { kind: 'delete-file', path: 'notes' },
      false,
    )
    expect(deleted.contentHash).toBe(hashSkillTree([{ path: 'SKILL.md', bytes: enc('# v1') }]))
    await content.versionContent.abort(third)
    expect(await content.versionPresence.exists(reference(3))).toBe(false)
    const restored = await content.versionContent.stage(
      third,
      { kind: 'restore-version', version: 1 },
      true,
    )
    expect(restored.contentHash).toBe(hashSkillTree([{ path: 'SKILL.md', bytes: enc('# v1') }]))

    // Recovery: the persisted references select the same trees.
    const recovery = content.versionRecovery.plan({
      skillId: SKILL,
      operationId: OPERATION,
      version: 3,
      stagingReference: third.stagingJournalRef,
      versionReference: third.versionJournalRef,
    })
    expect(recovery.publicationId).toBe(OPERATION)
    expect(content.versionRecovery.matchesVersionReference(recovery, third.versionJournalRef)).toBe(
      true,
    )
    await content.versionContent.captureVersion(third)
    await content.versionRecovery.rollForward(recovery, restored.contentHash)
    expect(await content.content.listFiles(reference(3))).toHaveLength(1)
    expect(() =>
      content.versionRecovery.plan({
        skillId: SKILL,
        operationId: OPERATION,
        version: 3,
        stagingReference: `skills/${SKILL}/files.op-bad.staged`,
        versionReference: third.versionJournalRef,
      }),
    ).toThrow('staging path does not match')
  })

  test('the live tree says which files and folders it has', async () => {
    const content = store()
    await createSkill(content, {
      mainContent: Buffer.from('# live'),
      files: [{ path: 'docs/deep/a.md', content: enc('a') }],
    })
    for (const [path, there] of [
      ['SKILL.md', true],
      ['docs/deep/a.md', true],
      ['docs/deep', true],
      ['docs', true],
      ['doc', false],
      ['docs/deep/a', false],
    ] as const)
      expect([path, await content.versionContent.liveHas(SKILL, path)]).toEqual([path, there])
    expect(await content.versionContent.liveHas(CREATION, 'SKILL.md')).toBe(false)
    await expect(
      (async () => await content.versionContent.liveHas(SKILL, '../docs'))(),
    ).rejects.toMatchObject({ code: 'skill-file-path-invalid' })
  })

  test('deletion moves every tree to its trash and restores or discards it', async () => {
    const content = store()
    await createSkill(content, { mainContent: Buffer.from('# keep'), files: [] })
    const plan = content.deletionContent.plan({ skillId: SKILL, operationId: OPERATION })
    expect(plan.backupJournalRef).toBe(`skills/.trash/${SKILL}-${OPERATION}`)
    expect(() =>
      content.deletionContent.plan({
        skillId: SKILL,
        operationId: OPERATION,
        recordedBackupRef: 'skills/.trash/other',
      }),
    ).toThrow('backup path does not match')
    await content.deletionContent.stage(plan)
    expect(await liveTreeNames(harness.db, SKILL)).toEqual([])
    await content.deletionContent.rollback(plan, false)
    expect(Buffer.from(await content.content.readMain(reference(0))).toString()).toBe('# keep')
    await content.deletionContent.stage(plan)
    await content.deletionContent.discard(plan)
    const { skillContentEntries } = tablesOf(harness.db)
    expect(
      await harness.db
        .select()
        .from(skillContentEntries)
        .where(eq(skillContentEntries.skillId, SKILL)),
    ).toEqual([])
    await expect(content.deletionContent.rollback(plan, true)).rejects.toThrow(
      'lost both root and trash',
    )
  })

  test('boot inspection proves stored versions and the live tree', async () => {
    const content = store()
    const hash = await createSkill(content, { mainContent: Buffer.from('# boot'), files: [] })
    const versions = [
      { version: 1, reference: `skills/${SKILL}/versions/v1/files`, contentHash: hash },
    ]
    expect(
      await content.snapshotInspector.inspect({ skillId: SKILL, currentVersion: 1, versions }),
    ).toEqual({ ok: true })
    expect(
      await content.snapshotInspector.inspect({
        skillId: SKILL,
        currentVersion: 1,
        versions: [{ ...versions[0]!, contentHash: 'tampered' }],
      }),
    ).toMatchObject({ ok: false })
    const packaged = await content.packageContent.readTree(reference(1))
    expect(packaged.map((entry) => entry.path)).toEqual(['SKILL.md'])
  })
})

describeEachProviderHttpApplication(
  'RFC-370 M0 database skill content over the real HTTP skill API',
  {
    token: 'c'.repeat(64),
    opencodeVersion: null,
    dbVersion: 17,
    tempPrefix: 'aw-rfc370-m0-db-skill-',
  },
  (scope) => {
    const headers = {
      Authorization: `Bearer ${'c'.repeat(64)}`,
      'content-type': 'application/json',
    }
    test('create, edit, read, version and boot-verify a skill with no local skill files', async () => {
      const selection = createDatabaseSkillContent({ db: scope.harness.db })
      const { app, appHome } = await scope.open({ skillContent: selection })
      const created = await app.request('/api/skills', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'db-backed', bodyMd: 'database body' }),
      })
      expect(created.status).toBe(201)
      const { id } = (await created.json()) as { id: string }
      const write = await app.request(`/api/skills/${id}/file?path=templates/a.txt`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: 'aaa' }),
      })
      expect(write.status).toBe(200)
      const read = await app.request(`/api/skills/${id}/file?path=templates/a.txt`, { headers })
      expect(((await read.json()) as { content: string }).content).toBe('aaa')
      const body = await app.request(`/api/skills/${id}/content`, { headers })
      expect(await body.json()).toMatchObject({ bodyMd: 'database body' })
      const versions = await app.request(`/api/skills/${id}/versions`, { headers })
      expect(versions.status).toBe(200)
      expect(existsSync(join(appHome, 'skills', id))).toBe(false)

      const boot = composeSkillCatalogBoot({
        db: scope.harness.db,
        ...selectSkillContentDependencies(selection),
      })
      await createSkillCatalogBootAdapter({
        db: scope.harness.db,
        ...selectSkillContentDependencies(selection),
      }).recoverOperations()
      await boot.reconcileLiveFiles()
      expect(await boot.reverifySnapshots()).toEqual({ verified: 1, quarantined: 0 })
      const { skills } = tablesOf(scope.harness.db)
      expect(
        (await scope.harness.db.select().from(skills).where(eq(skills.id, id)))[0],
      ).toMatchObject({ reservationState: 'ready', contentVersion: 2 })
    }, 30_000)

    // The page deletes a file by its path. The server looked for the file on the local disk, where a
    // hosted deployment keeps none, so every deletion answered 404 and the save stopped there.
    test('delete a support file, then a whole folder; a name that is not there answers 404', async () => {
      const selection = createDatabaseSkillContent({ db: scope.harness.db })
      const { app } = await scope.open({ skillContent: selection })
      const created = await app.request('/api/skills', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'db-deletes', bodyMd: 'body' }),
      })
      const { id } = (await created.json()) as { id: string }
      const file = async (method: 'PUT' | 'DELETE', path: string, token?: string) => {
        const query = new URLSearchParams({
          path,
          ...(token === undefined ? {} : { expectedToken: token }),
        })
        const answer = await app.request(`/api/skills/${id}/file?${query}`, {
          method,
          headers,
          ...(method === 'PUT' ? { body: JSON.stringify({ content: path }) } : {}),
        })
        return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
      }
      const paths = async () => {
        const answer = await app.request(`/api/skills/${id}/files`, { headers })
        return ((await answer.json()) as { path: string }[]).map((node) => node.path)
      }
      await file('PUT', 'docs/a.md')
      await file('PUT', 'docs/deep/b.md')
      const before = await file('PUT', 'keep.md')
      expect(await paths()).toEqual([
        'SKILL.md',
        'docs',
        'docs/a.md',
        'docs/deep',
        'docs/deep/b.md',
        'keep.md',
      ])

      const deleted = await file('DELETE', 'docs/a.md', before.body.token as string)
      expect(deleted.status).toBe(200)
      expect(typeof deleted.body.token).toBe('string')
      expect(await paths()).toEqual(['SKILL.md', 'docs', 'docs/deep', 'docs/deep/b.md', 'keep.md'])
      for (const absent of ['docs/a.md', 'doc'])
        expect(await file('DELETE', absent)).toMatchObject({
          status: 404,
          body: { code: 'skill-file-not-found' },
        })
      // The token read before the first deletion is out of date now.
      expect(await file('DELETE', 'keep.md', before.body.token as string)).toMatchObject({
        status: 409,
      })
      expect(await file('DELETE', 'SKILL.md')).toMatchObject({
        status: 409,
        body: { code: 'skill-md-protected' },
      })

      expect((await file('DELETE', 'docs')).status).toBe(200)
      expect(await paths()).toEqual(['SKILL.md', 'keep.md'])
      const { skills } = tablesOf(scope.harness.db)
      expect(
        (await scope.harness.db.select().from(skills).where(eq(skills.id, id)))[0]?.contentVersion,
      ).toBe(6)
    }, 30_000)
  },
)
