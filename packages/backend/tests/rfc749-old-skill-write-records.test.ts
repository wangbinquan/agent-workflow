// RFC-749 — what a start does with the record of a skill write that a v0.19 database had when it was converted.
//
// The conversion gave the skill artifacts of such a record a `recovery` field and took the skill over with the files it
// found. So nothing is left to do for a committed one: it is settled in one round, whatever became of the operation it
// names or of the skill since. Before, a record whose operation had ended early was taken up again at every start and
// once an hour; each time it left a warning and a "retryable" note, and nothing could ever settle it. A version that was
// never committed gives up its own staged files, named by its publication: the recorded path is of the folder the
// installation had then. A record of today's writes has no `recovery` and is finished as before. One that cannot be
// settled yet stays as it is, and the round names it with the reason (RFC-747).
//
// Both owners of such records (Intent, resource packages) run on both places of a skill's content: the files of a single
// machine and the rows of a hosted deployment.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE } from '@/modules/intent/application/journalConvergence'
import {
  composeCrewStationIntentArtifacts,
  composeCrewStationIntentPluginRetention,
} from '@/modules/intent/composition/crewstationArtifacts'
import { intentApplyArtifactCodecs } from '@/modules/intent/infrastructure/intentApplyArtifactCodec'
import { createIntentApplyRecoveryScene } from '@/modules/intent/infrastructure/intentApplyRecovery'
import { reencodeIntentApplyArtifacts } from '@/modules/intent/infrastructure/migration/applyJournalRule'
import { composeCrewStationResourceArtifacts } from '@/modules/resource-catalog/infrastructure/crewstation/crewstationArtifacts'
import {
  skillFilesAbs,
  skillRootAbs,
  skillVersionAbs,
} from '@/modules/resource-catalog/infrastructure/local/skillPaths'
import {
  opCandidateDir,
  opStagedDir,
} from '@/modules/resource-catalog/infrastructure/local/skillTreePublish'
import {
  reencodeBundleApplyArtifacts,
  reencodeBundleApplyReceipt,
} from '@/modules/resource-catalog/infrastructure/migration/bundleAppliesRule'
import { resourcePackageArtifactCodecs } from '@/modules/resource-catalog/infrastructure/resourcePackageArtifactCodec'
import { createDatabaseSkillContent } from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'
import {
  copyTree,
  deleteTree,
  LIVE_TREE,
  readTree,
  stagingTree,
  versionTree,
  writeTree,
} from '@/modules/resource-catalog/infrastructure/skills/databaseSkillTrees'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import { skillStagingPath, skillVersionRelPath } from '@/platform/content/locations/skill'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import type { Logger } from '@/platform/logging/logger'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

import { describeEachProvider } from './helpers/eachProvider'
import { composeStandaloneIntentArtifacts } from './helpers/intentApply'
import { legacyIntentJournal } from './helpers/legacyIntentJournal'
import { composeStandaloneResourcePackageApplyMaintenance } from './helpers/resourceCatalog'
import { objectFixture } from './helpers/rfc370Objects'
import {
  createManagedSkill,
  writeSkillContent,
  type SkillTestContent,
} from './helpers/skillUseCases'

type Owner = 'intent' | 'resource-package'
type Place = 'files' | 'rows'
type OldArtifact = Parameters<typeof legacyIntentJournal>[0][number]

/** What the conversion can leave of the operation that an old record names. */
const OPERATIONS = {
  finished: { phase: 'done', active: 0 },
  'ended early': { phase: 'db-committed', active: 0 },
  'ended before its commit': { phase: 'fs-staged', active: 0 },
  gone: null,
} as const
type Operation = keyof typeof OPERATIONS

const SETTLED = { state: 'committed', error: null, tail: 'complete' }
/** A folder that never exists here: the one an installation had before somebody moved or restored it. */
const ELSEWHERE = join(tmpdir(), 'aw-rfc749-the-folder-it-had-then')

setDefaultTimeout(30_000)
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const markdown = (body: string) => `---\nname: old-skill\ndescription: an old skill\n---\n${body}\n`
function writeSkillMd(directory: string, body: string): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'SKILL.md'), markdown(body))
}

