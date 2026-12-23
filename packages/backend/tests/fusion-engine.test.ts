import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { createMemoriesRealtimeTopic } from '@/modules/memory/composition'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
// RFC-101 PR-B — fusion engine.
//
// Validates the parts that don't need a live opencode: which decision a fusion
// takes in which state, createFusion's ACL/precondition rejections, and the
// launch → reconcile → approve happy path (the engine task is launched for
// real — proving the built-in aw-skill-fusion workflow + aw-skill-merger agent
// seed and pass launch-time validation — then the agent's worktree edits +
// result manifest are simulated and the task forced terminal, exercising the
// real diff/manifest/incorporated⊆selected reconcile + the atomic apply
// (skill version bump + memory fuse) + OCC).

import { nodeRunFixture, patchTaskFixture, readTaskFixtures } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { queryWrite, queryRows, first } from '@/platform/persistence/queryHelpers'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join as pjoin } from 'node:path'
import { tmpdir } from 'node:os'

import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  PLATFORM_FUSION_DIR,
  PLATFORM_FUSION_MANIFEST,
  resolveEffectiveAccountPermissions,
  type FusionStatus,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import {
  approveFusion,
  cancelFusion,
  createFusion as createFusionWithAuthority,
  getFusion,
  reconcileFusion,
  recoverFusionDecisions,
  rejectFusion,
  type FusionDeps,
} from '../src/modules/knowledge-evolution/application/fusionOrchestration'
import { getTask } from './helpers/taskDetailRead'
import type { TaskReviewMutationQueueInstance } from '../src/modules/task-execution/infrastructure/reviewMutationQueue'
import { createHumanGateTerminalSweepCommand } from '../src/modules/collaboration/infrastructure/humanGateTerminalSweep'
import { createRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import {
  createManagedSkill,
  type SkillFsOptions,
} from '../src/modules/resource-catalog/infrastructure/legacy/skill'
import { getSkillVersionContent } from '../src/modules/resource-catalog/infrastructure/legacy/skillVersion'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { composeMemoryCatalogOperations } from '../src/modules/memory/infrastructure/memoryCatalogOperations'
import { composeFusionOperationsFor } from '../src/modules/knowledge-evolution/composition/fusion'
import { composeTestFusionTaskBundle } from './helpers/fusionTaskBundle'
import { createFileFusionWorkspaceEffects } from '../src/modules/source-control/composition'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { installTaskLifecycleAfterCommitTestPump } from './helpers/taskLifecycleCommittedEvents'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  resourceScopeAuthority,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './helpers/resourceScopeAuthority'
import { TEST_SQLITE_FUSION_PARTICIPANTS } from './helpers/fusionParticipants'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
const VALID_OPENCODE_RUNTIME = 'rfc224-test-opencode'

type TestFusionDeps = FusionDeps & { readonly db: DbClient }

function createFusion(
  input: Parameters<typeof createFusionWithAuthority>[0],
  deps: TestFusionDeps,
  actor: Actor,
  launchInitiator: Parameters<typeof createFusionWithAuthority>[3],
) {
  return createFusionWithAuthority(input, deps, resourceScopeAuthority(actor), launchInitiator)
}

// RFC-254 T32 — WHY THIS FILE NEEDS AN EXPLICIT BUDGET, AND WHAT IT PREVENTS
// ---------------------------------------------------------------------------
// Most tests below launch the engine task FOR REAL: seed a git repo, run a
// workflow, spawn the stub runtime, park on clarify. On a quiet Windows host
// that is 1.5–3.4s per test — already 30–70% of bun's 5s default — so the
// margin is one slow host away from gone. It was measured gone: with the four
// cores of the sampling VM held busy, ten of these went red at ~5.1s each.
//
// The timeout is not merely noise here, it CORRUPTS THE RUN. bun reaps the
// timed-out test's children, so an in-flight `git rev-list` dies with SIGTERM
// (exit 143); `seedWorktree` reads that as a failed baseline and throws;
// `createFusion`'s cleanup then deletes the fusion work dir it still owns —
// while the task that test already launched is still being scheduled. The
// scheduler then reports things that read like a Windows git defect and are
// nothing of the sort:
//
//   git worktree add (iso): fatal: cannot change to '...\iter1\work'
//   workspace-missing: canonical worktree does not exist: ...\iter1\work
//   TypeError: null is not an object (evaluating 'task.worktreePath')
//
// Lines of exactly that shape were once filed as "fusion's iso worktree is
// broken on Windows" (docs/audit-backlog.md). They are downstream of this
// budget — which line you get depends on how far the delete had progressed, so
// the tell is not any one of them, it is an `exited 143` / `timed out after`
// in the same log. Keep the budget generous: nothing here gets slower except by
// doing more real work, and a test sitting near its own deadline eventually
// turns into a false bug report about git.

// Use the migration-seeded '__system__' admin user so task-membership inserts
// (which FK to users.id) succeed.
const adminActor: Actor = {
  user: {
    id: '__system__',
    username: '__system__',
    displayName: 'System',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
  permissions: resolveEffectiveAccountPermissions({ role: 'admin', additionalPermissions: [] }),
}

/**
 * Stub opencode that always asks one clarify question (parks the task).
 *
 * RFC-254 T32: this returns a COMMAND ARRAY (`[bun, script.ts]`), not a path to
 * a fake executable, and that is the whole fix. The previous version wrote a
 * `#!/usr/bin/env bash` script — unrunnable on Windows, where the spawn failed
 * with EFTYPE and the task terminalized as `failed`, so the cancel tests
 * reported "expected canceled, received failed" and looked like a cancel-
 * semantics bug rather than a missing interpreter.
 *
 * Writing a `.cmd` instead does not work HERE (it does for simpler fakes, see
 * `fixtures/fakeBinary.ts`) because this stub has to PARSE its argv to recover
 * the nonce, and Windows runs a batch file through cmd.exe. Measured on a real
 * host, a `.cmd` shim forwarding `%*` truncated the prompt at its first newline
 * and dropped every argument after it.
 *
 * `opencodeCmd` was already `string[]`, so the array goes straight to spawn as
 * argv and never meets a shell. No fake binary, no interpreter, no platform
 * branch — and the stub's logic is now type-checked with the rest of the suite.
 */
function makeClarifyStub(dir: string): string[] {
  const path = pjoin(dir, 'stub-opencode.ts')
  writeFileSync(
    path,
    `const argv = Bun.argv.slice(2)
if (argv[0] === '--version') {
  console.log('stub-opencode 1.14.99')
  process.exit(0)
}
if (argv[0] === 'run') {
  const nonce = /nonce="([^"]*)"/.exec(argv.join('\\n'))?.[1] ?? ''
  const open = nonce.length > 0 ? \`<workflow-clarify nonce="\${nonce}">\` : '<workflow-clarify>'
  const questions =
    '{"questions":[{"id":"q1","title":"Proceed?","kind":"single","options":[{"label":"yes"},{"label":"no"}]}]}'
  const text = \`\${open}\${questions}</workflow-clarify>\`
  console.log(JSON.stringify({ type: 'text', ts: Math.floor(Date.now() / 1000), text }))
  process.exit(0)
}
process.exit(1)
`,
  )
  return [process.execPath, path]
}

interface H {
  db: DbClient
  appHome: string
  deps: TestFusionDeps
  /** RFC-711: the review mutation queue of the application `deps` drives (the task-execution bundle's own). */
  reviewMutationQueue: TaskReviewMutationQueueInstance
  /** RFC-370 §10 V20: the same harness with an injected workspace Git (seed fault tests). */
  withSeedGit: (
    git: Parameters<typeof createFileFusionWorkspaceEffects>[0]['git'],
  ) => TestFusionDeps
  cleanup: () => void
}
async function build(): Promise<H> {
  const tmp = mkdtempSync(pjoin(tmpdir(), 'aw-fusion-'))
  const appHome = pjoin(tmp, 'home')
  const db = createInMemoryDb()
  await createRuntime(runtimeRegistryPersistence(db), {
    name: VALID_OPENCODE_RUNTIME,
    protocol: 'opencode',
    model: 'openai/gpt-5.6',
  })
  const schedulerDriver = createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver
  const memoryCatalog = composeMemoryCatalogOperations({
    realtime: createMemoriesRealtimeTopic(),
    accounts: createAccountDirectoryReads,
    db,
    contexts: createIdentityAccessRuntime({ db, runtimeTests: composeDisabledOwnerRuntimeTests() })
      .contexts,
    authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
    repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  })
  const binaryOverride = makeClarifyStub(tmp)
  const composeDeps = (git?: Parameters<typeof createFileFusionWorkspaceEffects>[0]['git']) => {
    const tasks = composeTestFusionTaskBundle({
      db,
      appHome,
      schedulerDriver,
      binaryOverride,
      defaultRuntime: VALID_OPENCODE_RUNTIME,
      workspaces: createFileFusionWorkspaceEffects({
        appHome,
        ...(git === undefined ? {} : { git }),
      }),
    })
    const deps: TestFusionDeps = {
      db,
      operations: composeFusionOperationsFor({
        createSkillRows: createFusionSkillRows,
        ...TEST_SQLITE_FUSION_PARTICIPANTS,
        db,
        createWorkflowExecutionQueries,
        appHome,
        memories: memoryCatalog,
        tasks: tasks.fusion,
      }),
      completionMode: 'await-settle',
    }
    return { deps, reviewMutationQueue: tasks.reviewMutationQueue }
  }
  const main = composeDeps()
  return {
    db,
    appHome,
    deps: main.deps,
    reviewMutationQueue: main.reviewMutationQueue,
    withSeedGit: (git) => composeDeps(git).deps,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

function approvedGlobalMemory(db: DbClient, title: string): string {
  const id = ulid()
  const { memories } = tablesOf(db)
  insertOne(db, memories, {
    id,
    scopeType: 'global',
    scopeId: null,
    title,
    bodyMd: `body of ${title}`,
    tags: '[]',
    status: 'approved',
    sourceKind: 'manual',
    createdAt: Date.now(),
    version: 1,
  })
  return id
}

function statusOf(db: DbClient, id: string): string {
  const { memories } = tablesOf(db)
  return (
    queryRows(db.select().from(memories).where(eq(memories.id, id))) as Array<{ status: string }>
  )[0]!.status
}

function skillIdOf(db: DbClient, name: string): string {
  const { skills } = tablesOf(db)
  return first(db.select({ id: skills.id }).from(skills).where(eq(skills.name, name)))!.id
}

async function taskOriginOf(db: DbClient, taskId: string): Promise<string> {
  return (
    await readTaskFixtures(db, { id: taskId }).then((rows) =>
      rows.map((row) => ({ origin: row.launchOrigin })),
    )
  )[0]!.origin
}

function fusionWorkRoots(appHome: string): string[] {
  const root = pjoin(appHome, 'fusions')
  if (!existsSync(root)) return []
  const workRoots: string[] = []
  for (const fusionId of readdirSync(root)) {
    const fusionRoot = pjoin(root, fusionId)
    if (!existsSync(fusionRoot)) continue
    for (const iteration of readdirSync(fusionRoot)) {
      const work = pjoin(fusionRoot, iteration, 'work')
      if (existsSync(work)) workRoots.push(work)
    }
  }
  return workRoots
}

type FusionPatch = Partial<PersistenceTables['fusions']['$inferInsert']>

/** A stored fusion of the skill 'lint', which the case has created, in the state under test. */
function insertFusion(db: DbClient, id: string, patch: FusionPatch): void {
  const { fusions } = tablesOf(db)
  insertOne(db, fusions, {
    id,
    skillId: skillIdOf(db, 'lint'),
    skillName: 'lint',
    baseSkillVersion: 1,
    memoryIdsJson: '[]',
    intent: '',
    status: 'running',
    iteration: 1,
    currentTaskId: 'task-x',
    ownerUserId: '__system__',
    createdAt: Date.now(),
    ...patch,
  })
}

/** The stored status, not getFusion's: that one first settles a running fusion whose task is missing. */
function storedStatus(db: DbClient, id: string): string | undefined {
  const { fusions } = tablesOf(db)
  return (
    queryRows(
      db.select({ status: fusions.status }).from(fusions).where(eq(fusions.id, id)),
    ) as Array<{ status: string }>
  )[0]?.status
}

// The way a fusion goes by itself (running → awaiting_approval → applying → done, or → failed) is the later suites';
// here are the three moves a user makes, asked for in every state.
describe('a fusion takes a decision only in the states that allow it', () => {
  let h: H
  beforeEach(async () => {
    h = await build()
    await createManagedSkill(h.db, { appHome: h.appHome } as SkillFsOptions, {
      name: 'lint',
      description: 'd',
      bodyMd: 'v1',
      frontmatterExtra: {},
    })
  }, 60_000)
  afterEach(() => h.cleanup(), 60_000)

  /** Per state: the code the decision is refused with and the status that is still stored, or the status it led to. */
  async function decidedIn(
    decision: string,
    states: readonly FusionStatus[],
    decide: (id: string) => Promise<unknown>,
  ): Promise<Record<string, string>> {
    const outcomes: Record<string, string> = {}
    for (const status of states) {
      const id = `fz-${decision}-${status}`
      insertFusion(h.db, id, { status, currentTaskId: null })
      const refusal = await decide(id).then(
        () => 'accepted',
        (error: { code?: string }) => String(error.code),
      )
      outcomes[status] = `${refusal}: ${storedStatus(h.db, id)}`
    }
    return outcomes
  }

  test('approve and reject: only while it awaits approval', async () => {
    const elsewhere = ['running', 'applying', 'done', 'rejected', 'canceled', 'failed'] as const
    const refused = Object.fromEntries(
      elsewhere.map((status) => [status, `fusion-not-awaiting: ${status}`]),
    )
    expect(
      await decidedIn('approve', elsewhere, (id) => approveFusion(h.deps, id, adminActor)),
    ).toEqual(refused)
    expect(
      await decidedIn('reject', elsewhere, (id) =>
        rejectFusion(h.deps, id, 'again', adminActor, 'api'),
      ),
    ).toEqual(refused)
  }, 60_000)

  test('cancel: until an apply has begun', async () => {
    expect(
      await decidedIn(
        'cancel',
        ['running', 'awaiting_approval', 'applying', 'done', 'rejected', 'canceled', 'failed'],
        (id) => cancelFusion(h.deps, id, adminActor),
      ),
    ).toEqual({
      running: 'accepted: canceled',
      awaiting_approval: 'accepted: canceled',
      applying: 'fusion-terminal: applying',
      done: 'fusion-terminal: done',
      rejected: 'fusion-terminal: rejected',
      canceled: 'fusion-terminal: canceled',
      failed: 'fusion-terminal: failed',
    })
  }, 60_000)
})

describe('createFusion preconditions', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  test('rejects a non-approved memory', async () => {
    await createManagedSkill(h.db, { appHome: h.appHome } as SkillFsOptions, {
      name: 'lint',
      description: 'd',
      bodyMd: 'v1',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const { memories } = tablesOf(h.db)
    queryWrite(h.db.update(memories).set({ status: 'archived' }).where(eq(memories.id, mem)))
    let code: string | undefined
    try {
      await createFusion(
        { skillId: skillIdOf(h.db, 'lint'), memoryIds: [mem], intent: '' },
        h.deps,
        adminActor,
        'api',
      )
    } catch (err) {
      code = (err as { code?: string }).code
    }
    expect(code).toBe('fusion-memory-not-approved')
  }, 60_000)

  test('seedWorktree git failure removes the owned root before startTask handoff', async () => {
    await createManagedSkill(h.db, { appHome: h.appHome } as SkillFsOptions, {
      name: 'lint',
      description: 'd',
      bodyMd: 'v1',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const deps = h.withSeedGit(async () => ({
      stdout: '',
      stderr: 'injected seed failure',
      exitCode: 73,
    }))
    await expect(
      createFusion(
        { skillId: skillIdOf(h.db, 'lint'), memoryIds: [mem], intent: '' },
        deps,
        adminActor,
        'api',
      ),
    ).rejects.toThrow(/injected seed failure/)

    const { fusions } = tablesOf(h.db)
    expect(await readTaskFixtures(h.db)).toHaveLength(0)
    expect(queryRows(h.db.select().from(fusions))).toHaveLength(0)
    expect(fusionWorkRoots(h.appHome)).toEqual([])
  }, 60_000)
})

describe('launch → reconcile → approve', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  test('full happy path: skill bumps + incorporated memory fused', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    const createdSkill = await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'original body',
      frontmatterExtra: {},
    })
    const memA = approvedGlobalMemory(h.db, 'use-2-spaces')
    const memB = approvedGlobalMemory(h.db, 'redundant')

    // Launch — proves the built-in workflow + agent seed & pass validation.
    // The stub clarifies, so the engine task parks and createFusion returns
    // with the fusion 'running'.
    const fusion = await createFusion(
      { skillId: createdSkill.id, memoryIds: [memA, memB], intent: 'tidy up' },
      h.deps,
      adminActor,
      'manual',
    )
    expect(fusion.status).toBe('running')
    expect(fusion.currentTaskId).not.toBeNull()
    expect(await taskOriginOf(h.db, fusion.currentTaskId!)).toBe('manual')

    // Simulate the agent's final round: edit the skill files + write the result
    // manifest into the engine worktree, then force the task terminal.
    const task = await getTask(h.db, fusion.currentTaskId!)
    const wt = task!.worktreePath
    writeFileSync(
      pjoin(wt, 'SKILL.md'),
      '---\nname: lint\ndescription: d\n---\nfused body (2 spaces)',
    )
    mkdirSync(pjoin(wt, PLATFORM_FUSION_DIR), { recursive: true })
    writeFileSync(
      pjoin(wt, PLATFORM_FUSION_MANIFEST),
      JSON.stringify({
        incorporatedMemoryIds: [memA],
        skipped: [{ memoryId: memB, reason: 'redundant with existing content' }],
        changelog: 'Integrated 2-space rule.',
      }),
    )
    await patchTaskFixture(h.db, { id: task!.id }, { status: 'done', finishedAt: Date.now() })

    // Reconcile → awaiting_approval with the proposed diff + incorporated set.
    await reconcileFusion(h.deps, fusion.id)
    const ready = await getFusion(h.deps, fusion.id)
    expect(ready!.status).toBe('awaiting_approval')
    expect(ready!.incorporatedMemoryIds).toEqual([memA])
    expect(ready!.skipped?.[0]?.memoryId).toBe(memB)
    expect(ready!.proposedDiff).toContain('diff --git a/SKILL.md b/SKILL.md')
    expect(ready!.proposedDiff).toContain('fused body')
    expect(ready!.proposedDiff).not.toContain('.agent-workflow') // scaffold excluded

    // Approve → skill v2 + memA fused (provenance), memB still approved.
    const done = await approveFusion(h.deps, fusion.id, adminActor)
    expect(done.status).toBe('done')
    expect(done.appliedSkillVersion).toBe(2)
    expect(
      (await getSkillVersionContent(h.db, fsOpts, createdSkill.id, 2)).content.bodyMd,
    ).toContain('fused body')
    expect(statusOf(h.db, memA)).toBe('fused')
    expect(statusOf(h.db, memB)).toBe('approved')
    // live SKILL.md updated
    expect(
      readFileSync(pjoin(h.appHome, 'skills', createdSkill.id, 'files', 'SKILL.md'), 'utf-8'),
    ).toContain('fused body')
  }, 60_000)

  test('OCC: approve fails if the skill changed since the fusion started', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    const createdSkill = await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'original',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await createFusion(
      { skillId: createdSkill.id, memoryIds: [mem], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const task = await getTask(h.db, fusion.currentTaskId!)
    expect(await taskOriginOf(h.db, fusion.currentTaskId!)).toBe('api')
    const wt = task!.worktreePath
    writeFileSync(pjoin(wt, 'SKILL.md'), '---\nname: lint\ndescription: d\n---\nproposed')
    mkdirSync(pjoin(wt, PLATFORM_FUSION_DIR), { recursive: true })
    writeFileSync(
      pjoin(wt, PLATFORM_FUSION_MANIFEST),
      JSON.stringify({ incorporatedMemoryIds: [mem], skipped: [], changelog: 'x' }),
    )
    await patchTaskFixture(h.db, { id: task!.id }, { status: 'done', finishedAt: Date.now() })
    await reconcileFusion(h.deps, fusion.id)

    // A concurrent editor save bumps the skill (base was 1, now 2).
    const { writeSkillContent } =
      await import('../src/modules/resource-catalog/infrastructure/legacy/skill')
    await writeSkillContent(
      h.db,
      fsOpts,
      createdSkill.id,
      { bodyMd: 'edited elsewhere' },
      'someone',
    )

    // RFC-170 T6: the composite precondition token drifted (contentVersion 1→2),
    // so approve is rejected EARLY — before any state change (zero side effect) —
    // instead of transitioning to 'applying' then failing inside commitSkillVersion.
    // The fusion is PRESERVED as awaiting_approval; the user re-initiates against
    // the current skill (both approve and re-run reject a drifted fusion).
    await expect(approveFusion(h.deps, fusion.id, adminActor)).rejects.toThrow(
      /precondition|changed/i,
    )
    const stale = await getFusion(h.deps, fusion.id)
    expect(stale!.status).toBe('awaiting_approval') // preserved, not 'failed'
    expect(statusOf(h.db, mem)).toBe('approved') // not fused
  }, 60_000)

  test('reconcile fails when the manifest omits a selected memory (Codex P2 #5)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const memA = approvedGlobalMemory(h.db, 'a')
    const memB = approvedGlobalMemory(h.db, 'b')
    const fusion = await createFusion(
      { skillId: skillIdOf(h.db, 'lint'), memoryIds: [memA, memB], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const task = await getTask(h.db, fusion.currentTaskId!)
    const wt = task!.worktreePath
    writeFileSync(pjoin(wt, 'SKILL.md'), '---\nname: lint\ndescription: d\n---\nproposed')
    mkdirSync(pjoin(wt, PLATFORM_FUSION_DIR), { recursive: true })
    // memB is in NEITHER incorporated nor skipped → contract violation.
    writeFileSync(
      pjoin(wt, PLATFORM_FUSION_MANIFEST),
      JSON.stringify({ incorporatedMemoryIds: [memA], skipped: [], changelog: 'x' }),
    )
    await patchTaskFixture(h.db, { id: task!.id }, { status: 'done', finishedAt: Date.now() })
    await reconcileFusion(h.deps, fusion.id)
    const f = await getFusion(h.deps, fusion.id)
    expect(f!.status).toBe('failed')
    expect(f!.error).toContain(memB)
  }, 60_000)
})

// RFC-170 T6 — the fusion captures the target skill's composite precondition
// token at create time; approve AND re-run CAS it against the live token. A
// delete→recreate ABA (new skillId under the same name — baseSkillVersion alone
// can't see it), a concurrent edit, or a legacy (pre-upgrade, null-token) fusion
// are all rejected with ZERO side effects, forcing the user to re-initiate.
describe('RFC-170 T6 — fusion precondition token', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  /** Drive a fresh fusion to awaiting_approval (agent worktree edit simulated). */
  async function toAwaitingApproval(skillName: string, memId: string) {
    const fusion = await createFusion(
      { skillId: skillIdOf(h.db, skillName), memoryIds: [memId], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const task = await getTask(h.db, fusion.currentTaskId!)
    const wt = task!.worktreePath
    writeFileSync(pjoin(wt, 'SKILL.md'), `---\nname: ${skillName}\ndescription: d\n---\nproposed`)
    mkdirSync(pjoin(wt, PLATFORM_FUSION_DIR), { recursive: true })
    writeFileSync(
      pjoin(wt, PLATFORM_FUSION_MANIFEST),
      JSON.stringify({ incorporatedMemoryIds: [memId], skipped: [], changelog: 'x' }),
    )
    await patchTaskFixture(h.db, { id: task!.id }, { status: 'done', finishedAt: Date.now() })
    await reconcileFusion(h.deps, fusion.id)
    return fusion
  }

  function tokenOf(fusionId: string): string | null {
    const { fusions } = tablesOf(h.db)
    return (
      queryRows(h.db.select().from(fusions).where(eq(fusions.id, fusionId))) as Array<{
        preconditionToken: string | null
      }>
    )[0]!.preconditionToken
  }

  test('createFusion persists a non-null composite token', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await createFusion(
      { skillId: skillIdOf(h.db, 'lint'), memoryIds: [mem], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    expect(tokenOf(fusion.id)).not.toBeNull()
  }, 60_000)

  test('approve on a LEGACY (null-token) fusion is fail-closed (409), status preserved', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    const { fusions } = tablesOf(h.db)
    // Simulate a pre-upgrade fusion: no captured token.
    queryWrite(
      h.db.update(fusions).set({ preconditionToken: null }).where(eq(fusions.id, fusion.id)),
    )

    await expect(approveFusion(h.deps, fusion.id, adminActor)).rejects.toThrow(
      /predates|precondition/i,
    )
    expect((await getFusion(h.deps, fusion.id))!.status).toBe('awaiting_approval')
    expect(statusOf(h.db, mem)).toBe('approved') // not fused
  }, 60_000)

  test('re-run (reject) on a drifted skill is a zero-side-effect 409 (no new task)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    const createdSkill = await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    const taskBefore = fusion.currentTaskId

    // A concurrent editor bumps the skill (token drifts).
    const { writeSkillContent } =
      await import('../src/modules/resource-catalog/infrastructure/legacy/skill')
    await writeSkillContent(
      h.db,
      fsOpts,
      createdSkill.id,
      { bodyMd: 'edited elsewhere' },
      'someone',
    )

    await expect(rejectFusion(h.deps, fusion.id, 'try again', adminActor, 'api')).rejects.toThrow(
      /precondition|changed/i,
    )
    const after = await getFusion(h.deps, fusion.id)
    // Zero side effects: still awaiting_approval, same iteration, same task, not re-run.
    expect(after!.status).toBe('awaiting_approval')
    expect(after!.iteration).toBe(1)
    expect(after!.currentTaskId).toBe(taskBefore)
  }, 60_000)

  test('rejectFusion pre-startTask failure removes the next-iteration owned root', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    const taskCountBefore = (await readTaskFixtures(h.db)).length
    const deps: FusionDeps = {
      ...h.deps,
      beforeStartTaskHandoff: ({ phase }) => {
        if (phase === 'reject') throw new Error('injected reject pre-handoff failure')
      },
    }
    await expect(rejectFusion(deps, fusion.id, 'retry', adminActor, 'api')).rejects.toThrow(
      /injected reject pre-handoff failure/,
    )

    expect(await readTaskFixtures(h.db)).toHaveLength(taskCountBefore)
    expect(existsSync(pjoin(h.appHome, 'fusions', fusion.id, 'iter2', 'work'))).toBe(false)
    expect((await getFusion(h.deps, fusion.id))!.status).toBe('failed')
  }, 60_000)

  test('happy path: an unchanged skill still approves (token matches)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    // No skill drift → token matches → approve succeeds + fuses the memory.
    const done = await approveFusion(h.deps, fusion.id, adminActor)
    expect(done.status).toBe('done')
    expect(statusOf(h.db, mem)).toBe('fused')
  }, 60_000)

  // RFC-170 T6 (Codex F4/F5) — the atomic status claim serialises decisions: once
  // a fusion leaves awaiting_approval, no second decision can proceed (the loser's
  // claim fails), so a completed fusion can't be double-applied or overwritten.
  test('a second approve after one succeeds is rejected (no double-apply)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    await approveFusion(h.deps, fusion.id, adminActor) // wins the claim → done
    // The fusion is no longer awaiting_approval → the second claim fails.
    await expect(approveFusion(h.deps, fusion.id, adminActor)).rejects.toThrow(/awaiting/i)
    expect((await getFusion(h.deps, fusion.id))!.status).toBe('done') // not overwritten
    expect(statusOf(h.db, mem)).toBe('fused') // fused exactly once
  }, 60_000)

  test('reject after a decision already moved the fusion is rejected (atomic claim)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    await rejectFusion(h.deps, fusion.id, 'redo', adminActor, 'api') // claims → running (iter 2)
    const rerun = await getFusion(h.deps, fusion.id)
    expect(await taskOriginOf(h.db, rerun!.currentTaskId!)).toBe('api')
    // No longer awaiting_approval → a second reject can't create a duplicate task.
    await expect(rejectFusion(h.deps, fusion.id, 'again', adminActor, 'api')).rejects.toThrow(
      /awaiting/i,
    )
    expect((await getFusion(h.deps, fusion.id))!.iteration).toBe(2) // only one re-run
  }, 60_000)

  // RFC-170 T6 (Codex F4/F5) — a managed ACL transfer does NOT drift the token, so
  // both decision paths must independently re-check CURRENT skill write access
  // (else the fusion owner writes into a skill they transferred away). The full
  // behavioral path needs a non-admin owner + manageable memory; this source lock
  // guarantees a refactor can't silently drop the recheck from either path.
  test('approve + reject both re-check current skill ownership (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    // Both decision entry points call the recheck helper before claiming.
    const calls =
      src.match(
        /requireCurrentSkillWritable\(persistence, actor, row\.skillId, row\.preconditionToken\)/g,
      ) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(2) // approve + reject
    // RFC-324 —— 判据从「当前 owner」放宽为「当前**写得动**」：owner、`write` 授权
    // 或 ACL bypass。锁的东西没变——helper 必须对**当前**行重新判一次写权，而不是
    // 沿用融合发起时的那次判定（发起后 owner 可能已转移、授权可能已撤销）。
    expect(src).toMatch(/const access = await persistence\.loadSkillAccess\(actor, skillId\)/)
    expect(src).toMatch(/access\.access !== 'write' && access\.access !== 'own'/)
  }, 60_000)

  // RFC-170 T6 (Codex re-review F8): the owner recheck is ALSO folded into the
  // claim tx (a managed transfer doesn't drift the token, so an out-of-tx check is
  // TOCTOU). Locks that claimFusionDecision authorises against the CURRENT owner
  // atomically with the status transition.
  test('claimFusionDecision re-checks the current owner in-tx (source lock)', async () => {
    const adapter = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'infrastructure',
        'fusionRepository.ts',
      ),
      'utf8',
    )
    // RFC-666: the skill rows are Resource Catalog's (`skillRows`, bound to the claim transaction).
    expect(adapter).toMatch(
      /async function assertClaimSkill\(\s*tx: PersistenceTx,\s*skillRows: FusionSkillRowsFactory,\s*row: FusionRow,\s*actor: Actor,?\s*\)/,
    )
    expect(adapter).toMatch(
      /const access = resolveFusionSkillAccess\(\s*actor,\s*live,\s*await grantInTx\(tx, skillRows, actor, live\.id\),?\s*\)/,
    )
    expect(adapter).toMatch(/if \(!canEditFusionSkill\(access\)\)/)
    expect(adapter).toMatch(/assertClaimSkill\(tx, skillRows, row, command\.actor\)/)
  }, 60_000)

  // RFC-170 T6 (Codex re-review F10): a null precondition token at create time
  // (skill vanished / unpublished) is rejected BEFORE any worktree/task is made.
  test('createFusion rejects a null precondition token before side effects (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    // The null check sits between the token capture and the memory/seed/startTask.
    expect(src).toMatch(/if \(preconditionToken === null\)/)
  }, 60_000)

  // RFC-170 T6 (Codex re-review F7): every fusion status writer is a generation-CAS
  // on (status, currentTaskId) — no writer clobbers a concurrent decision.
  test('cancel is rejected once a fusion is applying (F7 CAS — no cancel mid-approve)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await toAwaitingApproval('lint', mem)
    const { fusions } = tablesOf(h.db)
    // Simulate an in-flight approve that has claimed 'applying'.
    queryWrite(h.db.update(fusions).set({ status: 'applying' }).where(eq(fusions.id, fusion.id)))
    await expect(cancelFusion(h.deps, fusion.id, adminActor)).rejects.toThrow(
      /cancelable|terminal/i,
    )
    expect((await getFusion(h.deps, fusion.id))!.status).toBe('applying') // not canceled
  }, 60_000)

  test('reconcile + reject-attach + cancel all write via casFusionStatus (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    // The old unconditional setFusionStatus/failFusion are gone.
    expect(src).not.toMatch(/^function setFusionStatus\(/m)
    expect(src).not.toMatch(/^function failFusion\(/m)
    // reconcile write-back + reject attach both CAS on currentTaskId.
    const casCalls = src.match(/casFusionStatus\(/g) ?? []
    expect(casCalls.length).toBeGreaterThanOrEqual(5) // reconcile(×3) + reject(×2) + cancel + approve
    expect(src).toMatch(/expectCurrentTaskId: taskId/) // reconcile keys on the task it read
    expect(src).toMatch(/expectCurrentTaskId: null/) // reject attach keys on the null intermediate
  }, 60_000)
})

