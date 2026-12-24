// RFC-101 PR-A — general skill content versioning + history + restore.
//
// Locks: every managed-skill write funnels through commitSkillVersion (a v1 on
// create, v+1 on each real edit, empty-write short-circuit), full history is
// browsable + diffable, restore is forward-only and un-fuses the memories the
// restored version predates, and the live-files reconciler self-heals a stale files/. The pure
// oracles (gitStyleDirDiff, hashDir) are unit-tested directly.

import { TEST_SKILL_RESTORE_MEMBERSHIP } from './helpers/skillRestoreMembership'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  commitSkillVersion,
  createManagedSkill,
  deleteSkillFile,
  diffSkillVersions,
  getSkillVersionContent,
  listSkillVersions,
  listSkills,
  readSkillContent,
  restoreSkillVersion,
  skillContentOf,
  writeSkillContent,
  writeSkillFile,
} from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import { reconcileSkillLiveFiles } from '../src/modules/resource-catalog/infrastructure/skills/skillLiveReconciliation'
import { gitStyleDirDiff } from '../src/modules/resource-catalog/domain/skills/skillTreeDiff'
import type { SkillVersionTextEntry as TreeEntry } from '../src/modules/resource-catalog/domain/skills/skillTreeDiff'
import { skillVersionRelPath } from '../src/platform/content/locations/skill'
import { hashDir } from '../src/modules/resource-catalog/infrastructure/local/skillTreeHash'

async function getSkill(db: PersistenceDb, name: string) {
  return (await listSkills(db)).find((skill) => skill.name === name) ?? null
}

interface H {
  db: PersistenceDb
  fsOpts: { readonly appHome: string }
  cleanup: () => void
}

function build(db: PersistenceDb): H {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-skill-ver-'))
  return {
    db,
    fsOpts: { appHome },
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

const liveSkillMd = (h: H, skillId: string) =>
  readFileSync(join(h.fsOpts.appHome, 'skills', skillId, 'files', 'SKILL.md'), 'utf-8')

// --- pure oracles ----------------------------------------------------------

describe('gitStyleDirDiff', () => {
  const text = (content: string): TreeEntry => ({ kind: 'text', content })
  test('emits diff --git headers per changed file; skips identical', async () => {
    const a = new Map<string, TreeEntry>([
      ['SKILL.md', text('one\ntwo\n')],
      ['keep.md', text('same\n')],
      ['gone.md', text('bye\n')],
    ])
    const b = new Map<string, TreeEntry>([
      ['SKILL.md', text('one\ntwo\nthree\n')],
      ['keep.md', text('same\n')],
      ['new.md', text('hi\n')],
    ])
    const diff = gitStyleDirDiff(a, b)
    expect(diff).toContain('diff --git a/SKILL.md b/SKILL.md')
    expect(diff).toContain('+three')
    expect(diff).toContain('diff --git a/new.md b/new.md')
    expect(diff).toContain('--- /dev/null') // added file
    expect(diff).toContain('diff --git a/gone.md b/gone.md')
    expect(diff).toContain('+++ /dev/null') // removed file
    expect(diff).not.toContain('keep.md') // unchanged file omitted
  })
  test('a change is shown with three lines around it, and far ones in hunks of their own', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)
    const file = (...changed: number[]) =>
      new Map<string, TreeEntry>([
        [
          'SKILL.md',
          text(
            lines
              .map((line, index) => `${line}${changed.includes(index + 1) ? '!' : ''}\n`)
              .join(''),
          ),
        ],
      ])
    expect(gitStyleDirDiff(file(), file(5, 16)).split('\n')).toEqual([
      'diff --git a/SKILL.md b/SKILL.md',
      '--- a/SKILL.md',
      '+++ b/SKILL.md',
      '@@ -2,7 +2,7 @@',
      ...[' line 2', ' line 3', ' line 4', '-line 5', '+line 5!', ' line 6', ' line 7', ' line 8'],
      '@@ -13,7 +13,7 @@',
      ...[' line 13', ' line 14', ' line 15', '-line 16', '+line 16!'],
      ...[' line 17', ' line 18', ' line 19'],
    ])
  })
  test('binary changes are noted, not patched', async () => {
    const a = new Map<string, TreeEntry>([['img', { kind: 'binary', hash: 'h1' }]])
    const b = new Map<string, TreeEntry>([['img', { kind: 'binary', hash: 'h2' }]])
    const diff = gitStyleDirDiff(a, b)
    expect(diff).toContain('Binary files a/img and b/img differ')
  })
  test('identical binary is omitted', async () => {
    const a = new Map<string, TreeEntry>([['img', { kind: 'binary', hash: 'h1' }]])
    const b = new Map<string, TreeEntry>([['img', { kind: 'binary', hash: 'h1' }]])
    expect(gitStyleDirDiff(a, b)).toBe('')
  })
})