/** Every folder and file below `root`, with the bytes. */
function filesBelow(root: string, relative = ''): Record<string, string> {
  const found: Record<string, string> = {}
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) Object.assign(found, { [`${path}/`]: '' }, filesBelow(root, path))
    else found[path] = readFileSync(join(root, path)).toString('hex')
  }
  return found
}

/** The artifacts as the old releases wrote them: absolute paths of the home they ran in. */
const oldCreation = (home: string, skillId: string, opId: string): OldArtifact => ({
  kind: 'skill-stage',
  skillId,
  opId,
  skillDir: skillRootAbs(home, skillId),
})
const oldVersion = (
  home: string,
  staged: {
    readonly skillId: string
    readonly opId: string | null
    readonly publishId: string
    readonly version: number
  },
): OldArtifact => ({
  kind: 'skill-version-stage',
  staged: {
    skillId: staged.skillId,
    skillName: 'old-skill',
    opId: staged.opId,
    publishId: staged.publishId,
    newVersion: staged.version,
    newHash: 'a'.repeat(64),
    filesDir: skillFilesAbs(home, staged.skillId),
    versionDir: skillVersionAbs(home, staged.skillId, staged.version),
    stagingDir: opStagedDir(skillFilesAbs(home, staged.skillId), staged.publishId),
    noop: null,
  },
})

function writtenResource(artifact: OldArtifact): { resourceType: string; resourceId: string } {
  switch (artifact.kind) {
    case 'plugin-install':
      return { resourceType: 'plugin', resourceId: artifact.pluginId }
    case 'skill-stage':
      return { resourceType: 'skill', resourceId: artifact.skillId }
    case 'skill-version-stage':
      return { resourceType: 'skill', resourceId: artifact.staged.skillId }
  }
}

