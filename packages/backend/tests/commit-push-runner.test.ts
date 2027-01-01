import { repoRef, wsRef } from './helpers/workspaceRefs'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-075 T9/T10 — the commit&push executor against real git + a bare remote.
// Covers: happy push, skipped-empty, fallback message, auth-fail degrade
// (injected push stderr), server-hook rejection → repair → success, repair
// exhaustion, and non-fast-forward auto-merge → re-push. The framework owns
// git; the message/repair generators are injected (production wraps opencode).

import { nodeRunFixture, taskFixture, workflowFixture, readNodeRunFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { sha256Hex } from '@/platform/contracts/hash'
import { afterEach, describe, expect, test } from 'bun:test'
import { withScopedEnv } from './helpers/scopedEnv'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { runGit } from '../src/platform/execution/local/gitProcess'
import {
  runCommitPush,
  type CommitPushParams,
} from '../src/modules/task-execution/infrastructure/commitPushAttempt'
import type { CommitPushMeta } from '@agent-workflow/shared'
import type { RepositoryPublicationTransport } from '../src/modules/source-control/public/types'
import { composeSqliteCommitPushDeps } from './helpers/commitPush'
import { GitWorkspaceStore, MappedGitWorkspaceFactory } from './helpers/repositoryGitWorkspace'
import { held } from './helpers/portArtifactContent'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  createTaskExecutionContext,
  runWithTaskExecutionContext,
} from '@/modules/task-execution/application/taskExecutionContext'
import {
  CandidatePublicationStore,
  MappedCandidatePublicationTransport,
  completionBarrier,
  enteredBeforeOutcome,
} from './helpers/repositoryCandidatePublication'
import { submitIntent } from './helpers/continuationAdmission'
import { rejectionOf } from './helpers/rejectionOf'

interface Fixture {
  repo: string
  remote: string
  db: PersistenceDb
  taskId: string
  cleanup: () => void
}

