// RFC-725 T1 (AC-5, exit rule G6) — source-control operations parity transcript.
//
// Why this file exists: RFC-725 moves the node rollback, the zero-delta canonical delta and the review gate's rollback
// onto a per-deployment workspace git operations participant, moves the stale-preparation reclaim (and the
// `{appHome}/worktrees/{slug}/{taskId}` layout it scans) from task-execution into source-control's preparation binding,
// and relocates the workspace upload selection off the public composition paths. None of that may change behaviour.
// Every scenario below runs through the real code (`tests/helpers/rfc725OperationsDriver.ts` is the only seam written
// for HEAD that changes with the RFC) over real git repositories, and its transcript — outcomes, failure codes and
// messages, the files left in each worktree, the branches and lock files left in a mirror, and the log lines — must
// equal the one recorded on HEAD 8c08586e1 (`RFC725_PARITY_RECORD=1`) in
// `tests/fixtures/rfc725-source-control-operations-parity.json`. The reclaim reads the task and mirror rows, so it runs
// on both engines.
//
// The hosted deployment's node and review rollbacks are not in the transcript: RFC-725 replaces the local git functions
// both deployments bound with an explicit hosted refusal (design §0.1), so their failure code and message change by
// design. `RFC725_PROBE_OUT=<file>` writes what each deployment returns for them, for the design gate's record.
import { wsRef } from './helpers/workspaceRefs'
import { afterAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

import { describeEachProvider } from './helpers/eachProvider'
import { legacyStashSnapshotFixture } from './helpers/legacyStashSnapshot'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  rfc725HostedLocate,
  rfc725IsolationRoot,
  rfc725LocalIsolationFactory,
  rfc725NodeRollback,
  rfc725ReclaimMechanics,
  rfc725ReviewRollback,
  rfc725VolumeOwner,
  rfc725WorkgroupHooks,
  type Rfc725Deployment,
} from './helpers/rfc725OperationsDriver'
import { createTaskWorkspaceSession } from '@/modules/task-execution/composition/executionWorkspaceBinding'
import { createHostedIsolationWorkspaces } from '@/modules/source-control/infrastructure/crewstation/isolationWorkspace'
import { executeTaskImageWorkspaceOperation } from '@/modules/source-control/composition'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import { withScopedLogger } from './helpers/scopedLogger'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import {
  runWorkspaceUploadPolicy,
  workspaceUploadPolicy,
} from '@/modules/task-execution/application/workspaceUploads'
import { warnIfZeroDelta } from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import { taskStatusWriter } from './helpers/taskStatusWriter'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { createWorkflowExecutionQueries } from './helpers/executionResourceQueries'
import { noOpenIsolationExecutions } from './helpers/isolationExecutions'
import { runGit } from '@/platform/execution/local/gitProcess'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

const FIXTURE = resolve(import.meta.dir, 'fixtures', 'rfc725-source-control-operations-parity.json')
const RECORD = process.env.RFC725_PARITY_RECORD === '1'
const PROBE_OUT = process.env.RFC725_PROBE_OUT
const MISSING = 'deadbeef'.repeat(5)
const HOSTED = 'cs-workspace:01JR725HOSTED000000000000/'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function tempRoot(label: string): string {
  // Implementation gate S1: git prints real paths, so a temp root reached through a symlink (macOS `/var/folders`, `/tmp`)
  // must be the real one, or the transcript keeps `/private<root>` that the normalization does not replace.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `aw-rfc725-${label}-`)))
  roots.push(root)
  return root
}

type Transcript = Record<string, unknown>
const recorded: Record<string, unknown> = RECORD
  ? {}
  : (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>)
const recordedNow: Record<string, unknown> = {}
const probes: Record<string, unknown> = {}

afterAll(() => {
  if (RECORD) {
    const previous = existsSync(FIXTURE)
      ? (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>)
      : {}
    const merged = { ...previous, ...recordedNow }
    writeFileSync(
      FIXTURE,
      JSON.stringify(
        Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))),
        null,
        2,
      ) + '\n',
    )
  }
  if (PROBE_OUT !== undefined) {
    const previous = existsSync(PROBE_OUT)
      ? (JSON.parse(readFileSync(PROBE_OUT, 'utf8')) as Record<string, unknown>)
      : {}
    writeFileSync(PROBE_OUT, JSON.stringify({ ...previous, ...probes }, null, 2) + '\n')
  }
})

/** Root-relative, SHA-free and deterministic: what the transcript may contain. */
function normalize(value: unknown, root: string): unknown {
  const text = JSON.stringify(value ?? null)
  const replaced = text
    .split(root.replaceAll('\\', '\\\\'))
    .join('<root>')
    .replace(/[0-9a-f]{40}/g, '<sha>')
  return JSON.parse(replaced) as unknown
}

