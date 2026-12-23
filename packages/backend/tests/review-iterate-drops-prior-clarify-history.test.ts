import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2ReviewReader } from './helpers/epoch2RuntimePorts'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// Regression for "review-iterate rerun should not re-feed prior clarify Q&A".
//
// Scenario:
//   1. Designer agent has a clarify channel wired. First run asks
//      `<workflow-clarify>` ("Which database?"); user answers; the rerun
//      produces `<workflow-output>` (status=done, clarifyIteration=1). The
//      done row's captured output flows downstream — the review node enters
//      awaiting_review.
//   2. Reviewer iterates with comments.
//   3. submitReviewDecision('iterated') cancels the done designer row with a
//      `superseded-by-review-iterated*` marker AND mints a fresh pending row
//      at the same clarifyIteration=1 with retryIndex=1.
//   4. Scheduler picks up the fresh pending row and renders its prompt.
//
// Contract: the fresh row's promptText MUST NOT carry the prior clarify Q&A
// (`Which database?` / `Postgres`). Rationale (user-stated rule): once an
// agent has emitted a parseable `<workflow-output>` and downstream proceeded,
// the clarify rounds baked into that prompt are already folded into the
// captured output / opencode session memory. Re-feeding them on a later
// downstream-driven rerun wastes tokens and re-anchors the agent on
// resolved decisions.
//
// Wiring locked: scheduler.ts computes `priorCompletedTopLevelRun` as the
// freshest prior top-level node_run that has captured `node_run_outputs`
// rows. runner.ts only INSERTs into that table AFTER port-content
// validation passes (RFC-049, see runner.ts §parseEnvelope), so a row's
// existence is by itself proof that the agent produced a valid
// `<workflow-output>` envelope whose ports also passed their kind handler
// (incl. markdown_file file-exists check). Its clarifyIteration is the
// cutoff threaded into buildClarifyPromptContext, dropping sessions with
// iterationIndex < cutoff. If this goes red, check scheduler.ts around the
// `priorCompletedTopLevelRun` block + the validate-before-insert ordering
// in runner.ts.

import { readNodeRunFixtures } from './helpers/model'

import { launchTestTaskWithLocalRepo as launchTestTaskWithLocalRepoBase } from './helpers/productionTaskLaunch'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { useScopedEnv } from './helpers/scopedEnv'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { readNodeRunPrompt } from '@/modules/task-execution/composition/nodeRunPrompts'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createInMemoryDb } from './helpers/sqliteDatabase'

import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { autoDispatchClarifyRound } from './helpers/clarifyUseCases'
import { addReviewComment } from './helpers/reviewUseCases'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
import { runTestGit } from './helpers/testGit'
import { reenterScheduler } from './reenter-scheduler'
import { DEFAULT_PROTOCOL_RETRY_BUDGET, type ClarifyAnswer } from '@agent-workflow/shared'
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

interface Harness {
  db: DbClient
  appHome: string
  stubOpencode: string[]
  taskId: string
  designerDoneRunId: string
  reviewNodeRunId: string
  cleanup: () => Promise<void>
}

const DESIGN_BODY_V1 = '# Design v1\n\nPicked Postgres per the clarify round.\n'
const DESIGN_BODY_V2 = '# Design v2\n\nKept Postgres, addressed reviewer comments.\n'

let runIdx = 0

// RFC-254 T32: a COMMAND ARRAY (`[bun, script.ts]`) instead of a bash fake
// binary — Windows EFTYPE killed every flow here (see
// fixtures/versionedStubOpencode.ts for the family rationale). This variant is
// deliberately NOT the shared fixture: call 1 answers on the CLARIFY channel
// (RFC-100 mandatory ask-back), calls 2+ answer on the output channel, which
// is the sequencing this regression exists to exercise.
function makeStubOpencode(dir: string): string[] {
  const path = join(dir, 'stub-opencode.ts')
  const counterFile = join(dir, '.invoke-counter')
  writeFileSync(counterFile, '0')
  const script = `import { readFileSync, writeFileSync } from 'node:fs'
const argv = Bun.argv.slice(2)
if (argv[0] === '--version') {
  console.log('stub-opencode 1.14.99')
  process.exit(0)
}
if (argv[0] === 'run') {
  const nonce = /nonce="([^"]*)"/.exec(argv.join('\\n'))?.[1] ?? ''
  const outputOpen = nonce.length > 0 ? \`<workflow-output nonce="\${nonce}">\` : '<workflow-output>'
  const clarifyOpen = nonce.length > 0 ? \`<workflow-clarify nonce="\${nonce}">\` : '<workflow-clarify>'
  const counterFile = ${JSON.stringify(counterFile)}
  const n = Number(readFileSync(counterFile, 'utf8').trim()) + 1
  writeFileSync(counterFile, String(n))
  let text
  if (n === 1) {
    // RFC-100: clarify channel — mandatory ask-back on the designer's first reply.
    text = \`\${clarifyOpen}{"questions":[{"id":"q-db","title":"Which database?","kind":"single","options":["Postgres","MySQL"]}]}</workflow-clarify>\`
  } else {
    const body = n === 2 ? ${JSON.stringify(DESIGN_BODY_V1)} : ${JSON.stringify(DESIGN_BODY_V2)}
    text = \`\${outputOpen}<port name="design">\${body}</port></workflow-output>\`
  }
  console.log(JSON.stringify({ type: 'text', ts: Math.floor(Date.now() / 1000), text }))
  process.exit(0)
}
console.log(\`unknown subcommand \${argv[0]}\`)
process.exit(1)
`
  writeFileSync(path, script)
  return [process.execPath, path]
}

