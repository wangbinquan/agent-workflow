import { createSkillCatalogBootAdapter } from '@/modules/resource-catalog/infrastructure/skills/skillCatalogBootAdapter'
// RFC-395 U-4: epoch-1 identity/backfill proofs run at B's frozen converter boundary.
import { expect, test, beforeEach, afterEach } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  cpSync,
  lstatSync,
  readdirSync,
  renameSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSkillBootConversion,
  type SkillBootContentConverter,
} from '@/modules/resource-catalog/infrastructure/migration/skillBootRules'
import {
  skillBootEnvironment,
  SkillBootFactSchema,
} from '@/modules/resource-catalog/infrastructure/migration/skillBootFacts'
import { convertFrozenSkillContent } from '@/platform/content/migration/skillContent'
import { conversion as contentConversion } from '@/platform/content/migration'
import { createBootUpgradeFacts } from '@/platform/persistence/migration/conversion/bootUpgradeFacts'
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import { runConversion } from '@/platform/persistence/migration/conversion/engine'
import { describeV2Providers, emptyV2Content } from './helpers/rfc395V2Harness'
import { frozenValues } from './helpers/rfc395V2/contentFixtures'
import { V2MemorySink } from './helpers/rfc395V2MemorySink'
import type { BootUpgradeCaptureInput } from '@/platform/persistence/migration/freeze/bootUpgradeEnvironment'
import { hashDir } from '@/modules/resource-catalog/infrastructure/local/skillTreeHash'
import { digestSortedTree } from '@/modules/resource-catalog/domain/skills/skillTreeDigest'

const modes: readonly string[] = [
  'initial',
  'existing',
  'same-name-id',
  'root-conflict',
  'missing-root',
  'support-only',
  'husk',
  'husk-reference',
  'reserving',
  'symlink-root',
  'symlink-skills-root',
  'converter-waits',
  'converter-failure',
  'missing-snapshot',
  'hash-conflict',
  'authority-conflict',
  'orphan-version',
  'restart',
  'drift',
]
// Assigning the real implementation to B's type locks the published structural contract.
const convert: SkillBootContentConverter = convertFrozenSkillContent

