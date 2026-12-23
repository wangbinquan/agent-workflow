// RFC-717 (RFC-294 W9-E, third batch) — the archive members as their owners' participants: what changed on purpose.
//
//   D2  a restore interrupted inside the worktree step resumes by REDOING the worktree it left half-built (it used to
//       be skipped as "already present" and verified with part of the overlay missing); a worktree that existed before
//       the restore is never touched and is reported in the result's `worktreesSkipped`;
//   D3  `restore rollback` parks the worktrees the restore reconstructed under `restore-operations/<op>/
//       rolled-back-worktrees/<taskId>/` and unregisters them from the mirror (they used to stay in place and in
//       `git worktree list`); the journal records `worktreesParked`;
//   AC-6 the restore door refuses an archive with skill rows and no `skills/` tree on BOTH engines (PostgreSQL used to
//       accept it and restore an empty tree); `--skip-integrity-check` admits it on both (SQLite used to refuse it
//       regardless);
//   AC-5 relative symbolic links inside a skill stay relative through the backup, the raw copies and the restore (they
//       used to be rewritten into absolute paths into the source home).
// The member byte oracle (everything else is unchanged) is `rfc717-archive-member-oracle.test.ts`.
import { afterAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { extractTarGz, tarGz } from '@/platform/persistence/archive'
import { createBackup, rawCopy } from './helpers/backups'
import {
  applyDueRestoreForTest,
  coldRestoreForTest,
  failAt,
  restoreOperationsForTest,
  stageRestoreForTest,
} from './helpers/restoreOperations'
import {
  git,
  mirrorRepository,
  seedTask,
  seedWorkflow,
  sqliteSourceHome,
  taskWorktree,
  worktreeList,
} from './helpers/archiveMemberFixtures'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { createSqliteRestoreGeneration } from '@/modules/system-operations/infrastructure/local/sqliteRestoreGeneration'
import { createPostgresqlRestoreGeneration } from '@/modules/system-operations/infrastructure/postgresqlRestoreGeneration'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'

const roots: string[] = []
const temp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const T1 = '01J71700000000000000000001'
const T2 = '01J71700000000000000000002'
const COLD = { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false }

/** A backup (with worktrees) of a source home holding two running tasks, each with a worktree on the mirror. */
async function worktreeBackup(root: string) {
  const source = join(root, 'source')
  const db = sqliteSourceHome(source)
  const repoPath = await mirrorRepository(root)
  await seedWorkflow(db)
  const first = await taskWorktree(root, repoPath, T1, 'FIRST\n')
  const second = await taskWorktree(root, repoPath, T2, 'SECOND\n')
  await seedTask(db, {
    id: T1,
    status: 'running',
    repoPath,
    worktreePath: first.path,
    branch: first.branch,
  })
  await seedTask(db, {
    id: T2,
    status: 'running',
    repoPath,
    worktreePath: second.path,
    branch: second.branch,
  })
  const backup = await createBackup({
    contract: getLogicalSchemaContract(),
    db,
    appHome: source,
    includeWorktrees: true,
  })
  db.$client.close()
  return { backup, repoPath, first, second }
}

async function lose(repoPath: string, path: string): Promise<void> {
  rmSync(path, { recursive: true, force: true })
  await git(repoPath, ['worktree', 'prune'])
}

const real = (path: string) => realpathSync(path)
/** `real` for a path that may be gone (a worktree git still lists after it was moved away). */
const realOrGone = (path: string) =>
  existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path))

