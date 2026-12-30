// RFC-223 PR-5 — an old DB and its skills tree are one restore generation; restore validates before it replaces.
// RFC-715: the restore use case moved from `platform/persistence/sqlite/systemProviderRestore.ts` into System
// Operations (`infrastructure/local/sqliteRestoreGeneration.ts`): it builds a NEW generation directory, swaps
// config and skills by parking the live ones under the operation's `work/previous/` (rollback), and the owners'
// restore normalization participant replaced the platform's direct task suspension.
// RFC-717: the skills payload check, stage, swap and rollback are Resource Catalog's skills archive member and the
// worktree reconstruction Task Execution's member; the locks below follow them there.
import { expect, test } from 'bun:test'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { validateBackupForStage } from '@/platform/persistence/sqlite/systemProviderRestore'
import {
  coldRestoreForTest,
  doorArchiveAdmission,
  doorPayloadCheck,
} from './helpers/restoreOperations'
import { liveSqlitePath } from './helpers/restoreLiveHome'
import { tarGz } from '@/platform/persistence/archive'
import { openDb } from './helpers/sqliteDatabase'
import { bootImplementation, bootDeclaration, expectBootOrder } from './helpers/daemonProgramSource'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
const source = (path: string) => readFileSync(resolve(import.meta.dir, '../src', path), 'utf8')
test('normal skill recovery remains fail-closed before consumers', () => {
  const graph = readDaemonGraphSource()
  expectBootOrder([
    'skill-operation-recovery',
    'skill-availability-gate',
    'skill-live-files',
    'fusion-resource-seed',
    'task-execution-recovery',
    'fusion-decision-recovery',
  ])
  for (const [id, call] of [
    ['skill-operation-recovery', 'recoverOperations'],
    ['skill-availability-gate', 'activateAvailabilityGate'],
  ] as const) {
    expect(bootDeclaration(id)).toMatchObject({ phase: 'prepare', failure: 'fail-closed' })
    const body = bootImplementation(graph, id)
    expect(body).toContain(`skillCatalogBoot.${call}()`)
    expect(body).not.toContain('catch')
  }
})
test('restore classifies the recorded contract before opening the active provider', () => {
  const main = source('main.ts'),
    start = main.indexOf("case 'restore':")
  // RFC-427: the active provider is opened inside bootstrap's composeRestoreCommandOperations. (The assertion this
  // replaces searched for `classifyRestoreArtifact(artifact)`, which the multi-line call never contained, so it held
  // vacuously; both indices are now required to be found.)
  // RFC-715: the operation verbs (`restore status | resume | rollback | cancel`) name no artifact; their branch opens
  // the provider and leaves the case before an artifact is parsed. The artifact path still classifies first.
  const verbs = main.indexOf('if (isRestoreOperationVerb(verb))', start)
  const artifactPath = main.indexOf('parseRestoreArguments(Bun.argv.slice(3))', start)
  expect(verbs).toBeGreaterThan(start)
  expect(artifactPath).toBeGreaterThan(verbs)
  expect(main.slice(verbs, artifactPath)).toContain('break')
  const classify = main.indexOf('classifyRestoreArtifact(', artifactPath)
  // RFC-716: the artifact path hands the classification's door verifier to the restore operations (one read).
  const open = main.indexOf('composeRestoreCommandOperations(artifactVerifier)', artifactPath)
  expect(classify).toBeGreaterThan(artifactPath)
  expect(open).toBeGreaterThan(classify)
  expect(source('bootstrap/commandBootstraps.ts')).toContain(
    'resolveDatabaseProviderRuntimeForRestore(',
  )
  // RFC-739: what an old backup is offered instead of a restore is the command's own (`rfc739-command-dispatch.test.ts`
  // has its behaviour); the entry root hands it the classification and the switch.
  const conversion = main.indexOf('await restoreLegacyBackup(', artifactPath)
  expect(conversion).toBeGreaterThan(artifactPath)
  expect(classify).toBeGreaterThan(conversion)
  expect(source('cli/restoreLegacy.ts')).toContain('composeSwitchCommand().restoreBackup(')
  // RFC-739: the classification and the switch live in System Operations; `bootstrap/` hands them the conversion rules.
  const classification = source(
    'modules/system-operations/infrastructure/local/restoreArtifactClassification.ts',
  )
  expect(classification).toContain('manifest.database.schemaDigest')
  expect(classification).toContain('restore-artifact-contract-unsupported')
  // An old backup is brought to the last structure of its epoch with the key of this installation.
  expect(source('modules/system-operations/composition/localEpochSwitch.ts')).toContain(
    'bootUpgradeEnvironment: material.bootUpgradeEnvironment({\n        installationRoot: appHome,',
  )
})
test('same-epoch restore validates before it replaces and retains current recovery without legacy repair', () => {
  const platform = source('platform/persistence/sqlite/systemProviderRestore.ts')
  expect(platform).not.toContain('runSkillIdentityMigrationBarrier')
  expect(platform).not.toContain('postOpenRecovery')
  // RFC-749: the platform asks the floor of the release and names no command of it; that a backup of the previous format is
  // refused, and with which words: `rfc749-older-backups.test.ts`.
  expect(platform).toContain('return upgradableFrom(schemaHistory, null)')
  // RFC-715: the platform no longer writes business tables during a restore.
  expect(platform).not.toContain('UPDATE tasks')
  const restore = source(
    'modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts',
  )
  const inspect = restore.slice(
    restore.indexOf('const inspect = async'),
    restore.indexOf('const adapter:'),
  )
  expect(inspect).toContain('verifyPortableDatabasePayload(')
  expect(inspect).toContain('await checkSkillsPayload(')
  // RFC-717: the door (`validate`) binds the same skills member check into the platform's door.
  const door = restore.slice(restore.indexOf('async validate('), restore.indexOf('async stage('))
  expect(door).toContain('checkSkillsPayload(extracted, incomingDb, options, refusal)')
  const stage = restore.slice(
    restore.indexOf('async stage('),
    restore.indexOf('async replaceStep('),
  )
  // Every check precedes the new generation directory and its publication.
  expect(stage.indexOf('await inspect(')).toBeGreaterThan(-1)
  expect(stage.indexOf('await inspect(')).toBeLessThan(
    stage.indexOf('copyFileSync(facts.incomingDb'),
  )
  expect(stage.indexOf('copyFileSync(facts.incomingDb')).toBeLessThan(
    stage.indexOf('renameSync(temporary, generationDirectory('),
  )
  // The live skills tree is parked for rollback, never deleted, before the staged one moves in (RFC-717: by the skills
  // archive member the replacement step calls).
  const replace = restore.slice(
    restore.indexOf('async replaceStep('),
    restore.indexOf('async verify('),
  )
  expect(replace).toContain('await input.members.skills.swap(staged, previous, appHome)')
  const members = source('modules/resource-catalog/infrastructure/local/archiveMembers.ts')
  const swap = members.slice(members.indexOf('async swap('), members.indexOf('async rollback('))
  expect(swap.indexOf('renameSync(live, parked)')).toBeGreaterThan(-1)
  expect(swap.indexOf('renameSync(live, parked)')).toBeLessThan(
    swap.indexOf('rmSync(live, { recursive: true, force: true })'),
  )
  // Steps run in this order; verification (openDb, then the owners' participants) follows the pointer switch.
  expect(restore).toContain(
    "replaceSteps: ['config-swapped', 'skills-swapped', 'pointer-retained', 'pointer-written']",
  )
  const verify = restore.slice(restore.indexOf('async verify('), restore.indexOf('async cleanup('))
  expect(verify.indexOf('openDb(input.liveSchema, {')).toBeGreaterThan(-1)
  expect(verify.indexOf('openDb(input.liveSchema, {')).toBeLessThan(
    verify.indexOf('participant.normalize('),
  )
  expect(verify).toContain('input.members.worktrees.reconstruct(')
  expect(verify.indexOf('participant.normalize(')).toBeLessThan(
    verify.indexOf('input.members.worktrees.reconstruct('),
  )
  expect(verify).not.toContain('UPDATE tasks')
})
test('old identity, alias and filesystem outcomes remain converter tests', () => {
  const cases = readFileSync(resolve(import.meta.dir, 'skill-identity-migration.test.ts'), 'utf8')
  for (const name of [
    'canonical-alias',
    'husk-alias',
    'symlink-skills-root',
    'protocol-residue',
    'similar-support-name',
    'multi-version',
    'missing-root',
  ])
    expect(cases).toContain(name)
  expect(cases).toContain('runConversion(')
  expect(cases).toContain('before.decodedRows')
})

