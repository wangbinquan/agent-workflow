// RFC-717 T1 — the byte oracle of the portable archive's members, written BEFORE the members move to their owners
// (resource-catalog: workflow YAML and skills; task-execution: worktree capture / reconstruction; system-operations:
// config) and pinned at eddbbf431 (the values the RFC-717 research measured, design §1 / research §2.4, re-measured).
//
// Every expected value below is a hand-written literal (RFC-398 rule: never derived from the code under test): the
// workflow YAML bytes and sha256, the worktree meta JSON text (key order taskId, worktreePath, branch, repoPath,
// baseCommit), the capture's skip reasons, the captured tar entry lists, the reconstructed trees (modes, sizes, sha256)
// and their `git status`, the backup receipt's `members`, the archive's entries, the restore journal's steps and its
// whole result, the restored config / skills and the pre-restore safety copy. The same producer goldens hold on SQLite
// and PostgreSQL (cross-engine equality), and the hosted builder's YAML is byte-identical to the standalone one.
// What depends on the database schema rather than on a member (chunk files of the logical export, table counts, the
// schema digest, generation ids) is checked relationally.
//
// The one intended change RFC-717 makes to these bytes — relative symlinks inside skills stay relative instead of being
// rewritten to absolute paths into the source home — is deliberately NOT covered here (the fixture has no symlink);
// RFC-717's own symlink cases pin the new behaviour. The members are reached through `helpers/archiveMemberOracle.ts`,
// the only file that follows the move.
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PostgresqlDatabaseConfigSchema, TASK_DEFINITION_HOSTS } from '@agent-workflow/shared'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { selectDeployment } from '@/bootstrap/deployment'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import {
  composeCrewStationWorkerFence,
  prepareCrewStationDatabase,
} from '@/modules/system-operations/composition/crewstationDeployment'
import { createDatabaseApplicationConfiguration } from '@/modules/system-operations/infrastructure/databaseApplicationConfiguration'
import { parseHostedBackupReference } from '@/modules/system-operations/infrastructure/crewstation/databaseBackupFormat'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import { extractTarGz, tarBin } from '@/platform/persistence/archive'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  oracleCaptureWorktrees,
  oracleExportWorkflows,
  oracleHostedBackups,
  oracleReconstructWorktrees,
} from './helpers/archiveMemberOracle'
import { createBackup, rawCopy } from './helpers/backups'
import {
  describeEachProvider,
  resolvePostgresqlTestUrlEnv,
  resolveTestProviders,
} from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { coldRestoreForTest } from './helpers/restoreOperations'
import { objectFixture } from './helpers/rfc370Objects'
import { runTestGit } from './helpers/testGit'

const postgresqlTest =
  resolveTestProviders(process.env).includes('postgresql') &&
  resolvePostgresqlTestUrlEnv(process.env) !== undefined
    ? test
    : test.skip

const roots: string[] = []
const temp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

// --- goldens (eddbbf431) -----------------------------------------------------------------------------------------

interface TreeEntry {
  readonly path: string
  readonly type: 'file' | 'dir' | 'symlink'
  readonly mode: string
  readonly size?: number
  readonly sha256?: string
  readonly target?: string
}

const T_RUNNING = '01J00000000000000000000001'
const T_DONE = '01J00000000000000000000002'
const T_MISSING = '01J00000000000000000000003'
const T_INTERRUPTED = '01J00000000000000000000004'

/** Definitions are migrated to the latest schema version on export (`$schema_version: 3` comes out as 7). */
const WORKFLOW_YAML: Readonly<Record<string, string>> = {
  'w9e3-wf-a.yaml':
    'id: w9e3-wf-a\nname: Workflow A\ndescription: first\ndefinition:\n  $schema_version: 7\n  inputs: []\n  nodes: []\n  edges: []\n',
  'w9e3-wf-b.yaml':
    'id: w9e3-wf-b\nname: Workflow B — 中文\ndescription: ""\ndefinition:\n  $schema_version: 7\n  inputs: []\n  nodes: []\n  edges: []\n',
}
const WORKFLOW_YAML_SHA256: Readonly<Record<string, string>> = {
  'w9e3-wf-a.yaml': 'e8d09f701fb6efe3a0bd27b28d221a7334946c5a1679fa1caba3210d62bbc65b',
  'w9e3-wf-b.yaml': 'f9d1a2184361ce1b0409ae856aa9cf7a5a8449a7cb8479d868c6d2558d8b4411',
}