async function build(
  harness: ProviderHarness,
  opts?: { rejectUnlessOk?: boolean },
): Promise<Fixture> {
  const remote = mkdtempSync(join(tmpdir(), 'aw-cpr-remote-'))
  await runGit(remote, ['init', '-q', '--bare', '-b', 'main'])
  if (opts?.rejectUnlessOk === true) {
    const hook = join(remote, 'hooks', 'pre-receive')
    writeFileSync(
      hook,
      `#!/bin/sh
while read old new ref; do
  msg=$(git log -1 --format=%s "$new" 2>/dev/null)
  case "$msg" in
    OK:*) : ;;
    *) echo "remote: rejected: commit subject must start with OK:" 1>&2; exit 1 ;;
  esac
done
exit 0
`,
    )
    chmodSync(hook, 0o755)
  }

  const repo = mkdtempSync(join(tmpdir(), 'aw-cpr-repo-'))
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.test'])
  await runGit(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'original\n')
  await runGit(repo, ['add', '.'])
  await runGit(repo, ['commit', '-q', '-m', 'init'])
  await runGit(repo, ['remote', 'add', 'origin', remote])
  await runGit(repo, ['push', '-q', '-u', 'origin', 'main'])
  await runGit(repo, ['checkout', '-q', '-b', 'feature/x'])

  // RFC-359 AC-6: the fixture used raw `INSERT INTO …` text, which only parses
  // against the bun:sqlite dialect. The same rows through the neutral query
  // builder run unchanged on both engines.
  const db = harness.db
  await workflowFixture(db, { id: 'wf', name: 'f', definition: '{}' })
  const taskId = 'task-cpr'
  await taskFixture(db, {
    id: taskId,
    name: 'cpr',
    workflowId: 'wf',
    workflowSnapshot: '{}',
    repoPath: repo,
    worktreePath: repo,
    baseBranch: 'main',
    branch: 'feature/x',
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    schemaVersion: 1,
    // The SQLite-only `rfc328_tasks_lineage_after_insert` trigger has no PostgreSQL
    // counterpart by design, so a direct fixture INSERT writes both causal columns
    // itself (root task ⇒ lineage id = own id, single `task-root` frame).
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  // RFC-098 WP-10: the commit container row is born 'running' and the mint
  // factory enforces "born-running ⟹ child row" (frontier invisibility), so
  // the fixture provides the triggering agent run the way production does.
  await nodeRunFixture(db, {
    id: 'parent-agent-run',
    taskId,
    nodeId: 'agent-1',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: 1,
  })

  return {
    repo,
    remote,
    db,
    taskId,
    cleanup: () => {
      rmSync(remote, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    },
  }
}

function baseParams(f: Fixture, over: Partial<CommitPushParams> = {}): CommitPushParams {
  return {
    taskId: f.taskId,
    agentNodeId: 'agent-1',
    agentName: 'fixer',
    parentNodeRunId: 'parent-agent-run',
    worktreePath: wsRef(f.repo),
    // RFC-727: required — the identity the former fallback took (the worktree itself).
    repositoryIdentity: repoRef(f.repo),
    repoBranch: 'feature/x',
    baseRef: 'main',
    gitUserName: 'AW Bot',
    gitUserEmail: 'bot@aw.local',
    maxRepairRetries: 3,
    diffMaxBytes: 16384,
    generateMessage: async () => ({ message: 'feat: change a' }),
    generateRepair: async () => ({ message: null }),
    ...over,
  }
}

async function remoteHasBranch(remote: string, branch: string): Promise<boolean> {
  const r = await runGit(remote, ['rev-parse', '--verify', `refs/heads/${branch}`])
  return r.exitCode === 0
}

async function readMeta(
  f: Fixture,
  nodeRunId: string,
): Promise<{ status: string; meta: CommitPushMeta }> {
  const row = (await readNodeRunFixtures(f.db, { id: nodeRunId }))[0]!
  return { status: row.status, meta: JSON.parse(row.commitPush!) as CommitPushMeta }
}

/** The real drive of the task: what works in it has a ledger of its operations. */
async function driveOf(f: Fixture, generation: string) {
  const persistence = createTaskExecutionPersistence(f.db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(f.db).historyRestrictions,
    collaborationReads: o2Ports(f.db).collaborationReads,
    activeUsers: o2Ports(f.db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(f.db).recoveryEvents,
  })
  const module = createProviderTaskExecutionModule({ daemonGeneration: generation, persistence })
  const intentId = `${generation}-intent`
  await submitIntent(f.db, {
    intentId,
    request: {
      taskId: f.taskId,
      kind: 'launch',
      source: 'rest',
      actorUserId: null,
      expectedTaskRevision: 1,
      scope: {
        executionLineageId: f.taskId,
        continuationSlotKey: f.taskId + ':root',
        slotPath: [
          { stableNodeKey: 'task-root', frozenOccurrenceKey: f.taskId, workflowRevision: null },
        ],
        operationGeneration: 0,
      },
      payload: { v: 1 },
    },
  })
  const claimed = await module.claimPersisted({ intentId, leaseMs: 120_000 })
  module.claimGate.leave(claimed.permit)
  const context = createTaskExecutionContext({ intentId, token: claimed.token, persistence })
  return <T>(work: () => Promise<T>) => runWithTaskExecutionContext(context, work)
}

const commitRows = async (f: Fixture) =>
  (await readNodeRunFixtures(f.db, { taskId: f.taskId })).filter(
    (row) => row.rerunCause === 'commit-push',
  )

describeEachProvider('提交并推送执行器（双引擎）', (harness) => {
  describe('runCommitPush', () => {
    let f: Fixture
    afterEach(() => f.cleanup())

    test('happy path: stage + commit + push, remote advanced, node done', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'new file\n')
      const { nodeRunId, meta } = await runCommitPush(
        baseParams(f),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.messageSource).toBe('llm')
      expect(meta.commitSha).toMatch(/^[a-f0-9]{40}$/)
      expect(meta.filesChanged).toBe(1)
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(true)
      const { status } = await readMeta(f, nodeRunId)
      expect(status).toBe('done')
      // RFC-735: the commit is the task's, not the machine's; the cases below only saw the platform's fallback.
      const people = await runGit(f.repo, ['log', '-1', '--format=%an <%ae> %cn <%ce>'])
      expect(people.stdout.trim()).toBe('AW Bot <bot@aw.local> AW Bot <bot@aw.local>')
    })

    test('a sibling merge-back during message generation cannot empty the commit', async () => {
      // RFC-370 hosted acceptance (2026-10-17): message generation runs without
      // the write lock, and a sibling node merging back in that window resets
      // the canonical index (RFC-130 materialize). The commit used to find the
      // index empty and end as commit-local-failed; it records the prepared tree.
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'new file\n')
      const { meta } = await runCommitPush(
        baseParams(f, {
          generateMessage: async () => {
            await runGit(f.repo, ['reset', '-q', '--mixed', 'HEAD'])
            return { message: 'feat: add b' }
          },
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushError ?? null).toBeNull()
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.commitSha).toMatch(/^[a-f0-9]{40}$/)
      expect(
        (await runGit(f.repo, ['show', '--name-only', '--format=', 'HEAD'])).stdout.trim(),
      ).toBe('b.txt')
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(true)
    })

    test('null task identity → fixed platform fallback commits (never ambient config)', async () => {
      // RFC-165 regression lock (CI incident 29104878034): a URL/scratch
      // worktree's cache-clone parent carries no local user.*, and CI hosts
      // have no global gitconfig — "inherit the ambient config" made every
      // identity-less autoCommitPush task die as commit-local-failed. The
      // runner must inject the fixed platform identity via `-c`, which also
      // OVERRIDES whatever ambient config a dev machine happens to have —
      // asserting the author string proves the fallback took effect here.
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const { meta } = await runCommitPush(
        baseParams(f, { gitUserName: null, gitUserEmail: null }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('pushed')
      const author = await runGit(f.repo, ['log', '-1', '--format=%an <%ae>'])
      expect(author.stdout.trim()).toBe('agent-workflow <agent-workflow@localhost>')
    })

    test('inherited GIT_AUTHOR_*/GIT_COMMITTER_* env cannot leak into framework commits', async () => {
      // Codex P2: git gives GIT_AUTHOR_*/GIT_COMMITTER_* env precedence over
      // `-c user.*`, and runGit passes process.env through — a daemon started
      // from a shell exporting those would stamp (or break) every framework
      // commit. The runner must inject its own identity env on commit-class
      // operations, outranking whatever it inherited.
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      await withScopedEnv(
        {
          GIT_AUTHOR_NAME: 'Evil Ambient',
          GIT_AUTHOR_EMAIL: 'evil@ambient',
          GIT_COMMITTER_NAME: 'Evil Ambient',
          GIT_COMMITTER_EMAIL: 'evil@ambient',
        },
        async () => {
          const { meta } = await runCommitPush(
            baseParams(f, { gitUserName: null, gitUserEmail: null }),
            composeSqliteCommitPushDeps(f.db),
          )
          expect(meta.pushOutcome).toBe('pushed')
          const author = await runGit(f.repo, ['log', '-1', '--format=%an <%ae> %cn <%ce>'])
          expect(author.stdout.trim()).toBe(
            'agent-workflow <agent-workflow@localhost> agent-workflow <agent-workflow@localhost>',
          )
        },
      )
    })

    test('no changes → skipped-empty, no commit', async () => {
      f = await build(harness)
      const { meta } = await runCommitPush(baseParams(f), composeSqliteCommitPushDeps(f.db))
      expect(meta.pushOutcome).toBe('skipped-empty')
      expect(meta.commitSha).toBeNull()
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(false)
    })

    test('RFC-308 mixed changes commit only allowed paths and expose a bounded receipt', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'a.txt'), 'must stay local\n')
      writeFileSync(join(f.repo, 'b.txt'), 'publish me\n')
      const { meta } = await runCommitPush(
        baseParams(f, { excludePatterns: ['/a.txt'] }),
        composeSqliteCommitPushDeps(f.db),
      )

      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.exclusions).toMatchObject({ count: 1, paths: ['a.txt'], historyBlocked: false })
      expect((await runGit(f.repo, ['show', '--format=', '--name-only', 'HEAD'])).stdout).toContain(
        'b.txt',
      )
      expect((await runGit(f.repo, ['show', 'HEAD:a.txt'])).stdout).toBe('original\n')
      expect((await runGit(f.repo, ['status', '--short'])).stdout).toContain('a.txt')
    })

    test('RFC-308 all candidates excluded → skipped-excluded, no commit or push', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'a.txt'), 'must stay local\n')
      const before = (await runGit(f.repo, ['rev-parse', 'HEAD'])).stdout.trim()
      const { meta } = await runCommitPush(
        baseParams(f, { excludePatterns: ['/a.txt'] }),
        composeSqliteCommitPushDeps(f.db),
      )

      expect(meta.pushOutcome).toBe('skipped-excluded')
      expect(meta.exclusions?.paths).toEqual(['a.txt'])
      expect((await runGit(f.repo, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(before)
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(false)
    })

    test('RFC-308 local ancestor leak blocks the later platform push', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'leak.trace'), 'secret\n')
      await runGit(f.repo, ['add', '-A'])
      await runGit(f.repo, ['commit', '-q', '-m', 'agent local commit'])
      writeFileSync(join(f.repo, 'b.txt'), 'otherwise publishable\n')

      const { nodeRunId, meta } = await runCommitPush(
        baseParams(f, { excludePatterns: ['*.trace'] }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('commit-local-excluded-history')
      expect(meta.exclusions).toMatchObject({ paths: ['leak.trace'], historyBlocked: true })
      expect((await readMeta(f, nodeRunId)).status).toBe('failed')
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(false)
    })

    test('git add failure is never misreported as skipped-empty', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'must remain visible\n')
      const fakeRunGit = (async (
        cwd: string,
        args: string[],
        opts?: Parameters<typeof runGit>[2],
      ) =>
        args[0] === 'add'
          ? { stdout: '', stderr: 'fatal: index is locked', exitCode: 128 }
          : runGit(cwd, args, opts)) as typeof runGit
      const { nodeRunId, meta } = await runCommitPush(
        baseParams(f),
        composeSqliteCommitPushDeps(f.db, { runGit: fakeRunGit }),
      )
      expect(meta.pushOutcome).toBe('commit-local-failed')
      expect(meta.pushError).toContain('index is locked')
      expect((await readMeta(f, nodeRunId)).status).toBe('failed')
      expect((await runGit(f.repo, ['status', '--short'])).stdout).toContain('b.txt')
    })

    test('null LLM message → deterministic fallback, still pushes', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const { meta } = await runCommitPush(
        baseParams(f, { generateMessage: async () => ({ message: null }) }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.messageSource).toBe('fallback')
    })

    test('unreaped commit-message child blocks framework commit and push', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'must not be committed\n')
      const { meta } = await runCommitPush(
        baseParams(f, {
          generateMessage: async () => ({ message: null, processUnreaped: true }),
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('commit-local-failed')
      expect(meta.pushError).toContain('could not be reaped')
      expect((await runGit(f.repo, ['log', '-1', '--format=%s'])).stdout.trim()).toBe('init')
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(false)
    })

    test('auth failure → commit-local-auth (degraded, not retried), local commit lands', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      // Inject a push that always reports an auth failure; everything else is real git.
      const fakeRunGit = (async (cwd: string, args: string[]) =>
        args.includes('push')
          ? {
              stdout: '',
              stderr: 'fatal: Authentication failed for https://host/x.git',
              exitCode: 1,
            }
          : runGit(cwd, args)) as typeof runGit

      const { nodeRunId, meta } = await runCommitPush(
        baseParams(f),
        composeSqliteCommitPushDeps(f.db, { runGit: fakeRunGit }),
      )
      expect(meta.pushOutcome).toBe('commit-local-auth')
      expect(meta.repairAttempts).toBe(0)
      expect(meta.commitSha).toMatch(/^[a-f0-9]{40}$/)
      const { status } = await readMeta(f, nodeRunId)
      expect(status).toBe('done') // degraded, not failed → task continues
      // Local commit exists on feature/x even though push failed.
      const head = (await runGit(f.repo, ['log', '-1', '--format=%s'])).stdout.trim()
      expect(head).toBe('feat: change a')
    })

    test('RFC-321 personal auth failure keeps one fixed session and never falls back to global', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      let openings = 0
      let closes = 0
      let networkPushes = 0
      const publicationTransport: RepositoryPublicationTransport = {
        async open(input) {
          openings += 1
          expect(input.subject).toEqual({ kind: 'user', userId: 'owner-user' })
          return {
            ok: true,
            session: {
              endpointUrl: 'https://git.example.test/team/repository.git',
              receipt: {
                credentialSource: 'personal',
                credentialRevision: 7,
                endpointSource: 'admin-mapping',
                endpointBindingDigest: 'a'.repeat(64),
              },
              runNetwork(repoPath, args, options) {
                if (args.includes('push')) {
                  networkPushes += 1
                  return Promise.resolve({
                    stdout: '',
                    stderr: 'fatal: Authentication failed for repository',
                    exitCode: 1,
                  })
                }
                return runGit(repoPath, [...args], options)
              },
              close() {
                closes += 1
              },
            },
          }
        },
      }

      const { meta } = await runCommitPush(
        baseParams(f, {
          ownerUserId: 'owner-user',
          generateRepair: async () => {
            throw new Error('authentication failures must not enter repair')
          },
        }),
        composeSqliteCommitPushDeps(f.db, { publicationTransport }),
      )

      expect(meta.pushOutcome).toBe('commit-local-auth')
      expect(meta.pushError).toBe('repository-push-authentication-failed')
      expect(meta.repairAttempts).toBe(0)
      expect(meta.publicationReceipt).toMatchObject({
        credentialSource: 'personal',
        credentialRevision: 7,
      })
      expect(openings).toBe(1)
      expect(networkPushes).toBe(1)
      expect(closes).toBe(1)
    })

    test('server-hook rejection → repair → success (repairAttempts=1)', async () => {
      f = await build(harness, { rejectUnlessOk: true })
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const { meta } = await runCommitPush(
        baseParams(f, {
          generateMessage: async () => ({ message: 'bad message' }),
          generateRepair: async () => ({ message: 'OK: corrected subject' }),
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.messageSource).toBe('llm-repair')
      expect(meta.repairAttempts).toBe(1)
      // It is told as the commit that is on the remote, not as the one that was refused.
      const accepted = await runGit(f.remote, ['rev-parse', 'refs/heads/feature/x'])
      expect(meta.commitSha).toBe(accepted.stdout.trim())
      // The accepted commit carries the repaired message.
      const remoteMsg = (
        await runGit(f.remote, ['log', '-1', '--format=%s', 'feature/x'])
      ).stdout.trim()
      expect(remoteMsg).toBe('OK: corrected subject')
    })

    test('RFC-746: a message with a NUL is committed, and so is the one a repair answers with', async () => {
      // git takes the message as an argument, and no program can be started with a NUL in one: the work of the whole run
      // was done, and its commit failed on a character nobody can see.
      f = await build(harness, { rejectUnlessOk: true })
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const { meta } = await runCommitPush(
        baseParams(f, {
          generateMessage: async () => ({ message: 'first\0 try' }),
          generateRepair: async ({ currentMessage }) => ({
            message: `OK: after ${currentMessage} ${'\u{1f600}'.slice(0, 1)}`,
          }),
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushError ?? null).toBeNull()
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.messageSource).toBe('llm-repair')
      const subjects = await runGit(f.remote, ['log', '--format=%s', 'feature/x'])
      expect(subjects.stdout.split('\n')[0]).toBe('OK: after first\ufffd try \ufffd')
    })

    test('repair never satisfies the hook → exhausts retries → commit-local-failed', async () => {
      f = await build(harness, { rejectUnlessOk: true })
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const { nodeRunId, meta } = await runCommitPush(
        baseParams(f, {
          maxRepairRetries: 2,
          generateMessage: async () => ({ message: 'still bad' }),
          generateRepair: async () => ({ message: 'also bad' }),
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('commit-local-failed')
      expect(meta.repairAttempts).toBe(2)
      const { status } = await readMeta(f, nodeRunId)
      expect(status).toBe('failed')
      // Local commit still present (work preserved) — carries the last repaired
      // subject since repair amends even though the push kept failing, and the
      // staged change is in history.
      expect((await runGit(f.repo, ['log', '-1', '--format=%s'])).stdout.trim()).toBe('also bad')
      expect((await runGit(f.repo, ['show', '--stat', 'HEAD'])).stdout).toContain('b.txt')
    })

    test('non-fast-forward → bounded fetch+merge → re-push succeeds', async () => {
      f = await build(harness)
      // Advance feature/x on the remote from a second clone (different file → no conflict).
      const other = mkdtempSync(join(tmpdir(), 'aw-cpr-other-'))
      await runGit(other, ['clone', '-q', f.remote, '.'])
      await runGit(other, ['config', 'user.email', 'o@o.test'])
      await runGit(other, ['config', 'user.name', 'Other'])
      await runGit(other, ['checkout', '-q', '-b', 'feature/x', 'origin/main'])
      writeFileSync(join(other, 'remote-side.txt'), 'from remote\n')
      await runGit(other, ['add', '.'])
      await runGit(other, ['commit', '-q', '-m', 'remote work'])
      await runGit(other, ['push', '-q', 'origin', 'feature/x'])
      rmSync(other, { recursive: true, force: true })

      // Local commit on the stale feature/x → first push is non-FF.
      writeFileSync(join(f.repo, 'local-side.txt'), 'from local\n')
      const { meta } = await runCommitPush(
        baseParams(f, { excludePatterns: ['/remote-side.txt'] }),
        composeSqliteCommitPushDeps(f.db),
      )
      expect(meta.pushOutcome).toBe('pushed')
      expect(meta.repairAttempts).toBe(1) // one non-FF merge cycle
      // Remote now has both files reachable from feature/x.
      expect(await remoteHasBranch(f.remote, 'feature/x')).toBe(true)
    })

    // RFC-076 C4 — the write lock (scheduler's writeSem) protects both local Git
    // mutation windows: stage+diff capture, then commit. It remains released for
    // slow LLM generation and network push, so a concurrent writer is serialized
    // only where sharing the worktree/index would corrupt function.
    test('C4: write lock spans stage+diff and commit, but is released during message-gen', async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'new file\n')
      const events: string[] = []
      let held = false
      const observedRunGit: typeof runGit = async (cwd, args, opts) => {
        if (args[0] === 'commit') events.push(`commit(held=${held})`)
        return runGit(cwd, args, opts)
      }
      await runCommitPush(
        baseParams(f, {
          acquireWrite: async () => {
            held = true
            events.push('acquire')
            return () => {
              held = false
              events.push('release')
            }
          },
          generateMessage: async () => {
            events.push(`msg(held=${held})`)
            return { message: 'feat: locked capture' }
          },
        }),
        composeSqliteCommitPushDeps(f.db, { runGit: observedRunGit }),
      )
      // Capture is locked, message generation is not, and local commit reacquires
      // the lock before touching Git's shared index/ref state.
      expect(events).toEqual([
        'acquire',
        'release',
        'msg(held=false)',
        'acquire',
        'commit(held=true)',
        'release',
      ])
    })

    test('C4: write lock is released even when nothing is staged (skipped-empty)', async () => {
      f = await build(harness)
      let released = false
      const { meta } = await runCommitPush(
        baseParams(f, {
          acquireWrite: async () => () => {
            released = true
          },
        }),
        composeSqliteCommitPushDeps(f.db),
      )
      // The finally around stage+diff must release even on the early skip return.
      expect(meta.pushOutcome).toBe('skipped-empty')
      expect(released).toBe(true)
    })
  })
})

