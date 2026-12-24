// RFC-170 §6a/§13 — commitSkillVersion publishes live files/ ATOMICALLY.
//
// The old publish was `rmSync(filesDir); cpSync(staging → filesDir)` — a window
// where files/ is missing/partial if the process dies mid-copy (the backstop was
// a boot-time reconcile). This test locks in the atomic swap (swapInStaged): the
// live tree is produced correctly AND no op-scoped/staging siblings are left
// behind, and pins the source so a future refactor can't silently revert to the
// non-atomic copy.

import { expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'

import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { publishStagedSkillVersion } from '@/modules/resource-catalog/infrastructure/skills/legacyIntentSkillPublication'
import { attachSkillBootAvailability } from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { stageCommittedLegacyVersionWrite } from './helpers/legacySkillVersionWrite'
import { commitSkillVersion, createManagedSkill } from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider('commitSkillVersion atomic publish', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { appHome: string }
  let skillId: string

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-atomic-pub-'))
    fsOpts = { appHome }
    db = harness.db
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: '',
      bodyMd: 'v1 body',
      frontmatterExtra: {},
    })
    skillId = skill.id
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  test('a version commit publishes the new live tree and leaves NO op-scoped/staging siblings', async () => {
    const skillDir = join(appHome, 'skills', skillId)
    const filesDir = join(skillDir, 'files')

    await commitSkillVersion(
      db,
      fsOpts,
      skillId,
      (staging) => {
        writeFileSync(join(staging, 'SKILL.md'), '---\nname: foo\n---\nv2 body', 'utf-8')
      },
      { source: 'editor', authorUserId: null },
    )

    // Live reflects the new content.
    expect(readFileSync(join(filesDir, 'SKILL.md'), 'utf-8')).toContain('v2 body')
    // The skill dir holds ONLY the canonical files/ + versions/ — every op-scoped
    // staged/backup sibling (files.op-*.staged/.backup) and the legacy .staging-*
    // dir have been cleaned up by swapInStaged + cleanupOpDirs.
    const entries = readdirSync(skillDir)
    expect(entries.sort()).toEqual(['files', 'versions'])
    expect(entries.some((e) => e.includes('.op-') || e.startsWith('.staging-'))).toBe(false)
  })
})

// RFC-738: nothing told these three steps from their absence. A release before RFC-401 left the version committed and its
// files staged, named by an Intent apply record; the process that finds the record publishes them.
describeEachProvider('a version an older release staged for an Intent apply', (harness) => {
  let appHome: string
  let skillId: string
  const live = () => readFileSync(join(appHome, 'skills', skillId, 'files', 'SKILL.md'), 'utf-8')
  const operation = async () => {
    const { skillOperations } = tablesOf(harness.db)
    return (
      await harness.db
        .select({ phase: skillOperations.phase, active: skillOperations.active })
        .from(skillOperations)
        .where(eq(skillOperations.skillId, skillId))
    )[0]
  }
  const staged = () =>
    stageCommittedLegacyVersionWrite({
      db: harness.db,
      appHome,
      skillId,
      mainContent: '---\nname: foo\n---\nv2 body',
      authorUserId: null,
    })

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-legacy-pub-'))
    const skill = await createManagedSkill(
      harness.db,
      { appHome },
      { name: 'foo', description: '', bodyMd: 'v1 body', frontmatterExtra: {} },
    )
    skillId = skill.id
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  test('its files go live, the operation says so before it ends, and the skill may be handed out', async () => {
    const version = await staged()
    const availability = createSkillBootAvailability()
    const detach = attachSkillBootAvailability(harness.db, availability)
    const recording = harness.recordStatements()
    try {
      availability.activate()
      expect(availability.isInjectable({ id: skillId, sourceKind: 'managed' })).toBe(false)
      await publishStagedSkillVersion(harness.db, { appHome }, version)
      expect(availability.isInjectable({ id: skillId, sourceKind: 'managed' })).toBe(true)
    } finally {
      recording.stop()
      detach()
    }
    expect(live()).toContain('v2 body')
    // Two commits: a crash between them finds a publication to finish, not one to make.
    expect(
      recording.statements
        .filter(({ sql }) => /^update \S*"skill_operations"/i.test(sql))
        .map(({ values }) => values[0]),
    ).toEqual(['fs-published', 'done'])
    expect(await operation()).toEqual({ phase: 'done', active: 0 })
    expect(await harness.db.select().from(tablesOf(harness.db).skillOperationLocks)).toEqual([])
  })

  test('a save that changed nothing staged no version: nothing is published for it', async () => {
    const version = await staged()
    const { skillVersions } = tablesOf(harness.db)
    const row = (
      await harness.db.select().from(skillVersions).where(eq(skillVersions.skillId, skillId))
    )[0]!
    await publishStagedSkillVersion(harness.db, { appHome }, { ...version, noop: row })
    expect(live()).toContain('v1 body')
    expect(await operation()).toEqual({ phase: 'db-committed', active: 1 })
  })
})

test('source uses swapInStaged, not the old non-atomic cpSync(staging → filesDir)', async () => {
  const src = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'resource-catalog',
      'infrastructure',
      'skills',
      'skillAtomicApply.ts',
    ),
    'utf-8',
  )
  // RFC-370: the write scene awaits the store it was given; atomic filesystem
  // publication is now owned by the local adapter.
  expect(src).toContain(
    'await content.versionContent.publish(prepared.publication, prepared.contentHash)',
  )
  const local = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'resource-catalog',
      'infrastructure',
      'local',
      'fileSkillVersionContentStore.ts',
    ),
    'utf-8',
  )
  expect(local).toContain('swapInStaged(liveRef, publicationId)')
  // Check both sites: extracting an adapter must not hide a non-atomic copy.
  for (const source of [src, local]) {
    expect(source).not.toMatch(/cpSync\(\s*(?:staging|stagingRef)\s*,\s*(?:filesDir|liveRef)/)
  }
})