/** The capture's meta JSON, `<ROOT>` the fixture's temporary root (archive paths are informational only). */
const WORKTREE_META: Readonly<Record<string, string>> = {
  [`${T_RUNNING}.json`]: `{"taskId":"${T_RUNNING}","worktreePath":"<ROOT>/worktrees/${T_RUNNING}","branch":"agent-workflow/${T_RUNNING}","repoPath":"<ROOT>/repo","baseCommit":null}`,
  [`${T_INTERRUPTED}.json`]: `{"taskId":"${T_INTERRUPTED}","worktreePath":"<ROOT>/worktrees/${T_INTERRUPTED}","branch":"agent-workflow/${T_INTERRUPTED}","repoPath":"<ROOT>/repo","baseCommit":null}`,
}
/** T2 is terminal (never selected); T3 is live but has no worktree on disk. */
const CAPTURE = {
  captured: 2,
  skipped: [{ taskId: T_MISSING, reason: 'worktree missing on disk' }],
}
/** `.git` excluded, the deleted `gone.txt` absent, the empty directory kept. */
const RUNNING_TAR = [
  './',
  './bin/',
  './bin/run.sh',
  './blob.bin',
  './emptydir/',
  './file.txt',
  './nested/',
  './nested/dir/',
  './nested/dir/deep.txt',
  './untracked.txt',
]
const INTERRUPTED_TAR = ['./', './file.txt', './gone.txt']

/** The reconstructed running worktree (without `.git`): base checkout ∪ capture — the deleted `gone.txt` comes back. */
const RUNNING_TREE: readonly TreeEntry[] = [
  { path: 'bin', type: 'dir', mode: '755' },
  {
    path: 'bin/run.sh',
    type: 'file',
    mode: '755',
    size: 18,
    sha256: '299001868fb8c02fd431c336c6d058f5558c5dff5b5af5e6fe04b870a6a9cbba',
  },
  {
    path: 'blob.bin',
    type: 'file',
    mode: '644',
    size: 4096,
    sha256: 'd41d438c379110c7f7b2c561b1f04f26c1b4549110791f8e022f48974280c13e',
  },
  { path: 'emptydir', type: 'dir', mode: '755' },
  {
    path: 'file.txt',
    type: 'file',
    mode: '644',
    size: 9,
    sha256: 'a0dbd69de250d06518c4f3615dbb2c7f2bc75330e52842498d8efbac887d6b06',
  },
  {
    path: 'gone.txt',
    type: 'file',
    mode: '644',
    size: 33,
    sha256: 'c9fde46b24ce65254e1433c45798dc64b526b0b2fc2176a5ff11d7173978c6a1',
  },
  { path: 'nested', type: 'dir', mode: '755' },
  { path: 'nested/dir', type: 'dir', mode: '755' },
  {
    path: 'nested/dir/deep.txt',
    type: 'file',
    mode: '644',
    size: 5,
    sha256: '64896f89fd11190013b70103e603a1c5826e56b7fb7d2197ab279b0690043599',
  },
  {
    path: 'untracked.txt',
    type: 'file',
    mode: '644',
    size: 4,
    sha256: '21998928836741932680bb7ef8fb3fe2d8709b5afdf896752642d10595f9a610',
  },
]
const RUNNING_STATUS = [
  ' M file.txt',
  '?? bin/run.sh',
  '?? blob.bin',
  '?? nested/dir/deep.txt',
  '?? untracked.txt',
]
const INTERRUPTED_TREE: readonly TreeEntry[] = [
  {
    path: 'file.txt',
    type: 'file',
    mode: '644',
    size: 12,
    sha256: '8787c51d5fc98470f76d2c14e578a06969bf6d0fb22c2670d0f392fd5f496752',
  },
  {
    path: 'gone.txt',
    type: 'file',
    mode: '644',
    size: 33,
    sha256: 'c9fde46b24ce65254e1433c45798dc64b526b0b2fc2176a5ff11d7173978c6a1',
  },
]
const INTERRUPTED_STATUS = [' M file.txt']

const CONFIG_TEXT = '{\n  "language": "zh-CN",\n  "port": 47999,\n  "backupIntervalMs": 0\n}\n'
const CONFIG_SHA256 = '18267f3fc854580fe3a209a5f3d8b7e44abd2ef4f85d490fff5adc71f44561e2'

