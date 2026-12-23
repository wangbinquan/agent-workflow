import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-020 T3: launchTestTask now accepts a `preCreatedWorktree` so the multipart
// RFC-165: multi-repo/pre-created PATH bodies are the framework-internal face
// now (the wire is URL-only) — bodies are cast through the internal
// RepoSourceSpec widening; runtime behavior is byte-identical to pre-165.
// upload route can land user-uploaded files into the worktree BEFORE the
// task row is created. When passed, launchTestTask must NOT shell out to git;
// when omitted, behavior is identical to the pre-RFC-020 path.

import {
  patchWorkflowFixture,
  readTaskFixtures,
  readWorkflowFixtures,
  readNodeRunFixtures,
} from './helpers/model'
import { beforeAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { DEFAULT_PROTOCOL_RETRY_BUDGET, type StartTask } from '@agent-workflow/shared'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startGitHttpRemote, remoteUrlFor } from './helpers/gitHttpRemote'
import { readNodeRunPrompt } from './helpers/nodeRunPromptRead'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { abortAllActiveTasks, isTaskActive } from './helpers/taskDriverRegistry'
import { launchTestTask as launchTestTaskBase } from './helpers/productionTaskLaunch'
import { materializeWorktree } from '@/modules/source-control/infrastructure/workspaceMaterializer'

import { nonInteractiveGitEnv } from '../src/platform/execution/local/gitProcess'
import { ulid } from 'ulid'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { createAgent, createWorkflow } from './helpers/model/resourceWrites'

const GIT_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000
const ACTIVE_TASK_SETTLE_TIMEOUT_MS = 5_000

let cleanupDirs: string[] = []
let watchdog: ReturnType<typeof setTimeout> | undefined

beforeEach(() => {
  cleanupDirs = []
  watchdog = setTimeout(() => abortAllActiveTasks('test-timeout'), FLOW_TIMEOUT_MS)
})

