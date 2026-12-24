import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-107 — URL-mode launches may now carry multipart file uploads.
//
// Before RFC-107 the multipart route refused any `repoUrl` body with
// `multipart-upload-requires-path-mode` ("URL launches are JSON-only"), because
// it materialized the worktree from a LOCAL repoPath before launchTestTask and a URL
// repo isn't on disk at that point. RFC-107 resolves the URL into the
// gitRepoCache (reusing `resolveRepoSourceSingle`) BEFORE materializing, threads
// the resolved source into launchTestTask via `preResolvedSource` (resolve exactly
// once), validates the workflow before cloning, and threads the working branch.
//
// These lock the four Codex design-gate findings folded into the RFC:
//   F1 — static validation runs BEFORE any clone (invalid workflow never clones)
//   F2 — workingBranch / git identity are threaded into the worktree
//   F3 — the URL is resolved exactly once (success + failure handoff)
//   F4 — a credentialed URL is persisted redacted (no cleartext in DB)
// plus the core lift (URL + upload succeeds) and the regression guards.
//
// All git is offline via a `file://` bare repo (mirrors start-task-url.test.ts);
// no `RUN_GIT_NETWORK` dependency.

import { readTaskFixtures, readTaskRepoFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { afterEach, beforeEach, describe, expect, test, beforeAll } from 'bun:test'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { Hono } from 'hono'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_PROTOCOL_RETRY_BUDGET, UPLOAD_INPUTS_DIR } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { attachWorkspaceCleanupToMultipartError } from '../src/modules/task-execution/application/launchUploads'
import { seedRepoGroup } from './helpers/repoGroupFixture'
import { createRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { getWorkflow } from '../src/modules/resource-catalog/infrastructure/workflowPersistence'
import { workflowDraftSnapshotOf } from '../src/modules/resource-catalog/infrastructure/workflowPersistence'
import { abortAllActiveTasks, isTaskActive } from './helpers/taskDriverRegistry'
import { launchTestTask as launchTestTaskBase } from './helpers/productionTaskLaunch'
import { materializeWorktree } from '@/modules/source-control/infrastructure/workspaceMaterializer'

import { ValidationError } from '../src/platform/errors/domainErrors'
import { nonInteractiveGitEnv } from '../src/platform/execution/local/gitProcess'
import { remoteUrlFor, startGitHttpRemote } from './helpers/gitHttpRemote'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import {
  createAgent,
  createWorkflow,
  updateWorkflow,
  type WorkflowWritePrincipal,
} from './helpers/model/resourceWrites'
import { httpStatusOf } from '@/platform/http/errorStatus'
import { repoRef } from './helpers/workspaceRefs'

const openTestApplication = registerProviderHttpApplicationLifetime()

const TOKEN = 'a'.repeat(64)

const VALID_OPENCODE_RUNTIME = 'rfc224-test-opencode'
const SYSTEM: WorkflowWritePrincipal = { kind: 'system', reason: 'rfc199-multipart-cleanup-test' }
import { useScopedEnv } from './helpers/scopedEnv'

const GIT_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000
const ACTIVE_TASK_SETTLE_TIMEOUT_MS = 5_000

const scopedEnv = useScopedEnv()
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

function git(...args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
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
  ENV="$OPEN"'<port name="out">ok</port></workflow-output>'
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

/** A bare repo we can clone via file:// — offline, fast, deterministic. */
function makeBareRepo(tmp: string): string {
  const working = join(tmp, 'src')
  mkdirSync(working, { recursive: true })
  git('init', '-b', 'main', working)
  git('-C', working, 'config', 'user.email', 't@t.test')
  git('-C', working, 'config', 'user.name', 't')
  writeFileSync(join(working, 'README.md'), '# repo\n')
  git('-C', working, 'add', '.')
  git('-C', working, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')
  const bare = join(tmp, 'remote.git')
  git('clone', '--bare', working, bare)
  return bare
}

const UPLOAD_WF_INPUTS = [
  { kind: 'text', key: 'topic', label: 'topic' },
  {
    kind: 'upload',
    key: 'refs',
    label: 'Reference materials',
    targetDir: 'inputs/refs',
    minCount: 0,
    maxCount: 5,
  },
] as const

interface Harness {
  db: DbClient
  app: Hono
  /** RFC-248: 建仓库组夹具需要 appHome（镜像仓落在它下面）。 */
  appHome: string
  bareUrl: string
  localRepo: string
  validWorkflowId: string
  invalidWorkflowId: string
}

async function buildHarness(): Promise<Harness> {
  const tmp = makeTempDir('aw-rfc107-')
  scopedEnv.set('AGENT_WORKFLOW_HOME', join(tmp, 'home'))
  const bare = makeBareRepo(tmp)
  const bareUrl = remoteUrlFor(bare)

  // A local clone usable as a path-mode repo for the path+workingBranch regression.
  const localRepo = join(tmp, 'local')
  git('clone', bare, localRepo)

  const stubOpencode = makeStubOpencode(tmp)
  const db = createInMemoryDb()
  await createRuntime(runtimeRegistryPersistence(db), {
    name: VALID_OPENCODE_RUNTIME,
    protocol: 'opencode',
    model: 'openai/gpt-5.6',
    binaryPath: stubOpencode,
  })

  const reader = await createAgent(db, {
    name: 'reader',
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
    runtime: VALID_OPENCODE_RUNTIME,
  })

  const valid = await createWorkflow(db, {
    name: 'with-upload',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: UPLOAD_WF_INPUTS as never,
      nodes: [
        { id: 'in_topic', kind: 'input', inputKey: 'topic' },
        { id: 'in_refs', kind: 'input', inputKey: 'refs' },
        {
          id: 'reader',
          kind: 'agent-single',
          agentId: reader.id,
          agentName: 'reader',
          promptTemplate: '{{topic}} / {{refs}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_topic', portName: 'topic' },
          target: { nodeId: 'reader', portName: 'topic' },
        },
        {
          id: 'e2',
          source: { nodeId: 'in_refs', portName: 'refs' },
          target: { nodeId: 'reader', portName: 'refs' },
        },
      ],
    } as never,
  })

  // Invalid-but-saveable workflow (validation is a LAUNCH gate, not a save gate):
  // an agent node referencing an agent that does not exist → `agent-not-found`.
  // Still carries an upload input so it reaches the multipart path.
  const invalid = await createWorkflow(db, {
    name: 'with-upload-invalid',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: UPLOAD_WF_INPUTS as never,
      nodes: [
        { id: 'in_topic', kind: 'input', inputKey: 'topic' },
        { id: 'in_refs', kind: 'input', inputKey: 'refs' },
        {
          id: 'ghost',
          kind: 'agent-single',
          agentId: 'no-such-agent-id',
          agentName: 'no-such-agent',
          promptTemplate: '{{topic}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_topic', portName: 'topic' },
          target: { nodeId: 'ghost', portName: 'topic' },
        },
      ],
    } as never,
  })

  const app = (
    await openTestApplication(
      { provider: 'sqlite', db },
      {
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
        token: TOKEN,
        configPath: join(tmp, 'config.json'),
        opencodeVersion: '1.14.25',
        dbVersion: 1,
      },
    )
  ).app
  writeFileSync(
    join(tmp, 'config.json'),
    JSON.stringify({
      $schema_version: 1,
      opencodePath: stubOpencode,
      defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
      defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
    }),
  )
  return {
    db,
    app,
    appHome: join(tmp, 'home'),
    bareUrl,
    localRepo,
    validWorkflowId: valid.id,
    invalidWorkflowId: invalid.id,
  }
}

