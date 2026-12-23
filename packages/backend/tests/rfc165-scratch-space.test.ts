import { wsRef } from './helpers/workspaceRefs'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { readTaskFixtures, readTaskRepoFixtures, workflowFixture } from './helpers/model'
import { launchTestTask } from './helpers/productionTaskLaunch'
// RFC-395 II-pre：GC 改接生产 workspaceMaintenance，断言其回执及实际目录 / 行状态。
import { workspaceMaintenanceForTest } from './helpers/workspaceMaintenance'
// LOCKS: RFC-165 T2a — scratch-space materialization (design §3, §11.3).
//
// Cases:
//   S1 scratch launch → pending row whose workspace IS a fresh git repo:
//      repo_path === worktree_path === {appHome}/scratch/{taskId}, branch
//      'main', baseCommit = the empty root commit, space_kind 'scratch',
//      single task_repos row with repoUrl NULL.
//   S2 root-commit identity: platform AW_INTERNAL_GIT_IDENTITY by default
//      (never the ambient git config — design N2), per-task git identity
//      when the launch supplied one.
//   S3 the root commit is a working diff base: files produced in the
//      workspace diff against it (all-new-files semantics).
//   S4 materialize failure → exactly one FAILED row, workspace_pruned_at
//      stamped (R3-2-r4: no revivable workspace ⇒ tombstoned at birth),
//      scratch dir cleaned up, lease released.
//   S5 lease hygiene + recent_repos isolation: success path releases the
//      materializingSpaces lease and never upserts the scratch dir into
//      recent_repos (it is not a user repo).
//   S6 scratch + preCreatedWorktree (multipart) is rejected until the unified
//      materializeSpace protocol lands (T2c) — explicit 422, not half-working.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'

import { materializeSpace } from './helpers/legacyTaskWorkspace'

import { WORKSPACE_ORPHAN_MIN_AGE_MS } from '@/modules/source-control/application/workspaceMaintenance'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

interface Harness {
  db: DbClient
  appHome: string
  cleanup: () => void
}