function check(name: string, transcript: Transcript, root: string): void {
  const normalized = normalize(transcript, root)
  if (RECORD) {
    recordedNow[name] = normalized
    return
  }
  expect(recorded[name], `scenario '${name}' has no HEAD recording`).toBeDefined()
  expect(normalized).toEqual(recorded[name])
}

async function initRepo(path: string): Promise<string> {
  mkdirSync(path, { recursive: true })
  await runGit(path, ['init', '-q', '-b', 'main'])
  await runGit(path, ['config', 'user.email', 'rfc725@example.com'])
  await runGit(path, ['config', 'user.name', 'RFC 725'])
  writeFileSync(join(path, 'a.txt'), 'original\n')
  await runGit(path, ['add', '.'])
  await runGit(path, ['commit', '-q', '-m', 'init'])
  return (await runGit(path, ['rev-parse', 'HEAD'])).stdout.trim()
}

/** A stash object of the worktree's tracked edits, as the historical pre-snapshot was taken. */
async function snapshotWith(path: string, content: string): Promise<string> {
  writeFileSync(join(path, 'a.txt'), content)
  const sha = await legacyStashSnapshotFixture(path)
  if (sha === '') throw new Error('snapshot fixture produced a clean-tree marker')
  return sha
}

function files(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[relative(path, full)] = readFileSync(full, 'utf8')
    }
  }
  if (existsSync(path)) walk(path)
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
}

function recordingLog() {
  const lines: unknown[] = []
  return {
    lines,
    log: {
      warn: (message: string, fields?: Record<string, unknown>) =>
        lines.push(['warn', message, fields ?? null]),
    },
  }
}

