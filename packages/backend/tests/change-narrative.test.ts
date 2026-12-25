import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-239 §3.2 — the change-narrative service. Locks:
//  - member gate: owner / collaborator / non-member ADMIN may trigger; a plain
//    non-member gets 403 (the daemon's change-narrative gate: the answer-rights role, design P1-5)
//  - single-flight: concurrent triggers run ONE generation
//  - success → the task's row holds the narrative → GET serves 'ready'
//    with inputDigest === the diff's backend contentDigest
//  - failure → the row records why (code, text, time) and holds no narrative
//  - deletion race: task deleted while the agent runs → its row goes with it, the
//    late result updates nothing
//  - unknown group keys in model output are pruned (lenient schema + key drift)
//  - prompt is pure: carries node intents, never user ids (rfc099 isolation)
//  - extractJsonObject / parseNumstatZ / computeContentDigest unit matrices
//  - RFC-730: the narrative runs on task execution's narrative run (over the selected family) with the runtime frozen
//    through runtime-management's system runtime snapshot; the task is read as its insight snapshot
//  - RFC-731: narrative and generation state used to be a file and process memory, gone or wrong after a restart. The
//    cases assert the task's row (`change_narratives`) and that nothing is written to the old file any more; the
//    conditional updates, cancel, interruption and the old location are in `rfc731-change-narrative-record.test.ts`
//  - RFC-731 (implementation gate): the rules that turn git's list and the structural diff into the input, the prompt's
//    two limits, the digest a narrative is stored with and the runtime request could each be broken without a red case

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
import type { RepositoryRevisionContent } from '@/modules/source-control/public/participants'
import type { TaskInsightSnapshot } from '@/modules/task-execution/public/types'
import { createChangeNarrativeGeneration } from '@/modules/task-execution/infrastructure/changeNarrativeGeneration'
import { composeSystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/composition/systemRuntimeSnapshot'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { insertOne } from '@/platform/persistence/singleInsert'
import { triggerChangeNarrative as triggerSelectedNarrative } from '@/modules/workspace-insight/application/changeNarrative'
import { createLogger } from '@/platform/logging/logger'
import {
  computeSummary,
  type ChangeGroupEntry,
  type ChangeType,
  type DependencyChange,
  type FileStructuralDiff,
  type StructuralDiff,
  type SymbolChange,
  type SymbolNode,
  type Task,
} from '@agent-workflow/shared'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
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
  readChangeNarrativeStatus,
  type ChangeNarrativeDeps as SelectedChangeNarrativeDeps,
} from '../src/modules/workspace-insight/application/changeNarrative'
import { createRunningNarratives } from '../src/modules/workspace-insight/application/changeNarrativeRuns'
import type { ChangeNarrativeOutcome } from '../src/modules/workspace-insight/domain/changeNarrativeAttempt'
import { composeChangeNarrativeRecords } from '../src/modules/workspace-insight/composition/changeNarrativeRecords'
import { composeLocalCodeReviewArtifacts } from '../src/modules/workspace-insight/composition/codeReviewArtifacts'
import { localCodeReviewReads, localRevisionContent } from './helpers/workspaceInsightReads'
import { computeContentDigest } from '../src/modules/workspace-insight/domain/structuralDiff/digest'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type { SystemAgentRunResult } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { getTask } from './helpers/taskDetailRead'
import { DomainError, ForbiddenError } from '@/platform/errors/domainErrors'
import type { ApplicationWork, ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { taskActorRole } from './helpers/taskMembership'
import { parseNumstatZ } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'
import {
  triggerChangeNarrative,
  type NativeChangeNarrativeDeps as ChangeNarrativeDeps,
} from './helpers/changeNarrativeSystemAgents'
import { narrativeRow, settleAfterCase } from './helpers/changeNarrativeFixture'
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
// RFC-731: the state is the task's row; the store only holds what earlier versions left.
const getChangeNarrativeStatus = (db: PersistenceDb, taskId: string) =>
  readChangeNarrativeStatus(
    composeChangeNarrativeRecords(db),
    composeLocalCodeReviewArtifacts(),
    taskId,
  )
/** Where versions before RFC-731 stored the narrative. */
const legacyNarrativeFile = (taskId: string) =>
  join(home, 'structural-diffs', taskId, 'narrative-task.json')

/** The admissions this case's generations run under. */
let admissions: ApplicationWorkControl[] = []
/** An admission of the case's own, emptied before the harness lets go of the database, however the case ends. */
function caseWork(db: PersistenceDb): ApplicationWork {
  const admission = createApplicationWork()
  admissions.push(admission.control)
  settleAfterCase(db, { held: [], work: [admission.control] })
  return admission.work
}

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-narrative-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  admissions = []
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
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
 * 等本例发起的导读生成全部结束：等的是这几份准入排空，不是某个状态。
 *
 * 为什么不用固定 sleep：`triggerChangeNarrative` 应答时模型还在跑，本文件最早一律睡 50～80ms 就断言 `ready`，在忙碌的
 * CI 上不够（2026-08-25 主干实撞，`Expected: "ready" / Received: "generating"`）。
 * 为什么不轮询状态（RFC-731）：任务删掉时行级联消失，状态立刻不再是 `generating`，迟到的写入却还没发生。
 */
async function settleNarrative(): Promise<void> {
  expect(admissions.length).toBeGreaterThan(0)
  for (const control of admissions)
    expect(await control.drain(Date.now() + 10_000)).toEqual({ drained: true })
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
      work: caseWork(db),
      records: composeChangeNarrativeRecords(db),
      running: createRunningNarratives(),
      now: Date.now,
      pause: (ms) => Bun.sleep(ms),
      log: createLogger('change-narrative-test'),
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
        ...original,
        runtimes,
        runner: createChangeNarrativeGeneration({
          registry: original.registry,
          family: selected,
          bindRuntime: bindTo(runtimeBinding),
        }),
      },
      world.task.id,
    )
    await settleNarrative()
    const ready = await getChangeNarrativeStatus(db, world.task.id)
    if (ready?.status !== 'ready')
      throw new Error(`expected selected narrative ready, got ${JSON.stringify(ready)}`)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.feature).toBe('change-narrative')
    expect(ready.narrative.overview).toBe(GOOD_OUTPUT.overview)
    expect(ready.narrative.groups.map((group) => group.key).sort()).toEqual(['code', 'docs'])
    expect(ready.narrative.inputDigest).toBe((await buildNarrativeInput(db, world.task)).digest)
    const row = await narrativeRow(db, world.task.id)
    expect(row).toMatchObject({
      attemptId: requests[0]?.observationDemand?.originalAttempt,
      attemptState: 'done',
      attemptErrorCode: null,
      attemptError: null,
    })
    expect(JSON.parse(row?.narrativeJson ?? 'null')).toEqual(ready.narrative)
    expect(existsSync(legacyNarrativeFile(world.task.id))).toBe(false)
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
          ...original,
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
    await settleNarrative()
    expect(await getChangeNarrativeStatus(db, world.task.id)).toMatchObject({
      status: 'failed',
      code: 'narrative-run-timeout',
    })
    await trigger()
    await settleNarrative()
    const ready = await getChangeNarrativeStatus(db, world.task.id)
    expect(ready?.status).toBe('ready')
    // RFC-731: the failure before it is no longer told.
    expect(ready).not.toHaveProperty('lastAttempt')
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).not.toBe(attempts[1])
    const digest = (await buildNarrativeInput(db, world.task)).digest
    for (const attempt of attempts) expect(attempt.startsWith(`${digest}:`)).toBe(true)
  })

  // RFC-730: the runtime is frozen where the bootstrap closure resolved it — when the generation starts — so a freeze
  // failure fails the generation (the POST still answers `generating`, GET then `failed`), and nothing runs.
  // RFC-731: a selection's own code is kept, anything else is the narrative's general one.
  for (const [error, code] of [
    [new Error('runtime registry unavailable'), 'narrative-failed'],
    [new DomainError('runtime-disabled', 'runtime is disabled', 'conflict'), 'runtime-disabled'],
  ] as const) {
    test(`a runtime freeze failure fails the generation, not the trigger: ${code}`, async () => {
      const db = harness.db
      const world = await seedWorld(db)
      let runs = 0
      const state = await triggerSelectedNarrative(
        {
          ...deps(db, undefined),
          runtimes: {
            async freeze() {
              throw error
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
      await settleNarrative()
      expect(await getChangeNarrativeStatus(db, world.task.id)).toEqual({
        status: 'failed',
        code,
        message: error.message,
        at: expect.any(Number),
      })
      expect(runs).toBe(0)
    })
  }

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
    expect(await narrativeRow(db, w.task.id)).toBeNull()
    const state = await triggerChangeNarrative(deps(db, runFn), w.task.id, w.collaborator)
    expect(state.status).toBe('generating')
    // wait for the async generation to settle, then admin can re-trigger
    await settleNarrative()
    const ready = await getChangeNarrativeStatus(db, w.task.id)
    expect(ready?.status).toBe('ready')
    const again = await triggerChangeNarrative(deps(db, runFn), w.task.id, w.admin)
    expect(again.status).toBe('generating')
    await settleNarrative()
    expect(calls).toHaveLength(2)
  })

  test('single-flight: concurrent triggers share one generation', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    let runs = 0
    // Held until both have answered: a run that ended before the second request came would let it start another.
    const answered = Promise.withResolvers<void>()
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      runs += 1
      await answered.promise
      return okRun(GOOD_OUTPUT)
    }
    const [a, b] = await Promise.all([
      triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner),
      triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner),
    ]).finally(() => answered.resolve())
    expect(a.status).toBe('generating')
    expect(b.startedAt).toBe(a.startedAt)
    await settleNarrative()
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
    await settleNarrative()
    const status = await getChangeNarrativeStatus(db, w.task.id)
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
    // RFC-731: stored in the task's row, no longer on disk under the structural-diffs family
    const row = await narrativeRow(db, w.task.id)
    expect(row).toMatchObject({ attemptState: 'done', attemptFinishedAt: expect.any(Number) })
    expect(JSON.parse(row?.narrativeJson ?? 'null')).toEqual(status.narrative)
    expect(existsSync(legacyNarrativeFile(w.task.id))).toBe(false)
  })

  test('failure → failed state; the row records why and holds no narrative', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      throw new Error('boom')
    }
    await triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner)
    await settleNarrative()
    const row = await narrativeRow(db, w.task.id)
    expect(row).toMatchObject({
      attemptState: 'failed',
      attemptErrorCode: 'narrative-failed',
      attemptError: 'boom',
      narrativeJson: null,
    })
    expect(await getChangeNarrativeStatus(db, w.task.id)).toEqual({
      status: 'failed',
      code: 'narrative-failed',
      message: 'boom',
      at: row!.attemptFinishedAt!,
    })
    expect(existsSync(legacyNarrativeFile(w.task.id))).toBe(false)
  })

  test('RFC-730: a run that did not finish ok shows its status and the runtime’s error text', async () => {
    const db = harness.db
    for (const [outcome, code, message] of [
      [
        { status: 'result-error', resultError: 'model refused' },
        'narrative-run-failed',
        'narrative agent run failed: result-error (model refused)',
      ],
      [{ status: 'timeout' }, 'narrative-run-timeout', 'narrative agent run failed: timeout'],
    ] as const) {
      const w = await seedWorld(db)
      await triggerChangeNarrative(
        deps(db, async () => ({ ...okRun(GOOD_OUTPUT), ...outcome })),
        w.task.id,
        w.owner,
      )
      await settleNarrative()
      expect(await getChangeNarrativeStatus(db, w.task.id)).toEqual({
        status: 'failed',
        code,
        message,
        at: expect.any(Number),
      })
    }
  })

  test('deletion race: a task deleted mid-run takes its row; the late result brings nothing back', async () => {
    const db = harness.db
    const w = await seedWorld(db)
    const stateWhileRunning: (string | undefined)[] = []
    const runFn: ChangeNarrativeDeps['runFn'] = async () => {
      stateWhileRunning.push((await narrativeRow(db, w.task.id))?.attemptState)
      const { taskCollaborators } = tablesOf(db)
      const { tasks } = tablesOf(db)
      await db.delete(taskCollaborators).where(eq(taskCollaborators.taskId, w.task.id))
      await db.delete(tasks).where(eq(tasks.id, w.task.id))
      return okRun(GOOD_OUTPUT)
    }
    await triggerChangeNarrative(deps(db, runFn), w.task.id, w.owner)
    await settleNarrative()
    expect(stateWhileRunning).toEqual(['running'])
    expect(await getTask(db, w.task.id)).toBeNull()
    expect(await narrativeRow(db, w.task.id)).toBeNull()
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
    await settleNarrative()
    expect(seen.protocol).toBe('claude-code')
    expect(seen.model).toBe('claude-sonnet-5')
    expect((await getChangeNarrativeStatus(db, w.task.id))?.status).toBe('ready')
  })

  test('nothing to narrate → 409, and no row', async () => {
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
    expect(await narrativeRow(db, w.task.id)).toBeNull()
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
          ...original,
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
      await settleNarrative()
      const state = await getChangeNarrativeStatus(db, world.task.id)
      if (mode === 'runtime-failure') {
        expect(state?.status).toBe('failed')
        if (state?.status !== 'failed') throw new Error('original Narrative failure was lost')
        expect(state.message).toBe('narrative agent run failed: exit-nonzero')
        expect(state.code).toBe('narrative-run-failed')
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

// The rules below need exact git entries and structural facts, some of which a real repository cannot be made to give on
// purpose (a manifest only the dependency changes name, an empty digest), so both sides are stated: git's answer, and the
// stored diff a finished task is served from. No database.

const FINISHED_TASK: TaskInsightSnapshot = {
  taskId: 'stated-task',
  status: 'done',
  spaceKind: 'repo',
  generation: '2',
  worktreePath: '',
  baseCommit: 'base',
  repos: [{ mountPath: '', worktreePath: '', baseCommit: 'base' }],
}

type GitEntry = Awaited<ReturnType<RepositoryRevisionContent['changes']>>['entries'][number]

interface StatedChange {
  /** What git enumerates; `lines` absent = git counted none (a binary file). */
  readonly git: readonly (GitEntry & {
    readonly lines?: readonly [added: number, removed: number]
  })[]
  readonly files?: readonly FileStructuralDiff[]
  readonly dependencyChanges?: DependencyChange[]
  readonly contentDigest?: string
}

function statedReads(change: StatedChange) {
  const diff: StructuralDiff = {
    scope: 'task',
    taskId: FINISHED_TASK.taskId,
    fromRef: 'base',
    toRef: 'WORKTREE',
    engine: 'baseline',
    status: 'ok',
    files: [...(change.files ?? [])],
    dependencyChanges: change.dependencyChanges ?? [],
    impact: [],
    classEdges: [],
    summary: computeSummary([], []),
    contentDigest: change.contentDigest ?? 'stated-digest',
  }
  return localCodeReviewReads(
    { find: async () => FINISHED_TASK },
    {
      content: {
        bind: (workspaceRef) => ({
          ...localRevisionContent.bind(workspaceRef),
          presence: async () => 'git',
          changes: async () => ({
            entries: change.git.map(({ lines: _lines, ...entry }) => entry),
            lineStats: new Map(
              change.git.flatMap(({ path, lines }) =>
                lines === undefined ? [] : [[path, { added: lines[0], removed: lines[1] }]],
              ),
            ),
          }),
        }),
      },
      artifacts: {
        readStructuralDiff: async () => diff,
        writeStructuralDiff: async () => undefined,
        readLegacyNarrative: async () => null,
      },
    },
  )
}

const statedInput = (change: StatedChange) =>
  buildNarrativeInputWithPort(statedReads(change), FINISHED_TASK)

/** The input's files by path, whichever group each is in. */
async function statedEntries(change: StatedChange): Promise<Record<string, ChangeGroupEntry>> {
  const { groups } = await statedInput(change)
  return Object.fromEntries(groups.flatMap((g) => g.files.map((file) => [file.filePath, file])))
}

function structuralFile(
  filePath: string,
  changes: SymbolChange[],
  patch: Partial<FileStructuralDiff> = {},
): FileStructuralDiff {
  return { filePath, lang: 'typescript', status: 'ok', changes, edges: [], impact: [], ...patch }
}

/** A changed method. Its visibility decides the severity: removing a public one breaks, an unknown one is a risk. */
function symbolChange(
  changeType: ChangeType,
  name: string,
  visibility?: SymbolNode['visibility'],
): SymbolChange {
  const node: SymbolNode = {
    id: `${name}:method`,
    kind: 'method',
    name,
    qualifiedName: name,
    lang: 'typescript',
    filePath: 'x.ts',
    confidence: 'extracted',
    ...(visibility === undefined ? {} : { visibility }),
  }
  return {
    changeType,
    kind: 'method',
    ...(changeType === 'added' ? {} : { before: node }),
    ...(changeType === 'removed' ? {} : { after: node }),
  }
}

describe('buildNarrativeInput: what git and the structural diff say about one file', () => {
  test('a pure move is a rename without a content change: symbols decide for an analyzed file, lines for any other', async () => {
    const change = [symbolChange('modified', 'm')]
    const files = await statedEntries({
      git: [
        // The symbols decide even where the lines say otherwise.
        { path: 'same.ts', oldPath: 'old/same.ts', status: 'R', lines: [1, 1] },
        { path: 'edited.ts', oldPath: 'old/edited.ts', status: 'R', lines: [0, 0] },
        { path: 'not-moved.ts', status: 'M', lines: [0, 0] },
        { path: 'same.md', oldPath: 'old/same.md', status: 'R', lines: [0, 0] },
        { path: 'grown.md', oldPath: 'old/grown.md', status: 'R', lines: [1, 0] },
        { path: 'shrunk.md', oldPath: 'old/shrunk.md', status: 'R', lines: [0, 1] },
        { path: 'uncounted.md', oldPath: 'old/uncounted.md', status: 'R' },
        { path: 'mode-only.md', status: 'M', lines: [0, 0] },
      ],
      files: [
        structuralFile('same.ts', []),
        structuralFile('edited.ts', change),
        structuralFile('not-moved.ts', []),
      ],
    })
    expect(
      Object.fromEntries(Object.values(files).map((file) => [file.filePath, file.pureMove])),
    ).toEqual({
      'same.ts': true,
      'edited.ts': false,
      'not-moved.ts': false,
      'same.md': true,
      'grown.md': false,
      'shrunk.md': false,
      'uncounted.md': false,
      'mode-only.md': false,
    })
  })

  test('symbols are counted by their change type; a moved one counts as renamed', async () => {
    const types: [ChangeType, number][] = [
      ['added', 1],
      ['modified', 2],
      ['removed', 3],
      ['renamed', 4],
      ['moved', 5],
    ]
    const changes = types.flatMap(([type, count]) =>
      Array.from({ length: count }, (_, n) => symbolChange(type, `${type}${n}`)),
    )
    const files = await statedEntries({
      git: [{ path: 'a.ts', status: 'M', lines: [9, 9] }],
      files: [structuralFile('a.ts', changes)],
    })
    expect(files['a.ts']?.symbolCounts).toEqual({ added: 1, modified: 2, removed: 3, renamed: 9 })
  })

  test('without line counts a file is binary, a deleted one is not; one the analysis skipped as binary is', async () => {
    const files = await statedEntries({
      git: [
        { path: 'deleted.dat', status: 'D' },
        { path: 'changed.dat', status: 'M' },
        { path: 'added.dat', status: 'A' },
        { path: 'counted.dat', status: 'M', lines: [1, 0] },
        { path: 'skipped.dat', status: 'M', lines: [1, 0] },
      ],
      files: [structuralFile('skipped.dat', [], { lang: 'unknown', status: 'skipped-binary' })],
    })
    expect(
      Object.fromEntries(Object.values(files).map((file) => [file.filePath, file.kind])),
    ).toEqual({
      'deleted.dat': 'other',
      'changed.dat': 'binary',
      'added.dat': 'binary',
      'counted.dat': 'other',
      'skipped.dat': 'binary',
    })
  })

  test('a renamed file carries its old path; a file without one does not have the field', async () => {
    const files = await statedEntries({
      git: [
        { path: 'new.md', oldPath: 'old.md', status: 'R', lines: [1, 0] },
        { path: 'plain.md', status: 'M', lines: [1, 0] },
      ],
    })
    expect(files['new.md']?.renamedFrom).toBe('old.md')
    expect(files['plain.md']).not.toHaveProperty('renamedFrom')
  })

  test('breaking and risky changes are each counted as what they are', async () => {
    const files = await statedEntries({
      git: [{ path: 'a.ts', status: 'M', lines: [0, 9] }],
      files: [
        structuralFile('a.ts', [
          symbolChange('removed', 'open', 'public'),
          symbolChange('removed', 'unknown1'),
          symbolChange('removed', 'unknown2'),
          symbolChange('added', 'safe', 'public'),
        ]),
      ],
    })
    expect(files['a.ts']?.severity).toEqual({ breaking: 1, risky: 2 })
  })

  test('a manifest is a file the dependency changes name, or one with the name of a known manifest', async () => {
    const files = await statedEntries({
      git: [
        { path: 'build/versions.toml', status: 'M', lines: [1, 0] },
        { path: 'app/package.json', status: 'M', lines: [1, 0] },
        { path: 'app/settings.json', status: 'M', lines: [1, 0] },
      ],
      dependencyChanges: [
        {
          ecosystem: 'gradle',
          packageName: 'okio',
          changeType: 'added',
          viaManifest: true,
          viaImport: false,
          manifestPath: 'build/versions.toml',
        },
        // Found through an import: it names no manifest.
        {
          ecosystem: 'npm',
          packageName: 'zod',
          changeType: 'added',
          viaManifest: false,
          viaImport: true,
        },
      ],
    })
    expect(
      Object.fromEntries(Object.values(files).map((file) => [file.filePath, file.kind])),
    ).toEqual({
      'build/versions.toml': 'deps',
      'app/package.json': 'deps',
      'app/settings.json': 'config',
    })
  })
})

describe('buildNarrativePrompt: its two limits', () => {
  test("a group's file sample is its first twelve files", async () => {
    const paths = Array.from({ length: 13 }, (_, n) => `doc-${String(n + 1).padStart(2, '0')}.md`)
    const input = await statedInput({
      git: paths.map((path) => ({ path, status: 'M', lines: [1, 0] })),
    })
    // One group, in the order of the paths.
    expect(input.groups.map((g) => g.files.map((file) => file.filePath))).toEqual([paths])
    const prompt = buildNarrativePrompt({ name: 'limits', nodeIntents: [] }, input)
    const sample = prompt.split('\n').find((line) => line.startsWith('files sample: '))
    expect(sample).toBe(`files sample: ${paths.slice(0, 12).join(', ')}`)
  })

  test('a prompt of 30,000 characters stays whole; a longer one is cut to that length', async () => {
    const input = await statedInput({ git: [{ path: 'a.md', status: 'M', lines: [1, 0] }] })
    const promptNamed = (name: string) => buildNarrativePrompt({ name, nodeIntents: [] }, input)
    const around = promptNamed('').length
    const whole = promptNamed('n'.repeat(30_000 - around))
    expect(whole).toHaveLength(30_000)
    expect(whole).toEndWith('(Chinese task → Chinese prose).')
    const cut = promptNamed('n'.repeat(30_000 - around + 5))
    expect(cut).toBe(whole.replace('# Task\nname: ', '# Task\nname: nnnnn').slice(0, 30_000))
  })
})

describe('a generation: what it hands on and what it stores', () => {
  /** One generation over a stated change; the runtime request it made and the end it recorded. */
  async function generated(
    change: Partial<StatedChange>,
    names: Pick<SelectedChangeNarrativeDeps, 'runtimeName' | 'defaultRuntime'> = {},
  ) {
    const { work, control } = createApplicationWork()
    const selections: Parameters<SystemRuntimeSnapshotParticipant['freeze']>[0][] = []
    const outcomes: ChangeNarrativeOutcome[] = []
    await triggerSelectedNarrative(
      {
        workspace: statedReads({
          git: [{ path: 'a.md', status: 'M', lines: [1, 0] }],
          ...change,
        }),
        records: {
          read: async () => null,
          claim: async () => ({ kind: 'claimed' }),
          async finish(_taskId, _attemptId, outcome) {
            outcomes.push(outcome)
            return true
          },
          cancel: async () => null,
          interruptRunning: async () => 0,
        },
        running: createRunningNarratives(),
        runtimes: {
          async freeze(selection) {
            selections.push(selection)
            return {
              purpose: 'change-narrative',
              name: 'opencode',
              protocol: 'opencode',
              model: null,
              isSandbox: false,
              configDir: { env: 'OPENCODE_CONFIG_DIR', name: '.opencode' },
            }
          },
        },
        runner: { run: async () => ({ ok: true, text: JSON.stringify(GOOD_OUTPUT) }) },
        work,
        now: () => 1,
        pause: async () => undefined,
        log: createLogger('change-narrative-test'),
        ...names,
      },
      FINISHED_TASK.taskId,
    )
    expect(await control.drain(Date.now() + 10_000)).toEqual({ drained: true })
    expect(outcomes).toHaveLength(1)
    return { selections, outcome: outcomes[0]! }
  }

  test("the narrative keeps its input's digest; an empty one is stored as 'unknown'", async () => {
    for (const [contentDigest, inputDigest] of [
      ['digest-7', 'digest-7'],
      ['', 'unknown'],
    ] as const) {
      const { outcome } = await generated({ contentDigest })
      expect(outcome).toMatchObject({ state: 'done', narrative: { inputDigest } })
    }
  })

  test("the runtime request carries the feature's runtime and the default one, each null when unset", async () => {
    for (const [names, expected] of [
      [{}, { runtimeName: null, defaultRuntime: null }],
      [{ runtimeName: 'own' }, { runtimeName: 'own', defaultRuntime: null }],
      [{ defaultRuntime: 'usual' }, { runtimeName: null, defaultRuntime: 'usual' }],
      [
        { runtimeName: 'own', defaultRuntime: 'usual' },
        { runtimeName: 'own', defaultRuntime: 'usual' },
      ],
    ] as const) {
      const { selections } = await generated({}, names)
      expect(selections).toEqual([{ purpose: 'change-narrative', ...expected }])
    }
  })
})