describe('RFC-717 D2: a restore interrupted inside the worktree step redoes the half-built worktree', () => {
  test('the resume rebuilds the overlay; a worktree that existed before the restore is skipped and untouched', async () => {
    const root = temp('rfc717-d2-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    // T2's worktree exists before the restore, with the user's later edit: it must never be overwritten.
    writeFileSync(join(second.path, 'file.txt'), 'EDITED AFTER THE BACKUP\n')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    // The first drive dies inside the worktree step: after `git worktree add`, before the captured overlay.
    await expect(
      restoreOperationsForTest({
        appHome: home,
        noSafetyBackup: true,
        checkpoint: failAt(new Set(['restore-worktree-added'])),
      }).request({ artifactPath: backup.path, mode: 'cold', options: COLD }),
    ).rejects.toThrow('test failure injected at restore-worktree-added')
    // Half-built: the base checkout only (no untracked file, the tracked file unmodified).
    expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('base\n')
    expect(existsSync(join(first.path, 'untracked.txt'))).toBeFalse()
    const failed = (await restoreOperationsForTest({ appHome: home }).status()).operation!
    expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
    const resumed = await restoreOperationsForTest({ appHome: home, noSafetyBackup: true }).resume(
      failed.payload.operationId,
    )
    expect(resumed.payload.status).toBe('verified')
    expect(resumed.payload.result?.worktreesReconstructed).toBe(1)
    expect(resumed.payload.result?.worktreesSkipped).toEqual([
      { taskId: T2, reason: 'worktree already present (not overwritten)' },
    ])
    // Complete: the overlay is there, exactly as captured.
    expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('FIRST\n')
    expect(readFileSync(join(first.path, 'untracked.txt'), 'utf8')).toBe(`NEW ${T1}\n`)
    expect(readdirSync(join(first.path, 'data')).sort()).toEqual(
      Array.from({ length: 8 }, (_, i) => `f${i}.txt`).sort(),
    )
    expect(lstatSync(join(first.path, 'bin', 'run.sh')).mode & 0o777).toBe(0o755)
    expect(
      (await git(first.path, ['status', '--porcelain', '--untracked-files=all'])).trimEnd(),
    ).toBe(
      [
        ' M file.txt',
        '?? bin/run.sh',
        ...Array.from({ length: 8 }, (_, i) => `?? data/f${i}.txt`),
        '?? untracked.txt',
      ].join('\n'),
    )
    // Never touched: the pre-existing worktree keeps the user's edit.
    expect(readFileSync(join(second.path, 'file.txt'), 'utf8')).toBe('EDITED AFTER THE BACKUP\n')
    // Registered exactly once each.
    expect((await worktreeList(repoPath)).map(real).sort()).toEqual(
      [repoPath, first.path, second.path].map(real).sort(),
    )
  }, 180_000)

  test('a resume after the worktree was completed counts it and does nothing again', async () => {
    const root = temp('rfc717-d2-done-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    await lose(repoPath, second.path)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    // Both worktrees are rebuilt, then the drive dies before the recovery event (the next verification step).
    await expect(
      restoreOperationsForTest({
        appHome: home,
        noSafetyBackup: true,
        checkpoint: async (point) => {
          if (point === 'restore-worktree-added' && existsSync(join(first.path, 'untracked.txt')))
            throw new Error('test failure injected after the first worktree')
        },
      }).request({ artifactPath: backup.path, mode: 'cold', options: COLD }),
    ).rejects.toThrow('test failure injected after the first worktree')
    writeFileSync(join(first.path, 'after-first-attempt.txt'), 'kept\n')
    const failed = (await restoreOperationsForTest({ appHome: home }).status()).operation!
    const resumed = await restoreOperationsForTest({ appHome: home, noSafetyBackup: true }).resume(
      failed.payload.operationId,
    )
    expect(resumed.payload.result?.worktreesReconstructed).toBe(2)
    expect(resumed.payload.result?.worktreesSkipped).toBeUndefined()
    // The completed worktree was not redone (a file written after its completion is still there).
    expect(readFileSync(join(first.path, 'after-first-attempt.txt'), 'utf8')).toBe('kept\n')
    expect(readFileSync(join(second.path, 'file.txt'), 'utf8')).toBe('SECOND\n')
  }, 180_000)

  // Implementation gate S1: starting a worktree again drops the `.done` an earlier attempt wrote for it. Without that, a
  // worktree completed once, lost, and left half-built by a later attempt was counted as done by the next one.
  test('a completed worktree lost again and left half-built by a later attempt is redone, not counted', async () => {
    const root = temp('rfc717-d2-stale-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    await lose(repoPath, second.path)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    // Attempt 1 completes the first worktree (started and done), then dies inside the second one's step.
    await expect(
      restoreOperationsForTest({
        appHome: home,
        noSafetyBackup: true,
        checkpoint: async (point) => {
          if (point === 'restore-worktree-added' && existsSync(join(first.path, 'untracked.txt')))
            throw new Error('test failure injected inside the second worktree')
        },
      }).request({ artifactPath: backup.path, mode: 'cold', options: COLD }),
    ).rejects.toThrow('test failure injected inside the second worktree')
    const operationId = (await restoreOperationsForTest({ appHome: home }).status()).operation!
      .payload.operationId
    // The completed worktree is lost again; attempt 2 dies right after its `git worktree add`.
    await lose(repoPath, first.path)
    await expect(
      restoreOperationsForTest({
        appHome: home,
        noSafetyBackup: true,
        checkpoint: failAt(new Set(['restore-worktree-added'])),
      }).resume(operationId),
    ).rejects.toThrow('test failure injected at restore-worktree-added')
    expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('base\n')
    expect(existsSync(join(first.path, 'untracked.txt'))).toBeFalse()
    // Attempt 3 redoes it: the overlay is complete.
    const resumed = await restoreOperationsForTest({ appHome: home, noSafetyBackup: true }).resume(
      operationId,
    )
    expect(resumed.payload.status).toBe('verified')
    expect(resumed.payload.result?.worktreesReconstructed).toBe(2)
    expect(resumed.payload.result?.worktreesSkipped).toBeUndefined()
    expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('FIRST\n')
    expect(readFileSync(join(first.path, 'untracked.txt'), 'utf8')).toBe(`NEW ${T1}\n`)
    expect(readFileSync(join(second.path, 'file.txt'), 'utf8')).toBe('SECOND\n')
    expect((await worktreeList(repoPath)).map(real).sort()).toEqual(
      [repoPath, first.path, second.path].map(real).sort(),
    )
  }, 180_000)
})

describe('RFC-717 D3: a SQLite rollback parks the worktrees the restore reconstructed', () => {
  test('parked under the operation, gone from the mirror list; a pre-existing worktree is untouched', async () => {
    const root = temp('rfc717-d3-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    writeFileSync(join(second.path, 'file.txt'), 'EDITED AFTER THE BACKUP\n')
    const home = join(root, 'home')
    mkdirSync(join(home, 'skills', 'before'), { recursive: true })
    const restored = await coldRestoreForTest(backup.path, { appHome: home, noSafetyBackup: true })
    const operationId = restored.operation.payload.operationId
    expect(restored.operation.payload.result?.worktreesReconstructed).toBe(1)
    expect(existsSync(join(first.path, 'untracked.txt'))).toBeTrue()
    // A user edit after the restore travels with the parked worktree.
    writeFileSync(join(first.path, 'edited-after-restore.txt'), 'mine\n')
    const rolledBack = await restoreOperationsForTest({ appHome: home }).rollback(operationId)
    expect(rolledBack.payload.status).toBe('rolled-back')
    expect(rolledBack.payload.worktreesParked).toEqual([T1])
    const parked = join(home, 'restore-operations', operationId, 'rolled-back-worktrees', T1)
    expect(existsSync(first.path)).toBeFalse()
    expect(readFileSync(join(parked, 'file.txt'), 'utf8')).toBe('FIRST\n')
    expect(readFileSync(join(parked, 'edited-after-restore.txt'), 'utf8')).toBe('mine\n')
    expect((await worktreeList(repoPath)).map(real).sort()).toEqual(
      [repoPath, second.path].map(real).sort(),
    )
    // Never touched: the worktree that existed before the restore.
    expect(readFileSync(join(second.path, 'file.txt'), 'utf8')).toBe('EDITED AFTER THE BACKUP\n')
    // The rest of the rollback is RFC-715's (the previous skills are back).
    expect(existsSync(join(home, 'skills', 'before'))).toBeTrue()
    // The operation's work files are gone; the parked worktree stays with the operation.
    expect(
      existsSync(join(home, 'restore-operations', operationId, 'work', 'worktrees')),
    ).toBeFalse()
    expect(existsSync(parked)).toBeTrue()
  }, 180_000)

  test('rolling back a restore that failed inside the worktree step parks the half-built worktree too', async () => {
    const root = temp('rfc717-d3-open-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    await expect(
      restoreOperationsForTest({
        appHome: home,
        noSafetyBackup: true,
        checkpoint: failAt(new Set(['restore-worktree-added'])),
      }).request({ artifactPath: backup.path, mode: 'cold', options: COLD }),
    ).rejects.toThrow('test failure injected at restore-worktree-added')
    const failed = (await restoreOperationsForTest({ appHome: home }).status()).operation!
    expect(existsSync(first.path)).toBeTrue()
    const rolledBack = await restoreOperationsForTest({ appHome: home }).rollback(
      failed.payload.operationId,
    )
    expect(rolledBack.payload.worktreesParked).toEqual([T1])
    expect(existsSync(first.path)).toBeFalse()
    expect((await worktreeList(repoPath)).map(real)).toEqual([real(repoPath), real(second.path)])
  }, 180_000)

  // Design §0.6 (design gate M44): the rollback parks FIRST, so a park that fails leaves the restore's pointer, config
  // and skills in place (nothing half rolled back) and the rollback can simply be run again.
  test('the rollback parks first: a failed park changes nothing else, and running it again completes', async () => {
    const root = temp('rfc717-d3-order-')
    const { backup, repoPath, first } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    const home = join(root, 'home')
    mkdirSync(join(home, 'skills', 'before'), { recursive: true })
    const configPath = join(home, 'config.json')
    writeFileSync(configPath, '{"language":"en-US"}\n')
    const restored = await coldRestoreForTest(backup.path, { appHome: home, noSafetyBackup: true })
    const operationId = restored.operation.payload.operationId
    const pointerPath = join(home, 'database-generation.json')
    const pointerBefore = readFileSync(pointerPath)
    const configState = () => (existsSync(configPath) ? readFileSync(configPath, 'utf8') : null)
    const configAfterRestore = configState()
    const members = composeBackupArchiveMembers()
    const failingPark = {
      ...members,
      worktrees: {
        ...members.worktrees,
        rollback: async () => {
          throw new Error('test: the park failed')
        },
      },
    }
    await expect(
      restoreOperationsForTest({ appHome: home, members: failingPark }).rollback(operationId),
    ).rejects.toThrow('test: the park failed')
    expect(readFileSync(pointerPath)).toEqual(pointerBefore)
    expect(configState()).toEqual(configAfterRestore)
    expect(existsSync(join(home, 'skills', 'before'))).toBeFalse()
    expect(existsSync(join(first.path, 'untracked.txt'))).toBeTrue()
    const status = await restoreOperationsForTest({ appHome: home }).status()
    expect(status.operation?.payload.status).toBe('verified')
    const rolledBack = await restoreOperationsForTest({ appHome: home }).rollback(operationId)
    expect(rolledBack.payload.status).toBe('rolled-back')
    expect(rolledBack.payload.worktreesParked).toEqual([T1])
    expect(existsSync(join(home, 'skills', 'before'))).toBeTrue()
    expect(configState()).toBe('{"language":"en-US"}\n')
    expect(existsSync(first.path)).toBeFalse()
  }, 180_000)

  // A rollback that parked the worktrees and then failed at a later step is run again with nothing left to move: it
  // still unregisters them from the mirror and still reports them (the parked folders are the record).
  test('a rollback run again after it parked still reports and unregisters the parked worktrees', async () => {
    const root = temp('rfc717-d3-retry-')
    const { backup, repoPath, first, second } = await worktreeBackup(root)
    await lose(repoPath, first.path)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const restored = await coldRestoreForTest(backup.path, { appHome: home, noSafetyBackup: true })
    const operationId = restored.operation.payload.operationId
    const members = composeBackupArchiveMembers()
    // The first attempt parks, then dies before pruning and before the rest of the rollback (a kill, emulated by moving
    // the worktree the way the park does and failing).
    const parkedRoot = join(home, 'restore-operations', operationId, 'rolled-back-worktrees')
    const diesAfterMoving = {
      ...members,
      worktrees: {
        ...members.worktrees,
        rollback: async () => {
          mkdirSync(parkedRoot, { recursive: true })
          renameSync(first.path, join(parkedRoot, T1))
          throw new Error('test: killed after the move')
        },
      },
    }
    await expect(
      restoreOperationsForTest({ appHome: home, members: diesAfterMoving }).rollback(operationId),
    ).rejects.toThrow('test: killed after the move')
    expect((await worktreeList(repoPath)).map(realOrGone).sort()).toEqual(
      [repoPath, first.path, second.path].map(realOrGone).sort(),
    )
    const rolledBack = await restoreOperationsForTest({ appHome: home }).rollback(operationId)
    expect(rolledBack.payload.worktreesParked).toEqual([T1])
    expect((await worktreeList(repoPath)).map(real).sort()).toEqual(
      [repoPath, second.path].map(real).sort(),
    )
    expect(readFileSync(join(parkedRoot, T1, 'file.txt'), 'utf8')).toBe('FIRST\n')
  }, 180_000)

  test('a rollback with no reconstructed worktree records none (RFC-715 journal bytes)', async () => {
    const root = temp('rfc717-d3-none-')
    const source = join(root, 'source')
    const db = sqliteSourceHome(source)
    const backup = await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })
    db.$client.close()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const restored = await coldRestoreForTest(backup.path, { appHome: home, noSafetyBackup: true })
    expect(restored.operation.payload.result).toEqual({
      normalized: expect.any(Object),
      worktreesReconstructed: 0,
      cleaned: true,
    })
    const rolledBack = await restoreOperationsForTest({ appHome: home }).rollback(
      restored.operation.payload.operationId,
    )
    expect('worktreesParked' in rolledBack.payload).toBeFalse()
  }, 120_000)
})

/** A raw SQLite epoch-2 archive (no outer manifest) whose database holds a skill row but no `skills/` tree. */
async function skillRowsWithoutTree(root: string): Promise<string> {
  const staging = join(root, 'artifact')
  mkdirSync(staging)
  const db = createSqliteBaseline()
  try {
    db.exec("INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')")
    writeFileSync(join(staging, 'db.sqlite'), db.serialize())
  } finally {
    db.close()
  }
  const artifact = join(root, 'backup.tar.gz')
  await tarGz(staging, artifact)
  return artifact
}

/** A portable archive (both engines restore it) whose database holds a skill row but no `skills/` tree. */
async function portableSkillRowsWithoutTree(root: string): Promise<string> {
  const source = join(root, 'portable-source')
  const db = sqliteSourceHome(source)
  db.$client.exec("INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')")
  const backup = await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })
  db.$client.close()
  return backup.path
}