describeEachProvider('RFC-749 records of old skill writes', (harness) => {
  /** One converted installation, with the production recovery of `owner` over the content in `place`. */
  function installation(owner: Owner, place: Place) {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc749-records-'))
    homes.push(home)
    const pluginsDir = join(home, 'plugins')
    const db = harness.db
    const tables = tablesOf(db)
    const content: SkillTestContent =
      place === 'files' ? { appHome: home } : createDatabaseSkillContent({ db })
    const warnings: string[] = []
    const warn = (message: string, fields?: Record<string, unknown>) => {
      warnings.push(`${message} ${JSON.stringify(fields ?? {})}`)
    }
    const log: Logger = { debug() {}, info() {}, warn, error: warn, child: () => log }

    const hosted = () => {
      const { objects } = objectFixture()
      const fence = {
        current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'instance' }),
        assertHeld: async () => undefined,
      }
      const helper: WorkspaceHelper = {
        async call() {
          throw new Error('these cases install no plugin')
        },
      }
      return composeCrewStationResourceArtifacts({
        db,
        helper,
        objects,
        publications: createHostedObjectPublications({ db, fence, objects }).publications,
        fence,
        locations: { reference: (_owner, path) => path },
        openFile: async () => {
          throw new Error('these cases install no plugin')
        },
        retainedReferences: composeCrewStationIntentPluginRetention(db),
      })
    }
    const intentRounds = () => {
      const artifacts = composeStandaloneIntentArtifacts({
        db,
        appHome: home,
        ...(place === 'files'
          ? {}
          : { content: composeCrewStationIntentArtifacts(hosted().intent).artifactContent }),
      })
      const recovery = createAtomicApplyRecovery([
        createIntentApplyRecoveryScene({ db, log, artifacts }),
      ])
      return () => recovery.converge({ intent: [] })
    }
    const packageRounds = () => {
      const { scene } = composeStandaloneResourcePackageApplyMaintenance({
        db,
        appHome: home,
        pluginsDir,
        log,
        ...(place === 'files' ? {} : { artifacts: hosted().maintenance.resourcePackageRecovery }),
      })
      const recovery = createAtomicApplyRecovery([scene])
      return () => recovery.converge({ 'resource-package': [] })
    }
    const round = owner === 'intent' ? intentRounds() : packageRounds()

    const names = new Map<string, string>()
    let sessionId: string | null = null
    let skillCount = 0

    /** A journal row, prepared artifacts and receipt already in the format the daemon reads. */
    async function insertRecord(
      name: string,
      row: {
        readonly id: string
        readonly state: 'applying' | 'committed'
        readonly preparedArtifactsJson: string
        readonly receiptJson: string | null
        readonly error: string | null
      },
    ): Promise<void> {
      names.set(row.id, name)
      if (owner === 'resource-package') {
        await insertOne(db, tables.resourceBundleApplies, {
          ...row,
          scope: 'package',
          key: row.id,
          actorUserId: 'owner',
          createdAt: 1,
          updatedAt: 1,
        })
        return
      }
      if (sessionId === null) {
        sessionId = ulid()
        await insertOne(db, tables.intentSessions, {
          id: sessionId,
          ownerUserId: 'owner',
          createdAt: 1,
          updatedAt: 1,
        })
      }
      await insertOne(db, tables.intentApplyJournal, {
        ...row,
        sessionId,
        clientMutationId: row.id,
        draftId: row.id,
        draftHash: 'draft-hash',
        createdAt: 1,
        updatedAt: 1,
      })
    }

    return {
      home,
      pluginsDir,
      tables,
      warnings,
      /** A skill with `versions` saved versions, written the way a save writes them. */
      async skill(versions: number): Promise<string> {
        const name = `old-skill-${++skillCount}`
        const input = { name, description: 'an old skill', frontmatterExtra: {} }
        const skill = await createManagedSkill(db, content, { ...input, bodyMd: 'version 1' })
        for (let version = 2; version <= versions; version++)
          await writeSkillContent(db, content, skill.id, { bodyMd: `version ${version}` })
        return skill.id
      },
      /** The rows and the content of a skill are gone; a record of it can still be there. */
      async forgetSkill(skillId: string): Promise<void> {
        await db.delete(tables.skillVersions).where(eq(tables.skillVersions.skillId, skillId))
        await db.delete(tables.skills).where(eq(tables.skills.id, skillId))
        await db
          .delete(tables.skillContentEntries)
          .where(eq(tables.skillContentEntries.skillId, skillId))
        rmSync(skillRootAbs(home, skillId), { recursive: true, force: true })
      },
      async operation(
        kind: 'reserve' | 'version-write',
        skillId: string,
        version: number,
        operation: Operation,
      ): Promise<string> {
        const opId = ulid()
        const left = OPERATIONS[operation]
        if (left !== null)
          await insertOne(db, tables.skillOperations, {
            opId,
            skillId,
            kind,
            ...left,
            targetVersion: version,
            createdAt: 1,
          })
        return opId
      },
      /** The staged files of a version nobody committed. */
      async stage(skillId: string, publishId: string): Promise<void> {
        if (place === 'files') {
          writeSkillMd(opStagedDir(skillFilesAbs(home, skillId), publishId), 'never committed')
          return
        }
        await harness.session.transaction((tx) =>
          writeTree(
            tx,
            skillId,
            stagingTree(publishId),
            [{ path: 'SKILL.md', bytes: Buffer.from(markdown('never committed')) }],
            1,
          ),
        )
      },
      /** Content a skill has although no row says so. */
      async contentWithoutRows(skillId: string, version: number, live: boolean): Promise<void> {
        const body = `version ${version}`
        if (place === 'files') {
          if (live) writeSkillMd(skillFilesAbs(home, skillId), body)
          writeSkillMd(skillVersionAbs(home, skillId, version), body)
          return
        }
        const files = [{ path: 'SKILL.md', bytes: Buffer.from(markdown(body)) }]
        await harness.session.transaction(async (tx) => {
          if (live) await writeTree(tx, skillId, LIVE_TREE, files, 1)
          await writeTree(tx, skillId, versionTree(version), files, 1)
        })
      },
      /** The record as the old release wrote it, taken through the conversion's own rewriting. */
      async oldRecord(
        name: string,
        state: 'applying' | 'committed',
        artifacts: readonly OldArtifact[],
        options: { readonly receiptLists?: 'the write' | 'another write' } = {},
      ): Promise<string> {
        const id = ulid()
        const error =
          state === 'committed' ? 'retryable: committed roll-forward incomplete: an old note' : null
        if (owner === 'intent') {
          await insertRecord(name, {
            id,
            state,
            preparedArtifactsJson: reencodeIntentApplyArtifacts(legacyIntentJournal(artifacts)),
            receiptJson: state === 'committed' ? '{"applied":[]}' : null,
            error,
          })
          return id
        }
        const applied = artifacts.map((artifact) => ({
          opId: ulid(),
          ...writtenResource(artifact),
          action: 'update',
          name: 'an old resource',
        }))
        const receipt = reencodeBundleApplyReceipt(
          state === 'committed' ? JSON.stringify({ journalId: id, applied }) : null,
        )
        await insertRecord(name, {
          id,
          state,
          preparedArtifactsJson: reencodeBundleApplyArtifacts(JSON.stringify(artifacts), receipt),
          receiptJson:
            options.receiptLists === 'another write'
              ? JSON.stringify({ journalId: id, applied: [] })
              : receipt,
          error,
        })
        return id
      },
      /** Version 2 of a skill as a crash right after the commit leaves it: written, but not published yet. */
      async crashAfterCommit(name: string, skillId: string): Promise<void> {
        const id = ulid()
        const operationId = ulid()
        const live = skillFilesAbs(home, skillId)
        const snapshot = skillVersionAbs(home, skillId, 2)
        if (place === 'files') {
          cpSync(live, opStagedDir(live, operationId), { recursive: true })
          renameSync(snapshot, opCandidateDir(snapshot, operationId))
          rmSync(live, { recursive: true })
          cpSync(skillVersionAbs(home, skillId, 1), live, { recursive: true })
        } else
          await harness.session.transaction(async (tx) => {
            await copyTree(tx, skillId, versionTree(2), stagingTree(operationId), 1)
            await deleteTree(tx, skillId, versionTree(2))
            await copyTree(tx, skillId, versionTree(1), LIVE_TREE, 1)
          })
        const artifact = {
          kind: 'skill-version-stage' as const,
          operationId,
          skillId,
          version: 2,
          stagingDirectory:
            place === 'files'
              ? opStagedDir(live, operationId)
              : skillStagingPath(skillId, operationId),
          versionDirectory: place === 'files' ? snapshot : skillVersionRelPath(skillId, 2),
        }
        const applied = [
          { operationId, resourceType: 'skill', resourceId: skillId, action: 'update', name: '' },
        ]
        await insertRecord(name, {
          id,
          state: 'committed',
          preparedArtifactsJson:
            owner === 'intent'
              ? intentApplyArtifactCodecs.encode([artifact])
              : resourcePackageArtifactCodecs.encode([{ ...artifact, publishId: ulid() }]),
          receiptJson: JSON.stringify({ journalId: id, applied }),
          error: null,
        })
      },
      async rounds(count: number) {
        const answers = []
        for (let index = 0; index < count; index++) answers.push(await round())
        return answers
      },
      /** State, note and tail of every record, by the name the case gave it. */
      async records() {
        const journal =
          owner === 'intent' ? tables.intentApplyJournal : tables.resourceBundleApplies
        const claims = await db.select().from(tables.atomicApplyClaims)
        const rows = await db
          .select({ id: journal.id, state: journal.state, error: journal.error })
          .from(journal)
        return Object.fromEntries(
          rows.map(({ id, state, error }) => [
            names.get(id),
            { state, error, tail: claims.find((claim) => claim.journalId === id)?.tailState },
          ]),
        )
      },
      /** Everything that settling a record must leave alone. */
      async contents() {
        const entries = await db
          .selectDistinct({
            skillId: tables.skillContentEntries.skillId,
            tree: tables.skillContentEntries.tree,
          })
          .from(tables.skillContentEntries)
        const trees: Record<string, string> = {}
        for (const { skillId, tree } of entries)
          for (const file of await readTree(db, skillId, tree))
            trees[`${skillId} ${tree} ${file.path}`] = Buffer.from(file.bytes).toString('hex')
        return {
          files: filesBelow(home),
          trees,
          skills: await db.select().from(tables.skills).orderBy(tables.skills.id),
          versions: await db.select().from(tables.skillVersions).orderBy(tables.skillVersions.id),
          operations: await db
            .select()
            .from(tables.skillOperations)
            .orderBy(tables.skillOperations.opId),
          locks: await db.select().from(tables.skillOperationLocks),
        }
      },
    }
  }

  for (const owner of ['intent', 'resource-package'] as const)
    for (const place of ['files', 'rows'] as const)
      describe(`${owner}, skills kept as ${place}`, () => {
        test('committed records are settled in one round, whatever became of the operation they name', async () => {
          const world = installation(owner, place)
          const expected: Record<string, typeof SETTLED> = {}
          for (const operation of ['finished', 'ended early', 'gone'] as const) {
            const created = await world.skill(1)
            const creation = await world.operation('reserve', created, 1, operation)
            await world.oldRecord(`creation, operation ${operation}`, 'committed', [
              oldCreation(world.home, created, creation),
            ])
            const updated = await world.skill(2)
            const write = await world.operation('version-write', updated, 2, operation)
            await world.oldRecord(`version, operation ${operation}`, 'committed', [
              oldVersion(world.home, {
                skillId: updated,
                opId: write,
                publishId: ulid(),
                version: 2,
              }),
            ])
            expected[`creation, operation ${operation}`] = SETTLED
            expected[`version, operation ${operation}`] = SETTLED
          }
          // The first version inside a creation was recorded without an operation.
          const first = await world.skill(1)
          await world.oldRecord('version that names no operation', 'committed', [
            oldVersion(world.home, { skillId: first, opId: null, publishId: ulid(), version: 1 }),
          ])
          expected['version that names no operation'] = SETTLED
          const before = await world.contents()

          expect(await world.rounds(3)).toEqual([
            { failed: 0, rolledForward: 7 },
            { failed: 0, rolledForward: 0 },
            { failed: 0, rolledForward: 0 },
          ])
          expect(world.warnings).toEqual([])
          expect(await world.records()).toEqual(expected)
          expect(await world.contents()).toEqual(before)
        })

        test('committed records are settled although the skill was changed again or deleted since', async () => {
          const world = installation(owner, place)
          const changed = await world.skill(3)
          const deleted = await world.skill(2)
          for (const [name, skillId] of [
            ['changed', changed],
            ['deleted', deleted],
          ] as const) {
            const creation = await world.operation('reserve', skillId, 1, 'finished')
            await world.oldRecord(`creation of a ${name} skill`, 'committed', [
              oldCreation(world.home, skillId, creation),
            ])
            const write = await world.operation('version-write', skillId, 2, 'finished')
            await world.oldRecord(`version of a ${name} skill`, 'committed', [
              oldVersion(world.home, { skillId, opId: write, publishId: ulid(), version: 2 }),
            ])
          }
          await world.forgetSkill(deleted)
          const before = await world.contents()

          expect(await world.rounds(2)).toEqual([
            { failed: 0, rolledForward: 4 },
            { failed: 0, rolledForward: 0 },
          ])
          expect(world.warnings).toEqual([])
          expect(await world.records()).toEqual({
            'creation of a changed skill': SETTLED,
            'version of a changed skill': SETTLED,
            'creation of a deleted skill': SETTLED,
            'version of a deleted skill': SETTLED,
          })
          expect(await world.contents()).toEqual(before)
        })

        for (const [where, recordedHome] of [
          ['this folder', (home: string) => home],
          ['the folder it had then', () => ELSEWHERE],
        ] as const)
          test(`records written in ${where}: an uncommitted creation keeps its files, an uncommitted version gives up only its own staged ones`, async () => {
            const world = installation(owner, place)
            const recorded = recordedHome(world.home)
            const created = ulid()
            await world.contentWithoutRows(created, 1, true)
            const uncommitted = 'ended before its commit'
            const creation = await world.operation('reserve', created, 1, uncommitted)
            await world.oldRecord('uncommitted creation', 'applying', [
              oldCreation(recorded, created, creation),
            ])
            const updated = await world.skill(1)
            await world.contentWithoutRows(updated, 2, false)
            await world.stage(updated, ulid())
            const opId = await world.operation('version-write', updated, 2, uncommitted)
            const committed = await world.skill(2)
            const write = await world.operation('version-write', committed, 2, 'finished')
            await world.oldRecord('committed version', 'committed', [
              oldVersion(recorded, {
                skillId: committed,
                opId: write,
                publishId: ulid(),
                version: 2,
              }),
            ])
            const before = await world.contents()
            const publishId = ulid()
            await world.stage(updated, publishId)
            expect(await world.contents()).not.toEqual(before)
            await world.oldRecord('uncommitted version', 'applying', [
              oldVersion(recorded, { skillId: updated, opId, publishId, version: 2 }),
            ])

            expect(await world.rounds(2)).toEqual([
              { failed: 2, rolledForward: 1 },
              { failed: 0, rolledForward: 0 },
            ])
            expect(world.warnings).toEqual([])
            const abandoned = {
              state: 'failed',
              error:
                owner === 'intent'
                  ? 'daemon-restart before commit'
                  : 'converged: crashed before commit',
            }
            expect(await world.records()).toMatchObject({
              'uncommitted creation': abandoned,
              'uncommitted version': abandoned,
              'committed version': SETTLED,
            })
            expect(await world.contents()).toEqual(before)
          })

        test('a write of today that crashed right after its commit is still published', async () => {
          const world = installation(owner, place)
          const skillId = await world.skill(2)
          const { files, trees } = await world.contents()
          await world.crashAfterCommit('crashed write', skillId)
          const crashed = await world.contents()
          expect({ files: crashed.files, trees: crashed.trees }).not.toEqual({ files, trees })

          expect(await world.rounds(2)).toEqual([
            { failed: 0, rolledForward: 1 },
            { failed: 0, rolledForward: 0 },
          ])
          expect(world.warnings).toEqual([])
          expect(await world.records()).toEqual({ 'crashed write': SETTLED })
          const after = await world.contents()
          expect({ files: after.files, trees: after.trees }).toEqual({ files, trees })
        })

        if (owner === 'resource-package')
          test('a receipt that does not list the old write does not hold its record up', async () => {
            const world = installation(owner, place)
            const skillId = await world.skill(2)
            const write = await world.operation('version-write', skillId, 2, 'finished')
            await world.oldRecord(
              'package',
              'committed',
              [oldVersion(world.home, { skillId, opId: write, publishId: ulid(), version: 2 })],
              { receiptLists: 'another write' },
            )

            expect(await world.rounds(1)).toEqual([{ failed: 0, rolledForward: 1 }])
            expect(world.warnings).toEqual([])
            expect(await world.records()).toEqual({ package: SETTLED })
          })

        if (place === 'files')
          test('a plugin in the same record is still looked for: the record waits until its files are back', async () => {
            const world = installation(owner, place)
            const skillId = await world.skill(2)
            const write = await world.operation('version-write', skillId, 2, 'finished')
            const pluginId = ulid()
            const generationId = ulid()
            const generationDir = join(world.pluginsDir, pluginId, 'generations', generationId)
            await insertOne(harness.db, world.tables.plugins, {
              id: pluginId,
              name: 'old-plugin',
              spec: 'file:///old-plugin',
              sourceKind: 'file',
              cachedPath: generationDir,
              installedAt: 1,
            })
            const record = await world.oldRecord('skill and plugin', 'committed', [
              oldVersion(world.home, { skillId, opId: write, publishId: ulid(), version: 2 }),
              { kind: 'plugin-install', pluginId, generationId, generationDir },
            ])

            const message = `${owner === 'intent' ? 'intent-apply' : owner}-plugin-publication-missing:${pluginId}`
            const waits = {
              failed: 0,
              rolledForward: 0,
              failure: { piece: `${owner} ${record}`, code: 'job-failed', message },
            }
            expect(await world.rounds(2)).toEqual([waits, waits])
            // In each round Intent warns of the plugin and of the record, a package of the record alone.
            expect(world.warnings).toHaveLength(owner === 'intent' ? 4 : 2)
            for (const warning of world.warnings) expect(warning).toContain(message)
            expect((await world.records())['skill and plugin']).toMatchObject({
              state: 'committed',
              error:
                owner === 'intent'
                  ? INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE
                  : `retryable: committed roll-forward incomplete: ${message}`,
            })

            mkdirSync(generationDir, { recursive: true })
            expect(await world.rounds(1)).toEqual([{ failed: 0, rolledForward: 1 }])
            expect(await world.records()).toEqual({ 'skill and plugin': SETTLED })
          })
      })
})