async function settle<T>(work: () => Promise<T>): Promise<unknown> {
  try {
    return { resolved: (await work()) ?? null }
  } catch (error) {
    return {
      rejected: {
        name: error instanceof Error ? error.name : typeof error,
        code: (error as { code?: unknown }).code ?? null,
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

// ── Node rollback (task-execution: resume, retry and the review planning share it) ────────────────────────────────

describe('RFC-725 parity: node rollback', () => {
  const single = (repo: string) => ({
    worktreePath: wsRef(repo),
    repos: [{ worktreePath: wsRef(repo), mountPath: '' }],
  })

  test('single-root rollback restores the pre-snapshot', async () => {
    const root = tempRoot('nr1')
    const repo = join(root, 'repo')
    await initRepo(repo)
    const sha = await snapshotWith(repo, 'at-snapshot\n')
    writeFileSync(join(repo, 'a.txt'), 'later\n')
    writeFileSync(join(repo, 'later.txt'), 'untracked\n')
    const { lines, log } = recordingLog()
    const outcome = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        single(repo),
        { id: 'run-1', checkpoints: [{ mountPath: '', preSnapshot: sha }] },
        {},
        log,
      ),
    )
    check('node-rollback/single-root/restores', { outcome, files: files(repo), log: lines }, root)
  })

  test('single-root rollback of a missing snapshot fails closed', async () => {
    const root = tempRoot('nr2')
    const repo = join(root, 'repo')
    await initRepo(repo)
    writeFileSync(join(repo, 'a.txt'), 'later\n')
    const { lines, log } = recordingLog()
    const outcome = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        single(repo),
        { id: 'run-2', checkpoints: [{ mountPath: '', preSnapshot: MISSING }] },
        {},
        log,
      ),
    )
    check(
      'node-rollback/single-root/missing-snapshot',
      { outcome, files: files(repo), log: lines },
      root,
    )
  })

  test('single-root check-only answers existing and missing snapshots', async () => {
    const root = tempRoot('nr3')
    const repo = join(root, 'repo')
    await initRepo(repo)
    const sha = await snapshotWith(repo, 'at-snapshot\n')
    writeFileSync(join(repo, 'a.txt'), 'later\n')
    const { lines, log } = recordingLog()
    const present = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        single(repo),
        { id: 'run-3', checkpoints: [{ mountPath: '', preSnapshot: sha }] },
        { checkOnly: true },
        log,
      ),
    )
    const missing = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        single(repo),
        { id: 'run-4', checkpoints: [{ mountPath: '', preSnapshot: MISSING }] },
        { checkOnly: true },
        log,
      ),
    )
    check(
      'node-rollback/single-root/check-only',
      { present, missing, files: files(repo), log: lines },
      root,
    )
  })

  test('a clean-tree checkpoint touches nothing', async () => {
    const root = tempRoot('nr4')
    const repo = join(root, 'repo')
    await initRepo(repo)
    writeFileSync(join(repo, 'a.txt'), 'later\n')
    const { lines, log } = recordingLog()
    const outcome = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        single(repo),
        { id: 'run-5', checkpoints: [{ mountPath: '', preSnapshot: '' }] },
        {},
        log,
      ),
    )
    check('node-rollback/clean-tree', { outcome, files: files(repo), log: lines }, root)
  })

  test('a mapped rollback checks every repository first and touches none when one is missing', async () => {
    const root = tempRoot('nr5')
    const a = join(root, 'ws', 'a')
    const b = join(root, 'ws', 'b')
    await initRepo(a)
    await initRepo(b)
    const sha = await snapshotWith(a, 'a-at-snapshot\n')
    writeFileSync(join(a, 'a.txt'), 'a-later\n')
    writeFileSync(join(b, 'a.txt'), 'b-later\n')
    const { lines, log } = recordingLog()
    const outcome = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        {
          worktreePath: wsRef(join(root, 'ws')),
          repos: [
            { worktreePath: wsRef(a), mountPath: 'a' },
            { worktreePath: wsRef(b), mountPath: 'b' },
          ],
        },
        {
          id: 'run-6',
          checkpoints: [
            { mountPath: 'a', preSnapshot: sha },
            { mountPath: 'b', preSnapshot: MISSING },
          ],
        },
        {},
        log,
      ),
    )
    check(
      'node-rollback/mapped/pre-check-refuses',
      { outcome, a: files(a), b: files(b), log: lines },
      root,
    )
  })

  test('a mapped rollback restores every repository', async () => {
    const root = tempRoot('nr6')
    const a = join(root, 'ws', 'a')
    const b = join(root, 'ws', 'b')
    await initRepo(a)
    await initRepo(b)
    const shaA = await snapshotWith(a, 'a-at-snapshot\n')
    const shaB = await snapshotWith(b, 'b-at-snapshot\n')
    writeFileSync(join(a, 'a.txt'), 'a-later\n')
    writeFileSync(join(b, 'extra.txt'), 'b-untracked\n')
    const { lines, log } = recordingLog()
    const outcome = await settle(() =>
      rfc725NodeRollback(
        'standalone',
        {
          worktreePath: wsRef(join(root, 'ws')),
          repos: [
            { worktreePath: wsRef(a), mountPath: 'a' },
            { worktreePath: wsRef(b), mountPath: 'b' },
          ],
        },
        {
          id: 'run-7',
          checkpoints: [
            { mountPath: 'a', preSnapshot: shaA },
            { mountPath: 'b', preSnapshot: shaB },
          ],
        },
        {},
        log,
      ),
    )
    check('node-rollback/mapped/restores', { outcome, a: files(a), b: files(b), log: lines }, root)
  })

  test('probe: hosted references (not in the transcript)', async () => {
    const { lines, log } = recordingLog()
    const target = {
      worktreePath: wsRef(HOSTED),
      repos: [{ worktreePath: wsRef(HOSTED), mountPath: '' }],
    }
    const act = await settle(() =>
      rfc725NodeRollback(
        'hosted',
        target,
        { id: 'run-h1', checkpoints: [{ mountPath: '', preSnapshot: 'a'.repeat(40) }] },
        {},
        log,
      ),
    )
    const checkOnly = await settle(() =>
      rfc725NodeRollback(
        'hosted',
        target,
        { id: 'run-h2', checkpoints: [{ mountPath: '', preSnapshot: 'a'.repeat(40) }] },
        { checkOnly: true },
        log,
      ),
    )
    probes['node-rollback/hosted'] = { act, checkOnly, log: lines }
  })
})

// ── Canonical delta and the zero-delta warning (task-execution's workgroup engine) ───────────────────────────────