const REFUSED = 'backup contains skill rows but no matching skills filesystem payload'

describe('RFC-717 AC-6: the skills payload door is the same on both engines', () => {
  test('SQLite: cold and staged refuse; --skip-integrity-check admits it (new for SQLite)', async () => {
    const root = temp('rfc717-door-sqlite-')
    const artifact = await skillRowsWithoutTree(root)
    const home = join(root, 'home')
    await expect(
      coldRestoreForTest(artifact, { appHome: home, noSafetyBackup: true }),
    ).rejects.toThrow(`restore refused: ${REFUSED}`)
    await expect(stageRestoreForTest(artifact, { appHome: home })).rejects.toThrow(
      `stage refused: ${REFUSED}`,
    )
    expect(existsSync(join(home, 'restore-operations'))).toBeFalse()
    const restored = await coldRestoreForTest(artifact, {
      appHome: home,
      noSafetyBackup: true,
      skipIntegrityCheck: true,
    })
    expect(restored.operation.payload.status).toBe('verified')
    expect(readdirSync(join(home, 'skills'))).toEqual([])
  }, 120_000)

  test('PostgreSQL door: cold and staged refuse the same archive; --skip-integrity-check admits it', async () => {
    const root = temp('rfc717-door-pg-')
    const artifact = await portableSkillRowsWithoutTree(root)
    const options = {
      appHome: join(root, 'home'),
      databaseConfig: {
        provider: 'postgresql' as const,
        urlEnv: 'RFC717_UNUSED_DATABASE_URL',
        poolMax: 2,
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      },
      // The door checks the archive before the target: no server is needed (the target preflight is a seam).
      preflightTarget: (async () => ({ ok: true })) as never,
      env: { RFC717_UNUSED_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/unused' },
    }
    mkdirSync(options.appHome, { recursive: true })
    const operations = restoreOperationsForTest(options)
    await expect(
      operations.request({ artifactPath: artifact, mode: 'cold', options: COLD }),
    ).rejects.toThrow(`restore refused: ${REFUSED}`)
    await expect(
      operations.request({
        artifactPath: artifact,
        mode: 'staged',
        options: { ...COLD, noSafetyBackup: false },
      }),
    ).rejects.toThrow(`stage refused: ${REFUSED}`)
    expect(existsSync(join(options.appHome, 'restore-operations'))).toBeFalse()
    const accepted = await restoreOperationsForTest(options).request({
      artifactPath: artifact,
      mode: 'staged',
      options: { ...COLD, skipIntegrityCheck: true },
    })
    expect(accepted.kind).toBe('accepted')
    // An archive that carries its skills tree passes the door without the flag.
    const withTree = join(root, 'with-tree')
    const db = sqliteSourceHome(withTree)
    db.$client.exec("INSERT INTO skills (id,name) VALUES ('skill-with-files','Present')")
    mkdirSync(join(withTree, 'skills', 'skill-with-files', 'files'), { recursive: true })
    writeFileSync(join(withTree, 'skills', 'skill-with-files', 'files', 'SKILL.md'), 'x')
    const good = await createBackup({ contract: getLogicalSchemaContract(), db, appHome: withTree })
    db.$client.close()
    const other = { ...options, appHome: join(root, 'home-2') }
    mkdirSync(other.appHome, { recursive: true })
    expect(
      (
        await restoreOperationsForTest(other).request({
          artifactPath: good.path,
          mode: 'staged',
          options: COLD,
        })
      ).kind,
    ).toBe('accepted')
  }, 120_000)

  // Design §0.7 (design gate M33): a staged PostgreSQL restore accepted by a binary whose door had no skills check (one
  // before RFC-717) is refused when this binary applies it, before anything is written.
  test('PostgreSQL stage: a staged restore accepted without the skills check is refused when it is applied', async () => {
    const root = temp('rfc717-stage-pg-')
    const artifact = await portableSkillRowsWithoutTree(root)
    const options = {
      appHome: join(root, 'home'),
      databaseConfig: {
        provider: 'postgresql' as const,
        urlEnv: 'RFC717_UNUSED_DATABASE_URL',
        poolMax: 2,
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      },
      preflightTarget: (async () => ({ ok: true })) as never,
      env: { RFC717_UNUSED_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/unused' },
    }
    mkdirSync(options.appHome, { recursive: true })
    const members = composeBackupArchiveMembers()
    const olderDoor = {
      ...members,
      skills: { ...members.skills, validate: async () => undefined },
    }
    const accepted = await restoreOperationsForTest({ ...options, members: olderDoor }).request({
      artifactPath: artifact,
      mode: 'staged',
      options: COLD,
    })
    expect(accepted.kind).toBe('accepted')
    await expect(applyDueRestoreForTest(options)).rejects.toThrow(`restore refused: ${REFUSED}`)
    const operation = (await restoreOperationsForTest(options).status()).operation!
    expect(operation.payload.phase).toBe('accepted')
    expect(operation.payload.failure?.message).toContain(REFUSED)
  }, 120_000)
})

describe('RFC-717 AC-6: the two restore mechanisms judge the same archive the same way', () => {
  test('SQLite and PostgreSQL doors: the same refusal for skill rows without a tree; both admit it when skipped', async () => {
    const root = temp('rfc717-door-parity-')
    const artifact = await portableSkillRowsWithoutTree(root)
    const contract = getLogicalSchemaContract()
    const members = composeBackupArchiveMembers()
    const sqlite = createSqliteRestoreGeneration({
      appHome: join(root, 'sqlite-home'),
      contract,
      schemaHistory: persistenceSchemaBinding.history,
      liveSchema: persistenceSchemaBinding,
      normalization: [],
      members,
      checkpoint: async () => {},
      safetyCopies: async () => ({ database: null, filesystem: null }),
    })
    const postgresql = createPostgresqlRestoreGeneration({
      appHome: join(root, 'postgresql-home'),
      databaseConfig: {
        provider: 'postgresql',
        urlEnv: 'RFC717_UNUSED_DATABASE_URL',
        poolMax: 2,
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      },
      headContract: contract,
      contract,
      plan: buildPostgresqlSchemaPlan(contract, {
        schemaHistory: persistenceSchemaBinding.history,
      }),
      schemaHistory: persistenceSchemaBinding.history,
      liveSchema: persistenceSchemaBinding,
      normalization: [],
      members,
      checkpoint: async () => {},
      env: { RFC717_UNUSED_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/unused' },
      preflightTarget: (async () => ({ ok: true })) as never,
    })
    mkdirSync(join(root, 'sqlite-home'), { recursive: true })
    mkdirSync(join(root, 'postgresql-home'), { recursive: true })
    const request = (mode: 'cold' | 'staged', skipIntegrityCheck: boolean) => ({
      artifactPath: artifact,
      operationId: 'dbm_restore_00000000000000000000000000000717',
      mode,
      options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck },
    })
    for (const mode of ['cold', 'staged'] as const) {
      const refusal = `${mode === 'cold' ? 'restore' : 'stage'} refused: ${REFUSED}`
      await expect(sqlite.validate(request(mode, false))).rejects.toThrow(refusal)
      await expect(postgresql.validate(request(mode, false))).rejects.toThrow(refusal)
      expect(await sqlite.validate(request(mode, true))).toEqual({ direction: 'same' })
      expect(await postgresql.validate(request(mode, true))).toEqual({ direction: 'same' })
    }
  }, 120_000)
})

describe('RFC-717 AC-5: relative symbolic links in skills stay relative', () => {
  test('backup archive, raw pre-restore copy and a restore into another home keep every link verbatim', async () => {
    const root = temp('rfc717-links-')
    const source = join(root, 'source')
    const db = sqliteSourceHome(source)
    const files = join(source, 'skills', '01J0000000000000000000SK71', 'files')
    mkdirSync(join(files, 'sub'), { recursive: true })
    writeFileSync(join(files, 'SKILL.md'), 'skill\n')
    symlinkSync('SKILL.md', join(files, 'rel-link'))
    symlinkSync('../SKILL.md', join(files, 'sub', 'up-link'))
    symlinkSync('/etc/hosts', join(files, 'abs-link'))
    symlinkSync('missing-target', join(files, 'dangling'))
    const backup = await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })
    db.$client.close()
    const expected = {
      'rel-link': 'SKILL.md',
      'sub/up-link': '../SKILL.md',
      'abs-link': '/etc/hosts',
      dangling: 'missing-target',
    }
    const links = (directory: string) =>
      Object.fromEntries(
        Object.keys(expected).map((name) => {
          const path = join(directory, name)
          return [name, lstatSync(path).isSymbolicLink() ? readlinkSync(path) : 'not a link']
        }),
      )
    const extracted = join(root, 'extracted')
    mkdirSync(extracted)
    await extractTarGz(backup.path, extracted)
    expect(links(join(extracted, 'skills', '01J0000000000000000000SK71', 'files'))).toEqual(
      expected,
    )
    // The raw copy (pre-migration / pre-restore format) carries the same tree.
    const raw = await rawCopy({
      kind: 'pre-restore',
      appHome: source,
      dbPath: join(root, 'none.sqlite'),
    })
    const rawExtracted = join(root, 'raw')
    mkdirSync(rawExtracted)
    await extractTarGz(raw.path, rawExtracted)
    expect(links(join(rawExtracted, 'skills', '01J0000000000000000000SK71', 'files'))).toEqual(
      expected,
    )
    // Restored into another home (safety copies on: the pre-restore-fs copy of the target home is taken too).
    const target = join(root, 'target')
    mkdirSync(join(target, 'skills', 'old', 'files'), { recursive: true })
    symlinkSync('../files', join(target, 'skills', 'old', 'link-to-files'))
    const restored = await coldRestoreForTest(backup.path, { appHome: target })
    const restoredFiles = join(target, 'skills', '01J0000000000000000000SK71', 'files')
    expect(links(restoredFiles)).toEqual(expected)
    expect(readFileSync(join(restoredFiles, 'rel-link'), 'utf8')).toBe('skill\n')
    expect(readFileSync(join(restoredFiles, 'sub', 'up-link'), 'utf8')).toBe('skill\n')
    const fs = restored.operation.payload.staged!.filesystemSafetyBackupPath!
    const fsExtracted = join(root, 'pre-restore-fs')
    mkdirSync(fsExtracted)
    await extractTarGz(fs, fsExtracted)
    expect(readlinkSync(join(fsExtracted, 'skills', 'old', 'link-to-files'))).toBe('../files')
    // The rollback puts the previous tree back with its link as it was.
    await restoreOperationsForTest({ appHome: target }).rollback(
      restored.operation.payload.operationId,
    )
    expect(readlinkSync(join(target, 'skills', 'old', 'link-to-files'))).toBe('../files')
  }, 180_000)
})

