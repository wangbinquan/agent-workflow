import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-075 T11 — end-to-end scheduler trigger for auto commit&push.
//
// Drives a real task (single writer agent) through the scheduler with a stub
// opencode + a bare remote, and asserts:
//   - autoCommitPush ON  → after the writer's final output, a synthetic
//     commit&push node_run appears (pushed), and the remote received the
//     isolation branch.
//   - autoCommitPush OFF → no commit node_run (byte-baseline: zero change).
//   - RFC-370: a commit&push interrupted by a restart or a lost execution lease
//     is re-run once by the resume, so its change still reaches the remote.
//   - RFC-727 (implementation gate S2): the engine hands the publication the mount's repository identity (its
//     source clone, not its worktree), so the repository fence is keyed by the clone.
//   - clarify/readonly/no-change are covered by commit-push-core unit tests;
//     here we lock the live wiring path (diff-driven trigger + runNode-driven
//     commit-agent message + git push).

import {
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq, inArray } from 'drizzle-orm'
import { sha256Hex } from '@/platform/contracts/hash'
import { createInMemoryDb, type DbClient } from '../src/db/client'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { launchTestTaskWithLocalRepo } from './helpers/productionTaskLaunch'
import { commitPushNodeId } from '../src/modules/task-execution/domain/commitAgent'
import { isCommitPushNodeId } from './helpers/commitPush'
import type { CommitPushMeta } from '@agent-workflow/shared'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology,
} from './helpers/taskExecutionTestTopology'
import { createAgent, createWorkflow } from './helpers/model/resourceWrites'

interface Harness {
  tmp: string
  appHome: string
  repoPath: string
  remote: string
  db: DbClient
  stub: string
  wfId: string
}

// One stub plays both roles: the commit agent (prompt mentions commit_message)
// emits a commit message and writes nothing; the writer agent dirties the
// worktree and emits its output port.
function makeStub(dir: string): string {
  // RFC-254: ported from a `#!/usr/bin/env bash` stub — not executable on Windows.
  // Runs under `bun run <this>` (spawned as [process.execPath, 'run', <path>]); the
  // envelope streams over stdout to the runner (no cmd.exe layer, unlike a `.cmd`).
  // Output bytes mirror the bash stub (the wrapping line is deliberately not strict
  // JSON — the runner's raw-text fallback + envelope regex extract it).
  const path = join(dir, 'stub-opencode.ts')
  const script = `import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('stub-opencode 1.14.99')
  process.exit(0)
}
if (args[0] === 'run') {
  const all = args.join(' ')
  const m = all.match(/nonce="([^"]*)"/)
  const open = m ? '<workflow-output nonce="' + m[1] + '">' : '<workflow-output>'
  let env
  if (all.includes('commit_message')) {
    env = open + '<port name="commit_message">feat: stub commit</port></workflow-output>'
  } else {
    writeFileSync('agent-output.txt', 'agent change ' + Date.now() + '\\n')
    env = open + '<port name="out">ok</port></workflow-output>'
  }
  console.log('{"type":"text","ts":' + Date.now() + ',"text":"' + env + '"}')
  process.exit(0)
}
process.exit(1)
`
  writeFileSync(path, script)
  return path
}

async function setup(): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc075-sched-'))
  const appHome = join(tmp, 'home')
  const repoPath = join(tmp, 'repo')
  const remote = mkdtempSync(join(tmp, 'remote-'))
  mkdirSync(appHome, { recursive: true })
  mkdirSync(repoPath, { recursive: true })
  const db = createInMemoryDb()
  await seedTestDefaultOpencodeRuntime(db)

  await runGit(remote, ['init', '-q', '--bare', '-b', 'main'])
  await runGit(repoPath, ['init', '-q', '-b', 'main'])
  await runGit(repoPath, ['config', 'user.email', 't@t.test'])
  await runGit(repoPath, ['config', 'user.name', 'Test'])
  writeFileSync(join(repoPath, 'README.md'), '# repo\n')
  await runGit(repoPath, ['add', '.'])
  await runGit(repoPath, ['commit', '-q', '-m', 'init'])
  await runGit(repoPath, ['remote', 'add', 'origin', remote])
  await runGit(repoPath, ['push', '-q', '-u', 'origin', 'main'])

  const stub = makeStub(tmp)

  const writer = await createAgent(db, {
    name: 'writer',
    description: '',
    outputs: ['out'],
    outputKinds: { out: 'string' },
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
  })
  const wf = await createWorkflow(db, {
    name: 'trivial',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        {
          id: 'writer',
          kind: 'agent-single',
          agentId: writer.id,
          agentName: 'writer',
          promptTemplate: '{{topic}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'writer', portName: 'topic' },
        },
      ],
    },
  })

  return { tmp, appHome, repoPath, remote, db, stub, wfId: wf.id }
}

