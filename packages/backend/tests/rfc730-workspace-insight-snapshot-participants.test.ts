// RFC-730 (RFC-294 W4-E5 step one) — workspace-insight's purpose participants behave as the reads they replaced.
//
// Why this file exists: RFC-730 replaced four task reads, a bootstrap runtime closure, the system agent run family and a
// host-path index cache key with participants given for workspace-insight's purpose. Each replacement must answer as
// before, except the one intended change. Locks (both engines where a database is read):
// ① the task insight snapshot answers what the task detail DTO the narrative read answers (references, base commits,
//    mounts by ordinal, a mount-less task's one root repository, the space kind, the status), its generation is the
//    terminal `finishedAt` the artifact store keys by, its narrative subject is the DTO's name and the node intents the
//    narrative decoded from the DTO's workflow snapshot (a platform host snapshot laid out as the detail shows it), and it
//    reads node runs / the subject only when asked (every run, or the one named — of this task); a git wrapper's progress
//    arrives decoded;
// ② the system runtime snapshot freezes what the bootstrap closure resolved (`resolveRuntimeByName(name ?? default)`):
//    a configured row, the default, the empty configured name (not replaced by the default), the unknown name's fallback;
// ③ the narrative run re-binds a registered runtime's binary by its frozen name and runs an unregistered fallback on the
//    protocol default binary (as its resolution did, even when a row named like the protocol exists); a run that did not
//    finish ok answers its status and the runtime's error text, or without one the process's last error output (RFC-731:
//    a run that never started explains itself there only);
// ④ the intended change: the call-graph index is keyed by the content's snapshot identity, so a running task whose class
//    moved is expanded against the new tree once the identity is read again, while an unchanged tree reuses the index;
// ⑤ composed as the daemon binds it, the narrative freezes the configured runtime through runtime-management and runs on
//    task execution's narrative run over the narrative family (the bootstrap wiring RFC-730 changed), answering as before.
// ⑥ the second intended change: a node or wrapper scope answers its own task's runs only — another task's run id is 404
//    (`node-run-not-found`), where the wrapper scope used to answer a pruned diff; each scope reads the runs it needs.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { runGit } from '@/platform/execution/local/gitProcess'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/composition'
import { createChangeNarrativeGeneration } from '@/modules/task-execution/infrastructure/changeNarrativeGeneration'
import type {
  SystemAgentRunFamily,
  SystemAgentRunRequest,
} from '@/modules/task-execution/public/participants'
import type {
  TaskInsightSnapshotInclude,
  TaskInsightSnapshotQuery,
} from '@/modules/task-execution/public/types'
import { composeSystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/composition/systemRuntimeSnapshot'
import type { FrozenSystemRuntime } from '@/modules/runtime-management/public/participants'
import { composeLocalRepositoryRevisionContent } from '@/modules/source-control/composition/repositoryRevisionContent'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { storedWorkspaceRef, workspaceRefOrNull } from '@/modules/source-control/public/types'
import {
  composeLocalCodeReviewArtifacts,
  composeTaskWorkspaceInsight,
  createCallGraphIndexCache,
} from '@/modules/workspace-insight/composition'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { narrativeRow } from './helpers/changeNarrativeFixture'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, taskRepoFixture, workflowFixture } from './helpers/model'
import { resolveRuntimeByName } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { getTask } from './helpers/taskDetailRead'
import { standaloneSelections } from '@/bootstrap/standalone'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'