// RFC-170 T6 (Codex re-review F9) — boot recovery for fusion decision half-states
// left by a daemon crash mid-approve / mid-reject.
describe('RFC-170 T6 F9 — recoverFusionDecisions (crash recovery)', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  beforeEach(async () => {
    // A real 'lint' skill so skill_versions FK inserts succeed.
    await createManagedSkill(h.db, { appHome: h.appHome } as SkillFsOptions, {
      name: 'lint',
      description: 'd',
      bodyMd: 'orig',
      frontmatterExtra: {},
    })
  }, 60_000)

  const seedFusion = (id: string, patch: FusionPatch): void => insertFusion(h.db, id, patch)
  const rawStatus = (id: string): string | undefined => storedStatus(h.db, id)

  test("'applying' whose version already committed rolls FORWARD to done", async () => {
    seedFusion('fz-fwd', { status: 'applying', currentTaskId: null })
    const { skills, skillVersions } = tablesOf(h.db)
    // A committed version carries this fusionId (proof the apply landed durably).
    const lintId = first(
      h.db.select({ id: skills.id }).from(skills).where(eq(skills.name, 'lint')),
    )!.id
    insertOne(h.db, skillVersions, {
      id: ulid(),
      skillId: lintId,
      versionIndex: 7,
      ...contentRowColumns(
        legacyContentRef('skill-path', 'local-file', `skills/${lintId}/versions/v7/files`),
      ),
      source: 'fusion',
      fusionId: 'fz-fwd',
      authorUserId: '__system__',
      createdAt: Date.now(),
    })
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rolledForward).toBe(1)
    expect(rawStatus('fz-fwd')).toBe('done')
  }, 60_000)

  test("'applying' with duplicate same-skill fusion ledgers fails closed", async () => {
    seedFusion('fz-duplicate', { status: 'applying', currentTaskId: null })
    const lintId = skillIdOf(h.db, 'lint')
    for (const versionIndex of [7, 8]) {
      const { skillVersions } = tablesOf(h.db)
      insertOne(h.db, skillVersions, {
        id: ulid(),
        skillId: lintId,
        versionIndex,
        ...contentRowColumns(
          legacyContentRef(
            'skill-path',
            'local-file',
            `skills/${lintId}/versions/v${versionIndex}/files`,
          ),
        ),
        source: 'fusion',
        fusionId: 'fz-duplicate',
        authorUserId: '__system__',
        createdAt: Date.now(),
      })
    }
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rolledForward).toBe(0)
    expect(r.rolledBack).toBe(1)
    expect(rawStatus('fz-duplicate')).toBe('failed')
  }, 60_000)

  test("'applying' with a conflicting stored applied version fails closed", async () => {
    seedFusion('fz-applied-mismatch', {
      status: 'applying',
      currentTaskId: null,
      appliedSkillVersion: 6,
    })
    const lintId = skillIdOf(h.db, 'lint')
    const { skillVersions } = tablesOf(h.db)
    insertOne(h.db, skillVersions, {
      id: ulid(),
      skillId: lintId,
      versionIndex: 7,
      ...contentRowColumns(
        legacyContentRef('skill-path', 'local-file', `skills/${lintId}/versions/v7/files`),
      ),
      source: 'fusion',
      fusionId: 'fz-applied-mismatch',
      authorUserId: '__system__',
      createdAt: Date.now(),
    })
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rolledForward).toBe(0)
    expect(r.rolledBack).toBe(1)
    expect(rawStatus('fz-applied-mismatch')).toBe('failed')
  }, 60_000)

  test("'applying' with NO committed version rolls BACK to failed", async () => {
    seedFusion('fz-back', { status: 'applying', currentTaskId: null })
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rolledBack).toBe(1)
    expect(rawStatus('fz-back')).toBe('failed')
  }, 60_000)

  test("'running' with currentTaskId=null (reject that never attached) → failed", async () => {
    seedFusion('fz-rej', { status: 'running', currentTaskId: null })
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rejectFailed).toBe(1)
    expect(rawStatus('fz-rej')).toBe('failed')
  }, 60_000)

  test('a normal running fusion (task in flight) is NOT touched', async () => {
    seedFusion('fz-live', { status: 'running', currentTaskId: 'task-live' })
    const r = await recoverFusionDecisions(h.deps.operations.persistence)
    expect(r.rolledForward + r.rolledBack + r.rejectFailed).toBe(0)
    expect(rawStatus('fz-live')).toBe('running')
  }, 60_000)
})