const CLARIFY_ANSWER: ClarifyAnswer = {
  questionId: 'q-db',
  selectedOptionIndices: [0],
  selectedOptionLabels: ['Postgres'],
  customText: '',
}

async function buildHarness(): Promise<Harness> {
  runIdx++
  const tmp = mkdtempSync(join(tmpdir(), `aw-rev-iter-clarify-drop-${runIdx}-`))
  const appHome = join(tmp, 'appHome')
  const repoPath = join(tmp, 'repo')
  const db = createInMemoryDb()
  await seedTestDefaultOpencodeRuntime(db)

  await git('-C', tmp, 'init', '-b', 'main')
  mkdirSync(repoPath, { recursive: true })
  await git('-C', repoPath, 'init', '-b', 'main')
  await git('-C', repoPath, 'config', 'user.email', 't@t.test')
  await git('-C', repoPath, 'config', 'user.name', 't')
  writeFileSync(join(repoPath, 'README.md'), '# repo\n')
  await git('-C', repoPath, 'add', '.')
  await git('-C', repoPath, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')

  const stubOpencode = makeStubOpencode(tmp)

  const designer = await createAgent(db, {
    name: 'designer',
    description: '',
    outputs: ['design'],
    outputKinds: { design: 'markdown' },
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
    name: 'design-with-clarify-and-review',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        {
          id: 'designer',
          kind: 'agent-single',
          agentId: designer.id,
          agentName: 'designer',
          promptTemplate: 'Design for {{topic}}',
        },
        { id: 'clarify1', kind: 'clarify', title: 'Clarify' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnIterate: ['designer'],
          rerunnableOnReject: ['designer'],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'designer', portName: 'topic' },
        },
        {
          id: 'e2',
          source: { nodeId: 'designer', portName: '__clarify__' },
          target: { nodeId: 'clarify1', portName: 'questions' },
        },
        {
          id: 'e3',
          source: { nodeId: 'clarify1', portName: 'answers' },
          target: { nodeId: 'designer', portName: '__clarify_response__' },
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

  const { clarifyRounds, nodeRuns } = tablesOf(db)
  // RFC-100: the designer has a clarify channel, so its FIRST reply is a
  // mandatory `<workflow-clarify>` (stub call 1) → awaiting_human. Answer with
  // stop → the rerun (stub call 2) produces output v1 → designer `done`, rev_1
  // awaiting_review. The runner stamps the answered clarify round
  // consumed_by_consumer_run_id = the v1 output run (RFC-070, runner.ts mark
  // gate) — exactly the state this test needs (a prior ANSWERED, CONSUMED clarify
  // round), now via the real flow instead of retroactive staging + manual stamp.
  const sessionRows = await db.select().from(clarifyRounds).where(eq(clarifyRounds.taskId, task.id))
  const clarifyNodeRunId = sessionRows[0]?.intermediaryNodeRunId
  if (clarifyNodeRunId === undefined) throw new Error('clarify session not created on first run')
  await autoDispatchClarifyRound({
    taskExecutionParticipants,
    db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
    originNodeRunId: clarifyNodeRunId,
    answers: [CLARIFY_ANSWER],
    directive: 'stop', // finalize → the designer outputs v1
    actor: { userId: 'u1', role: 'owner' },
  })
  await reenterScheduler(db, task.id)
  await runTask({ taskId: task.id, db, appHome, binaryOverride: stubOpencode })

  const designerRows = await readNodeRunFixtures(db, {
    $and: [{ taskId: task.id }, { nodeId: 'designer' }],
  })
  // The designer now has TWO done top-level rows: the clarify run (stub call 1)
  // and the v1 OUTPUT run (stub call 2, after the stop answer). The review
  // consumes the output run, so pick the latest (ULID id-order) done row.
  const designerDone = designerRows
    .filter((r) => r.status === 'done' && r.parentNodeRunId === null)
    .sort((a, b) => (a.id > b.id ? -1 : 1))[0]
  if (designerDone === undefined) throw new Error('designer done row not found')
  const reviewRows = await db
    .select(nodeRunFixtureColumns(db))
    .from(nodeRuns)
    .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, 'rev_1')))
  if (reviewRows.length === 0) throw new Error('rev_1 node_run not created')

  return {
    db,
    appHome,
    stubOpencode,
    taskId: task.id,
    designerDoneRunId: designerDone.id,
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

describe('review-iterate rerun drops prior clarify Q&A from the prompt', () => {
  let h: Harness
  let cleanupHarness: (() => Promise<void>) | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  beforeEach(async () => {
    cleanupHarness = undefined
    watchdog = setTimeout(() => abortAllActiveTasks('test-timeout'), FLOW_TIMEOUT_MS)
    h = await buildHarness()
    cleanupHarness = h.cleanup
  })
  afterEach(async () => {
    if (watchdog !== undefined) clearTimeout(watchdog)
    abortAllActiveTasks('test-cleanup')
    await cleanupHarness?.()
    scopedEnv.restore()
  })

  test('iterate cancels the post-clarify done row; the fresh designer prompt does NOT contain the answered clarify Q&A', async () => {
    const COMMENT = 'tighten the connection pool wording'

    await addReviewComment({
      taskExecutionParticipants,
      db: h.db,
      reviewReader: epoch2ReviewReader(h.db, h.appHome),
      appHome: h.appHome,
      nodeRunId: h.reviewNodeRunId,
      anchor: {
        sectionPath: '# Design v1',
        paragraphIdx: 1,
        offsetStart: 0,
        offsetEnd: 15,
        selectedText: 'Picked Postgres',
        contextBefore: '',
        contextAfter: ' per the',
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
    // The post-clarify done row should now be a canceled superseded row.
    const supersededRow = (
      await h.db
        .select(nodeRunFixtureColumns(h.db))
        .from(nodeRuns)
        .where(eq(nodeRuns.id, h.designerDoneRunId))
    )[0]
    expect(supersededRow?.status).toBe('canceled')
    expect(supersededRow?.errorMessage ?? '').toContain('superseded-by-review-iterated')
    // Its clarifyIteration must still read 1 — the cutoff is read off this row.

    // RFC-097: runTask's entry CAS only claims pending tasks — reset first
    // (test stand-in for resumeTask).
    await reenterScheduler(h.db, h.taskId)
    await runTask({
      taskId: h.taskId,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: h.stubOpencode,
    })

    const designerRuns = await readNodeRunFixtures(h.db, {
      $and: [{ taskId: h.taskId }, { nodeId: 'designer' }],
    })
    const tops = designerRuns
      .filter((r) => r.parentNodeRunId === null && r.id !== h.designerDoneRunId)
      .filter((r) => r.retryIndex >= 1)
    expect(tops.length).toBeGreaterThanOrEqual(1)
    const fresh = tops.sort((a, b) => b.retryIndex - a.retryIndex)[0]!
    expect(readNodeRunPrompt(fresh)).not.toBeNull()
    const prompt = readNodeRunPrompt(fresh)!

    // CORE assertion: the prior clarify Q&A is dropped.
    //   - `Which database?` was the question text rendered into questionsBlock.
    //   - `### Round 1` is the round-header buildClarifyPromptContext emits;
    //     unlike "Prior Rounds (Answers)" it has no quoted-reference twin in
    //     the bi-modal protocol block, so its absence proves the clarify
    //     sections were skipped entirely (cc===undefined → no auto-append).
    expect(prompt).not.toContain('Which database?')
    expect(prompt).not.toContain('### Round 1')

    // Sanity: the review iterate path is still wiring its own context — the
    // user's comment surfaces. (Locks the "we dropped clarify but kept
    // review-iterate" pairing — accidentally tipping the cutoff into review
    // context would silently regress this test.)
    expect(prompt).toContain(COMMENT)
    expect(prompt).toContain('## Review Comments')
  })
})