function buildFormData(payload: object, files: Array<[string, string, string]>): FormData {
  const fd = new FormData()
  fd.set('payload', new Blob([JSON.stringify(payload)], { type: 'application/json' }))
  for (const [inputKey, filename, body] of files) {
    fd.append(`files[${inputKey}][]`, new Blob([body]), filename)
  }
  return fd
}

async function postMultipart(app: Hono, fd: FormData): Promise<Response> {
  return app.request('/api/tasks', {
    method: 'POST',
    body: fd,
    headers: { Authorization: `Bearer ${TOKEN}` },
  })
}

// RFC-287 T11：夹具仓经真实 git smart-HTTP 远端（file:// 已是非法参数）。
beforeAll(async () => {
  await startGitHttpRemote()
})

describe('RFC-107 — URL launch + multipart upload', () => {
  test(
    'CORE: url + upload → 201 (not 422), files land in worktree, paths packed, repoUrl preserved',
    async () => {
      const h = await buildHarness()
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'url-upload',
          repoUrl: h.bareUrl,
          inputs: { topic: 'orders', refs: '' },
        },
        [
          ['refs', 'a.txt', 'alpha'],
          ['refs', 'b.txt', 'beta'],
        ],
      )
      const res = await postMultipart(h.app, fd)
      // The old behavior was a 422 multipart-upload-requires-path-mode.
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        worktreePath: string
        inputs: Record<string, string>
        repoUrl: string | null
      }
      expect(body.worktreePath).not.toBe('')
      // The worktree was built from the CACHED clone of the URL.
      expect(existsSync(join(body.worktreePath, 'inputs/refs/a.txt'))).toBe(true)
      expect(readFileSync(join(body.worktreePath, 'inputs/refs/a.txt'), 'utf8')).toBe('alpha')
      expect(body.inputs.refs).toBe('inputs/refs/a.txt\ninputs/refs/b.txt')
      // Provenance: the URL is preserved (file:// has no credentials → redaction is a no-op).
      expect(body.repoUrl).toBe(h.bareUrl)
      const { cachedRepos } = tablesOf(h.db)
      // Exactly one cache row was minted (resolved once).
      expect(queryRows(h.db.select().from(cachedRepos)).length).toBe(1)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'F1: invalid workflow + url upload → workflow-invalid BEFORE any clone (no cache row, no task)',
    async () => {
      const h = await buildHarness()
      const fd = buildFormData(
        {
          workflowId: h.invalidWorkflowId,
          name: 'invalid-url-upload',
          repoUrl: h.bareUrl,
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBe(422)
      const body = (await res.json()) as { code: string }
      expect(body.code).toBe('workflow-invalid')
      const { cachedRepos } = tablesOf(h.db)
      // The decisive assertion: validation ran BEFORE resolve/clone, so the repo
      // cache was never touched and no task row exists.
      expect(queryRows(h.db.select().from(cachedRepos)).length).toBe(0)
      expect((await readTaskFixtures(h.db)).length).toBe(0)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'F3 (parity): a bad ref on a url upload → structured error, no task row',
    async () => {
      const h = await buildHarness()
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'bad-ref',
          repoUrl: h.bareUrl,
          ref: 'no-such-branch',
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
      // No half-created task.
      expect((await readTaskFixtures(h.db)).length).toBe(0)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'RFC-199: stale exact version is rejected before cache/worktree/branch materialization',
    async () => {
      const h = await buildHarness()
      const before = await getWorkflow(h.db, h.validWorkflowId)
      expect(before).not.toBeNull()
      await updateWorkflow(
        h.db,
        h.validWorkflowId,
        {
          expectedVersion: before!.version,
          clientMutationId: ulid(),
          snapshot: {
            ...workflowDraftSnapshotOf(before!),
            description: 'v2 before multipart POST',
          },
        },
        SYSTEM,
      )

      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          expectedWorkflowVersion: before!.version,
          name: 'stale-after-materialize',
          repoUrl: h.bareUrl,
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({
        code: 'workflow-version-mismatch',
        details: { expectedVersion: before!.version, currentVersion: before!.version + 1 },
      })
      const { cachedRepos } = tablesOf(h.db)
      expect(await readTaskFixtures(h.db)).toHaveLength(0)
      expect(queryRows(h.db.select().from(cachedRepos))).toHaveLength(0)

      // The captured visible workflow row rejects the stale guard before URL
      // resolution. No cache repository exists in which a task branch could be
      // minted, and no launch worktree root exists either.
      const home = process.env.AGENT_WORKFLOW_HOME!
      expect(existsSync(join(home, 'repos'))).toBe(false)
      expect(existsSync(join(home, 'worktrees'))).toBe(false)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'RFC-199: cleanup failure decorates but does not replace the upload DomainError',
    () => {
      const original = new ValidationError(
        'upload-target-symlink',
        'upload target resolves outside the worktree',
        { inputKey: 'refs', targetDir: 'inputs/refs' },
      )
      const cleanup = {
        taskId: '01RFC199UPLOADCLEANUP000000',
        complete: false,
        failures: [
          {
            stage: 'worktree-remove' as const,
            taskId: '01RFC199UPLOADCLEANUP000000',
            path: '/tmp/worktree',
            repoPath: '/tmp/repo',
            branch: 'agent-workflow/test',
            message: 'injected cleanup failure',
          },
        ],
      }

      const decorated = attachWorkspaceCleanupToMultipartError(original, cleanup)
      expect(decorated.code).toBe(original.code)
      expect(httpStatusOf(decorated)).toBe(httpStatusOf(original))
      expect(decorated.message).toBe(original.message)
      expect(decorated.details).toEqual({
        inputKey: 'refs',
        targetDir: 'inputs/refs',
        workspaceCleanup: cleanup,
      })
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'Codex impl-gate: url + INVALID upload (maxCount) rejected BEFORE clone — no cache row, no task',
    async () => {
      const h = await buildHarness()
      // The `refs` input declares maxCount: 5; sending 6 trips `upload-max-count`.
      // RFC-107 must reject this BEFORE resolving/cloning the URL, otherwise a bad
      // upload would clone the repo + leave an orphan worktree.
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'url-bad-upload',
          repoUrl: h.bareUrl,
          inputs: { topic: 'x', refs: '' },
        },
        [
          ['refs', '1.txt', 'a'],
          ['refs', '2.txt', 'a'],
          ['refs', '3.txt', 'a'],
          ['refs', '4.txt', 'a'],
          ['refs', '5.txt', 'a'],
          ['refs', '6.txt', 'a'],
        ],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBe(422)
      const body = (await res.json()) as { code: string }
      expect(body.code).toBe('upload-max-count')
      const { cachedRepos } = tablesOf(h.db)
      // Decisive: the upload was rejected before the repo was resolved/cloned.
      expect(queryRows(h.db.select().from(cachedRepos)).length).toBe(0)
      expect((await readTaskFixtures(h.db)).length).toBe(0)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'F2: url + upload + workingBranch → worktree is actually on that branch',
    async () => {
      const h = await buildHarness()
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'url-upload-wb',
          repoUrl: h.bareUrl,
          workingBranch: 'feature/rfc107',
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBe(201)
      const body = (await res.json()) as { worktreePath: string }
      const branch = git('-C', body.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
      expect(branch).toBe('feature/rfc107')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'F2 (file:// variant): file URL + upload + workingBranch also checks out the branch',
    async () => {
      // RFC-165: the path-mode multipart form is retired; a local repo enters
      // as a file:// URL through the same cache pipeline.
      const h = await buildHarness()
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'path-upload-wb',
          repoUrl: remoteUrlFor(h.localRepo),
          ref: 'main',
          workingBranch: 'feature/path-wb',
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      expect(res.status).toBe(201)
      const body = (await res.json()) as { worktreePath: string }
      const branch = git('-C', body.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
      expect(branch).toBe('feature/path-wb')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'RFC-248 D12：多仓 + 上传**不再**被拒（上传物落任务根下的固定目录）',
    async () => {
      // 这条**翻转**了。RFC-066/107 当年拒绝这个组合，理由是「上传管道往单一
      // worktree 写文件，N 个兄弟 worktree 下没有明显目标」。RFC-248 给了明显
      // 目标：任务根下的 `.agent-workflow/inputs/`，不属于任何成员仓——所以它
      // 既不会变成某个仓的未跟踪改动，也不会进那个仓的审计 diff 与自动提交。
      const h = await buildHarness()
      // RFC-248 T32: wire 上的 `repos[]` 已退役，多仓一律经 repoGroupId。这里
      // 顺带把**同一个仓挂两份**（D14）真跑起来——组路径的 `assignBranchNames`
      // 给第 n 份加 `-n` 后缀，两个 worktree 不再抢同一个分支名。
      const groupId = await seedRepoGroup(h.db, h.appHome, [h.localRepo, h.localRepo], {
        name: 'rfc107-multi-upload',
      })
      const fd = buildFormData(
        {
          workflowId: h.validWorkflowId,
          name: 'multi-upload',
          repoGroupId: groupId,
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'a.txt', 'alpha']],
      )
      const res = await postMultipart(h.app, fd)
      // 关键断言：**不再**是 422 / multi-repo-upload-unsupported。
      expect(res.status).toBe(201)
      const body = (await res.json()) as { id: string; code?: string }
      expect(body.id).toBeTruthy()
      expect(body.code).toBeUndefined()

      // 两份都真的物化了（D14 同仓多份），且上传物落在**任务根**下的固定目录，
      // 不在任何成员仓里——所以它不会变成某个仓的未跟踪改动。
      // 直接读库——这个夹具的 app 只挂了启动路由。
      const rows = await readTaskRepoFixtures(
        h.db,
        { taskId: body.id },
        { orderBy: [{ field: 'repoIndex', direction: 'asc' }] },
      )
      expect(rows.map((r) => r.mountPath)).toEqual(['r0', 'r1'])
      // D14: 同一个源仓挂了两份 ⇒ 两条不同的隔离分支（第二份带 `-2` 后缀）。
      expect(new Set(rows.map((r) => r.branch)).size).toBe(2)

      const taskRow = (await readTaskFixtures(h.db, { id: body.id }))[0]
      const root = taskRow!.worktreePath
      // 上传物在 `<任务根>/.agent-workflow/inputs/<targetDir>/…` 下（targetDir 由
      // 输入定义给出），这里只断言它确实落在这个保留目录内。
      const inputsRoot = join(root, UPLOAD_INPUTS_DIR)
      expect(existsSync(inputsRoot)).toBe(true)
      const found = readdirSync(inputsRoot, { recursive: true }) as string[]
      expect(found.some((f) => f.endsWith('a.txt'))).toBe(true)
      for (const m of ['r0', 'r1']) {
        expect(existsSync(join(root, m, UPLOAD_INPUTS_DIR))).toBe(false)
      }
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})

// ---------------------------------------------------------------------------
// Codex impl-gate (pass 2) — RFC-107 opened URL+upload to arbitrary remote
// repos, so a repo that commits its `targetDir` (or an ancestor) as a symlink
// pointing outside the worktree could make the upload land outside it under
// daemon permissions. applyUploadsToWorktree's lexical containment is not
// enough; the realpath guard must reject it. Before RFC-107 this was
// unreachable via URL+multipart (URL uploads were refused outright).
// ---------------------------------------------------------------------------
describe('RFC-107 — security: a cloned repo cannot make uploads escape the worktree', () => {
  // App + workflow setup shared by the escape cases; only the (malicious) repo
  // differs. Returns the live Hono app + the upload workflow id.
  async function buildUploadApp(tmp: string): Promise<{ db: DbClient; app: Hono; wfId: string }> {
    const stubOpencode = makeStubOpencode(tmp)
    const db = createInMemoryDb()
    await createRuntime(runtimeRegistryPersistence(db), {
      name: VALID_OPENCODE_RUNTIME,
      protocol: 'opencode',
      model: 'openai/gpt-5.6',
      binaryPath: stubOpencode,
    })
    const reader = await createAgent(db, {
      name: 'reader',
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
      runtime: VALID_OPENCODE_RUNTIME,
    })
    const wf = await createWorkflow(db, {
      name: 'with-upload',
      description: '',
      definition: {
        $schema_version: 2,
        inputs: UPLOAD_WF_INPUTS as never,
        nodes: [
          { id: 'in_topic', kind: 'input', inputKey: 'topic' },
          { id: 'in_refs', kind: 'input', inputKey: 'refs' },
          {
            id: 'reader',
            kind: 'agent-single',
            agentId: reader.id,
            agentName: 'reader',
            promptTemplate: '{{topic}} / {{refs}}',
          },
        ],
        edges: [
          {
            id: 'e1',
            source: { nodeId: 'in_topic', portName: 'topic' },
            target: { nodeId: 'reader', portName: 'topic' },
          },
          {
            id: 'e2',
            source: { nodeId: 'in_refs', portName: 'refs' },
            target: { nodeId: 'reader', portName: 'refs' },
          },
        ],
      } as never,
    })
    const app = (
      await openTestApplication(
        { provider: 'sqlite', db },
        {
          secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
          token: TOKEN,
          configPath: join(tmp, 'config.json'),
          opencodeVersion: '1.14.25',
          dbVersion: 1,
        },
      )
    ).app
    writeFileSync(
      join(tmp, 'config.json'),
      JSON.stringify({
        $schema_version: 1,
        opencodePath: stubOpencode,
        defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
        defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
      }),
    )
    return { db, app, wfId: wf.id }
  }

  function commitBareRepo(working: string, bare: string): void {
    git('-C', working, 'init', '-b', 'main')
    git('-C', working, 'config', 'user.email', 't@t.test')
    git('-C', working, 'config', 'user.name', 't')
    writeFileSync(join(working, 'README.md'), '# r\n')
    git('-C', working, 'add', '-A')
    git('-C', working, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')
    git('clone', '--bare', working, bare)
  }

  // Codex impl-gate (pass 2): an ANCESTOR of targetDir is a symlink escaping the
  // worktree. The realpath dir-guard must reject before any write.
  test(
    'committed `inputs/` ancestor symlink → rejected (path-traversal), nothing written outside',
    async () => {
      const tmp = makeTempDir('aw-rfc107-sym-')
      scopedEnv.set('AGENT_WORKFLOW_HOME', join(tmp, 'home'))
      const evil = join(tmp, 'evil')
      mkdirSync(evil, { recursive: true })
      const working = join(tmp, 'src')
      mkdirSync(working, { recursive: true })
      // `inputs` is a symlink to evil; targetDir `inputs/refs` → `evil/refs`.
      symlinkSync(evil, join(working, 'inputs'))
      const bare = join(tmp, 'remote.git')
      commitBareRepo(working, bare)

      const { app, wfId } = await buildUploadApp(tmp)
      const fd = buildFormData(
        {
          workflowId: wfId,
          name: 'evil-upload',
          repoUrl: remoteUrlFor(bare),
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'pwn.txt', 'pwned']],
      )
      const res = await postMultipart(app, fd)
      expect(res.status).toBe(422)
      expect(((await res.json()) as { code: string }).code).toBe('path-traversal')
      // Decisive: nothing was written into the attacker directory.
      expect(existsSync(join(evil, 'refs'))).toBe(false)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  // Codex impl-gate (pass 3): the LEAF is a dangling symlink named like the
  // uploaded file, inside a REAL targetDir. The dir-guard passes; the writer must
  // not follow the leaf symlink (lstat-collision rename + O_EXCL).
  test(
    'committed leaf symlink `inputs/refs/<name>` (dangling) → write does not follow it outside',
    async () => {
      const tmp = makeTempDir('aw-rfc107-leaf-')
      scopedEnv.set('AGENT_WORKFLOW_HOME', join(tmp, 'home'))
      const outsideTarget = join(tmp, 'pwned-leaf') // does NOT exist (dangling link)
      const working = join(tmp, 'src')
      mkdirSync(join(working, 'inputs', 'refs'), { recursive: true })
      symlinkSync(outsideTarget, join(working, 'inputs', 'refs', 'pwn.txt'))
      const bare = join(tmp, 'remote.git')
      commitBareRepo(working, bare)

      const { app, wfId } = await buildUploadApp(tmp)
      const fd = buildFormData(
        {
          workflowId: wfId,
          name: 'leaf-evil',
          repoUrl: remoteUrlFor(bare),
          inputs: { topic: 'x', refs: '' },
        },
        [['refs', 'pwn.txt', 'pwned']],
      )
      const res = await postMultipart(app, fd)
      // Never a 5xx / escape; the writer renames around the leaf symlink.
      expect(res.status).toBeLessThan(500)
      // Decisive: the dangling symlink's outside target was NOT created through it.
      expect(existsSync(outsideTarget)).toBe(false)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})

// ---------------------------------------------------------------------------
// Unit: launchTestTask honors `preResolvedSource` — the URL is resolved EXACTLY ONCE
// (F3) and a credentialed URL is persisted redacted (F4). Both are proven via a
// BOGUS/credentialed URL that would FAIL if launchTestTask tried to clone it: because
// preResolvedSource short-circuits resolution, the launch succeeds and never
// touches the network.
// ---------------------------------------------------------------------------
describe('RFC-107 — launchTestTask preResolvedSource (resolve-once + redaction)', () => {
  async function unitSetup() {
    const tmp = makeTempDir('aw-rfc107-unit-')
    const appHome = join(tmp, 'home')
    mkdirSync(appHome, { recursive: true })
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const db = createInMemoryDb()

    const realRepo = join(tmp, 'real')
    mkdirSync(realRepo, { recursive: true })
    git('init', '-b', 'main', realRepo)
    git('-C', realRepo, 'config', 'user.email', 't@t.test')
    git('-C', realRepo, 'config', 'user.name', 't')
    writeFileSync(join(realRepo, 'README.md'), '# r\n')
    git('-C', realRepo, 'add', '.')
    git('-C', realRepo, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')

    const stubOpencode = makeStubOpencode(tmp)
    await createRuntime(runtimeRegistryPersistence(db), {
      name: VALID_OPENCODE_RUNTIME,
      protocol: 'opencode',
      model: 'openai/gpt-5.6',
      binaryPath: stubOpencode,
    })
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
      runtime: VALID_OPENCODE_RUNTIME,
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
      } as never,
    })
    return { appHome, db, realRepo, stubOpencode, wf }
  }

  test(
    'credentialed URL never cloned (resolve-once) and persisted redacted (F3 + F4)',
    async () => {
      const { appHome, db, realRepo, stubOpencode, wf } = await unitSetup()
      const taskId = 'task-rfc107-unit'
      // A real worktree built from the real repo so the scheduler can run.
      const wt = await materializeWorktree({
        repoPath: realRepo,
        baseBranch: 'main',
        taskId,
        appHome,
      })
      expect(wt.earlyError).toBeNull()

      // This URL is unreachable + carries credentials. If launchTestTask resolved it,
      // the clone would fail. It must NOT: preResolvedSource short-circuits the
      // single repo (index 0).
      const credentialedUrl = 'https://user:s3cr3t@example.invalid/repo.git'
      const task = await launchTestTask(
        { workflowId: wf.id, name: 'unit', repoUrl: credentialedUrl, inputs: { topic: 'hi' } },
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: [stubOpencode],
          awaitScheduler: true,
          preResolvedSource: {
            repoPath: repoRef(realRepo),
            baseBranch: 'main',
            repoUrl: credentialedUrl,
            cachedRepoId: null,
            pathFetchError: null,
            ffWarnings: [],
          },
          preCreatedWorktree: {
            taskId,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
            baseCommit: wt.baseCommit,
            cleanup: { kind: 'linked-worktree', provenance: wt.cleanup! },
          },
        },
      )
      // Launch succeeded ⟹ the unreachable URL was never cloned (resolved once).
      expect(task.status).not.toBe('failed')
      // F4: persisted repoUrl is redacted — no cleartext credential in the DB.
      expect(task.repoUrl ?? '').not.toContain('s3cr3t')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})

// ---------------------------------------------------------------------------
// Source anchor —— 这一抬起来的能力不能悄悄退回去：老那条「只支持本地 repoPath」的硬拒
// 已经没有了，而**成功与 earlyError 两条交接消费的是同一份物化空间**。
//
// **RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）改锚**：编排主体从
// `services/multipartTaskStart.ts` 迁到了**根启动内核**——那条路由改走与 PostgreSQL 共用的
// 启动参与者，`multipartTaskStart.ts` 整份删除。全部原断言原样作用于新址：内核里
// `workspace.prepare(...)` 一次物化，成功那支写上传物 + 回填 `inputs[]`，
// `earlyError` 那支跳过写盘直接落一行 failed 任务——**同一份 `preparedWorkspace`**。
// 路由侧仍然保持零自解析（负锁两文件同断）。
// ---------------------------------------------------------------------------
describe('RFC-107 — source anchors', () => {
  test(
    'route no longer hard-refuses url uploads, and both handoffs consume one materialized space',
    () => {
      const kernel = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'task-execution',
          'application',
          'launch',
          'rootTaskLaunch.ts',
        ),
        'utf8',
      )
      const routeSrc = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'task-execution',
          'inbound',
          'http',
          'taskRoutes.ts',
        ),
        'utf8',
      )
      expect(kernel).not.toContain(
        'multipart uploads currently require launching with a local repoPath',
      )
      expect(kernel).not.toContain('if (startInput.repoUrl) {')
      // 一次物化、两条交接：写上传物那支与 earlyError 那支读的都是同一个 `preparedWorkspace`，
      // 内核**不得**自己再解析一次。
      const application = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'task-execution',
          'application',
          'launch',
          'launchTask.ts',
        ),
        'utf8',
      )
      expect(kernel).toContain('return await launchTask({')
      expect(kernel).toContain(
        'return await (input.internal?.workspace ?? dependencies.workspace).prepare(',
      )
      expect(application.match(/workspace = await ports\.prepare\(context\)/g)).toHaveLength(1)
      expect(application).toContain('ports.applyUploads(context, workspace, inputs)')
      expect(application).toContain('ports.admit(context, workspace, inputs)')
      expect((kernel.match(/preparedWorkspace\.earlyError/g) ?? []).length).toBeGreaterThanOrEqual(
        2,
      )
      for (const s of [kernel, routeSrc]) {
        expect(s).not.toContain('preResolvedSource: resolvedSource')
        expect(s).not.toContain('resolveRepoSourceSingle(')
      }
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})