describe('hashDir', () => {
  test('is deterministic and content-sensitive', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-skill-ver-'))
    try {
      const d = join(appHome, 'x')
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'a.txt'), 'hello')
      const h1 = hashDir(d)
      expect(hashDir(d)).toBe(h1) // stable
      writeFileSync(join(d, 'a.txt'), 'world')
      expect(hashDir(d)).not.toBe(h1) // content change detected
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})

// --- the funnel + history --------------------------------------------------

describeEachProvider('RFC-101 skill version persistence', (harness) => {
  describe('skill versioning funnel', () => {
    let h: H
    beforeEach(() => {
      h = build(harness.db)
    })
    afterEach(() => h.cleanup())

    test('createManagedSkill establishes v1', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'v1 body',
        frontmatterExtra: {},
      })
      const skill = await getSkill(h.db, 'lint')
      expect(skill?.contentVersion).toBe(1)
      const versions = await listSkillVersions(h.db, h.fsOpts, created.id)
      expect(versions).toHaveLength(1)
      expect(versions[0]?.versionIndex).toBe(1)
      expect(versions[0]?.source).toBe('initial')
      // disk snapshot exists
      expect(
        existsSync(join(h.fsOpts.appHome, skillVersionRelPath(created.id, 1), 'SKILL.md')),
      ).toBe(true)
    })

    test('writeSkillContent bumps to v2; old version preserved', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'v1 body',
        frontmatterExtra: {},
      })
      await writeSkillContent(h.db, h.fsOpts, created.id, { bodyMd: 'v2 body' }, 'user-1')
      const skill = await getSkill(h.db, 'lint')
      expect(skill?.contentVersion).toBe(2)
      const versions = await listSkillVersions(h.db, h.fsOpts, created.id)
      expect(versions.map((v) => v.versionIndex)).toEqual([2, 1]) // newest first
      expect(versions[0]?.source).toBe('editor')
      expect(versions[0]?.authorUserId).toBe('user-1')
      // v1 snapshot still holds the original body
      expect(
        (await getSkillVersionContent(h.db, h.fsOpts, created.id, 1)).content.bodyMd,
      ).toContain('v1 body')
      expect(
        (await getSkillVersionContent(h.db, h.fsOpts, created.id, 2)).content.bodyMd,
      ).toContain('v2 body')
      expect(liveSkillMd(h, created.id)).toContain('v2 body')
    })

    test('empty editor write does not inflate history', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'stable',
        frontmatterExtra: {},
      })
      // re-save identical content
      await writeSkillContent(
        h.db,
        h.fsOpts,
        created.id,
        { bodyMd: 'stable', description: 'd' },
        'u',
      )
      expect(await listSkillVersions(h.db, h.fsOpts, created.id)).toHaveLength(1)
      expect((await getSkill(h.db, 'lint'))?.contentVersion).toBe(1)
    })

    test('support-file write + delete each version the tree', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'b',
        frontmatterExtra: {},
      })
      await writeSkillFile(h.db, h.fsOpts, created.id, 'references/x.md', 'ref content', 'u')
      expect((await getSkill(h.db, 'lint'))?.contentVersion).toBe(2)
      const v2 = await getSkillVersionContent(h.db, h.fsOpts, created.id, 2)
      expect(v2.files.some((f) => f.path === 'references/x.md')).toBe(true)
      // delete it
      await deleteSkillFile(h.db, h.fsOpts, created.id, 'references/x.md', 'u')
      expect((await getSkill(h.db, 'lint'))?.contentVersion).toBe(3)
      expect(
        existsSync(join(h.fsOpts.appHome, 'skills', created.id, 'files', 'references', 'x.md')),
      ).toBe(false)
      // but v2 snapshot still has it
      expect(
        existsSync(
          join(h.fsOpts.appHome, skillVersionRelPath(created.id, 2), 'references', 'x.md'),
        ),
      ).toBe(true)
    })

    test('diffSkillVersions returns a git-style diff DiffViewer can split', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'alpha',
        frontmatterExtra: {},
      })
      await writeSkillContent(h.db, h.fsOpts, created.id, { bodyMd: 'alpha\nbeta' }, 'u')
      const { diff } = await diffSkillVersions(h.db, h.fsOpts, created.id, 1, 2)
      expect(diff).toContain('diff --git a/SKILL.md b/SKILL.md')
      expect(diff).toContain('+beta')
    })

    test('restoreSkillVersion is forward-only and reverts content', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'original',
        frontmatterExtra: {},
      })
      await writeSkillContent(h.db, h.fsOpts, created.id, { bodyMd: 'changed' }, 'u')
      expect(liveSkillMd(h, created.id)).toContain('changed')
      const { version } = await restoreSkillVersion(
        h.db,
        h.fsOpts,
        created.id,
        1,
        'admin',
        TEST_SKILL_RESTORE_MEMBERSHIP,
        'rollback',
      )
      expect(version.versionIndex).toBe(3) // new version, never destructive
      expect(version.source).toBe('restore')
      expect(version.restoredFromVersion).toBe(1)
      expect((await getSkill(h.db, 'lint'))?.contentVersion).toBe(3)
      expect(liveSkillMd(h, created.id)).toContain('original') // content reverted
      await expect(
        readSkillContent(h.db, h.fsOpts, created.id).then((c) => c.bodyMd),
      ).resolves.toContain('original')
    })

    test('restoring to N un-fuses only memories fused at version > N', async () => {
      const { id: skillId } = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'v1',
        frontmatterExtra: {},
      })
      for (const bodyMd of ['v2', 'v3', 'v4', 'v5'])
        await writeSkillContent(h.db, h.fsOpts, skillId, { bodyMd }, 'u')
      const { memories } = tablesOf(h.db)
      // `d` was fused before versions were recorded: without one, no restore can tell that it is newer.
      for (const [id, version] of [
        ['a', 2],
        ['b', 3],
        ['c', 5],
        ['d', null],
      ] as const)
        await insertOne(h.db, memories, {
          id,
          scopeType: 'global',
          scopeId: null,
          title: id,
          bodyMd: `knowledge ${id}`,
          tags: '[]',
          sourceKind: 'manual',
          version: 1,
          createdAt: 1,
          status: 'fused',
          fusedIntoSkillId: skillId,
          fusedIntoSkill: 'lint',
          fusedIntoSkillVersion: version,
          fusedAt: 1,
          fusedByUserId: 'u',
          fusedFusionId: `fusion-${id}`,
        })
      const restore = async (target: number) =>
        (
          await restoreSkillVersion(
            h.db,
            h.fsOpts,
            skillId,
            target,
            'u',
            TEST_SKILL_RESTORE_MEMBERSHIP,
          )
        ).unfusedMemoryIds
      const statuses = async () =>
        Object.fromEntries((await h.db.select().from(memories)).map((row) => [row.id, row.status]))
      expect(await restore(5)).toEqual([])
      expect(await restore(3)).toEqual(['c'])
      expect(await statuses()).toEqual({ a: 'fused', b: 'fused', c: 'approved', d: 'fused' })
      expect(await restore(1)).toEqual(['a', 'b'])
      expect(await statuses()).toEqual({ a: 'approved', b: 'approved', c: 'approved', d: 'fused' })
    })

    test('OCC: commitSkillVersion rejects a stale expectedVersion', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'b',
        frontmatterExtra: {},
      })
      let code: string | undefined
      try {
        await commitSkillVersion(h.db, h.fsOpts, created.id, () => {}, {
          source: 'editor',
          authorUserId: 'u',
          expectedVersion: 99,
        })
      } catch (err) {
        code = (err as { code?: string }).code
      }
      expect(code).toBe('resource-operation-stale')
    })
  })

  // --- legacy backfill + reconcile -------------------------------------------

  describe('lazy backfill + reconcile', () => {
    let h: H
    beforeEach(() => {
      h = build(harness.db)
    })
    afterEach(() => h.cleanup())

    // Legacy v1 preservation and post-conversion editing are covered at B's converter boundary in rfc395-skill-target-recovery.test.ts.

    test('reconcileSkillLiveFiles restores live files/ ONLY when it is lost entirely', async () => {
      const created = await createManagedSkill(h.db, h.fsOpts, {
        name: 'lint',
        description: 'd',
        bodyMd: 'good',
        frontmatterExtra: {},
      })
      const filesDir = join(h.fsOpts.appHome, 'skills', created.id, 'files')
      // Live present but DIFFERENT (e.g. an out-of-funnel ZIP overwrite): must NOT
      // be clobbered by the snapshot (Codex P1 — that would lose the write).
      writeFileSync(join(filesDir, 'SKILL.md'), 'EXTERNAL EDIT', 'utf-8')
      await reconcileSkillLiveFiles(h.db, skillContentOf(h.db, h.fsOpts))
      expect(liveSkillMd(h, created.id)).toContain('EXTERNAL EDIT') // preserved

      // Live lost entirely (files/ deleted): restored from the current snapshot.
      rmSync(filesDir, { recursive: true, force: true })
      await reconcileSkillLiveFiles(h.db, skillContentOf(h.db, h.fsOpts))
      expect(liveSkillMd(h, created.id)).toContain('good')
    })
  })
})

// --- source-text guard: a save writes through the write store, never to the files itself ---

describe('write-path single funnel (source guard)', () => {
  test('the skill use cases reach no file system: SKILL.md changes as a version', async () => {
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'resource-catalog',
        'application',
        'skills',
        'skillWrites.ts',
      ),
      'utf-8',
    )
    // A direct write to the live root's SKILL.md would bypass versioning.
    expect(src).not.toMatch(/node:fs|\b(?:writeFileSync|mkdirSync|renameSync|Bun\.write)\b/)
    expect(src).toContain("kind: 'write-main'")
    expect(src).toContain('await writes.advance(')
  })
})