describeV2Providers(
  'RFC-395 former identity barrier: frozen identity and restart',
  (h) => {
    test.each(modes)(
      '%s keeps source evidence and produces only proved target identities',
      async (mode) => {
        await h.install()
        const root = mkdtempSync(join(tmpdir(), 'aw-x2-skill-'))
        const id = mode === 'same-name-id' ? 'legacy' : 'skill'
        const reference =
          mode === 'absolute-restore' ? '/old-home/skills/legacy/files' : 'skills/legacy/files'
        const files = [
          {
            path: 'SKILL.md',
            bytes: Buffer.from('\ufeff---\nname: legacy\ndescription: d\n---\nlegacy body\r\n'),
          },
          { path: 'empty.bin', bytes: Buffer.alloc(0) },
          { path: 'raw.bin', bytes: Buffer.from([255, 0, 192, 128]) },
        ]
        const missing = ['husk', 'husk-reference', 'missing-root', 'reserving'].includes(mode)
        const database = mode.startsWith('database')
        const existing =
          mode === 'existing' ||
          mode === 'missing-snapshot' ||
          mode === 'hash-conflict' ||
          mode === 'authority-conflict' ||
          mode === 'database-existing'
        const treeHash = digestSortedTree(
          files.map((file) => file.path).sort(),
          (path) => files.find((file) => file.path === path)!.bytes,
        )
        const writeTree = (tree: string, supportOnly = false) => {
          const dir = join(root, 'skills', 'legacy', tree)
          mkdirSync(dir, { recursive: true })
          for (const file of files)
            if (!supportOnly || file.path !== 'SKILL.md')
              writeFileSync(join(dir, file.path), file.bytes)
        }
        try {
          if (!database && !missing) writeTree('files', mode === 'support-only')
          if (mode === 'root-conflict') {
            mkdirSync(join(root, 'skills', id, 'files'), { recursive: true })
            writeFileSync(join(root, 'skills', id, 'files', 'SKILL.md'), 'different')
          }
          if (mode === 'symlink-root') {
            rmSync(join(root, 'skills', 'legacy'), { recursive: true })
            mkdirSync(join(root, 'evidence'), { recursive: true })
            symlinkSync(join(root, 'evidence'), join(root, 'skills', 'legacy'), 'dir')
          }
          if (mode === 'symlink-skills-root') {
            renameSync(join(root, 'skills'), join(root, 'evidence'))
            symlinkSync(join(root, 'evidence'), join(root, 'skills'), 'dir')
          }
          if (existing && mode !== 'missing-snapshot' && !database) writeTree('versions/v1/files')
          await h.write('skills', [
            frozenValues('skills', {
              id,
              name: 'legacy',
              managed_path: database ? 'database:skill_content_entries' : reference,
              reservation_state: mode === 'reserving' ? 'reserving' : 'ready',
              version_state:
                existing || mode === 'missing-root'
                  ? 'snapshot-authoritative'
                  : 'legacy-unbackfilled',
              content_version: mode === 'authority-conflict' ? 2 : existing ? 1 : 0,
            }),
          ])
          if (existing)
            await h.write('skill_versions', [
              frozenValues('skill_versions', {
                id: 'v1',
                skill_id: id,
                version_index: 1,
                source: 'initial',
                content_hash: mode === 'hash-conflict' ? '0'.repeat(64) : treeHash,
                files_path: database
                  ? 'database:skill_content_entries'
                  : 'skills/legacy/versions/v1/files',
              }),
            ])
          if (database)
            for (const tree of existing ? ['live', 'version:1'] : ['live'])
              await h.write(
                'skill_content_entries',
                files.map((file) =>
                  frozenValues('skill_content_entries', {
                    skill_id: id,
                    tree,
                    path: file.path,
                    encoding: 'base64',
                    content: file.bytes.toString('base64'),
                    size: file.bytes.length,
                  }),
                ),
              )
          if (mode === 'husk-reference')
            await h.write('memories', [
              frozenValues('memories', {
                id: 'memory',
                status: 'fused',
                fused_into_skill: 'legacy',
                fused_into_skill_id: id,
              }),
            ])
          if (mode.startsWith('active-')) {
            const phase = mode.slice(7)
            await h.write('skill_operations', [
              frozenValues('skill_operations', {
                op_id: 'unsettled',
                skill_id: id,
                kind: 'migrate',
                phase,
                active: 1,
                precondition_json: JSON.stringify({ originalReference: reference }),
              }),
            ])
          }
          if (mode === 'orphan-version')
            await h.write('skill_versions', [
              frozenValues('skill_versions', {
                id: 'orphan',
                skill_id: id,
                version_index: 1,
                files_path: 'skills/missing/versions/v1/files',
              }),
            ])
          let entered!: () => void,
            release!: () => void,
            conversionCalls = 0
          const enteredContent = new Promise<void>((resolve) => {
            entered = resolve
          })
          const contentReady = new Promise<void>((resolve) => {
            release = resolve
          })
          const baseInput = await h.input([
            createSkillBootConversion(async (value, ctx) => {
              conversionCalls++
              if (mode === 'converter-waits') {
                entered()
                await contentReady
              }
              if (mode === 'converter-failure' && value.tree === 'version:1')
                throw new Error('v2-test-initial-capture-unavailable')
              return await convert(value, ctx)
            }),
          ])
          // Keep the physical source FK intact; inject the orphan at the frozen reader boundary.
          const input =
            mode !== 'orphan-version'
              ? baseInput
              : {
                  ...baseInput,
                  source: {
                    ...baseInput.source,
                    async readChunk(...args: Parameters<typeof baseInput.source.readChunk>) {
                      const chunk = await baseInput.source.readChunk(...args)
                      return args[0] === 'skill_versions'
                        ? {
                            ...chunk,
                            decodedRows: chunk.decodedRows.map((row) => ({
                              ...row,
                              skill_id: 'missing',
                            })),
                          }
                        : chunk
                    },
                  },
                }
          try {
            const capture: BootUpgradeCaptureInput = {
              stage: 'plan',
              source: {
                reader: input.source,
                preflight: input.preflight,
                preUpgrade: null,
                watermark: input.preflight.watermark,
                evidenceRoot: null,
                close: async () => {},
              },
              content: emptyV2Content,
              root: { kind: 'app-home', root, runsSupplied: false, objects: 'none' },
              manifest: {
                version: 1,
                roots: [],
                files: [],
                objects: [],
                databaseTrees: [],
                digest: valueDigest([]),
              },
              readArtifact: async () => null,
              writeArtifact: async () => {},
            }
            const facts = createBootUpgradeFacts(await skillBootEnvironment().capture(capture))
            const fact = SkillBootFactSchema.parse(facts.facts[0]!.evidence)
            const before = await input.source.readChunk('skills', null, 100)
            const sink = new V2MemorySink()
            if (mode === 'restart') {
              sink.loseAcknowledgementOnce = true
              await expect(
                runConversion({ ...input, bootUpgradeFacts: facts }, sink),
              ).rejects.toThrow('v2-sink-lost-acknowledgement')
            }
            const pending = runConversion({ ...input, bootUpgradeFacts: facts }, sink)
            if (mode === 'converter-waits') {
              try {
                await Promise.race([
                  enteredContent,
                  pending.then(() => {
                    throw new Error('conversion completed before content')
                  }),
                ])
                expect(sink.rows('skills')).toEqual([])
                expect(sink.rows('skill_versions')).toEqual([])
                expect((await input.source.readChunk('skills', null, 100)).decodedRows).toEqual(
                  before.decodedRows,
                )
              } finally {
                release()
              }
            }
            const summary = await pending
            if (mode === 'converter-failure') {
              expect(summary.status).toBe('blocked')
              expect(sink.rows('skills')).toEqual([])
              expect(sink.rows('skill_versions')).toEqual([])
              expect((await input.source.readChunk('skills', null, 100)).decodedRows).toEqual(
                before.decodedRows,
              )
              expect(readFileSync(join(root, 'skills/legacy/files/SKILL.md'))).toEqual(
                files[0]!.bytes,
              )
              return
            }
            const blocked =
              [
                'root-conflict',
                'support-only',
                'missing-root',
                'missing-snapshot',
                'hash-conflict',
                'authority-conflict',
                'husk-reference',
                'reserving',
                'symlink-root',
                'orphan-version',
              ].includes(mode) || mode.startsWith('active-')
            if (blocked) {
              expect(summary.status).toBe('blocked')
              expect(summary.blocks.length).toBeGreaterThan(0)
              if (mode !== 'orphan-version') {
                expect(fact.state).toBe('blocked')
                expect(sink.rows('skills')).toEqual([])
                expect(sink.rows('skill_versions')).toEqual([])
                expect(sink.rows('content_bytes')).toEqual([])
              }
            } else if (mode === 'husk') {
              expect(fact.state).toBe('husk')
              expect(sink.rows('skills')).toEqual([])
              expect(sink.rows('skill_versions')).toEqual([])
              expect([...sink.units.values()].flatMap((unit) => unit.dispositions)).toEqual(
                expect.arrayContaining([expect.objectContaining({ class: 'archived' })]),
              )
            } else {
              expect(summary.blocks).toEqual([])
              expect(sink.rows('skills')).toHaveLength(1)
              expect(sink.rows('skill_versions')).toHaveLength(1)
              const live = JSON.parse(String(sink.rows('skills')[0]!.content_ref_json))
              const snapshot = JSON.parse(String(sink.rows('skill_versions')[0]!.content_ref_json))
              expect(live.kind).toBe(database ? 'database-bytes' : 'local-file')
              expect(live.location).toEqual(
                database
                  ? { codec: 'skill-tree', value: { skillId: id, tree: 'live' } }
                  : { codec: 'skill-path', value: join(root, 'skills/legacy/files') },
              )
              expect(snapshot.kind).toBe(existing && !database ? 'local-file' : 'database-bytes')
              expect(snapshot.contentId).toBeNull()
              expect(live.contentId).toBeNull()
              expect(sink.rows('content_bytes')).toHaveLength(existing ? 0 : files.length)
              for (const row of sink.rows('skill_content_entries')) {
                const ref = JSON.parse(String(row.content_ref_json))
                const bytes = sink
                  .rows('content_bytes')
                  .find((entry) => entry.content_id === ref.contentId)!.bytes
                expect(Buffer.from(bytes as Uint8Array)).toEqual(
                  Buffer.from(files.find((file) => file.path === row.path)!.bytes),
                )
              }
              const committed = structuredClone(sink.rows('skill_versions'))
              const completedCalls = conversionCalls
              await runConversion({ ...input, bootUpgradeFacts: facts }, sink)
              // Each replay recomputes the live and version references, then verifies the persisted receipt.
              expect(conversionCalls - completedCalls).toBe(2)
              expect(sink.rows('skill_versions')).toEqual(committed)
              if (!database)
                expect(readFileSync(join(root, 'skills', 'legacy', 'files', 'SKILL.md'))).toEqual(
                  files[0]!.bytes,
                )
              if (id !== 'legacy' && !database)
                expect(existsSync(join(root, 'skills', id))).toBe(false)
              if (mode === 'drift') {
                writeFileSync(
                  join(root, 'skills', 'legacy', 'files', 'raw.bin'),
                  'changed after plan',
                )
                const recaptured = createBootUpgradeFacts(
                  await skillBootEnvironment().capture({ ...capture, stage: 'freeze' }),
                )
                expect(recaptured.environmentDigest).not.toBe(facts.environmentDigest)
                // A frozen conversion never reopens or silently replaces its accepted bytes.
                const replay = new V2MemorySink()
                await runConversion({ ...input, bootUpgradeFacts: facts }, replay)
                expect(replay.rows('content_bytes')).toEqual(sink.rows('content_bytes'))
              }
            }
            expect((await input.source.readChunk('skills', null, 100)).decodedRows).toEqual(
              before.decodedRows,
            )
          } finally {
            await input.source.close()
          }
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
      180_000,
    )
  },
  { initialSourceVersion: 'head', resetStrategy: 'truncate' },
)

test('B owns skills/versions exclusively; X retains the entry conversion claim', () => {
  const claims = contentConversion.rules.flatMap((rule) => rule.claims)
  expect(claims).not.toContain('skills')
  expect(claims).not.toContain('skill_versions')
  expect(claims).toContain('skill_content_entries')
  // RFC-626: the skill rule also claims the two operation tables (moved out of the generic
  // copy into the skill groups, kept in the "preserved" class through `preservedClaims`).
  expect(createSkillBootConversion(convert).rules.flatMap((rule) => rule.claims)).toEqual([
    'skills',
    'skill_versions',
    'skill_operations',
    'skill_operation_locks',
  ])
})

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  skillFilesAbs,
  skillRootAbs,
  skillVersionAbs,
} from '@/modules/resource-catalog/infrastructure/local/skillPaths'
import { opBackupDir } from '@/modules/resource-catalog/infrastructure/local/skillTreePublish'
import {
  beforeStep,
  commitSkillVersion,
  createManagedSkill,
  skillContentOf,
} from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'

// The start's own step over a version write that a crash cut between its commit and its publication. The committed
// snapshot is what gets published, and only when it is still what the write recorded.
describeEachProvider('RFC-223 PR-5 committed version-write recovery', (harness) => {
  let db: PersistenceDb
  let appHome: string

  beforeEach(() => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-version-recovery-'))
    db = harness.db
  })

  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  const recover = () =>
    createSkillCatalogBootAdapter({
      db,
      appHome,
      content: skillContentOf(db, { appHome }),
    }).recoverOperations()

  /** What such a write leaves: its record and lock, the staged tree, the version's files; live is still the old version. */
  async function commitWithoutPublishing(name: string) {
    const { id } = await createManagedSkill(
      db,
      { appHome },
      { name, description: '', bodyMd: 'old-v1', frontmatterExtra: {} },
    )
    await expect(
      commitSkillVersion(
        db,
        beforeStep(skillContentOf(db, { appHome }), 'versionContent', 'publish', () => {
          throw new Error('crash before publish')
        }),
        id,
        (staging) => {
          writeFileSync(join(staging, 'SKILL.md'), '# new-v2\n')
          writeFileSync(join(staging, 'payload.txt'), 'new-v2')
        },
        { source: 'editor', authorUserId: null },
      ),
    ).rejects.toThrow('crash before publish')
    const root = skillRootAbs(appHome, id)
    const staged = readdirSync(root).find((entry) => /^files\.op-.+\.staged$/.test(entry))
    if (staged === undefined) throw new Error('staged fixture missing')
    return {
      root,
      filesDir: skillFilesAbs(appHome, id),
      versionDir: skillVersionAbs(appHome, id, 2),
      staging: join(root, staged),
      publishId: staged.slice('files.op-'.length, -'.staged'.length),
    }
  }

  const locks = async () => {
    const { skillOperationLocks } = tablesOf(db)
    return (await db.select().from(skillOperationLocks)).length
  }
  const versionRecord = async () => {
    const { skillApplyJournal } = tablesOf(db)
    return (await db.select().from(skillApplyJournal)).find((row) => row.operation === 'version')
  }
  const live = (filesDir: string) => readFileSync(join(filesDir, 'SKILL.md'), 'utf-8')
  /** What a round says that settled nothing: it names the write it could not settle, and why (RFC-747). */
  const refused = async (code: string, message: string) => ({
    failed: 0,
    rolledForward: 0,
    failure: {
      piece: `skill ${(await versionRecord())!.id}`,
      code,
      message: expect.stringContaining(message),
    },
  })

  for (const crashWindow of ['before-publish', 'between-renames'] as const) {
    test(`${crashWindow} converges live from the committed target and clears exact residue`, async () => {
      const planted = await commitWithoutPublishing(`version-${crashWindow}`)
      if (crashWindow === 'between-renames')
        renameSync(planted.filesDir, opBackupDir(planted.filesDir, planted.publishId))

      expect(await recover()).toEqual({ failed: 0, rolledForward: 1 })
      expect(live(planted.filesDir)).toContain('new-v2')
      expect(hashDir(planted.filesDir)).toBe(hashDir(planted.versionDir))
      expect(await locks()).toBe(0)
      expect(readdirSync(planted.root).filter((name) => name.startsWith('files.op-'))).toEqual([])
      expect(await recover()).toEqual({ failed: 0, rolledForward: 0 })
    })
  }

  test('committed snapshot mismatch refuses and preserves recovery evidence', async () => {
    const planted = await commitWithoutPublishing('version-mismatch')
    writeFileSync(join(planted.versionDir, 'tampered.txt'), 'tampered')

    const mismatch = 'does not match committed content hash'
    expect(await recover()).toEqual(await refused('job-failed', mismatch))
    expect(await versionRecord()).toMatchObject({
      state: 'committed',
      error: expect.stringContaining(mismatch),
    })
    expect(live(planted.filesDir)).toContain('old-v1')
    expect(await locks()).toBe(1)
    expect(existsSync(planted.staging)).toBe(true)
  })

  test('a fingerprint-matching candidate-root symlink is never published or retired', async () => {
    const planted = await commitWithoutPublishing('candidate-symlink')
    const externalCandidate = join(appHome, 'external-version-candidate')
    cpSync(planted.versionDir, externalCandidate, { recursive: true })
    rmSync(planted.versionDir, { recursive: true, force: true })
    symlinkSync(externalCandidate, planted.versionDir, 'dir')

    expect(await recover()).toEqual(
      await refused('skill-identity-path-invalid', 'not a real directory'),
    )
    expect((await versionRecord())?.error).toContain('not a real directory')
    expect(live(planted.filesDir)).toContain('old-v1')
    expect(await locks()).toBe(1)
    expect(lstatSync(planted.versionDir).isSymbolicLink()).toBe(true)
  })

  test('an intermediate versions symlink fails before hash/copy/remove', async () => {
    const planted = await commitWithoutPublishing('intermediate-symlink')
    const versions = join(planted.root, 'versions')
    const externalVersions = join(appHome, 'external-versions-tree')
    renameSync(versions, externalVersions)
    symlinkSync(externalVersions, versions, 'dir')
    const externalHash = hashDir(externalVersions)

    const candidate = 'version candidate is not a real directory'
    expect(await recover()).toEqual(await refused('skill-identity-path-invalid', candidate))
    expect((await versionRecord())?.error).toContain(candidate)
    expect(hashDir(externalVersions)).toBe(externalHash)
    expect(live(planted.filesDir)).toContain('old-v1')
    expect(await locks()).toBe(1)
  })
})