describe('RFC-725 parity: canonical delta and the zero-delta warning', () => {
  test('the canonical delta counts tracked and untracked changes over every repository', async () => {
    const root = tempRoot('cd1')
    const a = join(root, 'a')
    const b = join(root, 'b')
    const baseA = await initRepo(a)
    const baseB = await initRepo(b)
    writeFileSync(join(a, 'a.txt'), 'changed\n')
    writeFileSync(join(b, 'new-1.txt'), 'x\n')
    writeFileSync(join(b, 'new-2.txt'), 'y\n')
    const single = await settle(() =>
      rfc725WorkgroupHooks('standalone', [{ worktreePath: a, baseCommit: baseA, mountPath: '' }])
        .getCanonicalFilesChanged!(),
    )
    const summed = await settle(() =>
      rfc725WorkgroupHooks('standalone', [
        { worktreePath: a, baseCommit: baseA, mountPath: 'a' },
        { worktreePath: b, baseCommit: baseB, mountPath: 'b' },
        { worktreePath: join(root, 'no-base'), baseCommit: null, mountPath: 'c' },
      ]).getCanonicalFilesChanged!(),
    )
    const noBase = await settle(() =>
      rfc725WorkgroupHooks('standalone', [{ worktreePath: a, baseCommit: null, mountPath: '' }])
        .getCanonicalFilesChanged!(),
    )
    const badBase = await settle(() =>
      rfc725WorkgroupHooks('standalone', [{ worktreePath: a, baseCommit: MISSING, mountPath: '' }])
        .getCanonicalFilesChanged!(),
    )
    check('canonical-delta/standalone', { single, summed, noBase, badBase }, root)
  })

  test('hosted references never yield a delta', async () => {
    const outcome = await settle(() =>
      rfc725WorkgroupHooks('hosted', [
        { worktreePath: HOSTED, baseCommit: 'a'.repeat(40), mountPath: '' },
      ]).getCanonicalFilesChanged!(),
    )
    probes['canonical-delta/hosted'] = outcome
    check(
      'canonical-delta/hosted',
      { rejected: (outcome as { rejected?: unknown }).rejected !== undefined },
      '/nonexistent-root',
    )
  })

  async function warn(
    deployment: Rfc725Deployment,
    repos: ReadonlyArray<{ worktreePath: string; baseCommit: string | null; mountPath: string }>,
  ) {
    const commits: unknown[] = []
    const lines: unknown[] = []
    await warnIfZeroDelta({
      persistence: {
        commit: async (request: { taskId: string; operations: readonly unknown[] }) => {
          commits.push(
            request.operations.map((operation) => {
              const op = operation as {
                kind: string
                message: { bodyMd: string; templateKey?: string; templateParams?: unknown }
              }
              return {
                kind: op.kind,
                bodyMd: op.message.bodyMd,
                templateKey: op.message.templateKey ?? null,
                templateParams: op.message.templateParams ?? null,
              }
            }),
          )
          return { committed: true, mintedRuns: [] }
        },
      } as never,
      snapshot: {
        taskId: 'rfc725-task',
        config: { mode: 'free_collab', outputContract: 'files' },
        assignments: [{ status: 'done' }],
      } as never,
      host: rfc725WorkgroupHooks(deployment, repos),
      log: {
        warn: (message: string, fields?: Record<string, unknown>) =>
          lines.push(['warn', message, fields ?? null]),
      } as never,
    })
    return { commits, log: lines }
  }

  test('the zero-delta warning fires only for a workgroup that changed nothing', async () => {
    const root = tempRoot('zd1')
    const repo = join(root, 'repo')
    const base = await initRepo(repo)
    const quiet = await warn('standalone', [
      { worktreePath: repo, baseCommit: base, mountPath: '' },
    ])
    writeFileSync(join(repo, 'made.txt'), 'output\n')
    const busy = await warn('standalone', [{ worktreePath: repo, baseCommit: base, mountPath: '' }])
    check('zero-delta/standalone', { quiet, busy }, root)
  })

  test('the zero-delta warning stays silent on hosted references', async () => {
    const hosted = await warn('hosted', [
      { worktreePath: HOSTED, baseCommit: 'a'.repeat(40), mountPath: '' },
    ])
    check('zero-delta/hosted', { hosted }, '/nonexistent-root')
  })
})

// ── The review gate's rollback act (collaboration, through the participant bindings) ────────────────────────────────

describe('RFC-725 parity: review rollback act', () => {
  test('the standalone binding restores a snapshot and fails closed on a missing one', async () => {
    const root = tempRoot('rr1')
    const repo = join(root, 'repo')
    await initRepo(repo)
    const sha = await snapshotWith(repo, 'at-snapshot\n')
    writeFileSync(join(repo, 'a.txt'), 'later\n')
    const rollback = rfc725ReviewRollback('standalone')
    const restored = await settle(() => rollback(repo, sha))
    const after = files(repo)
    writeFileSync(join(repo, 'a.txt'), 'later-again\n')
    const missing = await settle(() => rollback(repo, MISSING))
    check('review-rollback/standalone', { restored, after, missing, untouched: files(repo) }, root)
  })

  test('probe: hosted binding (not in the transcript)', async () => {
    const rollback = rfc725ReviewRollback('hosted')
    probes['review-rollback/hosted'] = {
      snapshot: await settle(() => rollback(HOSTED, 'a'.repeat(40))),
      cleanTree: await settle(() => rollback(HOSTED, '')),
    }
  })
})

