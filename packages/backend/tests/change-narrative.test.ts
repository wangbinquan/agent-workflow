import { openApplicationWork } from './helpers/applicationWorkFixture'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-239 §3.2 — the change-narrative service. Locks:
//  - member gate: owner / collaborator / non-member ADMIN may trigger; a plain
//    non-member gets 403 (the daemon's change-narrative gate: the answer-rights role, design P1-5)
//  - single-flight: concurrent triggers run ONE generation
//  - success → persisted next to the structural artifact → GET serves 'ready'
//    with inputDigest === the diff's backend contentDigest
//  - failure → 'failed' state, nothing persisted
//  - deletion race: task deleted while the agent runs → no husk directory
//  - unknown group keys in model output are pruned (lenient schema + key drift)
//  - prompt is pure: carries node intents, never user ids (rfc099 isolation)
//  - extractJsonObject / parseNumstatZ / computeContentDigest unit matrices
//  - RFC-730: the narrative runs on task execution's narrative run (over the selected family) with the runtime frozen
//    through runtime-management's system runtime snapshot; the task is read as its insight snapshot

import type { AgentMaterialContentReference } from '@/modules/runtime-management/public/participants'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import type {
  SystemAgentRunFamily,
  SystemAgentRunRequest,
} from '@/modules/task-execution/public/participants'
import type {
  FrozenSystemRuntime,
  SystemRuntimeSnapshotParticipant,
} from '@/modules/runtime-management/public/participants'
import { createChangeNarrativeGeneration } from '@/modules/task-execution/infrastructure/changeNarrativeGeneration'
import { composeSystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/composition/systemRuntimeSnapshot'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { insertOne } from '@/platform/persistence/singleInsert'
import { triggerChangeNarrative as triggerSelectedNarrative } from '@/modules/workspace-insight/application/changeNarrative'
import { createLogger } from '@/platform/logging/logger'
import { computeSummary, type StructuralDiff, type Task } from '@agent-workflow/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import {
  buildNarrativeInput as buildNarrativeInputWithPort,
  buildNarrativePrompt,
  extractJsonObject,
  createChangeNarrativeState,
  getChangeNarrativeStatus as getChangeNarrativeStatusInStore,
} from '../src/modules/workspace-insight/application/changeNarrative'
import { composeLocalCodeReviewArtifacts } from '../src/modules/workspace-insight/composition/codeReviewArtifacts'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'
import { computeContentDigest } from '../src/modules/workspace-insight/domain/structuralDiff/digest'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type { SystemAgentRunResult } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { getTask } from './helpers/taskDetailRead'
import { ForbiddenError } from '@/platform/errors/domainErrors'
import { taskActorRole } from './helpers/taskMembership'
import { parseNumstatZ } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'
import {
  triggerChangeNarrative,
  type NativeChangeNarrativeDeps as ChangeNarrativeDeps,
} from './helpers/changeNarrativeSystemAgents'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { resolveRuntimeByName } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { createUser } from './helpers/userFixture'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

/** RFC-730: the task's insight snapshot as the trigger reads it (with the narrative's subject). */
async function narrativeSnapshot(db: PersistenceDb, task: Task) {
  const snapshot = await createTaskInsightSnapshotQuery(db).find(task.id, { narrative: true })
  if (snapshot === null) throw new Error(`no snapshot for ${task.id}`)
  return snapshot
}
const buildNarrativeInput = async (db: PersistenceDb, task: Task) =>
  buildNarrativeInputWithPort(
    localCodeReviewReads(createTaskInsightSnapshotQuery(db)),
    await narrativeSnapshot(db, task),
  )

/** RFC-730: a binder for a selected family whose runtime material is the given opaque reference. */
function bindTo(runtimeBinding: AgentMaterialContentReference) {
  return <T extends { readonly binaryPath: string | null }>(profile: T) => {
    const { binaryPath: _binary, ...rest } = profile
    return { ...rest, runtimeBinding }
  }
}
// RFC-453: the artifact store is a required parameter; these tests read the standalone appHome files.
// RFC-547: the generation state belongs to the composed module; each test gets a fresh one (afterEach).
let narrativeState = createChangeNarrativeState()
const getChangeNarrativeStatus = (taskId: string) =>
  getChangeNarrativeStatusInStore(narrativeState, taskId, composeLocalCodeReviewArtifacts())

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-narrative-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})
afterEach(() => {
  narrativeState = createChangeNarrativeState()
})

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