const SKILL_1 = '01J0000000000000000000SK01'
const SKILL_2 = '01J0000000000000000000SK02'
const SKILLS_TREE: readonly TreeEntry[] = [
  { path: SKILL_1, type: 'dir', mode: '755' },
  { path: `${SKILL_1}/files`, type: 'dir', mode: '755' },
  {
    path: `${SKILL_1}/files/SKILL.md`,
    type: 'file',
    mode: '644',
    size: 32,
    sha256: '70db345ab81bbffde6e2d9f15235b48646009ae5d55bc55f1867f7863f83afde',
  },
  { path: `${SKILL_1}/files/scripts`, type: 'dir', mode: '755' },
  {
    path: `${SKILL_1}/files/scripts/go.sh`,
    type: 'file',
    mode: '755',
    size: 17,
    sha256: '306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb',
  },
  { path: `${SKILL_1}/versions`, type: 'dir', mode: '755' },
  { path: `${SKILL_1}/versions/v1`, type: 'dir', mode: '755' },
  { path: `${SKILL_1}/versions/v1/files`, type: 'dir', mode: '755' },
  {
    path: `${SKILL_1}/versions/v1/files/SKILL.md`,
    type: 'file',
    mode: '644',
    size: 23,
    sha256: '3965929b60ad8defccac73ad2aacda5522e54f0c8b2230a502c6d1cb0b8e2144',
  },
  { path: SKILL_2, type: 'dir', mode: '755' },
  { path: `${SKILL_2}/files`, type: 'dir', mode: '755' },
  {
    path: `${SKILL_2}/files/SKILL.md`,
    type: 'file',
    mode: '644',
    size: 24,
    sha256: 'cae64e117df8a67ad898e309b42d77ac42a5b4a77a859eb7147af7d40ac14243',
  },
  {
    path: `${SKILL_2}/files/data.bin`,
    type: 'file',
    mode: '644',
    size: 4096,
    sha256: 'd41d438c379110c7f7b2c561b1f04f26c1b4549110791f8e022f48974280c13e',
  },
]
/** Five files: `contents.skills` / `members.skillsFiles` count files of the tree (standalone). */
const SKILL_FILES = 5
const SKILL_ENTRIES = [
  './skills/',
  `./skills/${SKILL_1}/`,
  `./skills/${SKILL_1}/files/`,
  `./skills/${SKILL_1}/files/SKILL.md`,
  `./skills/${SKILL_1}/files/scripts/`,
  `./skills/${SKILL_1}/files/scripts/go.sh`,
  `./skills/${SKILL_1}/versions/`,
  `./skills/${SKILL_1}/versions/v1/`,
  `./skills/${SKILL_1}/versions/v1/files/`,
  `./skills/${SKILL_1}/versions/v1/files/SKILL.md`,
  `./skills/${SKILL_2}/`,
  `./skills/${SKILL_2}/files/`,
  `./skills/${SKILL_2}/files/SKILL.md`,
  `./skills/${SKILL_2}/files/data.bin`,
]
/** Every archive entry outside the logical export's chunk files (those depend on the schema and its seeds). */
const PORTABLE_ENTRIES = [
  './',
  './config.json',
  './database/',
  './database/logical/',
  './database/logical/epoch2-metadata.json',
  './database/logical/legacy-archive/',
  './database/logical/legacy-archive/manifest.json',
  './database/logical/logical-backup.json',
  './database/logical/logical-manifest.json',
  './db.sqlite',
  './manifest.json',
  ...SKILL_ENTRIES,
  './workflows/',
  './workflows/w9e3-wf-a.yaml',
  './workflows/w9e3-wf-b.yaml',
  './worktrees/',
  `./worktrees/${T_RUNNING}.json`,
  `./worktrees/${T_RUNNING}.tar.gz`,
  `./worktrees/${T_INTERRUPTED}.json`,
  `./worktrees/${T_INTERRUPTED}.tar.gz`,
]
/** The raw (manifest v1) pre-restore copy of the same home: no database file here, the skills tree byte for byte. */
const RAW_COPY_ENTRIES = ['./', './manifest.json', ...SKILL_ENTRIES]

/** What home B held before the restore: the safety copy of its config and skills (`pre-restore-fs-<ms>.tar.gz`). */
const PRE_RESTORE_FS_TREE: readonly TreeEntry[] = [
  {
    path: 'config.json',
    type: 'file',
    mode: '644',
    size: 21,
    sha256: 'f35c9765fbfecd23734c20d7740b2efdd4e27b9cb5540b50bf2cd40c91eb11ac',
  },
  { path: 'skills', type: 'dir', mode: '755' },
  { path: 'skills/stale', type: 'dir', mode: '755' },
  { path: 'skills/stale/files', type: 'dir', mode: '755' },
  {
    path: 'skills/stale/files/SKILL.md',
    type: 'file',
    mode: '644',
    size: 6,
    sha256: '44ea8ede9025c26663124ceeefca2a35e40e5021cd116e436d368e2deae3355e',
  },
]

/** The task owner's normalization over the fixture: T1, T3, T4 suspended; the running T1 and T3 interrupted. */
const NORMALIZED = {
  'task-execution.cancelledBindings': 0,
  'task-execution.failedRecoveryRequests': 0,
  'task-execution.interruptedNodeRuns': 0,
  'task-execution.interruptedTasks': 2,
  'task-execution.suspendedTasks': 3,
}

// --- fixture ------------------------------------------------------------------------------------------------------

const BIN = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 255))

/** Every entry under `root` (sorted, `.git` skipped when asked) with its mode, size and content digest. */
function tree(root: string, skipGit = false): readonly TreeEntry[] {
  const out: TreeEntry[] = []
  if (!existsSync(root)) return out
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const rel = relative(root, path).split('\\').join('/')
      if (skipGit && rel === '.git') continue
      const stat = lstatSync(path)
      const mode = (stat.mode & 0o777).toString(8)
      if (stat.isSymbolicLink())
        out.push({ path: rel, type: 'symlink', mode, target: readlinkSync(path) })
      else if (stat.isDirectory()) {
        out.push({ path: rel, type: 'dir', mode })
        visit(path)
      } else
        out.push({
          path: rel,
          type: 'file',
          mode,
          size: stat.size,
          sha256: sha256(readFileSync(path)),
        })
    }
  }
  visit(root)
  return out
}

const git = (cwd: string, args: string[]) => runTestGit(args, 30_000, { cwd })

/** `git status --porcelain` lines exactly as git prints them (leading blanks kept). */
async function gitStatus(cwd: string): Promise<string[]> {
  const text = await git(cwd, ['status', '--porcelain', '--untracked-files=all'])
  return text.split('\n').filter((line) => line !== '')
}