afterEach(async () => {
  if (watchdog !== undefined) clearTimeout(watchdog)
  try {
    await abortActiveTasksAndWait('test-cleanup')
  } finally {
    for (const dir of cleanupDirs.reverse()) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

async function abortActiveTasksAndWait(reason: string): Promise<void> {
  const taskIds = abortAllActiveTasks(reason)
  const deadline = Date.now() + ACTIVE_TASK_SETTLE_TIMEOUT_MS
  while (taskIds.some((taskId) => isTaskActive(taskId)) && Date.now() < deadline) {
    await Bun.sleep(20)
  }
  const stuck = taskIds.filter((taskId) => isTaskActive(taskId))
  if (stuck.length > 0) throw new Error(`active test tasks failed to settle: ${stuck.join(', ')}`)
}

function git(...args: string[]): void {
  execFileSync('git', args, {
    stdio: 'ignore',
    timeout: GIT_TIMEOUT_MS,
    env: nonInteractiveGitEnv(),
  })
}

function launchTestTask(
  input: Parameters<typeof launchTestTaskBase>[0],
  deps: Parameters<typeof launchTestTaskBase>[1],
) {
  return launchTestTaskBase(input, {
    launchProvenance: { kind: 'direct-json', initiator: 'manual' },
    ...deps,
    defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
    defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
  })
}

function makeStubOpencode(dir: string): string {
  const path = join(dir, 'stub-opencode.sh')
  const script = `#!/usr/bin/env bash
set -e
if [[ "$1" == "--version" ]]; then echo 'stub-opencode 1.14.99'; exit 0; fi
if [[ "$1" == "run" ]]; then
  NONCE=$(printf '%s' "$*" | sed -n 's/.*nonce="\\([^"]*\\)".*/\\1/p' | head -n 1)
  OPEN='<workflow-output>'; if [[ -n "$NONCE" ]]; then OPEN='<workflow-output nonce="'"$NONCE"'">'; fi
  ENV="$OPEN"'<port name="out">hello</port></workflow-output>'
  TS=$(date +%s%3N)
  printf '{"type":"text","ts":%s,"text":"%s"}\\n' "$TS" "$ENV"
  exit 0
fi
exit 1
`
  writeFileSync(path, script)
  chmodSync(path, 0o755)
  return path
}

async function setup() {
  const tmp = makeTempDir('aw-start-pre-')
  const appHome = join(tmp, 'appHome')
  const repoPath = join(tmp, 'repo')
  const db = createInMemoryDb()
  await seedTestDefaultOpencodeRuntime(db)

  git('init', '-b', 'main', repoPath)
  git('-C', repoPath, 'config', 'user.email', 't@t.test')
  git('-C', repoPath, 'config', 'user.name', 't')
  writeFileSync(join(repoPath, 'README.md'), '# repo\n')
  git('-C', repoPath, 'add', '.')
  git('-C', repoPath, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')

  const stubOpencode = makeStubOpencode(tmp)

  const echoer = await createAgent(db, {
    name: 'echoer',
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
          id: 'echoer',
          kind: 'agent-single',
          agentId: echoer.id,
          agentName: 'echoer',
          promptTemplate: '{{topic}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'echoer', portName: 'topic' },
        },
      ],
    },
  })

  return { appHome, repoPath, db, stubOpencode, wf }
}

beforeAll(async () => {
  await startGitHttpRemote()
})

describe('launchTestTask with preCreatedWorktree (RFC-020)', () => {
  test(
    'honors caller-supplied taskId / worktreePath / branch / baseCommit',
    async () => {
      const { appHome, repoPath, db, stubOpencode, wf } = await setup()
      // Caller pre-creates the worktree (simulating the multipart route).
      const taskId = ulid()
      const wt = await materializeWorktree({
        repoPath,
        baseBranch: 'main',
        taskId,
        appHome,
      })
      expect(wt.earlyError).toBeNull()
      expect(existsSync(wt.worktreePath)).toBe(true)
      // Write a marker into the worktree to simulate an uploaded file landing
      // there before launchTestTask runs.
      writeFileSync(join(wt.worktreePath, 'uploaded.txt'), 'hi')

      // RFC-165: preCreatedWorktree's surviving consumer (fusion) pairs it with
      // the internal launch face — the local repo rides deps.internalSource,
      // never the retired repoPath wire field.
      const task = await launchTestTask(
        {
          workflowId: wf.id,
          name: 'fixture-task',
          inputs: { topic: 'orders' },
        } as unknown as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: [stubOpencode],
          awaitScheduler: true,
          internalSource: { kind: 'local-path', repoPath, baseBranch: 'main' },
          preCreatedWorktree: {
            taskId,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
            baseCommit: wt.baseCommit,
            cleanup: { kind: 'linked-worktree', provenance: wt.cleanup! },
          },
        },
      )

      expect(task.id).toBe(taskId)
      expect(task.worktreePath).toBe(wt.worktreePath)
      expect(task.branch).toBe(wt.branch)
      // Marker file is still where the caller put it.
      expect(readFileSync(join(wt.worktreePath, 'uploaded.txt'), 'utf8')).toBe('hi')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'without preCreatedWorktree, falls back to the original git path',
    async () => {
      // RFC-248 修正：这条自 RFC-165 退役 `repoPath` 起就在**空转**——顶层
      // `repoPath` 不再被 `normalizeStartTaskRepos` 识别，repoSpecs 为空、落进
      // 多仓分支只建了个空容器目录，而断言只查「目录存在」，于是一直绿着却什么
      // 都没测。RFC-248 给空来源加了显式 422 后它才露出来。
      // 改用幸存的单仓 wire 形态（`file://` URL），让它真的走一遍单仓 git 路径。
      const { appHome, repoPath, db, stubOpencode, wf } = await setup()
      const task = await launchTestTask(
        {
          workflowId: wf.id,
          name: 'fixture-task',
          repoUrl: remoteUrlFor(repoPath),
          inputs: { topic: 'orders' },
        } as unknown as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: [stubOpencode],
          awaitScheduler: true,
        },
      )
      expect(task.worktreePath).not.toBe('')
      expect(existsSync(task.worktreePath)).toBe(true)
      // 真的物化出了单仓工作树：仓内文件在，且不是空的多仓容器。
      expect(task.repoCount).toBe(1)
      expect(existsSync(join(task.worktreePath, '.git'))).toBe(true)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'RFC-292: manual launch rejects trigger-dependent workflow before repo materialization and task INSERT',
    async () => {
      const { appHome, db, stubOpencode, wf } = await setup()
      const row = (await readWorkflowFixtures(db, { id: wf.id }))[0]!
      const definition = JSON.parse(row.definition) as {
        $schema_version: number
        nodes: Array<{ kind: string; promptTemplate?: string }>
      }
      definition.$schema_version = 5
      const agent = definition.nodes.find((node) => node.kind === 'agent-single')!
      agent.promptTemplate = 'Handle {{trigger.webhook.comment_text}}'
      await patchWorkflowFixture(db, { id: wf.id }, { definition: JSON.stringify(definition) })

      await expect(
        launchTestTask(
          {
            workflowId: wf.id,
            name: 'manual-trigger-mismatch',
            repoUrl: 'http://127.0.0.1:1/definitely-not-materialized.git',
            inputs: { topic: 'orders' },
          } as unknown as StartTask,
          {
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            db,
            schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
              .schedulerDriver,
            appHome,
            binaryOverride: [stubOpencode],
          },
        ),
      ).rejects.toMatchObject({ code: 'trigger-context-missing' })

      expect(await readTaskFixtures(db)).toHaveLength(0)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'RFC-292: nested trigger context reaches the first agent prompt without root-input flattening',
    async () => {
      const { appHome, repoPath, db, stubOpencode, wf } = await setup()
      const row = (await readWorkflowFixtures(db, { id: wf.id }))[0]!
      const definition = JSON.parse(row.definition) as {
        $schema_version: number
        nodes: Array<{ kind: string; promptTemplate?: string }>
      }
      definition.$schema_version = 5
      const agent = definition.nodes.find((node) => node.kind === 'agent-single')!
      agent.promptTemplate = 'Topic={{topic}} Event={{trigger.webhook.comment_text}}'
      await patchWorkflowFixture(db, { id: wf.id }, { definition: JSON.stringify(definition) })

      const task = await launchTestTask(
        {
          workflowId: wf.id,
          name: 'webhook-agent-context',
          repoUrl: remoteUrlFor(repoPath),
          inputs: { topic: 'orders' },
        } as unknown as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: [stubOpencode],
          awaitScheduler: true,
          invoker: {
            type: 'webhook',
            webhookTriggerId: 'trigger-rfc292',
            webhookFireId: 'fire-rfc292',
            triggerContext: {
              trigger: {
                webhook: {
                  event_type: 'note',
                  comment_text: 'please-fix-from-webhook',
                },
              },
            },
          },
        },
      )

      expect(task.status).toBe('done')
      expect(task.inputs).toEqual({ topic: 'orders' })
      expect(task).not.toHaveProperty('triggerContextJson')
      const run = (await readNodeRunFixtures(db, { taskId: task.id })).find(
        (candidate) => candidate.nodeId === 'echoer',
      )!
      expect(await readNodeRunPrompt(run, join(appHome, 'runs'))).toContain(
        'please-fix-from-webhook',
      )
      expect(await readNodeRunPrompt(run, join(appHome, 'runs'))).not.toContain(
        '{{trigger.webhook.comment_text}}',
      )
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'materializeWorktree returns earlyError on bad repo',
    async () => {
      const tmp = makeTempDir('aw-materialize-')
      const wt = await materializeWorktree({
        repoPath: join(tmp, 'no-such-repo'),
        baseBranch: 'main',
        taskId: ulid(),
        appHome: join(tmp, 'home'),
      })
      expect(wt.earlyError).not.toBeNull()
      expect(wt.worktreePath).toBe('')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})