describe('RFC-075 scheduler auto commit&push', () => {
  let h: Harness
  beforeEach(async () => {
    h = await setup()
  })
  afterEach(() => rmSync(h.tmp, { recursive: true, force: true }))

  test('autoCommitPush ON → writer change is committed + pushed to the remote', async () => {
    const task = await launchTestTaskWithLocalRepo(
      {
        workflowId: h.wfId,
        name: 'cp-on',
        repoPath: h.repoPath,
        baseBranch: 'main',
        inputs: { topic: 't' },
        autoCommitPush: true,
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        binaryOverride: [process.execPath, 'run', h.stub],
        awaitScheduler: true,
      },
    )

    const rows = await readNodeRunFixtures(h.db, { taskId: task.id })
    // The commit CONTAINER row carries commit_push_json; session children share
    // the nodeId but have null commit_push_json.
    const commitRow = rows.find((r) => isCommitPushNodeId(r.nodeId) && r.commitPush !== null)
    expect(commitRow).toBeDefined()
    expect(commitRow!.nodeId).toBe(commitPushNodeId('writer'))
    expect(commitRow!.parentNodeRunId).not.toBeNull()
    expect(commitRow!.status).toBe('done')
    // The message-gen session was captured on a child node_run (parent = the
    // commit container) so the detail page can show it.
    const sessionChild = rows.find(
      (r) => r.parentNodeRunId === commitRow!.id && r.commitPush === null,
    )
    expect(sessionChild).toBeDefined()

    const meta = JSON.parse(commitRow!.commitPush!) as CommitPushMeta
    expect(meta.pushOutcome).toBe('pushed')
    expect(meta.messageSource).toBe('llm')
    expect(meta.commitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(meta.repoBranch).toBe(`agent-workflow/${task.id}`)

    // Remote received the isolation branch with the commit.
    const ls = await runGit(h.remote, [
      'rev-parse',
      '--verify',
      `refs/heads/agent-workflow/${task.id}`,
    ])
    expect(ls.exitCode).toBe(0)

    // RFC-727: the publication's repository fence is keyed by the mount's source clone (the identity the engine passes
    // from the drive's mount), not by the task worktree.
    const {
      taskRepositoryMounts,
      taskExecutionEffects,
      taskExecutionEffectAttempts,
      taskExecutionEffectFences,
    } = tablesOf(h.db)
    const mounts = await h.db
      .select()
      .from(taskRepositoryMounts)
      .where(eq(taskRepositoryMounts.taskId, task.id))
    expect(mounts).toHaveLength(1)
    const worktree = (await readTaskFixtures(h.db, { id: task.id }))[0]!.worktreePath
    expect(mounts[0]!.repoPath).not.toBe('')
    expect(mounts[0]!.repoPath).not.toBe(worktree)
    const publications = (
      await h.db.select().from(taskExecutionEffects).where(eq(taskExecutionEffects.taskId, task.id))
    ).filter((effect) => effect.kind === 'repository')
    expect(publications).toHaveLength(1)
    const attempts = await h.db
      .select()
      .from(taskExecutionEffectAttempts)
      .where(eq(taskExecutionEffectAttempts.effectId, publications[0]!.id))
    const fences = await h.db
      .select()
      .from(taskExecutionEffectFences)
      .where(
        inArray(
          taskExecutionEffectFences.effectAttemptId,
          attempts.map((attempt) => attempt.id),
        ),
      )
    expect([...new Set(fences.map((fence) => fence.fenceKey))]).toEqual([
      `repository:${sha256Hex(`${mounts[0]!.repoPath}\u0000origin\u0000agent-workflow/${task.id}`)}`,
    ])
  })

  // RFC-370 (2026-10-17 hosted acceptance): a handoff — like a daemon restart —
  // interrupted the auto commit&push after its node had completed. Nothing in
  // the resumed invocation re-triggers it (the node is already complete), so
  // the staged change was never committed or pushed. Resume re-runs it once.
  test('resume re-runs an interrupted auto commit&push and publishes the change', async () => {
    const task = await launchTestTaskWithLocalRepo(
      {
        workflowId: h.wfId,
        name: 'cp-resume',
        repoPath: h.repoPath,
        baseBranch: 'main',
        inputs: { topic: 't' },
        autoCommitPush: true,
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        binaryOverride: [process.execPath, 'run', h.stub],
        awaitScheduler: true,
      },
    )
    const branchRef = `refs/heads/agent-workflow/${task.id}`
    const commitRuns = async () => {
      return (await readNodeRunFixtures(h.db, { taskId: task.id })).filter(
        (r) => r.rerunCause === 'commit-push',
      )
    }
    const [interrupted] = await commitRuns()
    expect(interrupted?.status).toBe('done')
    const { nodeRuns } = tablesOf(h.db)
    // The interruption: the commit never happened, nothing reached the remote,
    // the container row was reaped `interrupted` and the task stopped.
    const worktree = (await readTaskFixtures(h.db, { id: task.id }))[0]!.worktreePath
    expect((await runGit(worktree, ['reset', '--soft', 'HEAD~1'])).exitCode).toBe(0)
    expect((await runGit(h.remote, ['update-ref', '-d', branchRef])).exitCode).toBe(0)
    await patchNodeRunFixture(
      h.db,
      { id: interrupted!.id },
      { status: 'interrupted', commitPush: null },
    )
    // Its message session was left adoptable (a hosted boot puts a run whose
    // remote execution is unsettled back to `pending`), but nothing dispatches it.
    const session = (await readNodeRunFixtures(h.db, { taskId: task.id })).find(
      (r) => r.parentNodeRunId === interrupted!.id,
    )!
    await patchNodeRunFixture(h.db, { id: session.id }, { status: 'pending', finishedAt: null })
    await patchTaskFixture(h.db, { id: task.id }, { status: 'pending', finishedAt: null })

    await runTaskWithRealTestTopology({
      taskId: task.id,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: [process.execPath, 'run', h.stub],
    })

    const runs = await commitRuns()
    expect(runs).toHaveLength(2)
    const rerun = runs.find((r) => r.id !== interrupted!.id)!
    expect(rerun.status).toBe('done')
    expect(rerun.parentNodeRunId).toBe(interrupted!.parentNodeRunId)
    expect((JSON.parse(rerun.commitPush!) as CommitPushMeta).pushOutcome).toBe('pushed')
    expect((await runGit(h.remote, ['rev-parse', '--verify', branchRef])).exitCode).toBe(0)
    expect((await readTaskFixtures(h.db, { id: task.id }))[0]!.status).toBe('done')
    // The superseded attempt's session is retired, so its execution is settled.
    expect((await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, session.id)))[0]!.status).toBe(
      'canceled',
    )

    // Only an interrupted latest run is re-run: another resume publishes nothing new.
    await patchTaskFixture(h.db, { id: task.id }, { status: 'pending', finishedAt: null })
    await runTaskWithRealTestTopology({
      taskId: task.id,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: [process.execPath, 'run', h.stub],
    })
    expect(await commitRuns()).toHaveLength(2)
  })

  test('autoCommitPush OFF (default) → no commit node_run (byte-baseline)', async () => {
    const task = await launchTestTaskWithLocalRepo(
      {
        workflowId: h.wfId,
        name: 'cp-off',
        repoPath: h.repoPath,
        baseBranch: 'main',
        inputs: { topic: 't' },
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        binaryOverride: [process.execPath, 'run', h.stub],
        awaitScheduler: true,
      },
    )
    const { nodeRuns } = tablesOf(h.db)
    const rows = await h.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
    expect(rows.some((r) => isCommitPushNodeId(r.nodeId))).toBe(false)
    // Remote did NOT get an isolation branch.
    const ls = await runGit(h.remote, [
      'rev-parse',
      '--verify',
      `refs/heads/agent-workflow/${task.id}`,
    ])
    expect(ls.exitCode).not.toBe(0)
  })
})
