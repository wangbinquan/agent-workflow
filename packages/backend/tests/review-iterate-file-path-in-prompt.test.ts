import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2ReviewReader } from './helpers/epoch2RuntimePorts'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// Regression for the file-path follow-up to "review comments in iterate
// prompt": when the upstream port is `markdown_file`, the rendered
// comments block in the iterate re-run prompt must include a
// `**File**: \`<worktree-relative path>\`` header so the agent knows which
// file to modify. Without it, the agent saw the user's comments but had no
// reliable pointer to the underlying document (the port's value had been
// resolved to body text by the time the prompt was assembled).
//
// Wiring locked here:
//   dispatchReviewNode → portOutputValidationPolicy → captures sourcePath
//     → createDocVersion writes doc_versions.source_file_path
//     → submitReviewDecision passes it to renderCommentsForPrompt
//     → buildReviewPromptContext returns it via decisionReason
//     → scheduler/runner inject it into the upstream re-run prompt.
//
// If this goes red, see task-execution application/portOutputValidation.ts (portOutputValidationPolicy),
// services/review.ts (createDocVersion + renderCommentsForPrompt +
// submitReviewDecision), and the doc_versions schema migration that adds
// the source_file_path column.

import { readNodeRunFixtures } from './helpers/model'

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

interface Harness {
  db: DbClient
  appHome: string
  stubOpencode: string[]
  taskId: string
  reviewNodeRunId: string
  sourcePath: string
  cleanup: () => Promise<void>
}

const SOURCE_PATH = 'design/software_design.md'
const REVIEW_DOC_V1 = '# Software Design v1\n\nThe `order_status` enum needs partially_refunded.\n'
const REVIEW_DOC_V2 = '# Software Design v2\n\nThe `order_status` enum now includes pending.\n'

let runIdx = 0

// Stub-opencode that, on each `run`, writes the design body into the task
// worktree (cwd) at SOURCE_PATH and emits an envelope whose `design` port
// content is the relative path — i.e. the markdown_file kind contract.
//
// RFC-254 T32: a COMMAND ARRAY (`[bun, script.ts]`), not a fake executable —
// the `#!/usr/bin/env bash` form cannot run on Windows (EFTYPE) and every
// flow test here died looking like a scheduler defect. Same seam-change as
// review-state-machine; see that file's stub for the full rationale.
function makeStubOpencode(dir: string): string[] {
  const path = join(dir, 'stub-opencode.ts')
  const counterFile = join(dir, '.invoke-counter')
  writeFileSync(counterFile, '0')
  const script = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const argv = Bun.argv.slice(2)
if (argv[0] === '--version') {
  console.log('stub-opencode 1.14.99')
  process.exit(0)
}
if (argv[0] === 'run') {
  const nonce = /nonce="([^"]*)"/.exec(argv.join('\\n'))?.[1] ?? ''
  const open = nonce.length > 0 ? \`<workflow-output nonce="\${nonce}">\` : '<workflow-output>'
  const counterFile = ${JSON.stringify(counterFile)}
  const n = Number(readFileSync(counterFile, 'utf8').trim()) + 1
  writeFileSync(counterFile, String(n))
  const body = n === 1 ? ${JSON.stringify(REVIEW_DOC_V1)} : ${JSON.stringify(REVIEW_DOC_V2)}
  const sourcePath = join(process.cwd(), ${JSON.stringify(SOURCE_PATH)})
  mkdirSync(dirname(sourcePath), { recursive: true })
  writeFileSync(sourcePath, body)
  const text = \`\${open}<port name="design">${SOURCE_PATH}</port></workflow-output>\`
  console.log(JSON.stringify({ type: 'text', ts: Math.floor(Date.now() / 1000), text }))
  process.exit(0)
}
console.log(\`unknown subcommand \${argv[0]}\`)
process.exit(1)
`
  writeFileSync(path, script)
  return [process.execPath, path]
}