const DIRS: string[] = []
afterAll(() => {
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  DIRS.push(dir)
  return dir
}

/** The node intents as the narrative decoded them from the task DTO before RFC-730 (the oracle, kept verbatim). */
function dtoNodeIntents(workflowSnapshot: unknown) {
  try {
    const snap = (
      typeof workflowSnapshot === 'string' ? JSON.parse(workflowSnapshot) : workflowSnapshot
    ) as { nodes?: Array<{ id?: string; agentName?: string; prompt?: string }> }
    return (snap?.nodes ?? []).flatMap((n) => {
      if (typeof n.id !== 'string') return []
      const head = typeof n.prompt === 'string' ? (n.prompt.split('\n')[0] ?? '') : undefined
      return [
        {
          nodeId: n.id,
          ...(typeof n.agentName === 'string' ? { agentName: n.agentName } : {}),
          ...(head !== undefined && head !== '' ? { promptHead: head.slice(0, 200) } : {}),
        },
      ]
    })
  } catch {
    return []
  }
}

const SNAPSHOT = JSON.stringify({
  $schema_version: 4,
  inputs: [],
  nodes: [
    { id: 'n1', agentName: 'coder', prompt: `实现功能 X\n细节` },
    { id: 'n2', agentName: 'reviewer', prompt: 'r'.repeat(260) },
    { id: 'n3', prompt: '' },
    { agentName: 'nameless' },
  ],
  edges: [],
  outputs: [],
})

async function seed(
  db: PersistenceDb,
  over: { status?: 'running' | 'done'; finishedAt?: number | null; workflowSnapshot?: string } = {},
): Promise<string> {
  const id = ulid()
  await workflowFixture(db, { id, name: id, definition: SNAPSHOT })
  await taskFixture(db, {
    id,
    name: `任务 ${id.slice(-4)}`,
    workflowId: id,
    workflowSnapshot: over.workflowSnapshot ?? SNAPSHOT,
    repoPath: `/repo/${id}`,
    worktreePath: `/work/${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: over.status ?? 'running',
    inputs: '{}',
    startedAt: 1,
    baseCommit: 'base-sha',
    ...(over.finishedAt === undefined ? {} : { finishedAt: over.finishedAt }),
  })
  return id
}

describeEachProvider(
  'RFC-730 ① the task insight snapshot answers as the reads it replaced',
  (h) => {
    async function expectDtoParity(taskId: string) {
      const dto = await getTask(h.db, taskId)
      const snapshot = await createTaskInsightSnapshotQuery(h.db).find(taskId, { narrative: true })
      if (dto === null || snapshot === null) throw new Error('seeded task not found')
      expect<unknown>({
        taskId: snapshot.taskId,
        status: snapshot.status,
        spaceKind: snapshot.spaceKind,
        worktreePath: snapshot.worktreePath,
        baseCommit: snapshot.baseCommit,
        repos: snapshot.repos,
        narrative: snapshot.narrative,
      }).toEqual({
        taskId: dto.id,
        status: dto.status,
        spaceKind: dto.spaceKind,
        worktreePath: dto.worktreePath,
        baseCommit: dto.baseCommit,
        repos: dto.repos.map(({ mountPath, worktreePath, baseCommit }) => ({
          mountPath,
          worktreePath,
          baseCommit,
        })),
        narrative: { name: dto.name, nodeIntents: dtoNodeIntents(dto.workflowSnapshot) },
      })
      expect(snapshot.generation).toBe(
        ['done', 'failed', 'canceled'].includes(dto.status) && dto.finishedAt !== null
          ? String(dto.finishedAt)
          : null,
      )
      return snapshot
    }

    test('a task with its root mount; a mount-less legacy task reads as its one root repository', async () => {
      const mounted = await seed(h.db)
      const snapshot = await expectDtoParity(mounted)
      expect(snapshot.narrative?.nodeIntents).toEqual([
        { nodeId: 'n1', agentName: 'coder', promptHead: '实现功能 X' },
        { nodeId: 'n2', agentName: 'reviewer', promptHead: 'r'.repeat(200) },
        { nodeId: 'n3' },
      ])
      const legacy = await seed(h.db)
      const { taskRepositoryMounts } = tablesOf(h.db)
      await h.db.delete(taskRepositoryMounts).where(eq(taskRepositoryMounts.taskId, legacy))
      const bare = await expectDtoParity(legacy)
      expect<unknown>(bare.repos).toEqual([
        { mountPath: '', worktreePath: `/work/${legacy}`, baseCommit: 'base-sha' },
      ])
    })

    test('a multi-repo task keeps the mounts by ordinal; a terminal task carries its generation', async () => {
      const multi = await seed(h.db, { status: 'done', finishedAt: 1_700 })
      const { taskRepositoryMounts } = tablesOf(h.db)
      await h.db.delete(taskRepositoryMounts).where(eq(taskRepositoryMounts.taskId, multi))
      await taskRepoFixture(h.db, [
        // The ordinal order differs from the name order: the snapshot keeps the ordinals.
        {
          taskId: multi,
          repoIndex: 1,
          mountPath: 'api',
          repoPath: '/repo/api',
          branch: 'a',
          worktreePath: `/work/${multi}/api`,
          baseCommit: null,
        },
        {
          taskId: multi,
          repoIndex: 0,
          mountPath: 'web',
          repoPath: '/repo/web',
          branch: 'w',
          worktreePath: `/work/${multi}/web`,
          baseCommit: 'web-sha',
        },
      ])
      const snapshot = await expectDtoParity(multi)
      expect(snapshot.repos.map((repo) => repo.mountPath)).toEqual(['web', 'api'])
      expect(snapshot.generation).toBe('1700')
    })

    test('a task that is not terminal has no generation, even with a stale finishedAt', async () => {
      const running = await seed(h.db, { status: 'running', finishedAt: 1_800 })
      const snapshot = await expectDtoParity(running)
      expect(snapshot.generation).toBeNull()
    })

    test('a platform host snapshot is decoded as the detail lays it out; an unreadable snapshot has no intents', async () => {
      const platform = await seed(h.db)
      const { taskDefinitions } = tablesOf(h.db)
      await h.db
        .update(taskDefinitions)
        .set({ definitionOrigin: 'platform' })
        .where(eq(taskDefinitions.taskId, platform))
      await expectDtoParity(platform)
      const broken = await seed(h.db, { workflowSnapshot: '{not-json' })
      expect((await expectDtoParity(broken)).narrative?.nodeIntents).toEqual([])
    })

    test('node runs and the narrative subject are read only when asked; a git wrapper arrives decoded', async () => {
      const id = await seed(h.db)
      await nodeRunFixture(h.db, [
        {
          id: `${id}-w`,
          taskId: id,
          nodeId: 'w',
          status: 'done',
          startedAt: 5,
          checkpoints: [{ mountPath: '', preSnapshot: 'pre' }],
          wrapperProgressJson: JSON.stringify({ kind: 'git', baseline: 'wb', phase: 'awaiting' }),
        },
        { id: `${id}-n`, taskId: id, nodeId: 'n', status: 'pending', startedAt: null },
      ])
      const query = createTaskInsightSnapshotQuery(h.db)
      const plain = await query.find(id)
      expect(plain?.nodeRuns).toBeUndefined()
      expect(plain?.narrative).toBeUndefined()
      const withRuns = await query.find(id, { nodeRuns: true })
      expect(withRuns?.narrative).toBeUndefined()
      expect(withRuns?.nodeRuns).toEqual([
        {
          id: `${id}-n`,
          seq: expect.any(Number),
          startedAt: null,
          checkpoints: [],
          wrapperBaseline: null,
        },
        {
          id: `${id}-w`,
          seq: expect.any(Number),
          startedAt: 5,
          checkpoints: [{ mountPath: '', preSnapshot: 'pre' }],
          wrapperBaseline: 'wb',
        },
      ])
      expect(await query.find(`t_${ulid()}`, { nodeRuns: true, narrative: true })).toBeNull()
      // One named run: read alone, and only when it is this task's.
      const other = await seed(h.db)
      await nodeRunFixture(h.db, [
        { id: `${other}-n`, taskId: other, nodeId: 'n', status: 'pending', startedAt: null },
      ])
      const named = async (runId: string) =>
        (await query.find(id, { nodeRuns: { id: runId } }))?.nodeRuns
      expect(await named(`${id}-w`)).toEqual([withRuns!.nodeRuns![1]!])
      expect(await named(`${other}-n`)).toEqual([])
      expect(await named('missing')).toEqual([])
    })
  },
)

describeEachProvider(
  'RFC-730 ② the system runtime snapshot freezes what the closure resolved',
  (h) => {
    test('a configured row, the default, an empty configured name and an unknown name', async () => {
      const { runtimes } = tablesOf(h.db)
      await insertOne(h.db, runtimes, {
        id: `rt-${ulid()}`,
        name: 'narr-claude',
        protocol: 'claude-code',
        binaryPath: '/opt/claude',
        model: 'claude-sonnet-5',
      })
      await insertOne(h.db, runtimes, {
        id: `rt-${ulid()}`,
        name: 'house-default',
        protocol: 'opencode',
        binaryPath: null,
        model: 'gpt-x',
      })
      const persistence = runtimeRegistryPersistence(h.db)
      const registry = {
        resolveRuntimeByName: (name: string | null | undefined) =>
          resolveRuntimeByName(persistence, name),
      }
      const participant = composeSystemRuntimeSnapshotParticipant(registry)
      for (const [runtimeName, defaultRuntime] of [
        ['narr-claude', 'house-default'],
        [null, 'house-default'],
        ['', 'house-default'],
        ['missing-runtime', 'house-default'],
        [null, null],
      ] as const) {
        // The closure RFC-730 retired: `resolveRuntimeByName(runtimeName ?? defaultRuntime)`.
        const closure = await registry.resolveRuntimeByName(runtimeName ?? defaultRuntime)
        const frozen = await participant.freeze({
          purpose: 'change-narrative',
          runtimeName,
          defaultRuntime,
        })
        expect(frozen).toEqual({
          purpose: 'change-narrative',
          name: closure.name,
          protocol: closure.protocol,
          model: closure.model,
          isSandbox: closure.isSandbox,
          configDir: closure.configDir,
          ...(closure.observationIdentity === undefined
            ? {}
            : { observationIdentity: closure.observationIdentity }),
        })
        expect(Object.hasOwn(frozen, 'binaryPath')).toBe(false)
      }
      const configured = await participant.freeze({
        purpose: 'change-narrative',
        runtimeName: 'narr-claude',
        defaultRuntime: null,
      })
      expect(configured).toMatchObject({ protocol: 'claude-code', model: 'claude-sonnet-5' })
      const empty = await participant.freeze({
        purpose: 'change-narrative',
        runtimeName: '',
        defaultRuntime: 'house-default',
      })
      expect(empty.name).toBe('opencode')
      expect(empty.observationIdentity).toBeUndefined()
    })
  },
)

describe('RFC-730 ③ the narrative run re-binds a registered binary only', () => {
  function family(
    requests: SystemAgentRunRequest[],
    outcome: Partial<Awaited<ReturnType<SystemAgentRunFamily['run']>>> = {},
  ): SystemAgentRunFamily {
    return {
      workspaces: {
        capture: (scope) => Object.freeze({ ...scope }),
        withName: (scope, name) => Object.freeze({ ...scope, name }),
      },
      async run(request) {
        requests.push(request)
        return {
          status: 'ok',
          exitCode: 0,
          eventText: '{"overview":"x"}',
          stderrTail: '',
          durationMs: 1,
          scratchRetained: false,
          outputEvidence: emptySystemAgentOutputEvidence(),
          retainedRef: `ref-${requests.length}`,
          ...outcome,
        } as Awaited<ReturnType<SystemAgentRunFamily['run']>>
      },
      retainedContents: { forget() {}, release: () => Promise.resolve({ removed: true }) },
    } as SystemAgentRunFamily
  }
  const runtime = (over: Partial<FrozenSystemRuntime>): FrozenSystemRuntime => ({
    purpose: 'change-narrative',
    name: 'opencode',
    protocol: 'opencode',
    model: null,
    isSandbox: false,
    configDir: { env: 'OPENCODE_CONFIG_DIR', name: 'opencode' },
    ...over,
  })

  test('a registered runtime: its row’s binary by the frozen name; an unregistered fallback: the protocol default', async () => {
    const bound: (string | null)[] = []
    const resolved: (string | null | undefined)[] = []
    const requests: SystemAgentRunRequest[] = []
    const runner = createChangeNarrativeGeneration({
      registry: {
        async resolveRuntimeByName(name) {
          resolved.push(name)
          // A row named like the protocol, with its own binary: the fallback must not pick it up.
          return {
            binaryPath: name === 'narr-claude' ? '/opt/claude' : '/opt/opencode-row',
          } as never
        },
      },
      family: family(requests),
      bindRuntime: <T extends { readonly binaryPath: string | null }>(profile: T) => {
        bound.push(profile.binaryPath)
        const { binaryPath: _binary, ...rest } = profile
        return { ...rest, runtimeBinding: null }
      },
    })
    const signal = new AbortController().signal
    const identity = {
      registrationId: 'rt-1',
      configurationRevision: 3,
      acceptedName: 'narr-claude',
    }
    expect(
      await runner.run({
        taskId: 't',
        attempt: 'd:1',
        systemPrompt: 'sys',
        prompt: 'p',
        runtime: runtime({
          name: 'narr-claude',
          protocol: 'claude-code',
          observationIdentity: identity,
        }),
        signal,
      }),
    ).toEqual({ ok: true, text: '{"overview":"x"}' })
    await runner.run({
      taskId: 't',
      attempt: 'd:2',
      systemPrompt: 'sys',
      prompt: 'p',
      runtime: runtime({}),
      signal,
    })
    expect(resolved).toEqual(['narr-claude'])
    expect(bound).toEqual(['/opt/claude', null])
    expect(requests.map((request) => request.runtimeObservationIdentity)).toEqual([
      identity,
      undefined,
    ])
    expect(requests[0]).toMatchObject({
      feature: 'change-narrative',
      agentName: 'change-narrative',
      systemPrompt: 'sys',
      prompt: 'p',
      protocol: 'claude-code',
      configDirEnv: 'OPENCODE_CONFIG_DIR',
      observationDemand: {
        kind: 'change-narrative',
        originalId: 't',
        originalAttempt: 'd:1',
        name: '变更导读',
        parentTaskId: 't',
        purpose: 'system',
      },
    })
    expect(requests[0]?.timeoutMs).toBeUndefined()
    expect(requests[0]?.abortSignal).toBe(signal)
  })

  test('a run that did not finish ok answers its status and the runtime’s error text, else the last error output, if any', async () => {
    for (const [outcome, answer] of [
      [
        { status: 'result-error', resultError: 'model refused' },
        { ok: false, status: 'result-error', resultError: 'model refused' },
      ],
      [{ status: 'timeout' }, { ok: false, status: 'timeout' }],
      // RFC-731: the row's failure text would otherwise be the bare `spawn-failed`.
      [
        { status: 'spawn-failed', stderrTail: 'binary failed to start: x' },
        { ok: false, status: 'spawn-failed', resultError: 'binary failed to start: x' },
      ],
      [
        { status: 'result-error', resultError: 'model refused', stderrTail: 'noise' },
        { ok: false, status: 'result-error', resultError: 'model refused' },
      ],
    ] as const) {
      const runner = createChangeNarrativeGeneration({
        registry: { resolveRuntimeByName: () => Promise.reject(new Error('not reached')) },
        family: family([], outcome),
        bindRuntime: <T extends { readonly binaryPath: string | null }>(profile: T) => {
          const { binaryPath: _binary, ...rest } = profile
          return { ...rest, runtimeBinding: null }
        },
      })
      const result = await runner.run({
        taskId: 't',
        attempt: 'd:1',
        systemPrompt: 'sys',
        prompt: 'p',
        runtime: runtime({}),
        signal: new AbortController().signal,
      })
      expect(result).toStrictEqual(answer)
    }
  })
})

/** A repository with one commit: its checkout, that commit, and a writer. */
async function repository(prefix: string, files: Readonly<Record<string, string>>) {
  const dir = tempDir(prefix)
  const write = (file: string, text: string) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  for (const [file, text] of Object.entries(files)) write(file, text)
  expect((await runGit(dir, ['init', '-q', '-b', 'main'])).exitCode).toBe(0)
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'])
  const head = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  return { dir, head, write }
}

const notReached = () => Promise.reject(new Error('not reached'))

/** Workspace insight over local content, its narrative not reached. */
const localInsight = (input: {
  readonly tasks: TaskInsightSnapshotQuery
  readonly content?: RepositoryRevisionContentFactory
  readonly callGraphIndex?: ReturnType<typeof createCallGraphIndexCache>
}) =>
  composeTaskWorkspaceInsight({
    tasks: input.tasks,
    content: input.content ?? composeLocalRepositoryRevisionContent(),
    artifacts: composeLocalCodeReviewArtifacts(),
    callGraphIndex: input.callGraphIndex ?? createCallGraphIndexCache(),
    narrativeRecords: {
      read: notReached,
      claim: notReached,
      finish: notReached,
      cancel: notReached,
      interruptRunning: notReached,
    },
    narrative: {
      runtimes: { freeze: notReached },
      runner: { run: notReached },
      work: openApplicationWork(),
    },
  })

async function taskOn(
  db: PersistenceDb,
  worktree: string,
  over: { status: 'running' | 'done'; finishedAt?: number; baseCommit?: string },
): Promise<string> {
  const id = ulid()
  await workflowFixture(db, { id, name: id, definition: SNAPSHOT })
  await taskFixture(db, {
    id,
    name: id,
    workflowId: id,
    workflowSnapshot: SNAPSHOT,
    repoPath: worktree,
    worktreePath: worktree,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    inputs: '{}',
    startedAt: 1,
    ...over,
  })
  return id
}

test('RFC-730: local content of a bound reference hands the indexer its checkout; an unbound one an empty target', () => {
  const content = composeLocalRepositoryRevisionContent()
  expect<unknown>(
    content.bind(workspaceRefOrNull(storedWorkspaceRef('/work/t'))).capabilities,
  ).toEqual({
    indexing: true,
    indexTarget: '/work/t',
  })
  expect<unknown>(content.bind(null).capabilities).toEqual({ indexing: true, indexTarget: '' })
})

describeEachProvider(
  'RFC-730 ④ the call-graph index follows the content snapshot identity',
  (h) => {
    test('a running task whose class moved is expanded against the new tree; an unchanged tree reuses the index', async () => {
      const { dir: worktree, write } = await repository('aw-rfc730-cg-', {
        'src/A.java':
          'class A {\n  private OrderService svc;\n  void run() {\n    svc.charge();\n  }\n}\n',
        'src/OrderService.java': 'class OrderService {\n  void charge() {}\n}\n',
      })
      const id = await taskOn(h.db, worktree, { status: 'running' })
      const local = composeLocalRepositoryRevisionContent()
      let builds = 0
      const content: RepositoryRevisionContentFactory = {
        bind(ref) {
          const bound = local.bind(ref)
          return Object.freeze({
            ...bound,
            classIndex() {
              builds += 1
              return bound.classIndex()
            },
          })
        },
      }
      let clock = 1_000
      const insight = localInsight({
        tasks: createTaskInsightSnapshotQuery(h.db),
        content,
        callGraphIndex: createCallGraphIndexCache({ now: () => clock }),
      })
      const refs = async () =>
        (await insight.callTargets(id, 'src/A.java#A.run')).map((target) => target.ref)
      expect(await refs()).toEqual(['src/OrderService.java#OrderService.charge'])
      clock += 5_000
      expect(await refs()).toEqual(['src/OrderService.java#OrderService.charge'])
      expect(builds).toBe(1)
      // The agent moves the class while the task runs: once the identity is read again, the new tree is indexed.
      rmSync(join(worktree, 'src/OrderService.java'))
      write('src/billing/OrderService.java', 'class OrderService {\n  void charge() {}\n}\n')
      clock += 5_000
      expect(await refs()).toEqual(['src/billing/OrderService.java#OrderService.charge'])
      expect(builds).toBe(2)
      expect(await refs()).toEqual(['src/billing/OrderService.java#OrderService.charge'])
      expect(builds).toBe(2)
    })
  },
)

describeEachProvider('RFC-730 ⑥ a node or wrapper scope answers its own task’s runs only', (h) => {
  test('its own wrapper run: the diff; another task’s run or an unknown id: 404 node-run-not-found', async () => {
    const repo = await repository('aw-rfc730-runs-', {
      'src/Svc.java': 'class Svc {\n  int charge() {\n    return 1;\n  }\n}\n',
    })
    repo.write('src/Svc.java', 'class Svc {\n  int charge() {\n    return 2;\n  }\n}\n')
    const finished = { status: 'done', finishedAt: 1_700, baseCommit: repo.head } as const
    const own = await taskOn(h.db, repo.dir, finished)
    const other = await taskOn(h.db, repo.dir, finished)
    const wrapperRun = (taskId: string) => ({
      id: `${taskId}-w`,
      taskId,
      nodeId: 'w',
      status: 'done' as const,
      startedAt: 5,
      wrapperProgressJson: JSON.stringify({ kind: 'git', baseline: repo.head, phase: 'awaiting' }),
    })
    await nodeRunFixture(h.db, [wrapperRun(own), wrapperRun(other)])
    const query = createTaskInsightSnapshotQuery(h.db)
    const asked: (TaskInsightSnapshotInclude | undefined)[] = []
    const insight = localInsight({
      tasks: {
        find(taskId, include) {
          asked.push(include)
          return query.find(taskId, include)
        },
      },
    })
    const diff = (scope: 'task' | 'node' | 'wrapper', runId?: string) =>
      insight.structuralDiff(own, scope, runId, { mode: 'baseline' })
    expect(await diff('wrapper', `${own}-w`)).toMatchObject({
      scope: 'wrapper',
      nodeRunId: `${own}-w`,
      fromRef: repo.head,
      files: [{ filePath: 'src/Svc.java' }],
    })
    expect(await diff('task')).toMatchObject({ files: [{ filePath: 'src/Svc.java' }] })
    // The wrapper scope reads the run it names, the task scope none, the node scope every run (it compares them).
    expect(asked).toEqual([{ nodeRuns: { id: `${own}-w` } }, {}])
    for (const scope of ['wrapper', 'node'] as const)
      for (const runId of [`${other}-w`, 'missing'])
        await expect(diff(scope, runId)).rejects.toMatchObject({
          code: 'node-run-not-found',
          category: 'not-found',
        })
    expect(asked.at(-1)).toEqual({ nodeRuns: true })
    await expect(diff('wrapper')).rejects.toMatchObject({ code: 'structural-node-run-required' })
  })
})

const openApplication = registerProviderHttpApplicationLifetime()

describeEachProvider('RFC-730 ⑤ the composed narrative freezes the configured runtime', (h) => {
  test('POST change-narrative runs the configured runtime on the narrative run; GET serves the result', async () => {
    const appHome = tempDir('aw-rfc730-app-')
    const { runtimes } = tablesOf(h.db)
    await insertOne(h.db, runtimes, {
      id: `rt-${ulid()}`,
      name: 'narr-claude',
      protocol: 'claude-code',
      binaryPath: null,
      model: 'claude-sonnet-5',
    })
    const requests: SystemAgentRunRequest[] = []
    const output = JSON.stringify({ overview: '改了计费。', groups: [], readingOrder: [] })
    const familySelection: DeploymentSelections['systemAgentRunFamily'] = (input) => {
      const binding = composeLocalSystemAgentRunFamilySelection(input)
      const fixture = binding.withFixture(async () => ({
        status: 'ok',
        exitCode: 0,
        eventText: output,
        stderrTail: '',
        durationMs: 1,
        scratchDir: join(appHome, 'scratch'),
        scratchRetained: false,
        outputEvidence: emptySystemAgentOutputEvidence(),
      }))
      return {
        family: {
          workspaces: fixture.family.workspaces,
          retainedContents: fixture.family.retainedContents,
          run(request) {
            if (request.feature === 'change-narrative') requests.push(request)
            return fixture.family.run(request)
          },
        },
        bindRuntime: fixture.bindRuntime,
        withFixture: binding.withFixture,
      }
    }
    const token = 'e'.repeat(64)
    const application = await openApplication(h.applicationBinding, {
      token,
      dbVersion: 1,
      appHome,
      config: { changeNarrativeRuntime: 'narr-claude' },
      deploymentSelections: {
        ...standaloneSelections({ appHome }),
        systemAgentRunFamily: familySelection,
      },
    })
    const worktree = join(appHome, 'worktrees', 'narrative')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    await runGit(worktree, ['init', '-q', '-b', 'main'])
    writeFileSync(
      join(worktree, 'src/Svc.java'),
      'class Svc {\n  int charge() {\n    return 1;\n  }\n}\n',
    )
    await runGit(worktree, ['add', '.'])
    await runGit(worktree, [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '-m',
      'init',
    ])
    const base = (await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
    writeFileSync(
      join(worktree, 'src/Svc.java'),
      'class Svc {\n  int charge() {\n    return 2;\n  }\n}\n',
    )
    const id = ulid()
    await workflowFixture(h.db, { id, name: id, definition: SNAPSHOT })
    await taskFixture(h.db, {
      id,
      name: '计费任务',
      workflowId: id,
      workflowSnapshot: SNAPSHOT,
      repoPath: worktree,
      worktreePath: worktree,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'running',
      inputs: '{}',
      startedAt: 1,
      baseCommit: base,
    })
    const request = (method: 'GET' | 'POST') =>
      application.app.request(`/api/tasks/${id}/change-narrative`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
    expect((await request('GET')).status).toBe(404)
    const accepted = await request('POST')
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toMatchObject({ status: 'generating' })
    let status: { status?: string; narrative?: { overview?: string; inputDigest?: string } } = {}
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) {
      status = (await (await request('GET')).json()) as typeof status
      if (status.status !== 'generating') break
    }
    expect(status.status).toBe('ready')
    expect(status.narrative?.overview).toBe('改了计费。')
    expect(requests).toHaveLength(1)
    const run = requests[0]!
    expect(run).toMatchObject({
      feature: 'change-narrative',
      agentName: 'change-narrative',
      protocol: 'claude-code',
      model: 'claude-sonnet-5',
      runtimeObservationIdentity: { acceptedName: 'narr-claude' },
      observationDemand: {
        kind: 'change-narrative',
        originalId: id,
        parentTaskId: id,
        purpose: 'system',
      },
    })
    expect(run.prompt).toContain('name: 计费任务')
    expect(run.prompt).toContain('- n1 (agent: coder): 实现功能 X')
    expect(run.timeoutMs).toBeUndefined()
    expect(run.abortSignal).toBeDefined()
    expect(run.observationDemand?.originalAttempt).toMatch(
      new RegExp(`^${status.narrative?.inputDigest}:[0-9A-HJKMNP-TV-Z]{26}$`),
    )
    // RFC-731: the composition writes the task's row in the application's own database, under the run's attempt.
    expect(await narrativeRow(h.db, id)).toMatchObject({
      attemptId: run.observationDemand?.originalAttempt,
      attemptState: 'done',
    })
  }, 60_000)
})