// RFC-370: the real provider lifecycle/receipt and real Git use opaque selected references.
describeEachProvider('RFC-370 selected Git in actual commit-push', (harness) => {
  test('capture waits for selected command ACK; root history stays local and one session publishes/verifies', async () => {
    const f = await build(harness)
    try {
      const store = new GitWorkspaceStore(),
        ref = 'opaque:commit-root'
      store.locations.set(ref, f.repo)
      const factory = Object.freeze(new MappedGitWorkspaceFactory(store))
      const entered = held<void>(),
        release = held<void>()
      store.before = async (call) => {
        if (call.method === 'run' && call.args?.join(' ') === 'diff --cached --numstat') {
          entered.resolve()
          await release.promise
        }
      }
      writeFileSync(join(f.repo, 'b.txt'), 'selected content\n')
      writeFileSync(join(f.repo, 'trace.tmp'), 'excluded content\n')
      const locks: string[] = []
      let generated = 0
      const native = composeSqliteCommitPushDeps(f.db)
      const pending = runCommitPush(
        baseParams(f, {
          worktreePath: wsRef(ref),
          repositoryIdentity: repoRef('opaque:repository'),
          excludePatterns: ['*.tmp'],
          acquireWrite: async () => {
            locks.push('acquire')
            return () => {
              locks.push('release')
            }
          },
          generateMessage: async () => {
            generated += 1
            return { message: 'selected root commit' }
          },
        }),
        {
          ...native,
          repositoryGitWorkspaces: factory,
          publicationTransport: store.transport(native.publicationTransport),
          // RFC-527: the commit attempt has no legacy git runner any more; the selected factory is the only path.
        },
      )
      try {
        await entered.promise
        expect(generated).toBe(0)
        expect(locks).toEqual(['acquire'])
        const { nodeRuns } = tablesOf(f.db)
        const running = (
          await f.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, f.taskId))
        ).filter((row) => row.rerunCause === 'commit-push')
        expect(running).toHaveLength(1)
        expect(running[0]!.status).toBe('running')
        expect(store.opened).toBe(0)
      } finally {
        release.resolve()
      }
      const result = await pending
      expect(result.meta.pushOutcome).toBe('pushed')
      expect(result.meta.repoPath).toBe(ref)
      expect(result.meta.filesChanged).toBe(1)
      expect(result.meta.exclusions?.paths).toEqual(['trace.tmp'])
      expect(generated).toBe(1)
      expect(locks).toEqual(['acquire', 'release', 'acquire', 'release'])
      expect(store.bindings).toEqual([
        { taskId: f.taskId, workspaceRef: wsRef(ref), repositoryRef: repoRef('opaque:repository') },
      ])
      expect(
        store.calls
          .filter(
            (call) =>
              call.method === 'run' &&
              ['diff --cached --numstat', 'diff --cached --stat', 'diff --cached'].includes(
                call.args!.join(' '),
              ),
          )
          .map((call) => call.args),
      ).toEqual([
        ['diff', '--cached', '--numstat'],
        ['diff', '--cached', '--stat'],
        ['diff', '--cached'],
      ])
      expect(
        store.calls.some((call) => call.method === 'run' && call.args?.[0] === 'rev-list'),
      ).toBe(true)
      expect(store.networkCalls).toHaveLength(2)
      expect(
        store.networkCalls.every(
          (call) =>
            call.workspaceRef === ref &&
            (call.args.includes('push') || call.args.includes('ls-remote')),
        ),
      ).toBe(true)
      expect(store.opened).toBe(1)
      expect(store.closed).toBe(1)
      expect((await runGit(f.remote, ['rev-parse', 'refs/heads/feature/x'])).stdout.trim()).toBe(
        result.meta.commitSha!,
      )
      const persisted = await readMeta(f, result.nodeRunId)
      expect(persisted.status).toBe('done')
      expect(persisted.meta).toEqual(result.meta)
      expect((await runGit(f.repo, ['log', '-1', '--format=%an <%ae>'])).stdout.trim()).toBe(
        'AW Bot <bot@aw.local>',
      )
    } finally {
      f.cleanup()
    }
  }, 60_000)
})