async function makeRepoWithChange(): Promise<{ dir: string; commit: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'aw-narr-repo-'))
  dirs.push(dir)
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.test'])
  await runGit(dir, ['config', 'user.name', 't'])
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 1\n')
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  const commit = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  // live change: one modified method + one new doc file
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 2\n')
  writeFileSync(join(dir, 'notes.md'), '# notes\nhello\n')
  return { dir, commit }
}

function actorFor(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-6)}`, displayName: 'U', role, status: 'active' },
    source: 'session',
  })
}

async function seedWorld(db: PersistenceDb): Promise<{
  task: Task
  owner: Actor
  collaborator: Actor
  outsider: Actor
  admin: Actor
}> {
  const mk = async (name: string, role: 'admin' | 'user') =>
    (await createUser(db, { username: name, displayName: name, role, password: 'pw12345678' })).id
  const ownerId = await mk(`own${Math.random().toString(36).slice(2, 7)}`, 'user')
  const collabId = await mk(`col${Math.random().toString(36).slice(2, 7)}`, 'user')
  const outsiderId = await mk(`out${Math.random().toString(36).slice(2, 7)}`, 'user')
  const adminId = await mk(`adm${Math.random().toString(36).slice(2, 7)}`, 'admin')

  const { dir, commit } = await makeRepoWithChange()
  const taskId = `01NR${Math.random().toString(36).slice(2, 10).toUpperCase()}`
  const workflowId = `wf-${taskId}`
  const { taskCollaborators } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify({ nodes: [], edges: [] }),
  })
  await taskFixture(db, {
    id: taskId,
    name: '导读测试任务',
    workflowId,
    workflowSnapshot: JSON.stringify({
      nodes: [{ id: 'n1', agentName: 'coder', prompt: '实现功能 X\n细节…' }],
    }),
    repoPath: dir,
    worktreePath: dir,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    baseCommit: commit,
    ownerUserId: ownerId,
  })
  await insertOne(db, taskCollaborators, {
    taskId,
    userId: collabId,
    role: 'collaborator',
    addedBy: ownerId,
    addedAt: Date.now(),
  })
  const task = await getTask(db, taskId)
  if (task === null) throw new Error('seed failed')
  return {
    task,
    owner: actorFor(ownerId, 'user'),
    collaborator: actorFor(collabId, 'user'),
    outsider: actorFor(outsiderId, 'user'),
    admin: actorFor(adminId, 'admin'),
  }
}

function okRun(json: unknown): SystemAgentRunResult {
  return {
    status: 'ok',
    exitCode: 0,
    eventText: `some preamble\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`\n`,
    stderrTail: '',
    durationMs: 5,
    scratchDir: '/tmp/x',
    scratchRetained: false,
    outputEvidence: emptySystemAgentOutputEvidence(),
  }
}

/**
 * 等这条任务的导读生成**落定**（离开 `generating`）。
 *
 * 为什么不再用固定 sleep：`triggerChangeNarrative` 是 fire-and-forget 的，本文件
 * 此前一律 `await new Promise((r) => setTimeout(r, 50~80))` 之后就断言 `ready`。
 * 那个 80ms 是本机的经验值，在忙碌的 CI runner 上不够——2026-08-25 主干实撞：
 * `Backend tests (ubuntu-latest shard 3/4)` 红在
 * 「RFC-239 config: deps.runtimeName selects the per-feature runtime row」，
 * `Expected: "ready" / Received: "generating"`。这类红与提交者的改动毫无关系，
 * 只会让下一个人先花时间排除自己（本仓禁止「重跑就过了」当通过依据）。
 *
 * 轮询到终态而不是等一个猜出来的时长：快的时候更快，慢的时候不会假红。
 */