async function nativeArtifact(root: string, skillRows: boolean) {
  const staging = join(root, 'artifact')
  mkdirSync(staging)
  const db = createSqliteBaseline()
  try {
    if (skillRows)
      db.exec("INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')")
    writeFileSync(join(staging, 'db.sqlite'), db.serialize())
  } finally {
    db.close()
  }
  const artifact = join(root, 'backup.tar.gz')
  await tarGz(staging, artifact)
  return artifact
}
test('epoch-2 skill rows without a skills payload are refused by cold and staged restore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc223-native-refusal-'))
  try {
    const artifact = await nativeArtifact(root, true)
    const appHome = join(root, 'home')
    await expect(
      validateBackupForStage(artifact, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
      }),
    ).rejects.toThrow(
      'stage refused: backup contains skill rows but no matching skills filesystem payload',
    )
    // RFC-715: a cold restore passes the same door validation as a staged one and keeps its own wording.
    await expect(
      coldRestoreForTest(artifact, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        noSafetyBackup: true,
      }),
    ).rejects.toThrow(
      'restore refused: backup contains skill rows but no matching skills filesystem payload',
    )
    expect(existsSync(join(appHome, 'databases'))).toBeFalse()
    expect(existsSync(join(appHome, 'restore-operations'))).toBeFalse()
    expect(existsSync(join(appHome, 'database-generation.json'))).toBeFalse()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('an empty epoch-2 DB-only restore clears the prior live skills generation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc223-native-empty-'))
  try {
    const artifact = await nativeArtifact(root, false)
    const appHome = join(root, 'home')
    mkdirSync(join(appHome, 'skills/prior/files'), { recursive: true })
    writeFileSync(join(appHome, 'skills/prior/files/SKILL.md'), 'old generation')
    const restored = await coldRestoreForTest(artifact, {
      schemaHistory: persistenceSchemaBinding.history,
      appHome,
      noSafetyBackup: true,
    })
    expect(existsSync(join(appHome, 'skills/prior'))).toBeFalse()
    expect(restored.restored.skills).toBeTrue()
    expect(existsSync(join(appHome, 'skills'))).toBeTrue()
    // RFC-715: the prior tree is parked with the operation (rollback), not deleted.
    expect(
      readFileSync(
        join(
          appHome,
          'restore-operations',
          restored.operation.payload.operationId,
          'work/previous/skills/prior/files/SKILL.md',
        ),
        'utf8',
      ),
    ).toBe('old generation')
    const db = openDb({ path: liveSqlitePath(appHome) })
    try {
      expect(db.$client.query('SELECT id FROM skills').all()).toEqual([])
    } finally {
      db.$client.close()
    }
    expect(existsSync(join(appHome, 'database-generation.json'))).toBeTrue()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