describe("RFC-717: the members are the owners', bound once", () => {
  test('the bundle bootstrap binds has the three members and the skills member is the door', async () => {
    const members = composeBackupArchiveMembers()
    expect(Object.keys(members).sort()).toEqual(['skills', 'workflows', 'worktrees'])
    const root = temp('rfc717-bundle-')
    const extracted = join(root, 'x')
    mkdirSync(extracted)
    await expect(
      members.skills.validate(
        extracted,
        { tableRows: { skills: 1 }, rawDatabase: null },
        { skipIntegrityCheck: false, refusal: 'stage refused' },
      ),
    ).rejects.toThrow(`stage refused: ${REFUSED}`)
    await members.skills.validate(
      extracted,
      { tableRows: { skills: 0 }, rawDatabase: null },
      { skipIntegrityCheck: false, refusal: 'stage refused' },
    )
    await members.skills.validate(
      extracted,
      { tableRows: { skills: 3 }, rawDatabase: null },
      { skipIntegrityCheck: true, refusal: 'stage refused' },
    )
    mkdirSync(join(extracted, 'skills'))
    await members.skills.validate(
      extracted,
      { tableRows: { skills: 3 }, rawDatabase: null },
      { skipIntegrityCheck: false, refusal: 'stage refused' },
    )
  })
})