// Canonical display names are not physical ownership. These cases retain the
// original all-row ownership and residue oracles at the frozen B boundary.
describeV2Providers(
  'RFC-395 identity ownership evidence',
  (h) => {
    test.each([
      'canonical-alias',
      'husk-alias',
      'legacy-alias',
      'two-node-cycle',
      'multi-version',
      'recursive-husk',
      'protocol-residue',
      'similar-support-name',
      'dangling-legacy-alias',
    ] as const)(
      '%s keeps every source byte and identity',
      async (mode) => {
        await h.install()
        const root = mkdtempSync(join(tmpdir(), 'aw-x2-identity-graph-'))
        const main = Buffer.from('---\nname: preserved\ndescription: d\n---\noriginal')
        const hash = digestSortedTree(['SKILL.md'], () => main)
        const write = (path: string, bytes = main) => {
          mkdirSync(join(root, path), { recursive: true })
          writeFileSync(join(root, path, 'SKILL.md'), bytes)
        }
        const skills: ReturnType<typeof frozenValues>[] = []
        const versions: ReturnType<typeof frozenValues>[] = []
        const canonical = (id: string, name: string, count = 1) => {
          skills.push(
            frozenValues('skills', {
              id,
              name,
              managed_path: `skills/${id}/files`,
              reservation_state: 'ready',
              version_state: 'snapshot-authoritative',
              content_version: count,
            }),
          )
          write(`skills/${id}/files`)
          for (let index = 1; index <= count; index++) {
            write(`skills/${id}/versions/v${index}/files`)
            versions.push(
              frozenValues('skill_versions', {
                id: `${id}-v${index}`,
                skill_id: id,
                version_index: index,
                files_path: `skills/${id}/versions/v${index}/files`,
                content_hash: hash,
                source: index === 1 ? 'initial' : 'editor',
              }),
            )
          }
        }
        try {
          if (mode === 'recursive-husk') {
            mkdirSync(join(root, 'skills/empty/files/nested/empty'), { recursive: true })
            skills.push(
              frozenValues('skills', {
                id: 'empty',
                name: 'empty',
                managed_path: 'skills/empty/files',
                reservation_state: 'ready',
                version_state: 'legacy-unbackfilled',
                content_version: 0,
              }),
            )
          } else if (mode === 'two-node-cycle') {
            for (const [id, name] of [
              ['left', 'right'],
              ['right', 'left'],
            ]) {
              write(`skills/${name}/files`)
              skills.push(
                frozenValues('skills', {
                  id: id!,
                  name: name!,
                  managed_path: `skills/${name}/files`,
                  reservation_state: 'ready',
                  version_state: 'legacy-unbackfilled',
                  content_version: 0,
                }),
              )
            }
          } else {
            canonical('owner', 'display', mode === 'multi-version' ? 3 : 1)
            if (mode === 'canonical-alias') canonical('alias', 'owner')
            if (mode === 'dangling-legacy-alias')
              symlinkSync(join(root, 'missing-display-root'), join(root, 'skills/display'), 'dir')
            if (mode === 'husk-alias' || mode === 'legacy-alias') {
              skills.push(
                frozenValues('skills', {
                  id: 'alias',
                  name: 'owner',
                  managed_path: mode === 'husk-alias' ? 'skills/alias/files' : 'skills/owner/files',
                  reservation_state: 'ready',
                  version_state: 'legacy-unbackfilled',
                  content_version: 0,
                }),
              )
              if (mode === 'husk-alias') mkdirSync(join(root, 'skills/alias'), { recursive: true })
            }
            if (mode === 'protocol-residue')
              mkdirSync(join(root, 'skills/owner/files.op-01J00000000000000000000000.backup'))
            if (mode === 'similar-support-name') {
              const name = 'files.op-01J00000000000000000000000.staged-not-an-op'
              writeFileSync(join(root, 'skills/owner/files', name), 'support')
              writeFileSync(join(root, 'skills/owner/versions/v1/files', name), 'support')
              versions[0] = frozenValues('skill_versions', {
                ...versions[0],
                content_hash: digestSortedTree(['SKILL.md', name].sort(), (path) =>
                  path === 'SKILL.md' ? main : Buffer.from('support'),
                ),
              })
            }
          }
          await h.write('skills', skills)
          if (versions.length) await h.write('skill_versions', versions)
          const input = await h.input([createSkillBootConversion(convert)])
          try {
            const capture: BootUpgradeCaptureInput = {
              stage: 'freeze',
              source: {
                reader: input.source,
                preflight: input.preflight,
                preUpgrade: null,
                watermark: input.preflight.watermark,
                evidenceRoot: null,
                close: async () => {},
              },
              content: emptyV2Content,
              root: { kind: 'app-home', root, runsSupplied: false, objects: 'none' },
              manifest: {
                version: 1,
                roots: [],
                files: [],
                objects: [],
                databaseTrees: [],
                digest: valueDigest([]),
              },
              readArtifact: async () => null,
              writeArtifact: async () => {},
            }
            const before = (await input.source.readChunk('skills', null, 100)).decodedRows
            const facts = createBootUpgradeFacts(await skillBootEnvironment().capture(capture))
            const sink = new V2MemorySink(),
              result = await runConversion({ ...input, bootUpgradeFacts: facts }, sink)
            if (['legacy-alias', 'two-node-cycle', 'protocol-residue'].includes(mode))
              expect(result.status).toBe('blocked')
            else {
              expect(result.blocks).toEqual([])
              expect(sink.rows('skills')).toHaveLength(
                mode === 'recursive-husk' ? 0 : mode === 'canonical-alias' ? 2 : 1,
              )
              if (mode === 'multi-version') {
                expect(sink.rows('skill_versions')).toHaveLength(3)
                expect(sink.rows('content_objects')).toHaveLength(0)
              }
            }
            expect((await input.source.readChunk('skills', null, 100)).decodedRows).toEqual(before)
            if (mode === 'recursive-husk')
              expect(existsSync(join(root, 'skills/empty/files/nested/empty'))).toBe(true)
            else if (mode !== 'two-node-cycle')
              expect(readFileSync(join(root, 'skills/owner/files/SKILL.md'))).toEqual(main)
          } finally {
            await input.source.close()
          }
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
      180_000,
    )
  },
  { initialSourceVersion: 'head', resetStrategy: 'truncate' },
)