async function buildHarness(): Promise<Harness> {
  runIdx++
  const tmp = mkdtempSync(join(tmpdir(), `aw-rev-iter-fpath-${runIdx}-`))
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

  // Designer agent emitting `markdown_file` kind on `design` — the strict
  // branch of the port content validation will read the file and report its
  // path, which is what dispatchReviewNode snapshots.
  const designer = await createAgent(db, {
    name: 'designer',
    description: '',
    outputs: ['design'],
    outputKinds: { design: 'markdown_file' },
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
    name: 'design-pipeline',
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
          // No explicit {{__review_comments__}} reference — assert that the
          // framework auto-appends ## Review Comments AND the **File**:
          // header inside it.
          promptTemplate: 'Design for {{topic}}',
        },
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
  const reviewRuns = await db
    .select(nodeRunFixtureColumns(db))
    .from(nodeRuns)
    .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, 'rev_1')))
  if (reviewRuns.length === 0) throw new Error('rev_1 node_run not created')

  return {
    db,
    appHome,
    stubOpencode,
    taskId: task.id,
    reviewNodeRunId: reviewRuns[0]!.id,
    sourcePath: SOURCE_PATH,
    cleanup: async () => {
      try {
        db.$client.close()
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    },
  }
}

describe('RFC-005 followup — markdown_file source path lands in iterate prompt', () => {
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

  test('dispatch captures source_file_path on doc_versions', async () => {
    const { docVersions } = tablesOf(h.db)
    const dvs = await h.db
      .select()
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, h.reviewNodeRunId))
    expect(dvs.length).toBe(1)
    expect(dvs[0]?.sourceFilePath).toBe(h.sourcePath)
  })

  test('iterate decisionReason embeds **File**: header above comments', async () => {
    const COMMENT = 'include pending_payment in the enum'
    await addReviewComment({
      taskExecutionParticipants,
      db: h.db,
      reviewReader: epoch2ReviewReader(h.db, h.appHome),
      appHome: h.appHome,
      nodeRunId: h.reviewNodeRunId,
      anchor: {
        sectionPath: '# Software Design v1',
        paragraphIdx: 1,
        offsetStart: 4,
        offsetEnd: 16,
        selectedText: 'order_status',
        contextBefore: 'The `',
        contextAfter: '` enum needs',
        occurrenceIndex: 1,
      },
      commentText: COMMENT,
    })
    await submitReviewDecision(
      withO2Closure({
        db: h.db,
        appHome: h.appHome,
        nodeRunId: h.reviewNodeRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      }),
    )

    const { docVersions } = tablesOf(h.db)
    const dvs = await h.db
      .select()
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, h.reviewNodeRunId))
    expect(dvs[0]?.decision).toBe('iterated')
    const reason = dvs[0]!.decisionReason ?? ''
    expect(reason).toContain(`**File**: \`${h.sourcePath}\``)
    expect(reason).toContain('### Comment 1')
    expect(reason).toContain(COMMENT)
    // Header must precede the comment block.
    expect(reason.indexOf('**File**:')).toBeLessThan(reason.indexOf('### Comment 1'))
  })

  test('after resume scheduler, fresh designer prompt contains **File**: header', async () => {
    const COMMENT = 'rename order_status to checkout_status'
    await addReviewComment({
      taskExecutionParticipants,
      db: h.db,
      reviewReader: epoch2ReviewReader(h.db, h.appHome),
      appHome: h.appHome,
      nodeRunId: h.reviewNodeRunId,
      anchor: {
        sectionPath: '# Software Design v1',
        paragraphIdx: 1,
        offsetStart: 4,
        offsetEnd: 16,
        selectedText: 'order_status',
        contextBefore: 'The `',
        contextAfter: '` enum needs',
        occurrenceIndex: 1,
      },
      commentText: COMMENT,
    })
    await submitReviewDecision(
      withO2Closure({
        db: h.db,
        appHome: h.appHome,
        nodeRunId: h.reviewNodeRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      }),
    )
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
      .filter((r) => r.parentNodeRunId === null)
      .sort((a, b) => a.retryIndex - b.retryIndex)
    expect(tops.length).toBe(2)
    const fresh = tops[1]!
    expect(fresh.promptText).not.toBeNull()
    const prompt = fresh.promptText!

    expect(prompt).toContain('## Review Comments')
    expect(prompt).toContain(`**File**: \`${h.sourcePath}\``)
    expect(prompt).toContain(COMMENT)
    expect(prompt).toContain('Comment 1')
    // Header lands inside the auto-appended ## Review Comments section.
    expect(prompt.indexOf('## Review Comments')).toBeLessThan(prompt.indexOf('**File**:'))
  })
})