// ── Workspace uploads (the selection moved off the public composition paths) ──────────────────────────────────────

describe('RFC-725 parity: workspace uploads', () => {
  test('uploads land under the target directory with the same names', async () => {
    const root = tempRoot('up1')
    const workspace = join(root, 'ws')
    mkdirSync(join(workspace, 'docs'), { recursive: true })
    writeFileSync(join(workspace, 'docs', 'spec.txt'), 'existing\n')
    const plan = {
      workspace: { workspaceRef: wsRef(workspace) },
      defs: new Map([
        ['doc', { key: 'doc', targetDir: 'docs' }],
        ['img', { key: 'img', targetDir: 'assets/img', onConflict: 'overwrite' as const }],
      ]),
      files: [
        {
          inputKey: 'doc',
          filename: 'spec.txt',
          declaredMime: 'text/plain',
          bytes: new TextEncoder().encode('first\n'),
        },
        {
          inputKey: 'img',
          filename: 'logo.txt',
          declaredMime: 'text/plain',
          bytes: new TextEncoder().encode('second\n'),
        },
      ],
      limits: { perFile: 1024, perRequest: 4096, perCount: 8 },
    }
    const result = await settle(async () => {
      const done = await runWorkspaceUploadPolicy(
        workspaceUploadPolicy(plan, createFileWorkspaceUploadContentFactory()),
      )
      return Object.fromEntries(done.packedByKey)
    })
    const broken = await settle(() =>
      runWorkspaceUploadPolicy(workspaceUploadPolicy(plan, {} as never)),
    )
    const unbound = await settle(() =>
      runWorkspaceUploadPolicy(workspaceUploadPolicy(plan, { bind: () => ({}) } as never)),
    )
    check('uploads/local', { result, files: files(workspace), broken, unbound }, root)
  })
})

// ── The stale-preparation reclaim before a retried deferred preparation ─────────────────────────────────────────────