// DESIGN-R2: a return Promise is insufficient; actual durable success must wait.
// CI 37219704832: the logical effect receipt wraps the actual attempt receipt.
describeEachProvider('RFC-370 publication close precedes Task and effect success', (harness) => {
  for (const rejectClose of [false, true]) {
    test(
      rejectClose
        ? 'a close that is refused after the actual push: the attempt has failed, and nothing says that it was pushed'
        : 'close ACK precedes actual persisted node and repository-effect receipts',
      async () => {
        const f = await build(harness)
        const barrier = completionBarrier()
        const failure = new Error('selected Task publication close rejected')
        const store = new CandidatePublicationStore()
        store.locations.set(f.repo, f.repo)
        store.locations.set(f.remote, f.remote)
        store.hooks.set('publication:close', async () => {
          await barrier.before()
          if (rejectClose) throw failure
        })
        let pending: ReturnType<typeof runCommitPush> | undefined
        try {
          const inDrive = await driveOf(f, 'rfc370-publication-close')
          writeFileSync(join(f.repo, 'close-ack.txt'), 'real durable publication\n')
          pending = inDrive(() =>
            runCommitPush(
              // Production shape (implementation gate S2): the repository identity is the mount's source clone, not the
              // worktree — the fence below must come from the identity.
              baseParams(f, { repositoryIdentity: repoRef('/src/identity-clone') }),
              composeSqliteCommitPushDeps(f.db, {
                publicationTransport: Object.freeze(new MappedCandidatePublicationTransport(store)),
              }),
            ),
          )
          await enteredBeforeOutcome(barrier.entered, pending)
          const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(f.db)
          const running = await commitRows(f)
          const effects = await f.db
            .select()
            .from(taskExecutionEffects)
            .where(eq(taskExecutionEffects.taskId, f.taskId))
          const attempts = await f.db
            .select()
            .from(taskExecutionEffectAttempts)
            .where(eq(taskExecutionEffectAttempts.effectId, effects[0]!.id))
          expect(running).toHaveLength(1)
          expect(running[0]!.status).toBe('running')
          expect(running[0]!.commitPush).toBeNull()
          expect(effects).toHaveLength(1)
          expect(effects[0]!.kind).toBe('repository')
          expect(effects[0]!.state).toBe('open')
          expect(effects[0]!.receiptJson).toBeNull()
          expect(attempts).toHaveLength(1)
          expect(attempts[0]!.state).toBe('acting')
          // RFC-727: the request's repository identity is required now (the former `repositoryIdentity ?? worktreePath`
          // fallback is gone); the publication fences the identity's repository key, not the worktree's.
          const { taskExecutionEffectFences } = tablesOf(f.db)
          const fences = await f.db
            .select()
            .from(taskExecutionEffectFences)
            .where(eq(taskExecutionEffectFences.effectAttemptId, attempts[0]!.id))
          expect(fences.map((fence) => fence.fenceKey)).toEqual([
            `repository:${sha256Hex(`/src/identity-clone\u0000origin\u0000feature/x`)}`,
          ])
          const remote = await runGit(f.remote, ['rev-parse', 'refs/heads/feature/x'])
          expect(remote.exitCode).toBe(0)
          expect(remote.stdout.trim()).toBe(
            (await runGit(f.repo, ['rev-parse', 'HEAD'])).stdout.trim(),
          )
          barrier.release()
          // 2026-12-31: a refused close used to leave the row and the operation open for good. Now it is an outcome like
          // the others, and still not the good one.
          const [outcome, status] = rejectClose
            ? (['commit-local-failed', 'failed'] as const)
            : (['pushed', 'done'] as const)
          const result = await pending
          expect(result.meta).toMatchObject({
            pushOutcome: outcome,
            pushError: rejectClose ? failure.message : null,
            commitSha: remote.stdout.trim(),
          })
          expect(await readMeta(f, result.nodeRunId)).toEqual({ status, meta: result.meta })
          const effect = (
            await f.db
              .select()
              .from(taskExecutionEffects)
              .where(eq(taskExecutionEffects.id, effects[0]!.id))
          )[0]!
          expect(effect.state).toBe('succeeded')
          expect(JSON.parse(effect.receiptJson!)).toMatchObject({
            v: 1,
            appliedAttemptNo: attempts[0]!.attemptNo,
            priorAmbiguityCount: 0,
            lastAttemptReceipt: { outcome, commitSha: result.meta.commitSha },
          })
          expect(store.publicationOpens).toBe(1)
          expect(store.publicationCloses).toBe(1)
        } finally {
          barrier.release()
          await pending?.catch(() => undefined)
          f.cleanup()
        }
      },
      120_000,
    )
  }
})