// RFC-395 II-a: finish async workflow seeding before opening the launch transaction.
async function buildHarness(): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc165-scratch-'))
  const db = createInMemoryDb()
  await workflowFixture(db, {
    id: 'wf-scratch',
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return {
    db,
    appHome,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

const BODY = { workflowId: 'wf-scratch', name: 'scratch-task', inputs: {}, scratch: true }

describe('RFC-165 T2a — scratch-space materialization', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('S1 scratch launch → fresh git repo as workspace, scratch row shape', async () => {
    h = await buildHarness()
    const task = await launchTestTask(
      { ...BODY },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )

    const scratchDir = join(h.appHome, 'scratch', task.id)
    expect(task.status).toBe('pending')
    expect(task.spaceKind).toBe('scratch')
    expect(task.repoPath).toBe(scratchDir)
    expect(task.worktreePath).toBe(scratchDir)
    expect(task.baseBranch).toBe('main')
    expect(task.branch).toBe('main')
    expect(task.repoUrl).toBe(null)
    expect(existsSync(scratchDir)).toBe(true)

    // The workspace is a real git repo with exactly ONE (empty root) commit,
    // and baseCommit points at it (snapshot machinery resolves HEAD).
    const count = await runGit(scratchDir, ['rev-list', '--count', 'HEAD'])
    expect(count.stdout.trim()).toBe('1')
    const head = await runGit(scratchDir, ['rev-parse', 'HEAD'])
    expect(task.baseCommit).toBe(head.stdout.trim())

    // Single task_repos row mirrors the scratch layout.
    const rows = await readTaskRepoFixtures(h.db, { taskId: task.id })
    expect(rows.length).toBe(1)
    expect(rows[0]!.repoIndex).toBe(0)
    expect(rows[0]!.repoPath).toBe(scratchDir)
    expect(rows[0]!.repoUrl).toBe(null)
    expect(rows[0]!.baseBranch).toBe('main')
    expect(rows[0]!.worktreePath).toBe(wsRef(scratchDir))
  })

  test('S2 root-commit identity: platform default, overridden by resolved task identity', async () => {
    h = await buildHarness()
    const plain = await launchTestTask(
      { ...BODY },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    const plainAuthor = await runGit(join(h.appHome, 'scratch', plain.id), [
      'log',
      '-1',
      '--format=%an <%ae>',
    ])
    expect(plainAuthor.stdout.trim()).toBe('agent-workflow <agent-workflow@localhost>')

    const { users } = tablesOf(h.db)
    await insertOne(h.db, users, {
      id: 'scratch-owner',
      username: 'scratch-owner',
      email: 'a@example.com',
      displayName: 'Alice',
      role: 'admin',
      status: 'active',
      passwordHash: '',
      gitName: 'Alice',
      createdAt: 1,
      updatedAt: 1,
    })
    const withId = await launchTestTask(
      { ...BODY, name: 'scratch-task-2' },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        actorUserId: 'scratch-owner',
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    const author = await runGit(join(h.appHome, 'scratch', withId.id), [
      'log',
      '-1',
      '--format=%an <%ae>',
    ])
    expect(author.stdout.trim()).toBe('Alice <a@example.com>')
  })

  test('S3 root commit is a working diff base (all-new-files)', async () => {
    h = await buildHarness()
    const task = await launchTestTask(
      { ...BODY },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    const dir = join(h.appHome, 'scratch', task.id)

    writeFileSync(join(dir, 'report.md'), '# findings\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'out'])

    const diff = await runGit(dir, ['diff', '--name-only', `${task.baseCommit}..HEAD`])
    expect(diff.stdout.trim()).toBe('report.md')
  })

  test('S4 materialize failure → failed row, tombstone stamped, dir cleaned, lease released', async () => {
    h = await buildHarness()
    // Force mkdir to fail: occupy {appHome}/scratch with a FILE.
    writeFileSync(join(h.appHome, 'scratch'), 'not a dir')
    // RFC-710: the launch's lease table (the host's in production), observed below.
    const materializingSpaces = createMaterializingSpaces()

    const task = await launchTestTask(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    expect(task.status).toBe('failed')
    expect(task.worktreePath).toBe('')
    expect(task.errorMessage ?? '').toContain('scratch-')

    const row = (await readTaskFixtures(h.db, { id: task.id }))[0]!
    expect(row.spaceKind).toBe('scratch')
    // R3-2-r4: no revivable workspace ⇒ tombstoned atomically with the row.
    expect(row.workspacePrunedAt).not.toBe(null)
    expect(materializingSpaces.size).toBe(0)
  })

  test('S4b init failure + rm failure hard-errors with an unleased, GC-recoverable anchor', async () => {
    h = await buildHarness()
    // Install a per-test git template whose pre-commit hook makes the scratch
    // root commit fail after `git init` has created a real residual repo.
    const template = join(h.appHome, 'git-template')
    const hooks = join(template, 'hooks')
    mkdirSync(hooks, { recursive: true })
    const preCommit = join(hooks, 'pre-commit')
    writeFileSync(preCommit, '#!/bin/sh\nexit 1\n')
    chmodSync(preCommit, 0o755)
    const previousTemplate = process.env.GIT_TEMPLATE_DIR
    scopedEnv.set('GIT_TEMPLATE_DIR', template)

    // RFC-710: the materialization's lease table, observed below.
    const materializingSpaces = createMaterializingSpaces()
    let thrown: unknown
    try {
      await materializeSpace(
        { ...BODY },
        {
          materializingSpaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db: h.db,
          schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
            .schedulerDriver,
          workspaceCleanupHook: (event) => {
            if (event.stage === 'owned-root-remove') {
              throw new Error('injected scratch rm failure')
            }
          },
        },
        h.appHome,
      )
    } catch (error) {
      thrown = error
    } finally {
      if (previousTemplate === undefined) scopedEnv.unset('GIT_TEMPLATE_DIR')
      else scopedEnv.set('GIT_TEMPLATE_DIR', previousTemplate)
    }

    expect(thrown).toMatchObject({
      code: 'scratch-materialize-cleanup-incomplete',
      category: 'internal',
      details: {
        materializeError: expect.stringContaining('scratch-root-commit-failed'),
        workspaceCleanup: {
          complete: false,
          failures: [{ stage: 'owned-root-remove', message: 'injected scratch rm failure' }],
        },
      },
    })
    const details = (thrown as { details: { taskId: string; path: string } }).details
    expect(details.path).toBe(join(h.appHome, 'scratch', details.taskId))
    expect(existsSync(details.path)).toBe(true)
    expect((await runGit(details.path, ['rev-parse', '--git-dir'])).exitCode).toBe(0)
    expect(materializingSpaces.has(details.taskId)).toBe(false)
    expect(await readTaskFixtures(h.db)).toHaveLength(0)

    // No row is committed on this 500 path. Recovery therefore uses the
    // existing unanchored-scratch GC after its safety age floor.
    const gc = await workspaceMaintenanceForTest(h.db, h.appHome).runGcPhase({
      phase: 'scratch',
      activeTaskIds: [],
      gitCloneTimeoutMs: 30 * 60 * 1000,
      now: Date.now() + WORKSPACE_ORPHAN_MIN_AGE_MS + 1_000,
      ...{ worktreeAutoGc: { enabled: true } },
    })
    expect(gc.removed).toBe(1)
    expect(existsSync(details.path)).toBe(false)
  })

  test('S5 lease released on success', async () => {
    // (recent_repos retired entirely by RFC-165 — nothing to pollute.)
    h = await buildHarness()
    // RFC-710: the launch's lease table (the host's in production), observed below.
    const materializingSpaces = createMaterializingSpaces()
    const task = await launchTestTask(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    expect(materializingSpaces.size).toBe(0)
    expect(task.spaceKind).toBe('scratch')
  })

  test('S8 task_repos insert failure rolls back the task row (no ghost pending row)', async () => {
    // Implementation-gate P2 (upgraded to F17-r3 dbTxSync): a DB error AFTER
    // the tasks insert used to leave a committed pending row — ownerless,
    // workspaceless, invisible to the scheduler. The launch writes are now a
    // single transaction; poison the task_repos insert INSIDE it and assert
    // the rollback is total.
    //
    // RFC-359 W10: the poison used to wrap `db.transaction` (the surface
    // `dbTxSync` opened). The launch now goes through the provider-neutral
    // `databaseSessionFor(db).transaction`, which on SQLite marks its own
    // boundary with explicit `BEGIN IMMEDIATE` / `COMMIT` and hands the body
    // the CLIENT as the transaction handle — `db.transaction` is never called,
    // so the old wrapper silently stopped poisoning anything and this test
    // went green for the wrong reason. Poison `insert` on the client itself:
    // it is the same handle the transaction body writes through, and
    // `taskRepos` is only ever inserted inside that transaction.
    h = await buildHarness()
    const realDb = h.db
    const poisoned = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (table: unknown) => {
            const { taskRepositoryMounts: taskRepos } = tablesOf(h.db)
            if (table === taskRepos) throw new Error('boom-task-repos-insert')
            return (target as unknown as { insert: (t: unknown) => unknown }).insert(table)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as DbClient

    // RFC-710: the launch's lease table (the host's in production), observed below.
    const materializingSpaces = createMaterializingSpaces()
    await expect(
      launchTestTask(
        { ...BODY },
        {
          materializingSpaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db: poisoned,
          schedulerDriver: createTaskExecutionTestTopology({ db: poisoned, driver: 'real' })
            .schedulerDriver,
          appHome: h.appHome,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        },
      ),
    ).rejects.toThrow('boom-task-repos-insert')

    // The transaction rolled back — no task row survives, the per-task
    // scratch dir is cleaned (the empty `scratch/` parent may remain),
    // lease freed.
    const rows = await readTaskFixtures(realDb)
    expect(rows.length).toBe(0)
    expect(readdirSync(join(h.appHome, 'scratch'))).toEqual([])
    expect(materializingSpaces.size).toBe(0)
  })

  test('S7 materializedSpace success handoff: launchTestTask consumes verbatim (F3)', async () => {
    h = await buildHarness()
    // RFC-710: one lease table for the materialization and the launch that consumes it (one host's).
    const materializingSpaces = createMaterializingSpaces()
    const space = await materializeSpace(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
      },
      h.appHome,
    )
    expect(space.kind).toBe('scratch')
    expect(space.earlyError).toBe(null)
    expect(space.repos.length).toBe(1)
    // The lease spans materialize → (route writes uploads here) → launchTestTask.
    expect(materializingSpaces.has(space.taskId)).toBe(true)

    // A route would write uploads into the workspace at this point.
    writeFileSync(join(space.worktreePath, 'uploaded.txt'), 'payload')

    const task = await launchTestTask(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        materializedSpace: space,
      },
    )
    expect(task.id).toBe(space.taskId) // consumed, not re-materialized
    expect(task.status).toBe('pending')
    expect(task.spaceKind).toBe('scratch')
    expect(existsSync(join(task.worktreePath, 'uploaded.txt'))).toBe(true)
    expect(materializingSpaces.size).toBe(0) // released after the row committed
  })

  test('S8 materializedSpace failure handoff: ONE failed row, no re-materialize (F3)', async () => {
    h = await buildHarness()
    writeFileSync(join(h.appHome, 'scratch'), 'not a dir') // force mkdir failure
    // RFC-710: one lease table for the materialization and the launch that consumes it (one host's).
    const materializingSpaces = createMaterializingSpaces()
    const space = await materializeSpace(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
      },
      h.appHome,
    )
    expect(space.earlyError ?? '').toContain('scratch-')
    expect(space.worktreePath).toBe('')

    const task = await launchTestTask(
      { ...BODY },
      {
        materializingSpaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        materializedSpace: space,
      },
    )
    expect(task.id).toBe(space.taskId)
    expect(task.status).toBe('failed')
    const rows = await readTaskFixtures(h.db, { id: space.taskId })
    expect(rows.length).toBe(1)
    expect(rows[0]!.workspacePrunedAt).not.toBe(null)
    expect(materializingSpaces.size).toBe(0)
  })
})