async function settleNarrative(taskId: string): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const status = await getChangeNarrativeStatus(taskId)
    if (status?.status !== 'generating') return
    if (Date.now() > deadline) {
      throw new Error(`导读生成 10s 内没有落定，仍停在 generating（task=${taskId}）`)
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

const GOOD_OUTPUT = {
  overview: '把 A.m 的返回值改为 2,并补充了说明文档。',
  groups: [
    { key: 'code', summary: '核心逻辑小改。' },
    { key: 'ghost-key', summary: '不存在的组,应被裁剪。' },
    { key: 'docs', summary: '新增说明文档。' },
  ],
  readingOrder: [{ ref: 'a.py', why: '唯一的逻辑改动。' }],
}

describe('extractJsonObject', () => {
  test('bare / fenced / chattered JSON all parse; last object wins; none → null', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 })
    expect(extractJsonObject('text ```json\n{"a":1}\n``` tail')).toEqual({ a: 1 })
    expect(extractJsonObject('{"a":1} then {"b":{"c":2}}')).toEqual({ b: { c: 2 } })
    expect(extractJsonObject('braces in "str { }" ok: {"x":"y{z}"}')).toEqual({ x: 'y{z}' })
    expect(extractJsonObject('no json here')).toBeNull()
  })
})

describe('parseNumstatZ', () => {
  test('plain, rename and binary records', () => {
    const z = '3\t1\ta.ts\0' + '5\t0\t\0old.ts\0new.ts\0' + '-\t-\tbin.png\0'
    const m = parseNumstatZ(z)
    expect(m.get('a.ts')).toEqual({ added: 3, removed: 1 })
    expect(m.get('new.ts')).toEqual({ added: 5, removed: 0 })
    expect(m.has('bin.png')).toBe(false)
  })
})

describe('computeContentDigest', () => {
  const base = (): StructuralDiff => ({
    scope: 'task',
    taskId: 't',
    fromRef: 'a',
    toRef: 'b',
    engine: 'baseline',
    status: 'ok',
    files: [
      {
        filePath: 'f.ts',
        lang: 'typescript',
        status: 'ok',
        changes: [
          {
            changeType: 'modified',
            kind: 'method',
            after: {
              id: 'f.ts#A.m:method',
              kind: 'method',
              name: 'm',
              qualifiedName: 'A.m',
              lang: 'typescript',
              filePath: 'f.ts',
              confidence: 'extracted',
            },
          },
        ],
        edges: [],
        impact: [],
      },
    ],
    dependencyChanges: [],
    impact: [],
    classEdges: [],
    summary: computeSummary([], []),
  })

  test('deterministic; symbol identity changes it; order does not', () => {
    expect(computeContentDigest(base())).toBe(computeContentDigest(base()))
    const other = base()
    const file = other.files[0]
    const change = file?.changes[0]
    if (change?.after !== undefined) change.after.qualifiedName = 'A.other'
    expect(computeContentDigest(other)).not.toBe(computeContentDigest(base()))
  })
})