describeEachProvider('RFC-725 parity: stale preparation reclaim', (h) => {
  const WF = '01JR725WF00000000000000000'
  const TASK = '01JR725TASK000000000000000'
  const REPO = '01JR725REPO000000000000000'

  async function seed(input: { appHome: string; mirror: string | null; group?: string }) {
    await workflowFixture(h.db, {
      id: WF,
      name: 'rfc725 parity',
      definition: '{}',
      createdAt: 1,
      updatedAt: 1,
    })
    if (input.mirror !== null) {
      const { cachedRepos } = tablesOf(h.db)
      await insertOne(h.db, cachedRepos, {
        id: REPO,
        urlHash: 'rfc725-url-hash',
        urlRedacted: 'https://example.invalid/rfc725.git',
        localPath: input.mirror,
        defaultBranch: 'main',
        lastFetchedAt: 1,
        createdAt: 1,
      })
    }
    await taskFixture(h.db, {
      id: TASK,
      workflowId: WF,
      workflowSnapshot: { $schema_version: 3, nodes: [], edges: [] },
      repoPath: '',
      cachedRepoId: input.group === undefined ? REPO : null,
      repoGroupId: input.group ?? null,
      worktreePath: '',
      baseBranch: 'main',
      branch: '',
      status: 'pending',
      inputs: {},
      startedAt: 1,
    })
  }

  async function mirrorState(mirror: string) {
    const branches = (
      await runGit(mirror, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])
    ).stdout
      .split('\n')
      .filter(Boolean)
      .sort()
    const locks: string[] = []
    const walk = (dir: string) => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.lock')) locks.push(relative(mirror, full))
      }
    }
    walk(join(mirror, '.git', 'refs'))
    const registered = (await runGit(mirror, ['worktree', 'list', '--porcelain'])).stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length))
      .sort()
    return { branches, locks: locks.sort(), registered }
  }

  async function reclaim(
    appHome: string,
    source: Record<string, string> = { kind: 'cached-repo', cachedRepoId: REPO },
  ) {
    const lines: unknown[] = []
    const outcome = await withScopedLogger(async (logger) => {
      logger.configure({ jsonMode: true, level: 'info' })
      logger.setStdoutWriter((line) => {
        const entry = JSON.parse(line) as Record<string, unknown>
        if (typeof entry.message === 'string' && /reclaim|stale prep/.test(entry.message)) {
          // The timestamp and a lock's measured age vary run to run; the age only has to clear the 60 s threshold.
          const { ts: _ts, ageMs, ...rest } = entry
          lines.push(ageMs === undefined ? rest : { ...rest, staleAge: Number(ageMs) >= 60_000 })
        }
      })
      const mechanics = rfc725ReclaimMechanics({
        db: h.db,
        appHome,
        deps: {
          db: h.db,
          createWorkflowExecutionQueries,
          runtimeLifecycle: taskStatusWriter(h.db),
          nodeRuns: new DrizzleNodeRunLifecyclePersistence(h.db),
          loadFrozenSpaceLayout: async () => {
            throw new Error('rfc725-no-frozen-layout')
          },
        },
      })
      return await settle(() =>
        mechanics.prepare({
          descriptor: {
            taskId: TASK,
            workflowId: WF,
            taskName: 'rfc725',
            source,
            workingBranch: null,
            requestedRef: null,
            spaceKind: 'remote',
            gitCommitIdentity: null,
            hasPriorAttempt: true,
          },
          context: { signal: new AbortController().signal } as never,
        } as never),
      )
    })
    // Directory listing order is the filesystem's: keep the phase order (consecutive messages) and sort within it.
    const order = lines
      .map((line) => (line as { message: string }).message)
      .filter((message, index, all) => index === 0 || all[index - 1] !== message)
    const sorted = [...lines].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return { outcome: outcome as unknown, lines: sorted, order }
  }

  test('a retried preparation reclaims the stale worktrees, branches and ref locks first', async () => {
    const root = tempRoot('rc1')
    const appHome = join(root, 'home')
    const mirror = join(root, 'mirror')
    await initRepo(mirror)
    for (const name of [TASK, `${TASK}-2`, 'keep-me']) {
      await runGit(mirror, ['branch', `agent-workflow/${name}`])
    }
    const lock = join(mirror, '.git', 'refs', 'heads', 'agent-workflow', `${TASK}-3.lock`)
    writeFileSync(lock, '')
    const old = new Date(Date.now() - 10 * 60 * 1_000)
    utimesSync(lock, old, old)
    const fresh = join(mirror, '.git', 'refs', 'heads', 'agent-workflow', `${TASK}-4.lock`)
    writeFileSync(fresh, '')
    for (const slug of ['slug-a', 'slug-b']) {
      mkdirSync(join(appHome, 'worktrees', slug, TASK, 'nested'), { recursive: true })
      writeFileSync(join(appHome, 'worktrees', slug, TASK, 'nested', 'f.txt'), 'x\n')
    }
    mkdirSync(join(appHome, 'worktrees', 'slug-a', 'other-task'), { recursive: true })
    writeFileSync(join(appHome, 'worktrees', 'stray-file'), 'x\n')
    // A registered worktree whose directory is gone: `worktree prune` drops its registration.
    const registeredGone = join(root, 'gone-worktree')
    await runGit(mirror, ['worktree', 'add', '-q', '-b', 'scratch-wt', registeredGone])
    rmSync(registeredGone, { recursive: true, force: true })
    await seed({ appHome, mirror })
    const result = await reclaim(appHome)
    const leftover = existsSync(join(appHome, 'worktrees'))
      ? readdirSync(join(appHome, 'worktrees'), { recursive: true }).map(String).sort()
      : null
    check(
      `reclaim/${h.capabilities.provider}/cached-repo`,
      {
        order: result.order,
        lines: result.lines,
        worktrees: leftover,
        mirror: await mirrorState(mirror),
        freshLockKept: existsSync(fresh),
        staleLockKept: existsSync(lock),
      },
      root,
    )
  })

  // RFC-294 F61 (plan §4.3): a task on a repository group names no mirror itself; the group's members do.
  test('a retried preparation of a repository group reclaims in the mirror of every member, and only there', async () => {
    const root = tempRoot('rc3')
    const appHome = join(root, 'home')
    const GROUP = '01JR725GROUP00000000000000'
    const CHILD = '01JR725CHILD00000000000000'
    // `twice` is mounted at two paths, `nested` through a child group; `outsider` belongs to no member.
    const mirrors = {
      twice: '01JR725TWICE00000000000000',
      nested: '01JR725NESTED0000000000000',
      outsider: '01JR725OUTSIDE000000000000',
    }
    const pathOf = (name: string) => join(root, `mirror-${name}`)
    await seed({ appHome, mirror: null, group: GROUP })
    const { cachedRepos, repoGroups, repoGroupNodes } = tablesOf(h.db)
    const old = new Date(Date.now() - 10 * 60 * 1_000)
    for (const [name, id] of Object.entries(mirrors)) {
      const mirror = pathOf(name)
      await initRepo(mirror)
      // The same leftovers in all three: the task's branches, another task's branch, a stale lock, a gone worktree.
      for (const branch of [TASK, `${TASK}-2`, 'keep-me'])
        await runGit(mirror, ['branch', `agent-workflow/${branch}`])
      const lock = join(mirror, '.git', 'refs', 'heads', 'agent-workflow', `${TASK}-3.lock`)
      writeFileSync(lock, '')
      utimesSync(lock, old, old)
      const gone = join(root, `gone-${name}`)
      await runGit(mirror, ['worktree', 'add', '-q', '-b', 'scratch-wt', gone])
      rmSync(gone, { recursive: true, force: true })
      await insertOne(h.db, cachedRepos, {
        id,
        urlHash: `rfc725-${name}`,
        urlRedacted: `https://example.invalid/${name}.git`,
        localPath: mirror,
        defaultBranch: 'main',
        lastFetchedAt: 1,
        createdAt: 1,
      })
    }
    for (const id of [GROUP, CHILD])
      await insertOne(h.db, repoGroups, {
        id,
        name: id,
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        schemaVersion: 2,
      })
    const directory = { attachmentKind: null, cachedRepoId: null, childGroupId: null }
    const repository = { attachmentKind: 'repo' as const, childGroupId: null }
    await h.db.insert(repoGroupNodes).values([
      { groupId: GROUP, path: '', ...directory },
      { groupId: GROUP, path: 'one', ...repository, cachedRepoId: mirrors.twice },
      { groupId: GROUP, path: 'two', ...repository, cachedRepoId: mirrors.twice },
      {
        groupId: GROUP,
        path: 'libs',
        attachmentKind: 'group',
        cachedRepoId: null,
        childGroupId: CHILD,
      },
      { groupId: CHILD, path: '', ...directory },
      { groupId: CHILD, path: 'core', ...repository, cachedRepoId: mirrors.nested },
    ])
    mkdirSync(join(appHome, 'worktrees', 'group-slug', TASK, 'one'), { recursive: true })
    mkdirSync(join(appHome, 'worktrees', 'group-slug', 'other-task'), { recursive: true })
    const result = await reclaim(appHome, { kind: 'repo-group', repoGroupId: GROUP })
    // A group whose layout does not resolve is skipped without a word: the recording must not be of that.
    expect(result.order).toContain('reclaimed a stale prep branch before retry')
    check(
      `reclaim/${h.capabilities.provider}/group-members`,
      {
        order: result.order,
        lines: result.lines,
        worktrees: readdirSync(join(appHome, 'worktrees'), { recursive: true }).map(String).sort(),
        twice: await mirrorState(pathOf('twice')),
        nested: await mirrorState(pathOf('nested')),
        outsider: await mirrorState(pathOf('outsider')),
      },
      root,
    )
  })

  test('an unreadable worktrees root and a vanished group only warn', async () => {
    const root = tempRoot('rc2')
    const appHome = join(root, 'home')
    mkdirSync(appHome, { recursive: true })
    writeFileSync(join(appHome, 'worktrees'), 'not a directory\n')
    await seed({ appHome, mirror: null, group: '01JR725GONEGROUP0000000000' })
    const result = await reclaim(appHome)
    check(
      `reclaim/${h.capabilities.provider}/unreadable-root`,
      {
        order: result.order,
        lines: (result.lines as Array<Record<string, unknown>>).map((line) => ({
          ...line,
          error: typeof line.error === 'string' ? line.error.split(':')[0] : null,
        })),
        rootIsFile: statSync(join(appHome, 'worktrees')).isFile(),
      },
      root,
    )
  })
})