// 2026-12-31: what broke off in a way that nobody had foreseen ended nothing. Its row stayed at work for ever, and its
// operation kept the branch, so that the next commit of the task waited for it and the task never ended.
describeEachProvider('an attempt that breaks off ends all the same', (harness) => {
  let f: Fixture
  afterEach(() => f.cleanup())

  const gone = new Error('the way is gone')
  /** Real git, up to the first command that `stops`. */
  const gitUntil = (stops: (args: readonly string[]) => boolean): typeof runGit =>
    async function (directory, args, options) {
      if (stops(args)) throw gone
      return runGit(directory, args, options)
    }

  test('the workspace cannot be read any more: a push that failed, and nobody waits for its lock', async () => {
    f = await build(harness)
    writeFileSync(join(f.repo, 'b.txt'), 'x\n')
    let locks = 0
    const { nodeRunId, meta } = await runCommitPush(
      baseParams(f, {
        acquireWrite: async () => {
          locks++
          return () => locks--
        },
      }),
      composeSqliteCommitPushDeps(f.db, { runGit: gitUntil(([command]) => command === 'diff') }),
    )
    expect(meta).toMatchObject({
      pushOutcome: 'commit-local-failed',
      pushError: gone.message,
      commitSha: null,
    })
    expect(await readMeta(f, nodeRunId)).toEqual({ status: 'failed', meta })
    expect(locks).toBe(0)
  })

  test('cut short with its drive: it has no outcome, and whoever takes the task up finds its row at work', async () => {
    f = await build(harness)
    writeFileSync(join(f.repo, 'b.txt'), 'x\n')
    const drive = new AbortController()
    const deps = composeSqliteCommitPushDeps(f.db, {
      runGit: gitUntil((args) => {
        if (args.includes('push')) drive.abort('daemon-shutdown')
        return drive.signal.aborted
      }),
    })
    const work = runCommitPush(baseParams(f), { ...deps, signal: drive.signal })
    expect(await rejectionOf(work)).toBe(gone)
    const [row] = await commitRows(f)
    expect(row).toMatchObject({ status: 'running', finishedAt: null, commitPush: null })
  })

  // The signal that ends the service may end git as well. That comes back with an exit code, and it says nothing about what
  // the remote thinks of the push.
  for (const at of ['push', 'ls-remote'])
    test(`git is ended together with the drive, at its ${at}: no outcome either`, async () => {
      f = await build(harness)
      writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const drive = new AbortController()
      const deps = composeSqliteCommitPushDeps(f.db, {
        runGit: async (directory, args, options) => {
          if (!args.includes(at)) return runGit(directory, args, options)
          drive.abort('daemon-shutdown')
          return { exitCode: 143, stdout: '', stderr: 'Terminated: 15\n' }
        },
      })
      const work = runCommitPush(baseParams(f), { ...deps, signal: drive.signal })
      expect(await rejectionOf(work)).toMatchObject({
        message: expect.stringContaining(at === 'push' ? 'Terminated' : 'remote-changed'),
      })
      const [row] = await commitRows(f)
      expect(row).toMatchObject({ status: 'running', finishedAt: null, commitPush: null })
    })

  for (const isChanged of [true, false])
    test(`it has come to a good end while the drive was ending: ${isChanged ? 'pushed' : 'nothing to commit'}, and that counts`, async () => {
      f = await build(harness)
      if (isChanged) writeFileSync(join(f.repo, 'b.txt'), 'x\n')
      const drive = new AbortController()
      drive.abort('daemon-shutdown')
      const { nodeRunId, meta } = await runCommitPush(baseParams(f), {
        ...composeSqliteCommitPushDeps(f.db),
        signal: drive.signal,
      })
      expect(meta.pushOutcome).toBe(isChanged ? 'pushed' : 'skipped-empty')
      expect(await readMeta(f, nodeRunId)).toEqual({ status: 'done', meta })
    })

  test('its outcome cannot be written down: its row ends, and so does the next one, which may not begin', async () => {
    f = await build(harness)
    const inDrive = await driveOf(f, 'commit-outcome-lost')
    writeFileSync(join(f.repo, 'b.txt'), 'x\n')
    const deps = composeSqliteCommitPushDeps(f.db)
    const lost = new Error('the outcome could not be stored')
    const patch = deps.nodeExecution.patch.bind(deps.nodeExecution)
    deps.nodeExecution.patch = async () => {
      deps.nodeExecution.patch = patch
      throw lost
    }
    expect(await rejectionOf(inDrive(() => runCommitPush(baseParams(f), deps)))).toBe(lost)
    // Nobody knows what has become of the first: the branch is locked until the drive has ended, and the next says so.
    const refused = await rejectionOf(inDrive(() => runCommitPush(baseParams(f), deps)))
    expect(refused).toMatchObject({ code: 'task-execution-recovery-required' })
    const rows = await commitRows(f)
    expect(rows.map((row) => [row.status, row.finishedAt !== null, row.errorMessage])).toEqual([
      ['failed', true, lost.message],
      ['failed', true, (refused as Error).message],
    ])
  }, 30_000)
})