// RFC-170 T6 (Codex re-review F10) — a fusion worktree is seeded from the token's
// IMMUTABLE version snapshot, not the mutable live dir, so tampering with live (or
// a delete→recreate) between authorization and the copy can't feed the agent a
// different generation's content.
describe('RFC-170 T6 F10 — fusion seeds from the version snapshot, not live', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  test('createFusion seeds from versions/v1, ignoring tampered live files', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    const createdSkill = await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'SNAPSHOT-BODY',
      frontmatterExtra: {},
    })
    // Tamper the LIVE files directly (no version bump → token still points at v1).
    writeFileSync(
      pjoin(h.appHome, 'skills', createdSkill.id, 'files', 'SKILL.md'),
      '---\nname: lint\ndescription: d\n---\nLIVE-TAMPERED',
    )
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await createFusion(
      { skillId: createdSkill.id, memoryIds: [mem], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const task = await getTask(h.db, fusion.currentTaskId!)
    const seeded = readFileSync(pjoin(task!.worktreePath, 'SKILL.md'), 'utf8')
    expect(seeded).toContain('SNAPSHOT-BODY') // from the immutable v1 snapshot
    expect(seeded).not.toContain('LIVE-TAMPERED') // NOT from the mutated live dir
  }, 60_000)

  // RFC-170 T6 (Codex re-review F11): the seed is keyed to the token's skillId
  // (not just name+version), and fails closed with no live fallback.
  test('createFusion fails closed when the target has no version snapshot (F11)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    const createdSkill = await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
    // Remove the snapshot dir (legacy/corrupted skill) → no safe seed source.
    rmSync(pjoin(h.appHome, 'skills', createdSkill.id, 'versions'), {
      recursive: true,
      force: true,
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    let code: string | undefined
    try {
      await createFusion(
        { skillId: createdSkill.id, memoryIds: [mem], intent: '' },
        h.deps,
        adminActor,
        'api',
      )
    } catch (err) {
      code = (err as { code?: string }).code
    }
    expect(code).toBe('fusion-skill-unversioned') // fail-closed, NOT empty/live seed
  }, 60_000)

  test('seedFusionFromSnapshot verifies the token skillId around the copy (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    // Generation check keys on the token's skillId, not just (name, version).
    expect(src).toMatch(/identity\.id === skillId && identity\.contentVersion === contentVersion/)
    // No live fallback remains.
    expect(src).not.toMatch(/return existsSync\(snapshot\) \? snapshot : live/)
  }, 60_000)

  // RFC-170 T6 (Codex re-review F11-deeper): the token is bound to the AUTHORIZED
  // skill row's immutable id, not a by-name re-read that a same-name recreate could
  // repoint to a different (private) skill B.
  test('createFusion binds the token to the authorized skill id (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    expect(src).toMatch(/operations\.persistence\.loadSkillAccess\(actor, input\.skillId\)/)
    expect(src).toMatch(/const preconditionToken = skillAccess\.preconditionToken/)
    expect(src).not.toMatch(/loadSkillAccess\(actor, input\.skillName\)/) // no by-name re-read
  }, 60_000)
})