// ── The storage root (the isolation scenes' and the isolation read's) and the hosted last hop ─────────────────────

describe('RFC-725 parity: storage root and hosted locations', () => {
  const scene = (opts: Record<string, unknown>, repos: readonly Record<string, unknown>[]) =>
    createTaskWorkspaceSession(
      () =>
        ({
          taskId: 'rfc725-iso-task',
          opts,
          repos,
        }) as never,
    )

  test('local isolation scenes and the isolation read live under the app home', async () => {
    const root = tempRoot('sr1')
    const appHome = join(root, 'home')
    const repo = join(root, 'canon')
    await initRepo(repo)
    const session = scene({ appHome, isolationWorkspaces: rfc725LocalIsolationFactory(appHome) }, [
      { repoPath: repo, worktreePath: repo, mountPath: '', baseBranch: 'main' },
    ])
    const scope = await session.scope()
    const chosen = await scope.chooseGeneration('nodeA')
    const created = await scope.create({ key: chosen.key, dbNodeRunId: 'nodeA' })
    const roots = {
      persisted: await rfc725IsolationRoot(appHome, {
        taskId: 'rfc725-iso-task',
        nodeRunId: 'node-2',
        persistedWorkspaceRef: wsRef(join(appHome, 'iso', 'rfc725-iso-task', 'node-2-g1')),
      }),
      legacy: await rfc725IsolationRoot(appHome, {
        taskId: 'rfc725-iso-task',
        nodeRunId: 'node-3',
        persistedWorkspaceRef: null,
      }),
    }
    await scope.discard(created, undefined as never)
    check(
      'storage-root/local',
      {
        chosen,
        workspaceRef: created.workspaceRef,
        repositories: created.repositories.map((repository) => repository.workspaceRef),
        roots,
      },
      root,
    )
  })

  test('the hosted isolation helper request still names the volume root', async () => {
    const requests: string[] = []
    const helper: WorkspaceHelper = {
      async call<T>(taskId: string, operation: string, value: unknown): Promise<T> {
        requests.push(JSON.stringify({ taskId, operation, value }))
        const method = (value as { method?: string }).method
        if (method === 'chooseGeneration') return { key: 'nodeA', generation: 0, reclaimed: 0 } as T
        return { stdout: 'abc\n', stderr: '', exitCode: 0 } as T
      },
    }
    const session = scene(
      {
        appHome: '/home/agent-workflow/.agent-workflow',
        isolationWorkspaces: createHostedIsolationWorkspaces(helper, noOpenIsolationExecutions),
      },
      [
        {
          repoPath: 'cs-workspace:01JR725PARENT0000000000000/repos/repo',
          worktreePath: 'cs-workspace:01JR725PARENT0000000000000/worktrees/parent',
          mountPath: '',
          baseBranch: 'main',
        },
      ],
    )
    const scope = await session.scope()
    await scope.chooseGeneration('nodeA')
    await scope.head(wsRef('cs-workspace:01JR725PARENT0000000000000/worktrees/parent'))
    check('storage-root/hosted-request', { requests }, '/nonexistent-root')
  })

  test('the task image roots a requested scene at its volume', async () => {
    const root = tempRoot('sr3')
    const repo = join(root, 'repos', 'repo')
    const worktree = join(root, 'worktrees', 't')
    await initRepo(repo)
    await runGit(repo, ['worktree', 'add', '-q', '-b', 'agent-workflow/t', worktree])
    // The request a hosted control plane sends (`storageRootRef` is the volume root it always named).
    const binding = {
      taskId: 't',
      storageRootRef: '/work',
      repositories: [
        { repositoryRef: repo, workspaceRef: worktree, mount: '', baseBranch: 'main' },
      ],
    }
    const recover = await settle(() =>
      executeTaskImageWorkspaceOperation(
        'isolation',
        { binding, method: 'recoverKey', args: [join(root, 'iso', 't', 'nodeB-g2'), 'nodeB'] },
        undefined,
        root,
      ),
    )
    const chosen = await settle(() =>
      executeTaskImageWorkspaceOperation(
        'isolation',
        { binding, method: 'chooseGeneration', args: ['nodeA'] },
        undefined,
        root,
      ),
    )
    const created = await settle(async () => {
      const workspace = (await executeTaskImageWorkspaceOperation(
        'isolation',
        { binding, method: 'create', args: [{ key: 'nodeA', dbNodeRunId: 'nodeA' }] },
        undefined,
        root,
      )) as { workspaceRef: string }
      return workspace.workspaceRef
    })
    check('storage-root/task-image', { recover, chosen, created }, root)
  })

  test('hosted references resolve to the same volume, path and errors', async () => {
    const refs: Array<[string, string | undefined]> = [
      ['cs-workspace:01JR725PARENT0000000000000/', undefined],
      ['cs-workspace:01JR725PARENT0000000000000/worktrees/parent', undefined],
      ['cs-workspace:01JR725PARENT0000000000000/worktrees/parent', 'src/a.ts'],
      ['cs-workspace:01JR725PARENT0000000000000/worktrees/parent', '../escape'],
      ['cs-workspace:system%3Aintent/scratch', undefined],
      ['cs-workspace:/worktrees/parent', undefined],
      ['cs-workspace:01JR725PARENT0000000000000', undefined],
      ['/home/agent-workflow/.agent-workflow/worktrees/x', undefined],
      ['', undefined],
    ]
    const located = await Promise.all(
      refs.map(async ([ref, relative]) => ({
        ref,
        relative: relative ?? null,
        locate: await settle(async () => rfc725HostedLocate(ref, relative)),
        owner: await settle(async () => rfc725VolumeOwner(ref)),
      })),
    )
    check('hosted-locations', { located }, '/nonexistent-root')
  })
})