// 2026-12-31: the service may stop between the commit and its push. The workspace is clean then, and the next start took
// that for “nothing to publish”.
describeEachProvider('the attempt before this one was cut short', (harness) => {
  let f: Fixture
  afterEach(() => f.cleanup())

  /** The workspace began with `main`, and these are the commits of the attempts that have ended. */
  const cutShort = async (...commitsOfOthers: string[]) => ({
    resumes: {
      baseCommit: (await runGit(f.repo, ['rev-parse', 'main'])).stdout.trim(),
      commitsOfOthers,
    },
  })
  const committed = async (message: string, file: string, at?: string) => {
    writeFileSync(join(f.repo, file), 'made before\n')
    await runGit(f.repo, ['add', '-A'])
    const env = at === undefined ? {} : { GIT_COMMITTER_DATE: at }
    expect((await runGit(f.repo, ['commit', '-q', '-m', message], { env })).exitCode).toBe(0)
    return (await runGit(f.repo, ['rev-parse', 'HEAD'])).stdout.trim()
  }
  const send = () => runGit(f.repo, ['push', '-q', 'origin', 'HEAD:refs/heads/feature/x'])
  const onRemote = async () =>
    (await runGit(f.remote, ['rev-parse', '--verify', 'refs/heads/feature/x'])).stdout.trim()
  const attempt = (over: Partial<CommitPushParams>) =>
    runCommitPush(
      baseParams(f, {
        generateMessage: async () => {
          throw new Error('there is nothing to describe')
        },
        ...over,
      }),
      composeSqliteCommitPushDeps(f.db),
    )

  for (const sent of [false, true])
    test(`${sent ? 'after' : 'before'} its commit had arrived: that is sent, and told as if it had been made now`, async () => {
      f = await build(harness)
      const longAgo = await committed('feat: long ago', 'a.txt')
      await send()
      const commitSha = await committed('feat: made before', 'b.txt')
      if (sent) await send()
      const { nodeRunId, meta } = await attempt(await cutShort(longAgo))
      expect(meta).toMatchObject({
        pushOutcome: 'pushed',
        pushError: null,
        commitSha,
        filesChanged: 1,
        insertions: 1,
        deletions: 0,
      })
      expect(await readMeta(f, nodeRunId)).toEqual({ status: 'done', meta })
      expect(await onRemote()).toBe(commitSha)
    })

  test('its commit is refused by the remote: the agent that repairs it is told what it is about', async () => {
    f = await build(harness, { rejectUnlessOk: true })
    await committed('feat: made before', 'b.txt')
    const told: { currentMessage: string; stat: string }[] = []
    const { meta } = await attempt({
      ...(await cutShort()),
      generateRepair: async ({ currentMessage, stat }) => {
        told.push({ currentMessage, stat })
        return { message: 'OK: made before' }
      },
    })
    expect(told).toEqual([
      { currentMessage: 'feat: made before', stat: expect.stringContaining('b.txt') },
    ])
    // Another message makes another commit of it.
    expect(meta).toMatchObject({
      pushOutcome: 'pushed',
      repairAttempts: 1,
      commitSha: await onRemote(),
      filesChanged: 1,
    })
    expect((await runGit(f.remote, ['log', '-1', '--format=%s', 'feature/x'])).stdout).toBe(
      'OK: made before\n',
    )
  })

  // The one of the others may be the newer of the two: they sent it while the attempt was at work.
  test.each([
    ['older', '2020-01-01T00:00:00Z'],
    ['newer', '2090-01-01T00:00:00Z'],
  ])(
    'it had been merged with a commit of the remote that is %s: it is told by its own files',
    async (_, at) => {
      f = await build(harness)
      await runGit(f.repo, ['checkout', '-q', '-b', 'of-others'])
      await committed('feat: of others', 'theirs.txt', at)
      await runGit(f.repo, ['push', '-q', 'origin', 'HEAD:refs/heads/feature/x'])
      await runGit(f.repo, ['checkout', '-q', 'feature/x'])
      const commitSha = await committed('feat: made before', 'b.txt')
      const merged = await runGit(f.repo, ['merge', '-q', '--no-edit', 'of-others'])
      expect(merged.exitCode).toBe(0)
      const { meta } = await attempt(await cutShort())
      expect(meta).toMatchObject({
        pushOutcome: 'pushed',
        commitSha,
        filesChanged: 1,
        insertions: 1,
      })
      const subjects = await runGit(f.remote, [
        'log',
        '--format=%s',
        '--no-merges',
        'main..feature/x',
      ])
      expect(subjects.stdout.split('\n').sort()).toEqual([
        '',
        'feat: made before',
        'feat: of others',
      ])
    },
  )

  // Whatever is on the branch then is not sent in its name.
  describe('it had committed nothing, and there is nothing left', () => {
    const findsNothing = async (over: Partial<CommitPushParams>) => {
      const { meta } = await attempt(over)
      expect(meta).toMatchObject({ pushOutcome: 'skipped-empty', commitSha: null, filesChanged: 0 })
      expect(await onRemote()).toBe('')
    }

    test('the branch is new', async () => {
      f = await build(harness)
      await findsNothing(await cutShort())
    })

    test('another attempt has made a commit, and its push had failed', async () => {
      f = await build(harness)
      await findsNothing(await cutShort(await committed('feat: its push had failed', 'b.txt')))
    })

    test('the workspace began with a commit that is not on the remote', async () => {
      f = await build(harness)
      const baseCommit = await committed('wip: of a person, not sent yet', 'mine.txt')
      await findsNothing({ resumes: { baseCommit, commitsOfOthers: [] } })
    })

    test('nobody knows what the workspace began with', async () => {
      f = await build(harness)
      await committed('feat: whose is it', 'b.txt')
      await findsNothing({ resumes: { baseCommit: null, commitsOfOthers: [] } })
    })
  })

  test('something new is there as well: one commit more, and both are sent', async () => {
    f = await build(harness)
    await committed('feat: made before', 'b.txt')
    writeFileSync(join(f.repo, 'c.txt'), 'new\n')
    const { meta } = await attempt({
      ...(await cutShort()),
      generateMessage: async () => ({ message: 'feat: made now' }),
    })
    expect(meta).toMatchObject({ pushOutcome: 'pushed', messageSource: 'llm', filesChanged: 1 })
    const subjects = await runGit(f.remote, ['log', '--format=%s', 'main..feature/x'])
    expect(subjects.stdout).toBe('feat: made now\nfeat: made before\n')
  })

  test('an attempt that does not take up another one sends nothing when there is nothing to commit', async () => {
    f = await build(harness)
    await committed('feat: its push had failed', 'b.txt')
    const { meta } = await attempt({})
    expect(meta).toMatchObject({ pushOutcome: 'skipped-empty', commitSha: null })
    expect(await onRemote()).toBe('')
  })
})