describeEachProvider('triggerChangeNarrative', (harness) => {
  function deps(db: PersistenceDb, runFn: ChangeNarrativeDeps['runFn']): ChangeNarrativeDeps {
    const runtimes = runtimeRegistryPersistence(db)
    const base: ChangeNarrativeDeps = {
      work: openApplicationWork(),
      state: narrativeState,
      workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(db)),
      // RFC-674: as the daemon binds it (`bootstrap/daemonHttpComposition.ts`): no answer-rights role → 403.
      async requireMember(actor, taskId) {
        if ((await taskActorRole(db, actor, taskId)) === null)
          throw new ForbiddenError(
            'not-task-member',
            'only task members or an actor with the required global task authority can do this',
          )
      },
      // RFC-730: the registry the daemon binds (the runtime snapshot and the narrative run both read it).
      registry: { resolveRuntimeByName: (name) => resolveRuntimeByName(runtimes, name) },
    }
    return runFn === undefined ? base : { ...base, runFn }
  }

  test('RFC-370: selected Narrative family receives opaque material and persists the actual parsed result', async () => {
    const db = harness.db,
      world = await seedWorld(db)
    const original = deps(db, undefined)
    const runtimeBinding: AgentMaterialContentReference = Object.freeze({
      owner: 'runtime-management',
      reference: 'remote-narrative-runtime:17',
      version: '17',
    })
    // RFC-371: the selected identity must survive the explicit Narrative resolver
    // contract; dropping it made CI fail and left this System call unpriced.
    const observationIdentity = Object.freeze({
      registrationId: 'original-narrative-registration',
      configurationRevision: 17,
      acceptedName: 'original-narrative-runtime',
    })
    const requests: SystemAgentRunRequest[] = []
    const selected = Object.freeze<SystemAgentRunFamily>({
      workspaces: {
        capture(scope) {
          return Object.freeze({ ...scope })
        },
        withName(scope, name) {
          return Object.freeze({ ...scope, name })
        },
      },
      async run(request) {
        expect(this).toBe(selected)
        expect(request.runtimeBinding).toBe(runtimeBinding)
        expect(request.runtimeObservationIdentity).toBe(observationIdentity)
        expect(request.workspaceScope.namespace).toBe('shared')
        for (const field of [
          'runtimeBinary',
          'binaryPath',
          'scratchParent',
          'scratchDir',
          'cmd',
          'env',
        ])
          expect(Object.hasOwn(request, field)).toBe(false)
        requests.push(request)
        const { scratchDir: _native, ...response } = okRun(GOOD_OUTPUT)
        return { ...response, retainedRef: 'remote-narrative-result:17' }
      },
      retainedContents: {
        forget() {
          throw new Error('Narrative does not separately forget completed scratch')
        },
        release() {
          throw new Error('Narrative does not separately release completed scratch')
        },
      },
    })
    const frozen = await composeSystemRuntimeSnapshotParticipant(original.registry).freeze({
      purpose: 'change-narrative',
      runtimeName: null,
      defaultRuntime: null,
    })
    const runtimes: SystemRuntimeSnapshotParticipant = {
      async freeze(selection) {
        expect(selection).toEqual({
          purpose: 'change-narrative',
          runtimeName: null,
          defaultRuntime: null,
        })
        return { ...frozen, observationIdentity } satisfies FrozenSystemRuntime
      },
    }
    await triggerSelectedNarrative(
      {
        work: openApplicationWork(),
        state: original.state,
        workspace: original.workspace,
        runtimes,
        runner: createChangeNarrativeGeneration({
          registry: original.registry,
          family: selected,
          bindRuntime: bindTo(runtimeBinding),
        }),
      },
      world.task.id,
    )
    await settleNarrative(world.task.id)
    const ready = await getChangeNarrativeStatus(world.task.id)
    if (ready?.status !== 'ready')
      throw new Error(`expected selected narrative ready, got ${JSON.stringify(ready)}`)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.feature).toBe('change-narrative')
    expect(ready.narrative.overview).toBe(GOOD_OUTPUT.overview)
    expect(ready.narrative.groups.map((group) => group.key).sort()).toEqual(['code', 'docs'])
    expect(ready.narrative.inputDigest).toBe((await buildNarrativeInput(db, world.task)).digest)
    expect(existsSync(join(home, 'structural-diffs', world.task.id, 'narrative-task.json'))).toBe(
      true,
    )
  })

  // RFC-370 v0.6.27 hosted acceptance (2026-10-19): the narrative's attempt was
  // its content digest, so a regeneration after a failure reused the first
  // attempt's identity. A hosted execution is durable per identity, and the
  // regeneration got the recorded failure back instead of a new run.
  test('each trigger is its own attempt: regenerating after a failure runs again', async () => {
    const db = harness.db,
      world = await seedWorld(db)
    const original = deps(db, undefined)
    const attempts: string[] = []
    const selected = Object.freeze<SystemAgentRunFamily>({
      workspaces: {
        capture(scope) {
          return Object.freeze({ ...scope })
        },
        withName(scope, name) {
          return Object.freeze({ ...scope, name })
        },
      },
      async run(request) {
        attempts.push(request.observationDemand?.originalAttempt ?? '')
        // The family's default budget applies (a 120 s one cancelled every
        // hosted narrative mid-turn).
        expect(request.timeoutMs).toBeUndefined()
        const { scratchDir: _native, ...response } =
          attempts.length === 1
            ? { ...okRun(GOOD_OUTPUT), status: 'timeout' as const }
            : okRun(GOOD_OUTPUT)
        return { ...response, retainedRef: `narrative-attempt-${attempts.length}` }
      },
      retainedContents: {
        forget() {},
        release() {
          throw new Error('Narrative does not separately release completed scratch')
        },
      },
    })
    const trigger = () =>
      triggerSelectedNarrative(
        {
          work: openApplicationWork(),
          state: original.state,
          workspace: original.workspace,
          runtimes: composeSystemRuntimeSnapshotParticipant(original.registry),
          runner: createChangeNarrativeGeneration({
            registry: original.registry,
            family: selected,
            bindRuntime: bindTo(
              Object.freeze({
                owner: 'runtime-management',
                reference: 'narrative-runtime:1',
                version: '1',
              }),
            ),
          }),
        },
        world.task.id,
      )
    await trigger()
    await settleNarrative(world.task.id)
    expect((await getChangeNarrativeStatus(world.task.id))?.status).toBe('failed')
    await trigger()
    await settleNarrative(world.task.id)
    expect((await getChangeNarrativeStatus(world.task.id))?.status).toBe('ready')
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).not.toBe(attempts[1])
    const digest = (await buildNarrativeInput(db, world.task)).digest
    for (const attempt of attempts) expect(attempt.startsWith(`${digest}:`)).toBe(true)
  })

  // RFC-730: the runtime is frozen where the bootstrap closure resolved it — when the generation starts — so a freeze
  // failure fails the generation (the POST still answers `generating`, GET then `failed`), and nothing runs.
  test('a runtime freeze failure fails the generation, not the trigger', async () => {
    const db = harness.db
    const world = await seedWorld(db)
    const original = deps(db, undefined)
    let runs = 0
    const state = await triggerSelectedNarrative(
      {
        work: openApplicationWork(),
        state: original.state,
        workspace: original.workspace,
        runtimes: {
          async freeze() {
            throw new Error('runtime registry unavailable')
          },
        },
        runner: {
          async run() {
            runs += 1
            return { ok: true, text: '{}' }
          },
        },
      },
      world.task.id,
    )
    expect(state.status).toBe('generating')
    await settleNarrative(world.task.id)
    expect(await getChangeNarrativeStatus(world.task.id)).toEqual({
      status: 'failed',
      message: 'runtime registry unavailable',
    })
    expect(runs).toBe(0)
  })

  test('member gate: owner/collaborator/non-member admin pass, outsider 403', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const calls: unknown[] = []
    const runFn: ChangeNarrativeDeps['runFn'] = async (opts) => {
      calls.push(opts)
      return okRun(GOOD_OUTPUT)
    }
    await expect(triggerChangeNarrative(deps(db, runFn), w.task.id, w.outsider)).rejects.toThrow(
      /only task members/,
    )
    expect(calls.length).toBe(0)
    const state = await triggerChangeNarrative(deps(db, runFn), w.task.id, w.collaborator)
    expect(state.status).toBe('generating')
    // wait for the async generation to settle, then admin can re-trigger
    await settleNarrative(w.task.id)
    const ready = await getChangeNarrativeStatus(w.task.id)
    expect(ready?.status).toBe('ready')
    const again = await triggerChangeNarrative(deps(db, runFn), w.task.id, w.admin)
    expect(again.status).toBe('generating')
  })

  test('single-flight: concurrent triggers share one generation', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    let runs = 0
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      runs += 1
      await new Promise((r) => setTimeout(r, 30))
      return okRun(GOOD_OUTPUT)
    }
    const [a, b] = await Promise.all([
      triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner),
      triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner),
    ])
    expect(a.status).toBe('generating')
    expect(b.startedAt).toBe(a.startedAt)
    await settleNarrative(w.task.id)
    expect(runs).toBe(1)
  })

  test('success persists; ready carries the diff contentDigest; ghost group keys pruned; prompt carries intents not user ids', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    let seenPrompt = ''
    const runFn: ChangeNarrativeDeps['runFn'] = async (opts) => {
      seenPrompt = `${opts.systemPrompt}\n${opts.prompt}`
      return okRun(GOOD_OUTPUT)
    }
    await triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner)
    await settleNarrative(w.task.id)
    const status = await getChangeNarrativeStatus(w.task.id)
    if (status?.status !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(status)}`)
    // digest equality with the backend structural response
    const input = await buildNarrativeInput(db, w.task)
    expect(status.narrative.inputDigest).toBe(input.digest)
    expect(input.digest).not.toBe('')
    // ghost key pruned, real keys kept
    expect(status.narrative.groups.map((g) => g.key).sort()).toEqual(['code', 'docs'])
    // prompt: node intent present, owner user id NEVER present
    expect(seenPrompt).toContain('实现功能 X')
    expect(seenPrompt).not.toContain(w.owner.user.id)
    // persisted on disk under the structural-diffs family
    expect(existsSync(join(home, 'structural-diffs', w.task.id, 'narrative-task.json'))).toBe(true)
  })

  test('failure → failed state, nothing persisted', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      throw new Error('boom')
    }
    await triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner)
    await settleNarrative(w.task.id)
    const status = await getChangeNarrativeStatus(w.task.id)
    expect(status?.status).toBe('failed')
    expect(existsSync(join(home, 'structural-diffs', w.task.id, 'narrative-task.json'))).toBe(false)
  })

  test('RFC-730: a run that did not finish ok shows its status and the runtime’s error text', async () => {
    const db = harness.db
    for (const [outcome, message] of [
      [
        { status: 'result-error', resultError: 'model refused' },
        'narrative agent run failed: result-error (model refused)',
      ],
      [{ status: 'timeout' }, 'narrative agent run failed: timeout'],
    ] as const) {
      const w = await seedWorld(db)
      await triggerChangeNarrative(
        deps(db, async () => ({ ...okRun(GOOD_OUTPUT), ...outcome })),
        w.task.id,
        w.owner,
      )
      await settleNarrative(w.task.id)
      expect(await getChangeNarrativeStatus(w.task.id)).toEqual({ status: 'failed', message })
    }
  })

  test('deletion race: task deleted mid-run leaves no husk directory', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      const { taskCollaborators } = tablesOf(db)
      const { tasks } = tablesOf(db)
      await db.delete(taskCollaborators).where(eq(taskCollaborators.taskId, w.task.id))
      await db.delete(tasks).where(eq(tasks.id, w.task.id))
      return okRun(GOOD_OUTPUT)
    }
    await triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner)
    await settleNarrative(w.task.id)
    expect(existsSync(join(home, 'structural-diffs', w.task.id))).toBe(false)
  })

  test('RFC-239 config: deps.runtimeName selects the per-feature runtime row', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const { runtimes } = tablesOf(db)
    await insertOne(db, runtimes, {
      id: 'rt-narr',
      name: 'narr-claude',
      protocol: 'claude-code',
      binaryPath: null,
      model: 'claude-sonnet-5',
    })
    let seen: { protocol?: string; model?: string | null } = {}
    const runFn: ChangeNarrativeDeps['runFn'] = async (opts) => {
      seen = { protocol: opts.protocol, model: opts.model ?? null }
      return okRun(GOOD_OUTPUT)
    }
    await triggerChangeNarrative(
      { ...deps(db, runFn), runtimeName: 'narr-claude', defaultRuntime: null },
      w.task.id,
      w.owner,
    )
    await settleNarrative(w.task.id)
    expect(seen.protocol).toBe('claude-code')
    expect(seen.model).toBe('claude-sonnet-5')
    expect((await getChangeNarrativeStatus(w.task.id))?.status).toBe('ready')
  })

  test('nothing to narrate → 409', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    // reset the worktree to clean (no changes)
    await runGit(w.task.worktreePath, ['checkout', '--', '.'])
    rmSync(join(w.task.worktreePath, 'notes.md'), { force: true })
    await expect(
      triggerChangeNarrative(
        deps(db, async () => okRun(GOOD_OUTPUT)),
        w.task.id,
        w.owner,
      ),
    ).rejects.toThrow(/changed no files/)
  })

  for (const mode of [
    'success-retained',
    'runtime-failure',
    'forget-failure',
    'diagnostic-failure',
  ] as const) {
    test(`RFC-370: Narrative ${mode} retires its original reference and preserves physical diagnostics`, async () => {
      const db = harness.db,
        world = await seedWorld(db),
        original = deps(db, undefined)
      const binding = composeLocalSystemAgentRunFamilySelection({ appHome: () => home })
      let directory = '',
        mtime = 0,
        reference = ''
      const native = binding.withFixture(async (request) => {
        directory = join(request.scratchParent, 'narrative-retirement-' + world.task.id)
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'diagnostic.txt'), 'original retained narrative')
        mtime = statSync(directory).mtimeMs
        return {
          ...okRun(GOOD_OUTPUT),
          status: mode === 'runtime-failure' ? 'exit-nonzero' : 'ok',
          exitCode: mode === 'runtime-failure' ? 3 : 0,
          scratchDir: directory,
          scratchRetained: true,
        }
      })
      const forgotten: string[] = []
      let selectedScope:
        | Parameters<typeof native.family.retainedContents.release>[0]['scope']
        | undefined
      const retainedContents: SystemAgentRunFamily['retainedContents'] = {
        release() {
          throw new Error('Narrative must keep its original core-only physical cleanup')
        },
        forget(request) {
          expect(this).toBe(retainedContents)
          forgotten.push(request.retainedRef)
          native.family.retainedContents.forget(request)
          if (mode === 'forget-failure' || mode === 'diagnostic-failure')
            throw new Error('retirement diagnostics failed')
        },
      }
      const selected: SystemAgentRunFamily = {
        workspaces: native.family.workspaces,
        retainedContents,
        async run(request) {
          selectedScope = request.workspaceScope
          const result = await native.family.run(request)
          reference = result.retainedRef
          retainedContents.forget = () => {
            throw new Error('replacement retirement must never run')
          }
          return result
        },
      }
      const log = createLogger('narrative-retirement-test')
      if (mode === 'diagnostic-failure')
        log.warn = () => {
          throw new Error('original logger failed')
        }
      await triggerSelectedNarrative(
        {
          work: openApplicationWork(),
          state: original.state,
          workspace: original.workspace,
          runtimes: composeSystemRuntimeSnapshotParticipant(original.registry),
          runner: createChangeNarrativeGeneration({
            registry: original.registry,
            family: selected,
            bindRuntime: binding.bindRuntime,
          }),
          log,
        },
        world.task.id,
      )
      await settleNarrative(world.task.id)
      const state = await getChangeNarrativeStatus(world.task.id)
      if (mode === 'runtime-failure') {
        expect(state?.status).toBe('failed')
        if (state?.status !== 'failed') throw new Error('original Narrative failure was lost')
        expect(state.message).toBe('narrative agent run failed: exit-nonzero')
      } else {
        expect(state?.status).toBe('ready')
        if (state?.status !== 'ready')
          throw new Error('Narrative success was replaced by retirement failure')
        expect(state.narrative.overview).toBe(GOOD_OUTPUT.overview)
      }
      expect(forgotten).toEqual([reference])
      expect(readFileSync(join(directory, 'diagnostic.txt'), 'utf8')).toBe(
        'original retained narrative',
      )
      expect(statSync(directory).mtimeMs).toBe(mtime)
      if (selectedScope === undefined) throw new Error('missing original Narrative scope')
      expect(
        await native.family.retainedContents.release({
          retainedRef: reference,
          scope: selectedScope,
        }),
      ).toEqual({ removed: false, reason: 'unsafe-path' })
    }, 30_000)
  }
})

describeEachProvider('buildNarrativePrompt', (harness) => {
  test('stays under the cap and lists group stats', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const input = await buildNarrativeInput(db, w.task)
    const subject = (await narrativeSnapshot(db, w.task)).narrative
    if (subject === undefined) throw new Error('the narrative snapshot carries its subject')
    const prompt = buildNarrativePrompt(subject, input)
    expect(prompt.length).toBeLessThanOrEqual(30_000)
    expect(prompt).toContain('# Change groups')
    expect(prompt).toContain('## code')
    expect(prompt).toContain('Respond with ONE JSON object')
  })
})