// RFC-170 T6 (Codex re-review F12) — cancel captures the CURRENT task in its CAS
// and terminalizes parked (awaiting_human) engine tasks so nothing is orphaned.
describe('RFC-170 T6 F12 — cancel is generation-safe + covers parked tasks', () => {
  let h: H
  beforeEach(async () => (h = await build()), 60_000)
  afterEach(() => h.cleanup(), 60_000)

  test('cancelFusion terminalizes the parked engine task (F12 parked handling)', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'lint',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'm')
    const fusion = await createFusion(
      { skillId: skillIdOf(h.db, 'lint'), memoryIds: [mem], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const taskId = fusion.currentTaskId! // parked in its mandatory clarify round
    const res = await cancelFusion(h.deps, fusion.id, adminActor)
    expect(res.status).toBe('canceled')
    // The parked engine task was terminalized (not orphaned in the clarify inbox).
    const task = await getTask(h.db, taskId)
    expect(task!.status).toBe('canceled')
  }, 60_000)

  test('awaiting_review engine cancel queues behind the shared review/cancel coordinator', async () => {
    const fsOpts: SkillFsOptions = { appHome: h.appHome }
    await createManagedSkill(h.db, fsOpts, {
      name: 'review-lock',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
    const mem = approvedGlobalMemory(h.db, 'review-lock-memory')
    const fusion = await createFusion(
      { skillId: skillIdOf(h.db, 'review-lock'), memoryIds: [mem], intent: '' },
      h.deps,
      adminActor,
      'api',
    )
    const taskId = fusion.currentTaskId!
    const reviewRunId = ulid()
    const docVersionId = ulid()
    const { fusions } = tablesOf(h.db)
    const { nodeRuns, docVersions } = tablesOf(h.db)
    await patchTaskFixture(h.db, { id: taskId }, { status: 'awaiting_review' })
    await nodeRunFixture(h.db, {
      id: reviewRunId,
      taskId,
      nodeId: 'review-lock-gate',
      status: 'awaiting_review',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
    })
    await insertOne(h.db, docVersions, {
      id: docVersionId,
      taskId,
      reviewNodeId: 'review-lock-gate',
      reviewNodeRunId: reviewRunId,
      sourceNodeId: 'writer',
      sourcePortName: 'doc',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'review-lock.md')),
      commentsJson: '[]',
      decision: 'pending',
      createdAt: Date.now(),
    })
    const uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(h.db, {
      onTerminalTask(hookDb, hookTaskId, to) {
        return createHumanGateTerminalSweepCommand(hookDb, taskExecutionParticipants).run({
          taskId: hookTaskId,
          cause: `task-${to}`,
        })
      },
    })

    let releaseHolder: () => void = () => {}
    let markEntered: () => void = () => {}
    const entered = new Promise<void>((resolveEntered) => {
      markEntered = resolveEntered
    })
    const blocked = new Promise<void>((resolveBlocked) => {
      releaseHolder = resolveBlocked
    })
    // RFC-711: the application's queue (the fusion's engine-task cancel takes its turn there).
    const holder = h.reviewMutationQueue.run(taskId, async () => {
      markEntered()
      await blocked
    })
    await entered

    let settled = false
    const cancelPromise = cancelFusion(h.deps, fusion.id, adminActor).finally(() => {
      settled = true
    })
    try {
      // The fusion CAS lands before engine-task cancellation. Once it is
      // canceled, the only reason cancelFusion remains pending is the occupied
      // task coordinator. The legacy direct trySetTaskStatus bypass completed
      // here and makes this assertion fail.
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = queryRows(
          h.db
            .select({ status: fusions.status })
            .from(fusions)
            .where(eq(fusions.id, fusion.id))
            .limit(1),
        )[0]?.status
        if (status === 'canceled') break
        await Bun.sleep(1)
      }
      expect(
        queryRows(
          h.db
            .select({ status: fusions.status })
            .from(fusions)
            .where(eq(fusions.id, fusion.id))
            .limit(1),
        )[0]?.status,
      ).toBe('canceled')
      await Bun.sleep(10)
      expect(settled).toBe(false)
      releaseHolder()

      const result = await cancelPromise
      expect(result.status).toBe('canceled')
      expect((await getTask(h.db, taskId))?.status).toBe('canceled')
      expect(
        (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, reviewRunId))
        )[0]?.status,
      ).toBe('canceled')
    } finally {
      releaseHolder()
      await holder
      uninstallAfterCommitPump()
    }
  }, 60_000)

  test('cancel claim captures currentTaskId in the CAS (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    const adapter = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'infrastructure',
        'fusionRepository.ts',
      ),
      'utf8',
    )
    // The cancel claim reads + returns currentTaskId, then cancels THAT exact task.
    expect(adapter).toMatch(/return \{ ok: true as const, taskId: row\.currentTaskId \}/)
    expect(src).toMatch(/if \(claim\.taskId !== null\) await cancelFusionEngineTask/)
  }, 60_000)

  // RFC-170 T6 (Codex re-review F12-deeper): cancelFusionEngineTask RE-READS and
  // retries until the task is terminal — a state flip between read and cancel no
  // longer silently drops the cancel.
  test('cancelFusionEngineTask retries until terminal, not read-once (source lock)', async () => {
    const src = readFileSync(
      pjoin(
        __dirname,
        '..',
        'src',
        'modules',
        'knowledge-evolution',
        'application',
        'fusionOrchestration.ts',
      ),
      'utf8',
    )
    // A bounded retry loop that returns only on a gone/terminal task.
    expect(src).toMatch(/for \(let attempt = 0; attempt < 8; attempt\+\+\)/)
    expect(src).toMatch(/if \(task === null \|\| TERMINAL_TASK\.has\(task\.status\)\) return/)
  }, 60_000)
})
