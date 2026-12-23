import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2ReviewReader } from './helpers/epoch2RuntimePorts'
import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-119 END-TO-END verification — prior-output injection in a REAL task.
//
// Unlike the unit tests (which exercise freshestPriorRunWithOutput /
// composePriorOutputBlock / renderUserPrompt in isolation), this drives the
// FULL scheduler `runTask` through a real review-iterate rerun with a stub
// opencode binary, and asserts the prompt the re-run agent ACTUALLY receives
// carries the prior output + the neutral update-or-regenerate directive.
//
// Flow:
//   1. workflow: input → auditor(outputs:[report]) → review.
//   2. runTask → auditor's first opencode call emits report = V1 (with a unique
//      marker); review enters awaiting_review.
//   3. reviewer iterates with a comment → submitReviewDecision('iterated')
//      supersedes the auditor's done row (canceled, output rows kept) + mints a
//      fresh pending row (retryIndex=1).
//   4. runTask re-runs the auditor.
//   5. CORE: the fresh row's promptText contains
//      `## Prior Output (to update or regenerate)` + the V1 marker + the neutral
//      `## Update Directive` — i.e. the agent is told "here's what you produced;
//      update or regenerate it" with the actual prior body inlined.
//
// If this goes red, RFC-119's scheduler wiring (freshestPriorRunWithOutput →
// composePriorOutputBlock → priorOutputUpdate → renderUserPrompt) regressed on
// the real review-iterate path.
//
// RFC-141 (ask-back rounds now inject the draft too) has NO runTask-level case
// here: driving "node produced output, then re-enters mandatory ask-back"
// end-to-end needs a multi-round clarify harness (answer → re-open directive →
// retry) this stub setup doesn't have. Coverage is layered instead:
//   - variant render: shared/tests/rerun-prior-output.test.ts (ask-back pair,
//     golden lock, placement);
//   - composePriorOutputBlock → renderUserPrompt shape:
//     rerun-prior-output-injection.test.ts (RFC-141 ask-back case);
//   - scheduler gate: rerun-prior-output-source-guards.test.ts negative locks
//     (!effectiveHasClarifyChannel / !suppressPriorOutput must stay gone), and
//     the hasClarifyChannel threading is locked by clarify-prompt-wire-up.test.ts.

import { readNodeRunFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { launchTestTaskWithLocalRepo as launchTestTaskWithLocalRepoBase } from './helpers/productionTaskLaunch'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { useScopedEnv } from './helpers/scopedEnv'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { DEFAULT_PROTOCOL_RETRY_BUDGET } from '@agent-workflow/shared'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createInMemoryDb } from './helpers/sqliteDatabase'

import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { makeVersionedStubOpencode } from './fixtures/versionedStubOpencode'
import { addReviewComment } from './helpers/reviewUseCases'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
import { runTestGit } from './helpers/testGit'
import { reenterScheduler } from './reenter-scheduler'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology as runTaskBase,
} from './helpers/taskExecutionTestTopology'
import { createAgent, createWorkflow } from './helpers/model/resourceWrites'

const GIT_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000

ensureMinDefaultTimeout(FLOW_TIMEOUT_MS + 10_000)
const scopedEnv = useScopedEnv()

async function git(...args: string[]): Promise<void> {
  await runTestGit(args, GIT_TIMEOUT_MS)
}

function runTask(options: Parameters<typeof runTaskBase>[0]) {
  return runTaskBase({
    ...options,
    defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
    defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
  })
}

function launchTestTaskWithLocalRepo(
  input: Parameters<typeof launchTestTaskWithLocalRepoBase>[0],
  deps: Parameters<typeof launchTestTaskWithLocalRepoBase>[1],
) {
  return launchTestTaskWithLocalRepoBase(input, {
    ...deps,
    defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
    defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
  })
}

const V1_MARKER = 'PRIOR-AUDIT-MARKER-V1'
const REPORT_V1 = `# Audit Report v1\n\nFINDING: ${V1_MARKER} — the login handler lacks rate limiting.\n`
const REPORT_V2 = '# Audit Report v2\n\nAddressed the reviewer comment.\n'

interface Harness {
  db: DbClient
  appHome: string
  stubOpencode: string[]
  taskId: string
  auditorDoneRunId: string
  reviewNodeRunId: string
  cleanup: () => Promise<void>
}

let runIdx = 0

// RFC-254 T32: shared command-array stub (see fixtures/versionedStubOpencode.ts
// for why the bash fake binary had to go — Windows EFTYPE).
function makeStubOpencode(dir: string): string[] {
  return makeVersionedStubOpencode(dir, { v1: REPORT_V1, port: 'report', v2: REPORT_V2 })
}