async function tarList(path: string): Promise<string[]> {
  const proc = Bun.spawn([tarBin(), '-tzf', path], { stdout: 'pipe', stderr: 'pipe' })
  const text = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .sort()
}

/** A mirror repository (main: file.txt, gone.txt) and one worktree per task branch. */
async function repoFixture(root: string) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  await git(repoPath, ['init', '-b', 'main'])
  await git(repoPath, ['config', 'user.email', 't@t'])
  await git(repoPath, ['config', 'user.name', 't'])
  writeFileSync(join(repoPath, 'file.txt'), 'base\n')
  writeFileSync(join(repoPath, 'gone.txt'), 'tracked, deleted in the worktree\n')
  await git(repoPath, ['add', '.'])
  await git(repoPath, ['commit', '-m', 'init'])
  const worktree = async (taskId: string) => {
    const branch = `agent-workflow/${taskId}`
    const path = join(root, 'worktrees', taskId)
    mkdirSync(join(root, 'worktrees'), { recursive: true })
    await git(repoPath, ['worktree', 'add', '-b', branch, path])
    return { branch, path }
  }
  return { repoPath, worktree }
}

/** In-flight work: a modification, a tracked deletion, untracked files, a nested dir, a 0755 script, a binary, an empty dir. */
function inFlight(path: string) {
  writeFileSync(join(path, 'file.txt'), 'MODIFIED\n')
  rmSync(join(path, 'gone.txt'))
  writeFileSync(join(path, 'untracked.txt'), 'NEW\n')
  mkdirSync(join(path, 'nested', 'dir'), { recursive: true })
  writeFileSync(join(path, 'nested', 'dir', 'deep.txt'), 'deep\n')
  mkdirSync(join(path, 'bin'), { recursive: true })
  writeFileSync(join(path, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(join(path, 'bin', 'run.sh'), 0o755)
  writeFileSync(join(path, 'blob.bin'), BIN)
  mkdirSync(join(path, 'emptydir'), { recursive: true })
}

/** The home's own members: config.json and two skills (nested dirs, a 0755 script, a binary file). */
function homeFixture(appHome: string) {
  writeFileSync(join(appHome, 'config.json'), CONFIG_TEXT, 'utf8')
  const skill = join(appHome, 'skills', SKILL_1)
  mkdirSync(join(skill, 'files', 'scripts'), { recursive: true })
  writeFileSync(join(skill, 'files', 'SKILL.md'), '---\nname: alpha\n---\nAlpha skill\n')
  writeFileSync(join(skill, 'files', 'scripts', 'go.sh'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(skill, 'files', 'scripts', 'go.sh'), 0o755)
  mkdirSync(join(skill, 'versions', 'v1', 'files'), { recursive: true })
  writeFileSync(join(skill, 'versions', 'v1', 'files', 'SKILL.md'), '---\nname: alpha\n---\nv1\n')
  const second = join(appHome, 'skills', SKILL_2, 'files')
  mkdirSync(second, { recursive: true })
  writeFileSync(join(second, 'SKILL.md'), '---\nname: beta\n---\nBeta\n')
  writeFileSync(join(second, 'data.bin'), BIN)
}

/**
 * Two workflows (`$schema_version` 3 and 7, a UTF-8 name), a reserved definition-host row the catalog predicate keeps
 * out of the export (RFC-395; design gate M01 — without it only the migration tier noticed a dropped predicate), and
 * four tasks: running, done, running without a worktree, interrupted.
 */
async function seedRows(
  db: PersistenceDb,
  repo: Awaited<ReturnType<typeof repoFixture>>,
  root: string,
) {
  await workflowFixture(db, {
    id: 'w9e3-wf-a',
    name: 'Workflow A',
    description: 'first',
    definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
  })
  await workflowFixture(db, {
    id: 'w9e3-wf-b',
    name: 'Workflow B — 中文',
    description: '',
    definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
  })
  await workflowFixture(db, {
    id: TASK_DEFINITION_HOSTS.agent.id,
    name: TASK_DEFINITION_HOSTS.agent.name,
    description: '',
    definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
  })
  const running = await repo.worktree(T_RUNNING)
  inFlight(running.path)
  const done = await repo.worktree(T_DONE)
  writeFileSync(join(done.path, 'done.txt'), 'terminal\n')
  const interrupted = await repo.worktree(T_INTERRUPTED)
  writeFileSync(join(interrupted.path, 'file.txt'), 'INTERRUPTED\n')
  const task = async (id: string, status: string, worktreePath: string, branch: string) =>
    taskFixture(db, {
      id,
      name: `task ${id.slice(-1)}`,
      workflowId: 'w9e3-wf-a',
      workflowSnapshot: '{}',
      repoPath: repo.repoPath,
      worktreePath,
      baseBranch: 'main',
      branch,
      status: status as never,
      inputs: '{}',
      startedAt: 0,
    })
  await task(T_RUNNING, 'running', running.path, running.branch)
  await task(T_DONE, 'done', done.path, done.branch)
  await task(
    T_MISSING,
    'running',
    join(root, 'worktrees', 'never-created'),
    `agent-workflow/${T_MISSING}`,
  )
  await task(T_INTERRUPTED, 'interrupted', interrupted.path, interrupted.branch)
  return { running, done, interrupted }
}

/** A SQLite source home (pointer, config, skills) whose in-memory database holds the fixture rows. */
async function sourceHome(root: string) {
  const appHome = join(root, 'home-a')
  mkdirSync(appHome, { recursive: true })
  const db = createInMemoryDb()
  const { generation_id: generationId } = db.$client
    .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
    .get() as { generation_id: string }
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
      contractDigest: persistenceHead().contract.contract.digest,
      planDigest: persistenceHead().sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  homeFixture(appHome)
  const repo = await repoFixture(root)
  const worktrees = await seedRows(db, repo, root)
  return { appHome, db, generationId, repo, worktrees }
}

const BACKUP_AT = Date.UTC(2026, 11, 17, 12, 0, 0)

/** The fixture's portable backup with worktrees (receipt, archive path, archive entries, its extraction). */
async function fixtureBackup(root: string) {
  const source = await sourceHome(root)
  const backup = await createBackup({
    contract: getLogicalSchemaContract(),
    db: source.db,
    appHome: source.appHome,
    includeWorktrees: true,
    now: BACKUP_AT,
  })
  const extracted = join(root, 'extracted')
  mkdirSync(extracted, { recursive: true })
  await extractTarGz(backup.path, extracted)
  return { source, backup, extracted, entries: await tarList(backup.path) }
}

const chunkEntries = (entries: readonly string[]) =>
  entries.filter((entry) => entry.startsWith('./database/logical/chunks/'))

// --- cases --------------------------------------------------------------------------------------------------------

describeEachProvider('RFC-717 T1 oracle: the member producers', (harness) => {
  test('workflow YAML, worktree capture and reconstruction are byte for byte the pinned ones', async () => {
    const root = temp('rfc717-oracle-producers-')
    const repo = await repoFixture(root)
    const fx = await seedRows(harness.db, repo, root)
    const staging = join(root, 'staging')
    mkdirSync(join(staging, 'workflows'), { recursive: true })

    expect(await oracleExportWorkflows(harness.db, join(staging, 'workflows'))).toBe(2)
    const yaml = Object.fromEntries(
      readdirSync(join(staging, 'workflows'))
        .sort()
        .map((name) => [name, readFileSync(join(staging, 'workflows', name), 'utf8')]),
    )
    expect(yaml).toEqual(WORKFLOW_YAML)
    expect(
      Object.fromEntries(
        Object.keys(yaml).map((name) => [
          name,
          sha256(readFileSync(join(staging, 'workflows', name))),
        ]),
      ),
    ).toEqual(WORKFLOW_YAML_SHA256)

    const capture = await oracleCaptureWorktrees(harness.db, staging)
    expect(capture).toEqual(CAPTURE)
    const captured = join(staging, 'worktrees')
    expect(readdirSync(captured).sort()).toEqual([
      `${T_RUNNING}.json`,
      `${T_RUNNING}.tar.gz`,
      `${T_INTERRUPTED}.json`,
      `${T_INTERRUPTED}.tar.gz`,
    ])
    expect(
      Object.fromEntries(
        Object.keys(WORKTREE_META).map((name) => [
          name,
          readFileSync(join(captured, name), 'utf8').split(root).join('<ROOT>'),
        ]),
      ),
    ).toEqual(WORKTREE_META)
    expect(await tarList(join(captured, `${T_RUNNING}.tar.gz`))).toEqual(RUNNING_TAR)
    expect(await tarList(join(captured, `${T_INTERRUPTED}.tar.gz`))).toEqual(INTERRUPTED_TAR)

    // Both captured worktrees are lost; a reconstruction (its own fresh work directory) brings them back.
    rmSync(fx.running.path, { recursive: true, force: true })
    rmSync(fx.interrupted.path, { recursive: true, force: true })
    const work = join(root, 'work-1')
    mkdirSync(work, { recursive: true })
    expect(await oracleReconstructWorktrees(harness.db, staging, work)).toEqual({
      reconstructed: [T_RUNNING, T_INTERRUPTED],
      skipped: [],
    })
    expect(tree(fx.running.path, true)).toEqual(RUNNING_TREE)
    expect(await gitStatus(fx.running.path)).toEqual(RUNNING_STATUS)
    expect((await git(fx.running.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe(
      `agent-workflow/${T_RUNNING}`,
    )
    expect(tree(fx.interrupted.path, true)).toEqual(INTERRUPTED_TREE)
    expect(await gitStatus(fx.interrupted.path)).toEqual(INTERRUPTED_STATUS)

    // Another reconstruction (another operation's work directory) never overwrites a worktree that is present.
    const again = join(root, 'work-2')
    mkdirSync(again, { recursive: true })
    expect(await oracleReconstructWorktrees(harness.db, staging, again)).toEqual({
      reconstructed: [],
      skipped: [
        { taskId: T_RUNNING, reason: 'worktree already present (not overwritten)' },
        { taskId: T_INTERRUPTED, reason: 'worktree already present (not overwritten)' },
      ],
    })
    expect(tree(fx.running.path, true)).toEqual(RUNNING_TREE)
  }, 120_000)
})

describe('RFC-717 T1 oracle: a SQLite backup and its cold restore', () => {
  test('receipt members, archive entries, restored config / skills / worktrees and the journal', async () => {
    const root = temp('rfc717-oracle-sqlite-')
    const { source, backup, extracted, entries } = await fixtureBackup(root)

    // The archive: every member entry, the logical export's chunk files relationally.
    const chunks = chunkEntries(entries)
    expect(entries.filter((entry) => !chunks.includes(entry))).toEqual(PORTABLE_ENTRIES)
    const chunkTables = chunks
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => entry.split('/')[4])
    for (const table of ['tasks', 'task_workspaces', 'task_repository_mounts', 'workflows'])
      expect(chunkTables).toContain(table)
    expect(backup.receipt.members).toEqual({
      entries: PORTABLE_ENTRIES.length - 1 + chunks.length,
      db: true,
      config: true,
      skillsFiles: SKILL_FILES,
      workflows: 2,
      worktrees: {
        captured: 2,
        skipped: [{ taskId: T_MISSING, reason: 'worktree missing on disk' }],
      },
    })
    expect(backup.contents).toEqual({ workflows: 2, skills: SKILL_FILES, db: true, config: true })
    const manifest = JSON.parse(readFileSync(join(extracted, 'manifest.json'), 'utf8'))
    expect(manifest).toEqual({
      manifestVersion: 2,
      kind: 'manual',
      createdAt: BACKUP_AT,
      appVersion: '0.0.0-dev',
      includesWorktrees: true,
      migration: { lastHash: 'RFC395_SCHEMA_EPOCH_2_REQUIRES_TARGET_BINARY', lastCreatedAt: -395 },
      database: {
        format: 'agent-workflow-logical-database-v1',
        provider: 'sqlite',
        sourceGenerationId: source.generationId,
        schemaDigest: getLogicalSchemaContract().digest,
        logicalPath: 'database/logical',
        envelopeFileDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        rawSqlitePath: 'db.sqlite',
      },
    })
    expect(backup.receipt.manifest).toEqual({
      manifestVersion: 2,
      kind: 'manual',
      appVersion: '0.0.0-dev',
      createdAt: BACKUP_AT,
      provider: 'sqlite',
      schemaDigest: getLogicalSchemaContract().digest,
      sourceGenerationId: source.generationId,
      migration: { lastHash: 'RFC395_SCHEMA_EPOCH_2_REQUIRES_TARGET_BINARY', lastCreatedAt: -395 },
    })
    const configInArchive = readFileSync(join(extracted, 'config.json'), 'utf8')
    expect(configInArchive).toBe(CONFIG_TEXT)
    expect(sha256(configInArchive)).toBe(CONFIG_SHA256)
    expect(tree(join(extracted, 'skills'))).toEqual(SKILLS_TREE)
    expect(tree(join(source.appHome, 'skills'))).toEqual(SKILLS_TREE)
    expect(
      Object.fromEntries(
        readdirSync(join(extracted, 'workflows'))
          .sort()
          .map((name) => [name, readFileSync(join(extracted, 'workflows', name), 'utf8')]),
      ),
    ).toEqual(WORKFLOW_YAML)
    expect(
      Object.fromEntries(
        Object.keys(WORKTREE_META).map((name) => [
          name,
          readFileSync(join(extracted, 'worktrees', name), 'utf8')
            .split(root)
            .join('<ROOT>'),
        ]),
      ),
    ).toEqual(WORKTREE_META)

    // The raw (manifest v1) pre-restore copy of the same home carries the skills tree byte for byte.
    const raw = await rawCopy({
      kind: 'pre-restore',
      appHome: source.appHome,
      dbPath: join(root, 'no-db.sqlite'),
    })
    expect(await tarList(raw.path)).toEqual(RAW_COPY_ENTRIES)
    expect(raw.copied).toEqual({ db: false, wal: false, shm: false, skills: true })
    const rawExtract = join(root, 'raw-extract')
    mkdirSync(rawExtract, { recursive: true })
    await extractTarGz(raw.path, rawExtract)
    expect(tree(join(rawExtract, 'skills'))).toEqual(SKILLS_TREE)

    // A cold restore into home B (other config, a stale skill, the safety copy on); both captured worktrees are lost.
    const homeB = join(root, 'home-b')
    mkdirSync(join(homeB, 'skills', 'stale', 'files'), { recursive: true })
    writeFileSync(join(homeB, 'skills', 'stale', 'files', 'SKILL.md'), 'stale\n')
    writeFileSync(join(homeB, 'config.json'), '{"language":"en-US"}\n')
    rmSync(source.worktrees.running.path, { recursive: true, force: true })
    rmSync(source.worktrees.interrupted.path, { recursive: true, force: true })
    const restored = await coldRestoreForTest(backup.path, { appHome: homeB })
    expect(restored.outcome).toBe('completed')
    const operation = restored.operation.payload
    expect(operation.status).toBe('verified')
    const { tableRows, filesystemSafetyBackupPath, ...staged } = operation.staged!
    expect(staged).toEqual({
      direction: 'same',
      migrated: false,
      safetyBackupPath: null,
      restoredConfig: true,
      restoredSkills: true,
      includesWorktrees: true,
      sourceGenerationId: source.generationId,
    })
    // Three workflow rows travel in the database (the reserved definition-host row included); two are exported.
    expect(tableRows).toMatchObject({
      tasks: 4,
      task_workspaces: 4,
      task_repository_mounts: 4,
      workflows: 3,
      skills: 0,
    })
    const preRestore = readdirSync(join(homeB, 'backups'))
      .filter((name) => name.endsWith('.tar.gz'))
      .sort()
    expect(preRestore).toHaveLength(1)
    expect(preRestore[0]).toMatch(/^pre-restore-fs-\d{13}\.tar\.gz$/)
    expect(filesystemSafetyBackupPath).toBe(join(homeB, 'backups', preRestore[0]!))
    expect(operation.steps).toEqual([
      'config-swapped',
      'skills-swapped',
      'pointer-retained',
      'pointer-written',
    ])
    expect(operation.result).toEqual({
      normalized: NORMALIZED,
      worktreesReconstructed: 2,
      cleaned: true,
    })
    expect(readFileSync(join(homeB, 'config.json'), 'utf8')).toBe(CONFIG_TEXT)
    expect(tree(join(homeB, 'skills'))).toEqual(SKILLS_TREE)
    const safetyCopy = join(root, 'pre-restore-fs')
    mkdirSync(safetyCopy, { recursive: true })
    await extractTarGz(join(homeB, 'backups', preRestore[0]!), safetyCopy)
    expect(tree(safetyCopy)).toEqual(PRE_RESTORE_FS_TREE)
    expect(tree(source.worktrees.running.path, true)).toEqual(RUNNING_TREE)
    expect(await gitStatus(source.worktrees.running.path)).toEqual(RUNNING_STATUS)
    expect(tree(source.worktrees.interrupted.path, true)).toEqual(INTERRUPTED_TREE)
    expect(await gitStatus(source.worktrees.interrupted.path)).toEqual(INTERRUPTED_STATUS)
  }, 180_000)
})

function postgresqlUrlEnv(): string {
  const name = resolvePostgresqlTestUrlEnv(process.env)
  if (name === undefined)
    throw new Error('the PostgreSQL oracle cases need a disposable PostgreSQL URL')
  return name
}

/** Drops the two schemas of the test database (the restore target must be empty). */
async function emptyPostgresqlTarget(): Promise<void> {
  const runtime = createPostgresqlDatabaseRuntime({
    config: PostgresqlDatabaseConfigSchema.parse({
      provider: 'postgresql',
      urlEnv: postgresqlUrlEnv(),
      poolMax: 2,
    }),
    generationId: 'dbg_rfc717_oracle_probe',
  })
  try {
    await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
    await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
  } finally {
    await runtime.close()
  }
}

describe('RFC-717 T1 oracle: a PostgreSQL restore of the same archive', () => {
  postgresqlTest(
    'journal steps and result, the pinned config, the skills tree and the reconstructed worktrees',
    async () => {
      const root = temp('rfc717-oracle-pg-')
      const { source, backup, extracted } = await fixtureBackup(root)
      rmSync(source.worktrees.running.path, { recursive: true, force: true })
      rmSync(source.worktrees.interrupted.path, { recursive: true, force: true })
      await emptyPostgresqlTarget()
      const homeB = join(root, 'home-b')
      mkdirSync(join(homeB, 'skills', 'stale'), { recursive: true })
      const databaseConfig = {
        provider: 'postgresql' as const,
        urlEnv: postgresqlUrlEnv(),
        poolMax: 4,
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      }
      const restored = await coldRestoreForTest(backup.path, {
        appHome: homeB,
        databaseConfig,
        env: process.env,
        noSafetyBackup: true,
      })
      expect(restored.outcome).toBe('completed')
      const operation = restored.operation.payload
      expect(operation.status).toBe('verified')
      expect(operation.provider).toBe('postgresql')
      const { tableRows, ...staged } = operation.staged!
      expect(staged).toEqual({
        direction: 'same',
        migrated: false,
        safetyBackupPath: null,
        filesystemSafetyBackupPath: null,
        restoredConfig: true,
        restoredSkills: true,
        includesWorktrees: true,
        sourceGenerationId: source.generationId,
      })
      expect(tableRows).toMatchObject({ tasks: 4, workflows: 3, skills: 0 })
      expect(operation.steps).toEqual([
        'generation-activated',
        'config-swapped',
        'skills-swapped',
        'pointer-retained',
        'pointer-written',
      ])
      expect(operation.result).toEqual({
        normalized: NORMALIZED,
        worktreesReconstructed: 2,
        cleaned: true,
      })
      // The backup's config keeps this installation's admitted PostgreSQL profile: resolved through the configuration
      // schema (defaults filled in, the key `port` the schema does not know dropped), written with two-space indents.
      const config = readFileSync(join(homeB, 'config.json'), 'utf8')
      const parsed = JSON.parse(config) as Record<string, unknown>
      expect(config).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
      expect({
        language: parsed.language,
        backupIntervalMs: parsed.backupIntervalMs,
        database: parsed.database,
        port: 'port' in parsed,
      }).toEqual({
        language: 'zh-CN',
        backupIntervalMs: 0,
        database: databaseConfig,
        port: false,
      })
      expect(tree(join(homeB, 'skills'))).toEqual(SKILLS_TREE)
      expect(tree(join(extracted, 'skills'))).toEqual(SKILLS_TREE)
      expect(tree(source.worktrees.running.path, true)).toEqual(RUNNING_TREE)
      expect(await gitStatus(source.worktrees.running.path)).toEqual(RUNNING_STATUS)
      expect(tree(source.worktrees.interrupted.path, true)).toEqual(INTERRUPTED_TREE)
      expect(await gitStatus(source.worktrees.interrupted.path)).toEqual(INTERRUPTED_STATUS)
    },
    240_000,
  )
})

describe('RFC-717 T1 oracle: the hosted builder exports the same workflow YAML', () => {
  postgresqlTest(
    'the hosted archive carries the standalone YAML bytes and no config / skills / worktrees',
    async () => {
      const urlEnv = postgresqlUrlEnv()
      const environment = { project: 'rfc717-oracle', service: 'aw' }
      const env = {
        AW_DEPLOYMENT_MODE: 'crewstation',
        CS_PROJECT: environment.project,
        CS_SERVICE: environment.service,
        CS_DATABASE_URL: process.env[urlEnv]!,
      }
      const contract = getLogicalSchemaContract()
      await emptyPostgresqlTarget()
      await selectDeployment(env).migrate()
      const serving = await prepareCrewStationDatabase({
        liveSchema: persistenceSchemaBinding,
        contract,
        environment,
        schema: 'verify',
        env,
      })
      const objects = objectFixture()
      try {
        const db = serving.openBootstrapClient()
        const { hostedExecutionControl } = tablesOf(db)
        const at = Date.now()
        await db
          .insert(hostedExecutionControl)
          .values({
            id: 'global',
            epoch: 1,
            owner: 'owner',
            phase: 'active',
            leaseId: 'lease',
            expiresAt: at + 600_000,
            updatedAt: at,
          })
          .onConflictDoUpdate({
            target: hostedExecutionControl.id,
            set: {
              epoch: 1,
              owner: 'owner',
              phase: 'active',
              leaseId: 'lease',
              expiresAt: at + 600_000,
            },
          })
        await workflowFixture(db, {
          id: 'w9e3-wf-a',
          name: 'Workflow A',
          description: 'first',
          definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
        })
        await workflowFixture(db, {
          id: 'w9e3-wf-b',
          name: 'Workflow B — 中文',
          description: '',
          definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
        })
        await createDatabaseApplicationConfiguration({
          db,
          managed: { database: serving.databaseConfig },
        }).applyPatch({ language: 'en-US' })
        const fence = composeCrewStationWorkerFence(db, {
          epoch: 1,
          leaseId: 'lease',
          instanceId: 'owner',
        })
        const composed = oracleHostedBackups({
          schemaHistory: persistenceSchemaBinding.history,
          contract,
          db,
          runtime: serving.runtime.runtime,
          fence,
          objects: objects.objects,
          publications: createHostedObjectPublications({ db, fence, objects: objects.objects })
            .publications,
          installation: `${environment.project}/${environment.service}`,
          objectSpaceId: '01a13e6d-3e00-7000-9e3c-000000000001',
          secretKey: Buffer.alloc(32, 1),
        })
        const receipt = await composed.backup.request({ includeWorktrees: false })
        expect(receipt.contents).toEqual({ workflows: 2, skills: 0, db: true, config: true })
        const stored = objects.stored.get(parseHostedBackupReference(receipt.path).id)!
        const root = temp('rfc717-oracle-hosted-')
        writeFileSync(join(root, 'backup.tar.gz'), stored.bytes)
        const unpacked = join(root, 'unpacked')
        mkdirSync(unpacked)
        await extractTarGz(join(root, 'backup.tar.gz'), unpacked)
        expect(readdirSync(unpacked).sort()).toEqual([
          'database',
          'hosted-backup.json',
          'manifest.json',
          'workflows',
        ])
        expect(
          Object.fromEntries(
            readdirSync(join(unpacked, 'workflows'))
              .sort()
              .map((name) => [name, readFileSync(join(unpacked, 'workflows', name), 'utf8')]),
          ),
        ).toEqual(WORKFLOW_YAML)
        expect(
          Object.fromEntries(
            readdirSync(join(unpacked, 'workflows'))
              .sort()
              .map((name) => [name, sha256(readFileSync(join(unpacked, 'workflows', name)))]),
          ),
        ).toEqual(WORKFLOW_YAML_SHA256)
        expect(JSON.parse(readFileSync(join(unpacked, 'manifest.json'), 'utf8'))).toMatchObject({
          manifestVersion: 2,
          includesWorktrees: false,
        })
      } finally {
        await serving.runtime.close()
      }
    },
    300_000,
  )
})