// PostgreSQL target (real server): D2 on the other engine, and the restored skills tree keeps its links.
const pgTest =
  resolveTestProviders(process.env).includes('postgresql') &&
  resolvePostgresqlTestUrlEnv(process.env) !== undefined
    ? test
    : test.skip

describe('RFC-717 on a PostgreSQL target', () => {
  pgTest(
    'AC-5: a relative link inside a skill stays relative through a restore into PostgreSQL',
    async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)!
      const probe = createPostgresqlDatabaseRuntime({
        config: {
          provider: 'postgresql',
          urlEnv,
          poolMax: 2,
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        generationId: 'dbg_rfc717_pg_links',
      })
      try {
        await probe.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await probe.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
      } finally {
        await probe.close()
      }
      const root = temp('rfc717-pg-links-')
      const source = join(root, 'source')
      const db = sqliteSourceHome(source)
      const files = join(source, 'skills', '01J0000000000000000000SK72', 'files')
      mkdirSync(join(files, 'sub'), { recursive: true })
      writeFileSync(join(files, 'SKILL.md'), 'skill\n')
      symlinkSync('SKILL.md', join(files, 'rel-link'))
      symlinkSync('../SKILL.md', join(files, 'sub', 'up-link'))
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome: source,
      })
      db.$client.close()
      const home = join(root, 'home')
      mkdirSync(home, { recursive: true })
      const restored = await coldRestoreForTest(backup.path, {
        appHome: home,
        databaseConfig: {
          provider: 'postgresql' as const,
          urlEnv,
          poolMax: 4,
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: process.env,
        noSafetyBackup: true,
      })
      expect(restored.operation.payload.status).toBe('verified')
      const restoredFiles = join(home, 'skills', '01J0000000000000000000SK72', 'files')
      expect(readlinkSync(join(restoredFiles, 'rel-link'))).toBe('SKILL.md')
      expect(readlinkSync(join(restoredFiles, 'sub', 'up-link'))).toBe('../SKILL.md')
      expect(readFileSync(join(restoredFiles, 'sub', 'up-link'), 'utf8')).toBe('skill\n')
    },
    240_000,
  )

  pgTest(
    'D2: the resume redoes the half-built worktree',
    async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)!
      const runtime = createPostgresqlDatabaseRuntime({
        config: {
          provider: 'postgresql',
          urlEnv,
          poolMax: 2,
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        generationId: 'dbg_rfc717_pg_probe',
      })
      try {
        await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
      } finally {
        await runtime.close()
      }
      const root = temp('rfc717-pg-')
      const { backup, repoPath, first } = await worktreeBackup(root)
      await lose(repoPath, first.path)
      const home = join(root, 'home')
      mkdirSync(home, { recursive: true })
      const options = {
        appHome: home,
        databaseConfig: {
          provider: 'postgresql' as const,
          urlEnv,
          poolMax: 4,
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: process.env,
        noSafetyBackup: true,
      }
      await expect(
        restoreOperationsForTest({
          ...options,
          checkpoint: failAt(new Set(['restore-worktree-added'])),
        }).request({ artifactPath: backup.path, mode: 'cold', options: COLD }),
      ).rejects.toThrow('test failure injected at restore-worktree-added')
      expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('base\n')
      const failed = (await restoreOperationsForTest(options).status()).operation!
      const resumed = await restoreOperationsForTest(options).resume(failed.payload.operationId)
      expect(resumed.payload.status).toBe('verified')
      expect(resumed.payload.result?.worktreesReconstructed).toBe(1)
      expect(resumed.payload.result?.worktreesSkipped).toEqual([
        { taskId: T2, reason: 'worktree already present (not overwritten)' },
      ])
      expect(readFileSync(join(first.path, 'file.txt'), 'utf8')).toBe('FIRST\n')
      expect(readFileSync(join(first.path, 'untracked.txt'), 'utf8')).toBe(`NEW ${T1}\n`)
    },
    240_000,
  )
})