async function buildHarness(): Promise<Harness> {
  runIdx++
  const tmp = mkdtempSync(join(tmpdir(), `aw-rfc119-e2e-${runIdx}-`))
  const appHome = join(tmp, 'appHome')
  const repoPath = join(tmp, 'repo')
  const db = createInMemoryDb()
  await seedTestDefaultOpencodeRuntime(db)

  mkdirSync(repoPath, { recursive: true })
  await git('-C', repoPath, 'init', '-b', 'main')
  await git('-C', repoPath, 'config', 'user.email', 't@t.test')
  await git('-C', repoPath, 'config', 'user.name', 't')
  writeFileSync(join(repoPath, 'README.md'), '# repo\n')
  await git('-C', repoPath, 'add', '.')
  await git('-C', repoPath, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')

  const stubOpencode = makeStubOpencode(tmp)

  const auditor = await createAgent(db, {
    name: 'auditor',
    description: '',
    outputs: ['report'],
    outputKinds: { report: 'markdown' },
    syncOutputsOnIterate: false,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
  })

  const wf = await createWorkflow(db, {
    name: 'audit-with-review',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        {
          id: 'auditor',
          kind: 'agent-single',
          agentId: auditor.id,
          agentName: 'auditor',
          promptTemplate: 'Audit {{topic}}',
        },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'auditor', portName: 'report' },
          rerunnableOnIterate: ['auditor'],
          rerunnableOnReject: ['auditor'],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'auditor', portName: 'topic' },
        },
      ],
    },
  })

  scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)

  const task = await launchTestTaskWithLocalRepo(
    {
      workflowId: wf.id,
      name: 'fixture-task',
      repoPath,
      baseBranch: 'main',
      inputs: { topic: 'orders' },
    },
    {
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      db,
      schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
      appHome,
      binaryOverride: stubOpencode,
      awaitScheduler: true,
    },
  )

  const { nodeRuns } = tablesOf(db)
  const auditorRows = await readNodeRunFixtures(db, {
    $and: [{ taskId: task.id }, { nodeId: 'auditor' }],
  })
  const auditorDone = auditorRows
    .filter((r) => r.status === 'done' && r.parentNodeRunId === null)
    .sort((a, b) => (a.id > b.id ? -1 : 1))[0]
  if (auditorDone === undefined) throw new Error('auditor done row not found')
  const reviewRows = await db
    .select()
    .from(nodeRuns)
    .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, 'rev_1')))
  if (reviewRows.length === 0) throw new Error('rev_1 node_run not created')

  return {
    db,
    appHome,
    stubOpencode,
    taskId: task.id,
    auditorDoneRunId: auditorDone.id,
    reviewNodeRunId: reviewRows[0]!.id,
    cleanup: async () => {
      try {
        db.$client.close()
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    },
  }
}

describe('RFC-119 e2e — review-iterate rerun gets the prior output in its prompt', () => {
  let h: Harness
  let cleanupHarness: (() => void) | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  beforeEach(async () => {
    cleanupHarness = undefined
    watchdog = setTimeout(() => abortAllActiveTasks('test-timeout'), FLOW_TIMEOUT_MS)
    h = await buildHarness()
    cleanupHarness = h.cleanup
  })
  afterEach(() => {
    if (watchdog !== undefined) clearTimeout(watchdog)
    abortAllActiveTasks('test-cleanup')
    cleanupHarness?.()
    scopedEnv.restore()
  })

  test('the fresh auditor prompt carries `## Prior Output` + the V1 body + the update directive', async () => {
    const COMMENT = 'add a concrete remediation for the rate-limit finding'

    await addReviewComment({
      taskExecutionParticipants,
      db: h.db,
      reviewReader: epoch2ReviewReader(h.db, h.appHome),
      appHome: h.appHome,
      nodeRunId: h.reviewNodeRunId,
      anchor: {
        sectionPath: '# Audit Report v1',
        paragraphIdx: 1,
        offsetStart: 0,
        offsetEnd: 7,
        selectedText: 'FINDING',
        contextBefore: '',
        contextAfter: ': ',
        occurrenceIndex: 1,
      },
      commentText: COMMENT,
    })

    const result = await submitReviewDecision(
      withO2Closure({
        db: h.db,
        appHome: h.appHome,
        nodeRunId: h.reviewNodeRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      }),
    )
    expect(result.resumeRequired).toBe(true)

    const { nodeRuns } = tablesOf(h.db)
    // The original done row is now a canceled supersede marker — but its
    // node_run_outputs row (report=V1) is kept, which is what RFC-119 reads.
    const superseded = (
      await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, h.auditorDoneRunId))
    )[0]
    expect(superseded?.status).toBe('canceled')

    // Re-run the auditor (RFC-097: reset the terminal task so runTask's CAS claims it).
    await reenterScheduler(h.db, h.taskId)
    await runTask({
      taskId: h.taskId,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: h.stubOpencode,
    })

    const fresh = (
      await readNodeRunFixtures(h.db, { $and: [{ taskId: h.taskId }, { nodeId: 'auditor' }] })
    )
      .filter((r) => r.parentNodeRunId === null && r.id !== h.auditorDoneRunId && r.retryIndex >= 1)
      .sort((a, b) => b.retryIndex - a.retryIndex)[0]
    expect(fresh?.promptText).toBeTruthy()
    const prompt = fresh!.promptText!

    // CORE RFC-119 assertions — the re-run agent's REAL prompt.
    expect(prompt).toContain('## Prior Output (to update or regenerate)')
    expect(prompt).toContain(V1_MARKER) // the actual prior output body is inlined
    expect(prompt).toContain('## Update Directive')
    // neutral directive: offers update AND regenerate, demands the COMPLETE output.
    expect(prompt.toLowerCase()).toContain('regenerate')
    expect(prompt.toLowerCase()).toContain('complete')
    expect(prompt.toLowerCase()).not.toContain('do not regenerate')

    // Sanity: the review-iterate context is still wired (the comment surfaces),
    // so prior-output rides ALONGSIDE the feedback, not instead of it.
    expect(prompt).toContain('## Review Comments')
    expect(prompt).toContain(COMMENT)
  })
})
