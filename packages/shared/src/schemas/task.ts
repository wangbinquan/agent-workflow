// Task schemas. Mirrors design.md §3 (tasks table) + plan.md P-1-14.

import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'
import { hasQueryCredential, isFileSchemeUrl } from '../git-url'
import { WebhookTaskSourceLinkSchema } from '../webhookTaskSourceLink'
import { InjectedMemorySnapshotSchema } from './memory'
import { PlannedDirectoryNodeSchema } from './repoGroup'
import { OwnerIdentitySchema } from './user'
import { RepositoryPublicationReceiptSchema } from './repositoryTransport'

export const TASK_STATUS = [
  'pending',
  'running',
  'done',
  'failed',
  'canceled',
  'interrupted',
  // RFC-005: at least one review node in the task is waiting on human decision.
  // Derived from node_runs; does NOT count against maxConcurrentNodes (idle).
  'awaiting_review',
  // RFC-023: at least one clarify node in the task is waiting on user answers.
  // Has HIGHER priority than awaiting_review at the task level: when both
  // states coexist, recomputeTaskStatus reports awaiting_human (agent actively
  // blocked on input vs. user reviewing finished output).
  'awaiting_human',
] as const
export const TaskStatusSchema = z.enum(TASK_STATUS)
export type TaskStatus = z.infer<typeof TaskStatusSchema>

/**
 * RFC-037: user-supplied display name captured at launch time. Required for
 * all new tasks. Trimmed; 1..255 chars after trim. Persisted in `tasks.name`.
 * Migration 0021 backfills historical rows from `workflows.name` (fallback:
 * `task-{shortId}`).
 */
export const TASK_NAME_MAX = 255
export const TaskNameSchema = z
  .string()
  .trim()
  .min(1, 'name is required (1..255 chars after trim)')
  .check(utf16MaxLength(TASK_NAME_MAX, `name must be ≤ ${TASK_NAME_MAX} chars`))

/** RFC-320 — keep a schema-level fail-closed ratchet in addition to the raw
 * route gate. `never` preserves the output contract: successful parses cannot
 * materialize either retired key. */
const ClientOwnedGitIdentityFieldSchema = z.custom<never>(
  () => false,
  'task-git-identity-client-owned',
)

/**
 * RFC-066: maximum repos per multi-repo task. Hard cap to bound the
 * concurrent `git worktree add` work and submodule init storm. 8 covers all
 * realistic cross-repo workflows we've seen; raising it later only requires
 * touching this constant.
 */
export const MULTI_REPO_MAX = 8

/**
 * RFC-165: task execution-space kind.
 * - 'local'    — legacy path-mode tasks only (mode retired by RFC-165; kept for
 *                historical rows, never written for new launches).
 * - 'remote'   — URL mode: cached mirror clone + per-task worktree.
 * - 'scratch'  — RFC-165 temporary space: the workspace IS a fresh git repo
 *                (empty root commit); no source repo, no remote.
 * - 'internal' — framework-internal launches (fusion) via the service-level
 *                `internalSource` dep; unreachable from the public wire.
 * - 'inherited' — RFC-243 child execution running inside its parent's
 *                call-node iso worktree; the task does not own its disk space
 *                (delete/GC skip worktree removal). Service-level only.
 */
export const SPACE_KINDS = ['local', 'remote', 'scratch', 'internal', 'inherited'] as const
export const SpaceKindSchema = z.enum(SPACE_KINDS)
export type SpaceKind = z.infer<typeof SpaceKindSchema>

/**
 * RFC-075: optional working branch name captured at launch. Applies to every
 * repo in a multi-repo task. Loose validation here only catches the obvious
 * illegal shapes early so the launcher can show a field error; the
 * authoritative check is `git check-ref-format --branch <name>` run inside
 * util/git at materialize time (rejects with `working-branch-invalid`).
 */
export const WORKING_BRANCH_MAX = 255
// Conservative subset of git's ref-format rules: no whitespace / control
// chars / `~^:?*[\`, no `..`, no `@{`, no leading or trailing `/`, no `//`,
// not `@` alone, no leading/trailing `.`, not ending in `.lock`.
const WORKING_BRANCH_ILLEGAL =
  // eslint-disable-next-line no-control-regex
  /[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|^\/|\/$|\/\/|\.lock$|^@$|^\.|\.$/
export function isLooseValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > WORKING_BRANCH_MAX) return false
  return !WORKING_BRANCH_ILLEGAL.test(name)
}

// RFC-248 T32: `StartTaskRepoSchema` / `StartTaskRepo` 已删除——它们只服务于
// 退役的 `repos[]` 数组项。单仓来源的字段规则仍由下面的 `refineRepoSourceFields`
// 直接作用在顶层 body 上；多仓来源是 `repoGroupId`，其显式目录树形状归
// `schemas/repoGroup.ts` 的 `RepoGroupNodeInputSchema`。

/**
 * RFC-204 — per-repo-source rules defined ONCE and reused by both
 * `StartTaskRepoSchema` entries and the legacy top-level fields so they cannot
 * drift:
 *   - `repoUrl` ⊕ `cachedRepoId` (`requireSource` adds "never neither")
 *   - a `repoUrl` carrying a query-string credential is REJECTED, not sealed:
 *     `parseGitUrl` keeps the query in `parsed.path`, so it would leak into the
 *     cache slug → `local_path` → worktree paths, and into `url_hash`. Refusing
 *     it at the door is what lets us leave `canonicalForHash` (and every
 *     existing cache key) untouched.
 */
export function refineRepoSourceFields(
  value: { repoUrl?: string | undefined; cachedRepoId?: string | undefined },
  ctx: z.RefinementCtx,
  opts: { requireSource: boolean },
): void {
  const hasUrl = typeof value.repoUrl === 'string' && value.repoUrl.length > 0
  const hasId = typeof value.cachedRepoId === 'string' && value.cachedRepoId.length > 0
  if (hasUrl && hasId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'repo-source-conflict',
      path: ['cachedRepoId'],
    })
    return
  }
  if (!hasUrl && !hasId) {
    if (opts.requireSource) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'start-task-source-required',
        path: ['repoUrl'],
      })
    }
    return
  }
  if (hasUrl && hasQueryCredential(value.repoUrl as string)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'repo-url-query-credential',
      path: ['repoUrl'],
    })
  }
  // RFC-287 G5 —— `file://` **从此不是可运行的来源**，按非法参数处理。
  //
  // 为什么在这里拒而不是在 `startTask` / `resolveCachedRepo`：那两处是内部服务
  // 入口，HTTP 路由与大量夹具共用同一个函数，在那里拒会把「内部通道」一起掐掉。
  // 本函数是**公共面**的解析点（JSON 启动、multipart 启动、定时任务 payload
  // 都经它），而内部服务层直接构造 spec 天然绕开——内外通道的天然分界就在这儿，
  // 不需要新造一个旁路开关。
  //
  // 为什么必须拒：`file://` 指向的是 daemon 本机的一个目录，它没有「远端」这层
  // 语义——上一个任务在本地提交但没推的内容，会成为下一个任务的基线，于是「所有
  // 任务都基于远端」这条前提被悄悄破坏。存量行**不 grandfather**：启动时一律拒。
  if (hasUrl && isFileSchemeUrl(value.repoUrl as string)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'repo-url-file-scheme-unsupported',
      path: ['repoUrl'],
    })
  }
}

/**
 * RFC-066: one row of `task_repos`, returned as `Task.repos[i]`. Single-repo
 * tasks have a 1-element array mirroring `Task.repoPath` / `worktreePath` /
 * `baseBranch` / `branch` / `baseCommit` / `repoUrl`. Multi-repo tasks have
 * N entries (sorted by `repoIndex`); `Task.*` top-level columns mirror
 * `repos[0]` for legacy API compatibility.
 */
export const TaskRepoSchema = z.object({
  /** 0..N-1; entry at index 0 is the "primary" repo (mirrors Task.* columns). */
  repoIndex: z.number().int().nonnegative(),
  repoPath: z.string(),
  /** RFC-024 redacted; null for path-mode entries. */
  repoUrl: z.string().nullable(),
  /**
   * RFC-204: cached mirror this entry came from — drives relaunch + repo memory
   * scope. `.default(null)` (same idiom as `workingBranch` below) so pre-RFC-204
   * rows and fixtures keep parsing.
   */
  cachedRepoId: z.string().nullable().default(null),
  baseBranch: z.string(),
  branch: z.string(),
  /**
   * RFC-075: user-specified working branch for this repo (mirrors
   * `task_repos.working_branch`). Null when the task did not specify one — in
   * that case `branch` is the framework default `agent-workflow/{taskId}`.
   * When set, `branch === workingBranch`.
   */
  workingBranch: z.string().nullable().default(null),
  baseCommit: z.string().nullable(),
  worktreePath: z.string(),
  /**
   * Sub-directory basename inside `Task.worktreePath` for multi-repo tasks
   * (`utils` / `utils-2` / `utils-3` after auto-suffix collision resolution).
   * Empty string for single-repo tasks where `Task.worktreePath` is the repo
   * worktree itself.
   */
  worktreeDirName: z.string(),
  /**
   * RFC-248: 相对任务根的挂载路径；'' = 挂根。**取代** `worktreeDirName` 成为
   * 规范的仓 key（文本 diff 分段头 / 结构化 diff id 前缀 / 扇出 shard_key 三处
   * 同源）。`.default('')` 让 RFC-248 之前的夹具继续解析——存量多仓是平铺布局，
   * migration 已把 basename backfill 进来，两者取值一致。
   */
  mountPath: z.string().default(''),
  /** RFC-248 D17: '' = 整仓；否则该成员是 sparse 检出（只有这个子目录落盘）。 */
  subdir: z.string().default(''),
  /** RFC-248 D11: 只读成员不快照 / 不进 diff / 不参与自动提交推送。 */
  readonly: z.boolean().default(false),
  /**
   * RFC-248 AC-19: 只读成员被**丢弃**的改动处数。null = 从未检查（可写成员 /
   * 存量任务）；0 = 检查过且干净；N>0 = 有 N 处改动没被提交推送。
   *
   * 框架不在文件系统层面阻止写入只读成员，所以「agent 改了但什么都没推」是
   * 真实可能的。任务详情据此在那个成员旁边给出提示，而不是让它静默。
   */
  readonlyDirtyCount: z.number().int().nonnegative().nullish().default(null),
  /** RFC-034: post-`worktree add` submodule init telemetry per repo. */
  hasSubmodules: z.boolean().nullable(),
  submoduleInitOk: z.boolean().nullable(),
  submoduleInitError: z.string().nullable(),
})
export type TaskRepo = z.infer<typeof TaskRepoSchema>

/** Full task row as returned by GET /api/tasks/:id. */
/**
 * RFC-145 — `node_runs.failure_code` (migration 0077): the machine-readable
 * failure taxonomy that used to live as errorMessage PREFIXES parsed by
 * `decideEnvelopeFollowup`'s order-sensitive startsWith chain. The runner now
 * declares the code at each stamp point. The historical envelope-protocol
 * producer domain remains the narrow `FOLLOWUP_FAILURE_CODES` 7-value union;
 * `FOLLOWUP_POLICY` (shared/prompt.ts) projects only that union onto the
 * 6-value render reason. The persisted/API field accepts historical strings,
 * while only the current producer list is emitted by new code.
 *
 * NULL = this row carries no machine-readable failure shape (the common case:
 * most failures are not follow-up-able). errorMessage remains human-readable
 * breadcrumbs only — a source guard forbids machine reads of it.
 *
 * Like RERUN_CAUSES this is a plain nullable TEXT column — the enum is
 * enforced at the TypeScript boundary, not by SQLite.
 */
export const FOLLOWUP_FAILURE_CODES = [
  /** No <workflow-output> envelope in stdout (incl. the output-null defensive branch). */
  'envelope-missing',
  /** Both <workflow-clarify> and <workflow-output> present outside ask-back mode. */
  'clarify-and-output-both',
  /** Clarify envelope present but unparseable — only the `clarify-questions-*`
   *  validator-code family (D8: `clarify-options-*` and other codes stay
   *  unstructured; today's router gives them NO follow-up). */
  'clarify-questions-malformed',
  /** Clarify channel ACTIVE but the agent produced output / both / neither. */
  'clarify-required',
  /** Clarify channel STOPPED but the agent produced another clarify. */
  'clarify-forbidden',
  /** A port opened but its close tag was missing/corrupted. */
  'envelope-port-malformed',
  /** RFC-049 port content validation failed (payload rides in
   *  port_validation_failures_json, NOT in this code). */
  'port-validation-failed',
  /**
   * RFC-306 — the agent marked a port `active="false"` that is NOT declared as a
   * branch port. Follow-up-able on purpose: the agent expressed a real intent
   * ("do not run this branch") against a port that cannot carry it, and one
   * same-session correction usually fixes it (either it picks the right port or
   * it drops the marker). The alternative — treating the port as active — would
   * run a branch the agent believed it had closed.
   */
  'branch-port-not-declared',
  /** RFC-306 — an `active` attribute whose value is neither true nor false. */
  'branch-marker-malformed',
] as const
export type FollowupFailureCode = (typeof FOLLOWUP_FAILURE_CODES)[number]

/**
 * Complete persisted/API failure domain.
 *
 * Callers that decide whether to re-prompt must use `FOLLOWUP_FAILURE_CODES`
 * (or `followupPolicyForFailure`) rather than treating every persisted code as
 * retryable.
 */
/**
 * RFC-253 — script node failures.
 *
 * They are deliberately NOT part of `FOLLOWUP_FAILURE_CODES`: a follow-up is
 * "re-prompt the model inside the same session", which has no meaning for a
 * process that either exited or did not. A script retry is always a fresh run.
 *
 * The four `retryable: false` members below are wired into the scheduler's
 * permanent-failure predicate — without that, "retry is pointless" is a comment
 * rather than a behavior (design-gate P1).
 */
export const SCRIPT_FAILURE_CODES = [
  'script-nonzero-exit',
  'script-timeout',
  'script-envelope-missing',
  'script-envelope-malformed',
  'script-port-missing',
  // RFC-306 — the script marked a port inactive that is not declared
  // `branch: true` (or wrote a non-boolean `active` value). Permanent: the
  // declaration lives in the frozen workflow definition, so another attempt
  // renders the same mismatch forever.
  'script-branch-port-not-declared',
  'script-interpreter-missing',
  'script-deps-install-failed',
  'script-spawn-failed',
  // The script should have ended (often it did, with 0), but a process of it was still running and held its output open.
  'script-process-left-running',
  // The platform ran the script and cannot say how it ended: its record or the file with the result is gone or unreadable.
  'script-result-unavailable',
  // impl-gate M5: stdout exceeded the retained window in single-port mode, so
  // the port value would be missing its head. Distinct from a crash: the
  // script succeeded, the platform simply cannot honour "the value IS stdout".
  'script-output-truncated',
] as const
export type ScriptFailureCode = (typeof SCRIPT_FAILURE_CODES)[number]

/** Script failures where another attempt cannot change the outcome. */
export const SCRIPT_PERMANENT_FAILURE_CODES: ReadonlyArray<ScriptFailureCode> = [
  'script-interpreter-missing',
  'script-deps-install-failed',
  'script-spawn-failed',
  // The same script leaves the same process behind again.
  'script-process-left-running',
  // Retrying cannot shrink the output; the author has to declare ports or emit
  // less.
  'script-output-truncated',
  // RFC-306: the branch declaration is frozen in the definition — a retry
  // re-renders the identical mismatch.
  'script-branch-port-not-declared',
]

/**
 * RFC-269 — code-host call node failures.
 *
 * Same reasoning as the script codes: not part of `FOLLOWUP_FAILURE_CODES`,
 * because "re-prompt the model in the same session" is meaningless for an HTTP
 * request that either got a response or did not. A retry is always a fresh
 * request.
 *
 * Note the split below is about whether ANOTHER ATTEMPT BY THE PLATFORM can
 * change the outcome — it is not about whether a human can fix the situation.
 * `code-host-http-error` is retryable because the fix (grant the token an
 * additional scope, create the missing MR) happens OUTSIDE the platform and a
 * later retry then succeeds; `code-host-param-missing` is permanent because
 * the input is frozen in the workflow definition and will render identically
 * forever.
 */
export const CODE_HOST_FAILURE_CODES = [
  // RFC-292 generic trigger failures. The legacy code-host-specific missing
  // code remains readable below but is no longer emitted by production.
  'trigger-context-missing',
  'trigger-context-invalid',
  'trigger-field-unavailable',
  'code-host-not-configured',
  'code-host-project-foreign',
  'code-host-project-unresolved',
  'code-host-param-missing',
  'code-host-param-invalid',
  'code-host-trigger-context-missing',
  'code-host-body-invalid',
  'code-host-path-invalid',
  'code-host-http-error',
  'code-host-redirect-refused',
  'code-host-network-error',
  'code-host-response-unreadable',
] as const
export type CodeHostFailureCode = (typeof CODE_HOST_FAILURE_CODES)[number]

/** Code-host failures where another attempt cannot change the outcome. */
export const CODE_HOST_PERMANENT_FAILURE_CODES: ReadonlyArray<CodeHostFailureCode> = [
  'trigger-context-missing',
  'trigger-context-invalid',
  'trigger-field-unavailable',
  // The workflow definition renders the same values every time.
  'code-host-param-missing',
  'code-host-param-invalid',
  'code-host-body-invalid',
  'code-host-path-invalid',
  // The task's repo / trigger provenance is frozen at launch; a retry of THIS
  // task can never acquire a trigger context or change which repo it runs on.
  'code-host-project-foreign',
  'code-host-project-unresolved',
  'code-host-trigger-context-missing',
  // The endpoint answered with a cross-host redirect; that is a property of the
  // endpoint, not of this attempt.
  'code-host-redirect-refused',
  'code-host-response-unreadable',
]

/**
 * Runtime failures outside the model envelope protocol.
 *
 * Kept as its own group rather than folded into `FOLLOWUP_FAILURE_CODES`: those
 * all carry a follow-up policy row (`FOLLOWUP_POLICY`) telling the agent how to
 * try again, and there is nothing to tell an agent whose auth was rejected.
 */
export const RUNTIME_FAILURE_CODES = [
  /**
   * claude's terminal `{type:'result', is_error:true}` — auth rejected,
   * subscription/usage limit, a gateway error from a fork. 2026-08-04 audit:
   * the driver has parsed this since RFC-242 but only `systemAgentRun` consumed
   * it, so on the business path these surfaced as `envelope-missing` ("the
   * agent produced no output envelope") AFTER burning the whole retry budget.
   */
  'runtime-result-error',
  /** A stdout/stderr persistence pump failed while the child was active. The
   *  logical turn can be retried in a fresh process without blaming the model. */
  'runtime-stream-interrupted',
  /** The runtime contradicted its native root identity without an explicit
   *  conversation-reset transition. Its outgoing resume id is unsafe. */
  'runtime-session-identity-invalid',
] as const
export type RuntimeFailureCode = (typeof RUNTIME_FAILURE_CODES)[number]

export function isTransientRuntimeFailure(
  failureCode: unknown,
): failureCode is 'runtime-stream-interrupted' | 'runtime-session-identity-invalid' {
  return (
    failureCode === 'runtime-stream-interrupted' ||
    failureCode === 'runtime-session-identity-invalid'
  )
}

export const FAILURE_CODES = [
  ...FOLLOWUP_FAILURE_CODES,
  ...RUNTIME_FAILURE_CODES,
  ...SCRIPT_FAILURE_CODES,
  ...CODE_HOST_FAILURE_CODES,
] as const
/**
 * Persisted rows from older releases may carry retired failure strings. Keep
 * the read boundary tolerant so task history remains readable; current writers
 * use the closed `FAILURE_CODES` list above, and the RFC-276 migration clears
 * retired runtime-hardening codes from live node-run state.
 */
export const FailureCodeSchema = z.string()
export type FailureCode = (typeof FAILURE_CODES)[number] | (string & {})

/** RFC-300: user-facing capability state derived from the durable workspace
 * prune tombstones. Timestamps remain backend-internal. */
export const WorkspaceStateSchema = z.enum(['available', 'pruning', 'pruned'])
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>

export const TaskSchema = z.object({
  id: z.string(),
  /** RFC-037: user-supplied display name; non-empty after migration 0021 backfill. */
  name: z.string(),
  workflowId: z.string(),
  /**
   * Display name of the referenced workflow, joined at query time. Null
   * when the workflow row was deleted (the task still survives via
   * workflowSnapshot, but we have no name to render).
   */
  workflowName: z.string().nullable(),
  /** Snapshotted workflow definition; survives later workflow edits. */
  workflowSnapshot: z.unknown().optional(),
  /**
   * RFC-109: the `workflows.version` the snapshot was taken from (or last
   * synced to). Null for legacy tasks launched before migration 0050.
   */
  workflowVersion: z.number().nullable(),
  repoPath: z.string(),
  /**
   * RFC-024: original Git URL the task was launched from (when the user picked
   * the "remote URL" tab). `null` for path-mode tasks.
   *
   * ALREADY REDACTED at write time since RFC-054 W3-4 — RFC-204 verified this
   * and added a lock. Safe to render directly; it CANNOT authenticate, so a
   * relaunch must go through `cachedRepoId`, never this value.
   */
  repoUrl: z.string().nullable(),
  /** RFC-204: cached mirror id backing this task (null for legacy/scratch rows). */
  cachedRepoId: z.string().nullable().default(null),
  worktreePath: z.string(),
  /** RFC-300: optional for rolling compatibility with older daemon payloads.
   * New backends always project it; an absent value means available. */
  workspaceState: WorkspaceStateSchema.optional(),
  /**
   * Whether this is a kind of task that a person can have go on, or have a node of run again. A group whose members take
   * turns is not, nor is one that the platform runs by a workflow of its own. The status and the workspace of the task count
   * besides. Optional for older daemons; an absent value means that it is.
   */
  canRunAgain: z.boolean().optional(),
  baseBranch: z.string(),
  branch: z.string(),
  /**
   * RFC-075: user-specified working branch (applies to every repo; per-repo
   * values live in `repos[i].workingBranch`). Null when none was specified —
   * `branch` is then the framework default `agent-workflow/{taskId}`. Detail
   * page renders this alongside `baseBranch`.
   */
  workingBranch: z.string().nullable().default(null),
  /**
   * RFC-075: when true, the framework auto-commits & pushes each writer
   * agent's final output (see RFC-075). Default false → byte-identical to
   * pre-RFC-075 behavior.
   */
  autoCommitPush: z.boolean().default(false),
  baseCommit: z.string().nullable(),
  status: TaskStatusSchema,
  inputs: z.record(z.string(), z.string()),
  maxDurationMs: z.number().int().nonnegative().nullable(),
  maxTotalTokens: z.number().int().nonnegative().nullable(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  errorSummary: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** RFC-203 T4 — machine-readable failure code of the failed node's
   *  freshest run (RFC-145 taxonomy), projected so the failure banner can
   *  render localized copy instead of the raw errorSummary token. Optional:
   *  absent on non-failed tasks and pre-RFC-203 responses. */
  failureCode: FailureCodeSchema.nullable().optional(),
  failedNodeId: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  deletedAt: z.number().int().nullable(),
  schemaVersion: z.number().int(),
  /**
   * RFC-067: per-task Git commit identity. Both NULL → daemon default
   * (legacy behavior, byte-identical to pre-RFC-067). Both set → runner
   * injects `GIT_AUTHOR_*` / `GIT_COMMITTER_*` env at opencode spawn time
   * AND startTask writes `[user]` into the worktree's `.git/config`. XOR
   * rejected at StartTaskSchema superRefine and never persisted.
   */
  gitUserName: z.string().nullable(),
  gitUserEmail: z.string().nullable(),
  /**
   * RFC-066: count of `task_repos` rows for this task. Always ≥ 1. Single
   * repo tasks have value 1 (and `repos` is a length-1 array mirroring the
   * top-level `repoPath` / `worktreePath` / `baseBranch` / `branch` /
   * `baseCommit` / `repoUrl` columns). Multi-repo tasks have value > 1, with
   * `repos` containing all entries sorted by `repoIndex` ascending. The
   * top-level columns continue to mirror `repos[0]` for legacy API callers.
   *
   * Defaulted to 1 / [] here so a Task built without them (older fixtures)
   * keeps parsing. The backend `getTask` mapper always fills in both.
   */
  repoCount: z.number().int().positive().default(1),
  /** RFC-066: per-repo detail, length == repoCount, sorted by repoIndex asc. */
  repos: z.array(TaskRepoSchema).default([]),
  /** RFC-249: frozen explicit directory tree, including pure directories. */
  spaceNodes: z.array(PlannedDirectoryNodeSchema).optional(),
  /**
   * RFC-248: 用哪个仓库组启动的（null = 单仓 / scratch）。名字是**快照**（设计
   * 门 G5）——组删掉后详情页仍渲染名字，不退化成一个悬空 id。
   *
   * 只用于溯源展示与记忆注入的 scope；布局本身已经冻结在 `repos[]` 里，所以
   * 改组不影响在跑的任务（D8）。nullish + 默认 null，让 RFC-248 之前的夹具
   * 继续解析。
   */
  repoGroupId: z.string().nullish().default(null),
  repoGroupName: z.string().nullish().default(null),
  /**
   * RFC-159: the `scheduled_tasks` id that auto-launched this task (null =
   * manually launched). Lets the UI link a task back to its schedule; a
   * schedule's run history is `GET /api/tasks?scheduledTaskId=`. Optional (like
   * `openAlertCount`) so fixtures predating RFC-159 keep parsing; the backend
   * mapper always populates it (null = manual).
   */
  scheduledTaskId: z.string().nullable().optional(),
  /** RFC-164: owning workgroup id (durable soft link; NULL = not a workgroup task). */
  workgroupId: z.string().nullable().optional(),
  /**
   * RFC-164 follow-up: the owning workgroup's display name, read from the task's
   * OWN frozen `workgroup_config_json` (same task-scoped source the list uses —
   * see `TaskSummary.workgroupName`), NOT a live join on the workgroups resource.
   * NULL for non-workgroup tasks / corrupt config. The detail page shows this
   * display snapshot but links by `workgroupId`, avoiding both mutable-name
   * identity and the internal `__workgroup_host__` anchor workflow.
   */
  workgroupName: z.string().nullable().optional(),
  /**
   * RFC-175 (§2): the workgroup task's frozen `goal`, read from the task's OWN
   * `workgroup_config_json` (same task-scoped, RFC-099-safe source as
   * `workgroupName` — NOT a live join). NULL for non-workgroup tasks. Powers
   * "relaunch" pre-filling the workgroup prompt; never enters any agent prompt.
   */
  goal: z.string().nullable().optional(),
  /**
   * RFC-175 (§2e): the launching agent's stable `agents.id` (see
   * `tasks.source_agent_id`). NULL for non-agent tasks and for agent tasks
   * launched before migration 0091 (not backfilled). Lets "relaunch" carry an
   * `expectedAgentId` OCC guard for post-migration agent tasks.
   */
  sourceAgentId: z.string().nullable().optional(),
  /**
   * RFC-165: execution-space kind. Defaulted to 'remote' so fixtures predating
   * migration 0085 keep parsing; the backend mapper always populates it.
   */
  spaceKind: SpaceKindSchema.default('remote'),
  /**
   * RFC-243: parent linkage for node-invoked child executions. `parentTaskId`
   * = the invoking task, `parentNodeRunId` = the launching call node_run,
   * `invocationDepth` = chain depth (root 0). All optional/defaulted so older
   * daemons' payloads and legacy fixtures keep parsing; `ref_closure_json`
   * deliberately has NO wire field (never serialized).
   */
  parentTaskId: z.string().nullable().optional(),
  parentNodeRunId: z.string().nullable().optional(),
  invocationDepth: z.number().int().nonnegative().optional(),
  /**
   * RFC-165/RFC-223: launch-time source agent name for display only. Identity
   * and links use `sourceAgentId`; NULL for workflow / workgroup tasks.
   */
  sourceAgentName: z.string().nullable().optional(),
  /**
   * RFC-304: set ⇒ this task materializes one code-capability round. It is the
   * discriminator `taskExecutionKind` reads, so it MUST reach the wire: the
   * frontend calls that same function, and a row that arrives without this
   * field reads as a plain workflow task and gets a workflow subject link to a
   * synthesized host nobody authored.
   */
  codeRoundId: z.string().nullable().optional(),
  /**
   * RFC-310: stable owning Case for a digital-employee OS execution. Optional
   * keeps rolling compatibility; task summaries intentionally omit it.
   */
  digitalEmployeeCaseId: z.string().nullable().optional(),
  /**
   * RFC-298: the single safe navigation target derived from frozen webhook
   * context for the detail response. Optional keeps rolling compatibility
   * with older daemons; list/summary schemas deliberately do not expose it.
   */
  webhookSourceLink: WebhookTaskSourceLinkSchema.nullable().optional(),
})
export type Task = z.infer<typeof TaskSchema>

/** Compact task entry for list pages. */
export const TaskSummarySchema = z.object({
  id: z.string(),
  /** RFC-037: user-supplied display name. */
  name: z.string(),
  workflowId: z.string(),
  /** Joined display name (null when the workflow row no longer exists). */
  workflowName: z.string().nullable(),
  repoPath: z.string(),
  /** RFC-024: provenance URL; null for path-mode tasks. Already redacted at write (RFC-054 W3-4). */
  repoUrl: z.string().nullable(),
  /** RFC-204: cached mirror id backing this task (null for legacy/scratch rows). */
  cachedRepoId: z.string().nullable().default(null),
  status: TaskStatusSchema,
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  errorSummary: z.string().nullable(),
  /** RFC-203 T4 — see TaskSchema.failureCode. */
  failureCode: FailureCodeSchema.nullable().optional(),
  /**
   * RFC-066: surfaced in list view so the UI can render a "N repos" chip
   * without joining `task_repos`. Always ≥ 1. Defaulted to 1 so older
   * fixtures keep parsing.
   */
  repoCount: z.number().int().positive().default(1),
  /**
   * RFC-108 T22: count of OPEN lifecycle_alerts for this task, so the list can
   * render a "stuck" badge without a per-row fetch. Optional (the single-task
   * serializers omit it; only the list query populates it) — the UI treats
   * undefined as 0.
   */
  openAlertCount: z.number().int().nonnegative().optional(),
  /** RFC-159: `scheduled_tasks` id that launched this task (null = manual). */
  scheduledTaskId: z.string().nullable().optional(),
  /** RFC-164: owning workgroup id (durable soft link; NULL = not a workgroup task). */
  workgroupId: z.string().nullable().optional(),
  /**
   * RFC-164 follow-up: the owning workgroup's display name, read from the task's
   * OWN frozen `workgroup_config_json` (the same task-scoped source the room
   * serves), NOT a live join on the workgroups resource — so it stays inside the
   * task's membership ACL and never leaks live resource state (RFC-099). NULL for
   * non-workgroup tasks / corrupt config. The list shows this frozen label and
   * links by `workgroupId`, never by name or the internal host workflow.
   */
  workgroupName: z.string().nullable().optional(),
  /** RFC-165: execution-space kind (see TaskSchema.spaceKind). */
  spaceKind: SpaceKindSchema.default('remote'),
  /** RFC-243: parent task linkage (see TaskSchema.parentTaskId); list rows carry
   *  it so the tasks page can nest/badge child executions without extra fetches. */
  parentTaskId: z.string().nullable().optional(),
  invocationDepth: z.number().int().nonnegative().optional(),
  /** RFC-165: source agent name for single-agent tasks (null otherwise). */
  sourceAgentName: z.string().nullable().optional(),
  /**
   * RFC-177: frozen stable agent id (`tasks.source_agent_id`, RFC-175) so the
   * list subject link can resolve the agent by id — surviving a rename/reuse of
   * the name. NULL for non-agent tasks and quarantined pre-migration rows; the
   * latter render as plain text rather than linking by name.
   */
  sourceAgentId: z.string().nullable().optional(),
  /** RFC-304: code-capability round link — the list needs it for the same
   *  reason the detail does (subject classification runs on both). */
  codeRoundId: z.string().nullable().optional(),
})
export type TaskSummary = z.infer<typeof TaskSummarySchema>

/** RFC-232 — list-only owner projection; TaskSummary and WS wires stay unchanged. */
export const TaskListItemSchema = TaskSummarySchema.extend({
  ownerUserId: z.string().nullable(),
  owner: OwnerIdentitySchema.nullable(),
  /**
   * RFC-243 follow-up: number of DIRECT child executions of this row that are
   * visible to the requesting actor — one grouped query per list page, never
   * an N+1 probe. It is computed under the SAME visibility predicate as the
   * list itself (`taskVisibilityCondition`), so `childCount > 0` is exactly
   * "expanding this row will show something": the tasks page keys its expand
   * arrow off this instead of the old always-on arrow, which rendered an
   * affordance on every running/awaiting/done row and paid off in a 「无子任务」
   * dead end for the overwhelming majority that never invoked a call node.
   * List-only (`listTaskItems`); TaskSummary and the WS wires stay unchanged.
   */
  childCount: z.number().int().nonnegative().default(0),
}).strict()
export type TaskListItem = z.infer<typeof TaskListItemSchema>

/** Stable compatibility namespaces for generated task definitions; these are not catalog resources. */
export const TASK_DEFINITION_HOSTS = {
  agent: { id: '00000000000000AGENTHOST00', name: '__agent_host__' },
  workgroup: { id: '00000000000000WORKGROUP00', name: '__workgroup_host__' },
  'digital-employee': { id: '00000000000000DIGEMPHOST0', name: '__digital_employee_host__' },
  'code-round': { id: '00000000000000CODEROUND00', name: '__code_round_host__' },
} as const

export const TASK_DEFINITION_HOST_IDS: readonly string[] = Object.values(TASK_DEFINITION_HOSTS).map(
  (host) => host.id,
)

export function isTaskDefinitionHostId(id: string): boolean {
  return TASK_DEFINITION_HOST_IDS.includes(id)
}

/**
 * RFC-165: single derivation point for a task's execution subject. Route
 * guards, list badges, "launch again" deep links and the sync-workflow guard
 * all call this — do NOT scatter `workgroupId !== null` / `sourceAgentName`
 * checks elsewhere (flag-audit "kind scatter" lesson).
 */
export function taskExecutionKind(t: {
  workgroupId?: string | null
  sourceAgentName?: string | null
  codeRoundId?: string | null
  workflowId?: string | null
}): 'code-round' | 'workgroup' | 'agent' | 'digital-employee' | 'workflow' {
  // RFC-304: checked FIRST because it is the most specific claim a row can
  // make. A code-round task also carries a synthesized workflow snapshot, so
  // falling through to the `workflow` default would misread it as an ordinary
  // workflow task — and that default is silent: buildExecutionOutcome would
  // then look for `output` nodes the synthesized snapshot does not have and
  // report `done` with empty outputs.
  if (t.codeRoundId != null && t.codeRoundId !== '') return 'code-round'
  if (t.workgroupId != null && t.workgroupId !== '') return 'workgroup'
  if (t.sourceAgentName != null && t.sourceAgentName !== '') return 'agent'
  if (t.workflowId === TASK_DEFINITION_HOSTS['digital-employee'].id) return 'digital-employee'
  return 'workflow'
}

/** RFC-217 G4 — the ONE workgroup-task discriminator (thin veneer over taskExecutionKind). */
export function isWorkgroupTask(t: { workgroupId?: string | null }): boolean {
  return taskExecutionKind(t) === 'workgroup'
}

/**
 * POST /api/tasks body.
 *
 * RFC-024: `repoPath` and `repoUrl` are mutually exclusive but exactly one
 * is required. `baseBranch` is only required in path mode (preserves legacy
 * launcher behavior); in URL mode the optional `ref` is used instead (falls
 * back to the cached repo's default branch on the server).
 */
const StartTaskFieldsSchema = z.object({
  workflowId: z.string().min(1),
  /**
   * RFC-037: user-supplied display name. Required, trimmed, 1..255 chars.
   * Empty / whitespace-only / overlong → 422. No server fallback.
   */
  name: TaskNameSchema,
  /**
   * RFC-165: temporary-space launch. When true the task gets a fresh
   * `git init` scratch repo (empty root commit) as its workspace — no
   * source repo. Mutually exclusive with every repo-source field AND with
   * `workingBranch` / `autoCommitPush` (no remote to push to); enforced in
   * superRefine.
   */
  scratch: z.boolean().optional(),
  /** RFC-024: remote Git URL (SSH / HTTP(S) / file://). Triggers clone-or-reuse. */
  repoUrl: z.string().min(1).optional(),
  /** RFC-204: legacy single-repo counterpart of `repos[].cachedRepoId`. XOR with `repoUrl`. */
  cachedRepoId: z.string().min(1).optional(),
  /** RFC-024: branch / tag / commit to check out from the cached repo. Optional. */
  ref: z.string().min(1).optional(),
  inputs: z.record(z.string(), z.string()).default({}),
  /** Limits of this one task. Without them it has none. */
  maxDurationMs: z.number().int().nonnegative().optional(),
  maxTotalTokens: z.number().int().nonnegative().optional(),
  /**
   * RFC-175 (§2c): immediate-submit-only OCC guard. When present, `startTask`
   * rejects (409 `workflow-version-mismatch`) if the workflow it snapshots has
   * a different `workflows.version` — so a relaunch that normalized inputs
   * against version N can't silently store them into a concurrently-PUT N+1.
   * NEVER persisted into a scheduled task (§2d: added as an immediate-POST
   * overlay, not via buildLaunchBody; the scheduled payload schema rejects it).
   */
  expectedWorkflowVersion: z.number().int().optional(),
  /**
   * RFC-036 / RFC-099 — initial task users besides the launcher (the
   * launcher is recorded as owner automatically). RFC-099 removed the
   * per-node `assignments` field — POST /api/tasks now rejects payloads
   * still carrying it with 422 `assignments-removed`.
   */
  collaboratorUserIds: z.array(z.string().min(1)).optional(),
  gitUserName: ClientOwnedGitIdentityFieldSchema.optional(),
  gitUserEmail: ClientOwnedGitIdentityFieldSchema.optional(),
  /**
   * RFC-248: 用一个仓库组作为执行空间。与 `scratch` / 单仓字段 / `sourceTaskId`
   * 互斥。服务端展平该组（深度 ≤ 5、展平 ≤ 32）后按布局物化。
   *
   * 这是**唯一**的多仓入口——RFC-066 的 `repos[]` 已在 T32 退役（顶层 `repos`
   * 进 `RETIRED_START_TASK_KEYS`，422 硬拒，不做静默剥除）。
   */
  repoGroupId: z.string().min(1).optional(),

  /**
   * RFC-248（设计门二轮 H9）——**重启**：按另一个任务**冻结的**仓库快照
   * （`task_repos` 的 mount_path / subdir / readonly / cached_repo_id / ref）
   * 重建执行空间，**不读当前的组定义**。
   *
   * 为什么不复用 `repoGroupId` 重启：组是可变的、也可能已被删除。用当前组
   * 重启会静默换掉布局（甚至直接 404），而重启的语义是「再跑一次刚才那个」。
   * 与 `scratch` / 单仓字段 / `repoGroupId` 互斥。
   */
  sourceTaskId: z.string().min(1).optional(),
  /** RFC-702 重新发起的原任务。允许更换执行空间，不改变冻结布局的选择。 */
  relaunchFromTaskId: z.string().min(1).optional(),
  /**
   * RFC-075 — optional working branch name. Applies to every repo in a
   * multi-repo task. When set, the worktree is checked out on this branch
   * (replacing the default `agent-workflow/{taskId}`), branched off the
   * remote-latest base; an existing branch is reused + base merged in.
   * Omitted → legacy isolation branch, byte-for-byte unchanged.
   */
  workingBranch: z.string().min(1).check(utf16MaxLength(WORKING_BRANCH_MAX)).optional(),
  /**
   * RFC-075 — when true, after each writer agent emits its final output the
   * framework commits all changes (LLM-summarized message) and pushes to
   * the working branch (or the isolation branch when no working branch was
   * set). Default false → no commit/push, legacy behavior.
   */
  autoCommitPush: z.boolean().optional(),
})

const refineTaskStartOptions = (
  value: Omit<z.infer<typeof StartTaskFieldsSchema>, 'workflowId'>,
  ctx: z.RefinementCtx,
) => {
  const hasLegacyUrl = typeof value.repoUrl === 'string' && value.repoUrl.length > 0
  // RFC-204: the legacy single-repo source can now also be a cached-mirror id.
  const hasLegacyCachedId = typeof value.cachedRepoId === 'string' && value.cachedRepoId.length > 0
  const hasLegacy = hasLegacyUrl || hasLegacyCachedId
  // RFC-248: 多仓改由 repoGroupId 表达（`repos[]` 已退役并进硬拒清单）。
  const hasGroup = typeof value.repoGroupId === 'string' && value.repoGroupId.length > 0
  // RFC-248 H9: 重启按冻结快照重放，也是一种「空间来源」。
  const hasSourceTask = typeof value.sourceTaskId === 'string' && value.sourceTaskId.length > 0
  const hasRepos = hasGroup || hasSourceTask

  // RFC-204: same url ⊕ id + query-credential rules the repos[] entries get.
  // requireSource:false — "at least one source" is decided below vs scratch/group.
  refineRepoSourceFields(value, ctx, { requireSource: false })

  // RFC-165: scratch ⊕ every repo source. A scratch task has no source repo,
  // no ref, no remote — so workingBranch / autoCommitPush are meaningless
  // and rejected too (schema layer of the two-layer ban; UI hides them).
  if (value.scratch === true) {
    if (hasLegacy || hasRepos || (typeof value.ref === 'string' && value.ref.length > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'scratch-source-conflict',
        path: ['scratch'],
      })
      return
    }
    if (value.workingBranch !== undefined || value.autoCommitPush !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'scratch-remote-only-option',
        path: [value.workingBranch !== undefined ? 'workingBranch' : 'autoCommitPush'],
      })
      return
    }
    return // scratch body is complete — repo-source rules below don't apply.
  }

  // RFC-248（实现门 P2）：组 / 冻结快照来源下，顶层 `ref` 是**无效**的——
  // 每个成员的 ref 来自组定义或冻结快照，materialize 用的是那些，顶层这个会
  // 被**静默忽略**。API 调用方以为自己换了分支，实际跑在别的 ref 上；显式拒
  // 比静默忽略好。
  if (hasRepos && typeof value.ref === 'string' && value.ref.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'start-task-ref-not-applicable',
      path: ['ref'],
    })
    return
  }

  // RFC-248 H9: 组 ↔ 冻结快照互斥——两者都给无法判断该用哪个布局。
  if (hasGroup && hasSourceTask) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'start-task-source-conflict',
      path: ['sourceTaskId'],
    })
    return
  }

  // RFC-248: 单仓 ↔ 仓库组互斥。给了两个 → 拒（调用方必须挑一个）。
  if (hasLegacy && hasRepos) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'start-task-source-conflict',
      path: ['repoGroupId'],
    })
    return
  }

  // RFC-165/248: 三态之一必须给——scratch / 单仓 / 仓库组。
  if (!hasLegacy && !hasRepos) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'start-task-source-required',
      path: ['repoGroupId'],
    })
    return
  }

  // RFC-075: loose working-branch format check. Authoritative validation is
  // `git check-ref-format --branch` at materialize time; this catches the
  // obvious illegal shapes (whitespace, `..`, leading/trailing `/`, etc.)
  // before we even spawn git.
  if (typeof value.workingBranch === 'string') {
    const wb = value.workingBranch.trim()
    if (wb.length === 0 || !isLooseValidBranchName(wb)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'working-branch-invalid',
        path: ['workingBranch'],
      })
    }
  }
}

export const StartTaskSchema = StartTaskFieldsSchema.superRefine(refineTaskStartOptions)
/** Execution-internal options; the subject is supplied separately by the launch port. */
export const TaskStartOptionsSchema = StartTaskFieldsSchema.omit({ workflowId: true }).superRefine(
  refineTaskStartOptions,
)
export type TaskStartOptions = z.infer<typeof TaskStartOptionsSchema>
export type StartTask = z.infer<typeof StartTaskSchema>

/**
 * RFC-165: the space-field subset of a launch body. `applySpaceFields` is the
 * single assembly point for every service-level candidate builder
 * (startWorkgroupTask / startAgentTask) — a schema-only change cannot silently
 * drop a space field again (RFC-125 lesson, workgroup candidate incident F2).
 */
export interface LaunchSpaceFields {
  scratch?: boolean
  repoUrl?: string
  /**
   * RFC-204 — MUST be carried and stamped: agent / workgroup launches assemble
   * their candidate through `applySpaceFields`, so a field only added to the
   * schemas would be silently dropped and "reuse a cached repo" would fail with
   * `start-task-source-required` in exactly those two modes.
   */
  cachedRepoId?: string
  ref?: string
  /** RFC-248: 用仓库组作为执行空间（取代已退役的 `repos[]`）。 */
  repoGroupId?: string
  sourceTaskId?: string
  relaunchFromTaskId?: string
}

export function applySpaceFields<T extends Record<string, unknown>>(
  candidate: T,
  body: LaunchSpaceFields,
): T & LaunchSpaceFields {
  return {
    ...candidate,
    ...(body.scratch !== undefined ? { scratch: body.scratch } : {}),
    ...(body.repoUrl !== undefined ? { repoUrl: body.repoUrl } : {}),
    ...(body.cachedRepoId !== undefined ? { cachedRepoId: body.cachedRepoId } : {}),
    ...(body.ref !== undefined ? { ref: body.ref } : {}),
    ...(body.repoGroupId !== undefined ? { repoGroupId: body.repoGroupId } : {}),
    ...(body.relaunchFromTaskId !== undefined
      ? { relaunchFromTaskId: body.relaunchFromTaskId }
      : {}),
    ...(body.sourceTaskId !== undefined ? { sourceTaskId: body.sourceTaskId } : {}),
  }
}

/**
 * RFC-165: raw-key rejection for retired path-mode fields. StartTaskSchema is
 * a non-strict zod object — unknown keys are silently stripped, so a mixed
 * old/new body like `{scratch:true, repoPath:"…"}` would silently degrade to
 * a scratch launch instead of failing. Every public entrance (JSON, multipart,
 * agent/workgroup launch, scheduled create/update/fire/run-now) MUST call this
 * on the RAW body before zod parsing and 422 on a non-null result. Precedent:
 * the `assignments` raw-key reject in routes/tasks.ts (RFC-099).
 *
 * Returns the offending key path (e.g. `repoPath`, `repos[2].baseBranch`) or
 * null when the body is clean.
 */
/**
 * RFC-248 D3/设计门一轮 G1 —— 顶层 `repos` 加进退役清单。
 *
 * 这不是洁癖，是**安全网**：`StartTaskSchema` 是非 strict zod，删掉 `repos`
 * 字段后旧客户端传它会被**静默剥除**，然后任务在**错误的工作区**里跑起来并
 * 返回 200。多仓改由 `repoGroupId` 表达（布局、ref、只读、嵌套都在组定义里，
 * wire 上的裸数组表达不了）。
 */
export const RETIRED_START_TASK_KEYS = [
  'repoPath',
  'baseBranch',
  'fetchBeforeLaunch',
  'repos',
  // RFC-320: commit identity is server-owned account state. Keep these in the
  // raw-key gate because the public zod objects intentionally strip unknowns.
  'gitUserName',
  'gitUserEmail',
] as const

export function rejectRetiredStartTaskKeys(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  for (const key of RETIRED_START_TASK_KEYS) {
    if (key in body) return key
  }
  return null
}

/** Filters for GET /api/tasks. */
export const ListTasksQuerySchema = z.object({
  status: TaskStatusSchema.optional(),
  workflowId: z.string().optional(),
  repoPath: z.string().optional(),
  limit: z.number().int().positive().max(500).default(100),
})
export type ListTasksQuery = z.infer<typeof ListTasksQuerySchema>

// -----------------------------------------------------------------------------
// node_runs — per-node execution rows. Loop iterations + multi-process fan-out
// + retries all produce additional rows of the same shape. The frontend
// detail view (P-1-18) flattens them into a status table.
// -----------------------------------------------------------------------------

export const NODE_RUN_STATUS = [
  'pending',
  'running',
  'done',
  'failed',
  'canceled',
  'interrupted',
  'skipped',
  'exhausted',
  // RFC-005: review nodes sit here until the user approves/rejects/iterates.
  'awaiting_review',
  // RFC-023: clarify nodes sit here until the user submits answers. The
  // upstream agent that produced <workflow-clarify> is still 'done' — the
  // clarify node, not the agent, is what carries this state.
  'awaiting_human',
] as const
export const NodeRunStatusSchema = z.enum(NODE_RUN_STATUS)
export type NodeRunStatus = z.infer<typeof NodeRunStatusSchema>

/**
 * RFC-098 WP-10 (audit S-25): WHY a node_run row was minted, persisted on
 * `node_runs.rerun_cause` (migration 0044) by the single mint factory
 * (backend `task-execution/application/buildNodeRunMintRecord.ts`). Before this column the scheduler's
 * injection gates had to infer the cause from proxy signals (retryIndex
 * parity, derived clarify generation), which is exactly how the crossClarify
 * "deliberately retryIndex ≥ 1" hack came to exist.
 *
 * Scheduler main-mint merge rule (RFC-098 design 对抗检视修订 #11, pinned by
 * rfc098-rerun-cause-gates.test.ts): when the scheduler mints a fresh
 * top-level agent row, the cause is derived from the freshest existing
 * top-level row (`latestExisting`) at the same (node, iteration):
 *   - undefined                          → 'initial'
 *   - done (stale, upstream advanced)    → 'stale-redispatch'
 *   - failed / interrupted / canceled
 *     / exhausted                        → 'revival'
 *   - awaiting_review / awaiting_human   → 'stale-redispatch' (stale parked
 *     row re-dispatched; the park row itself keeps its own *-park cause)
 *   - pending / running / skipped        → 'stale-redispatch' (defensive —
 *     pending top-level rows are reused, not re-minted; running rows are
 *     never co-dispatched)
 */
export const RERUN_CAUSES = [
  /** First dispatch of a node at this (iteration): no prior top-level row. */
  'initial',
  /** Fresh re-dispatch because the freshest existing row went stale
   *  (upstream advanced) — incl. stale parked awaiting_* rows. */
  'stale-redispatch',
  /** Re-mint over a terminal-failure-family latest row
   *  (failed / interrupted / canceled / exhausted) — resume / RFC-095 revival. */
  'revival',
  /** RFC-042 in-invocation process retry attempt (scheduler retry loop). */
  'process-retry',
  /** RFC-023 self-clarify answer rerun (backend collaboration/application/questions/questionDispatch.ts). */
  'clarify-answer',
  /** RFC-056 cross-clarify designer update rerun (backend collaboration/application/questions/questionDispatch.ts). */
  'cross-clarify-answer',
  /** RFC-056/059 cross-clarify questioner stop / reject / continue rerun. */
  'cross-clarify-questioner-rerun',
  /** RFC-005 review decision=iterated rerun of the source agent. */
  'review-iterate',
  /** RFC-005 review decision=rejected rerun of the source agent. */
  'review-reject',
  /** RFC-005 review node parked at awaiting_review. */
  'review-park',
  /** RFC-023 clarify node parked at awaiting_human. */
  'clarify-park',
  /** RFC-056 cross-clarify node parked at awaiting_human. */
  'cross-clarify-park',
  /** User-picked retryNode target placeholder row (task.ts). */
  'retry-node',
  /** Downstream cascade placeholder minted by retryNode (task.ts). */
  'retry-node-cascade',
  /** Fanout shard child row (task-execution fanout attempt). */
  'fanout-shard',
  /** Fanout aggregator row (task-execution fanout attempt). */
  'fanout-aggregator',
  /** Wrapper (loop / fanout / git) container fresh-mint. */
  'wrapper-init',
  /** A wrapper that had finished goes on: a node in its body is to run again (a question, a retry). */
  'wrapper-goes-on',
  /** RFC-075 commit&push container row (task-execution commitPushAttempt). */
  'commit-push',
  /** Commit&push per-session child row (scheduler genViaOpencode). */
  'commit-push-session',
  /** RFC-130 §6.2 built-in merge-conflict resolver child row (scheduler resolveMergeConflicts). */
  'merge-resolve',
  /** Virtual done row for input / output IO nodes. */
  'io-virtual',
  /**
   * RFC-306 — the row exists to RECORD that this node was not executed: every
   * inbound edge that had to be active was inactive (an upstream branch port was
   * marked `active="false"`, or an upstream node was itself skipped). The row is
   * minted `pending` and immediately transitioned to `skipped`; it carries the
   * consumed-upstream provenance so a later upstream re-run makes it stale and
   * the branch decision gets re-evaluated (the skip is reversible, not terminal
   * like `exhausted`).
   */
  'branch-skip',
  /** Cross-clarify scheduler guard rows (missing-questioner failure /
   *  persistent-stop short-circuit). */
  'cross-clarify-guard',
  /** RFC-164 workgroup leader turn (workgroupRunner). */
  'wg-leader-round',
  /** RFC-164 workgroup member assignment run (workgroupRunner). */
  'wg-assignment',
  /** RFC-164 workgroup assignment-less message-wake turn (workgroupRunner). */
  'wg-message-turn',
  /** RFC-164 free_collab completion-gate holder run (design §8.2). */
  'wg-gate',
  /** RFC-187 §3-3 — a workgroup host-turn PROTOCOL retry (envelope/wg-json slip,
   *  attempt>0 of the WG_PROTOCOL_RETRIES loop). A distinct cause so the retry rows
   *  of ONE logical round are excluded from `countRoundsUsed` and don't inflate
   *  max_rounds (the RFC-186 retries 1→3 bump made a fumbled round cost up to 4). */
  'wg-protocol-retry',
  /** RFC-167 dynamic-workflow orchestrator generation run (task-execution engine/task/dynamicWorkflowGenerate). */
  'dw-generate',
  /** RFC-167 dynamic-workflow confirm-gate holder run (design §3.1). */
  'dw-gate',
] as const
export const RerunCauseSchema = z.enum(RERUN_CAUSES)
export type RerunCause = z.infer<typeof RerunCauseSchema>

/**
 * RFC-075: metadata recorded on a framework-synthesized commit&push node_run.
 * Non-null presence marks the row as a commit node (the synthetic `nodeId` is
 * `__commit_push__:{agentNodeId}` (+ `:{repoSlug}` in multi-repo); the row's
 * `parentNodeRunId` points at the triggering agent run). The UI renders these
 * rows distinctly and offers a "view session" button.
 */
export const COMMIT_PUSH_OUTCOME = [
  /** commit + push both succeeded */
  'pushed',
  /** push rejected for auth/permission reasons → committed locally, not retried */
  'commit-local-auth',
  /** repair retries exhausted → committed locally, node failed */
  'commit-local-failed',
  /** no net change since the last commit → nothing committed */
  'skipped-empty',
  /** changes existed, but every candidate matched the platform exclusion policy */
  'skipped-excluded',
  /** an outgoing local commit touched an excluded path, so push was blocked */
  'commit-local-excluded-history',
  /**
   * RFC-210: a SUBMODULE of this repo could not be pushed, so the parent's
   * gitlink bump was deliberately withheld. Committing the parent anyway would
   * publish a gitlink pointing at a commit that exists nowhere the remote can
   * reach — anyone cloning would fail `submodule update`.
   */
  'commit-local-subrepo-failed',
] as const
export const CommitPushOutcomeSchema = z.enum(COMMIT_PUSH_OUTCOME)
export type CommitPushOutcome = z.infer<typeof CommitPushOutcomeSchema>

/**
 * RFC-210 — per-node submodule topology, persisted on `node_runs`.
 *
 * Stored as JSON in `iso_submodules_json` (single-repo) or
 * `iso_submodules_repos_json` (multi-repo, keyed by `worktreeDirName`). Parsed
 * defensively: a row that fails this schema is treated as ABSENT, and an absent
 * row for a repo that has `.gitmodules` makes crash-replay refuse rather than
 * fall back to a parent-only merge (which would silently discard a sibling
 * node's submodule commits).
 */
export const IsoSubmodulesSchema = z.object({
  /**
   * submodule path → the shared object pool backing THAT submodule.
   *
   * Keyed per submodule because each one owns a separate module dir and hence a
   * separate pool. This was a single repo-level `poolDir` holding whichever
   * submodule resolved first, which sent every other submodule's objects into a
   * foreign pool and made merge-back fail with `unable to read tree` for any
   * repo with two submodules or any nesting at all.
   *
   * A path absent from the map is running degraded and gets skipped — path-mode
   * repos deliberately get no pool (RFC-210 D11) and mock harnesses have no git
   * host. Rows written before this change carry the old `poolDir` key, fail
   * `safeParse`, and degrade to "no topology recorded", which is the same
   * fallback as a missing column.
   */
  poolDirs: z.record(z.string(), z.string()),
  /** submodule path → its HEAD when the iso worktree was created. */
  subBases: z.record(z.string(), z.string()),
  /** submodule path → snapshot taken before the platform mutated it (G10). */
  subSnapshots: z
    .record(z.string(), z.object({ head: z.string(), snapshot: z.string(), pinRef: z.string() }))
    .optional(),
  /**
   * Submodule paths whose merge conflict is still unresolved. Written at
   * merge-back (not at creation — the conflict set isn't knowable before then).
   * Non-empty ⟹ human-resume must fail closed instead of re-probing the parent,
   * which would otherwise see a clean parent tree and declare the whole thing
   * resolved while the submodule conflict is still open.
   */
  pendingSubResolves: z.array(z.string()).optional(),
})
export type IsoSubmodules = z.infer<typeof IsoSubmodulesSchema>

/** RFC-210 — per-submodule outcome of a recursive commit&push. */
export const SubrepoPushResultSchema = z.object({
  /** Path relative to the superproject root. */
  path: z.string(),
  /** Submodule HEAD before the platform touched it. */
  fromSha: z.string(),
  /** Submodule HEAD after (equals fromSha when nothing needed committing). */
  toSha: z.string(),
  committed: z.boolean(),
  pushed: z.boolean(),
  /** Redacted push/commit error, or null. */
  error: z.string().nullable(),
  /** RFC-321 per-remote credential/endpoint provenance. */
  publicationReceipt: RepositoryPublicationReceiptSchema.optional(),
})
export type SubrepoPushResult = z.infer<typeof SubrepoPushResultSchema>

export const TaskCommitExclusionSummarySchema = z.object({
  /** Total unique repo-relative paths excluded from the candidate/history. */
  count: z.number().int().nonnegative(),
  /** Bounded, actor-visible sample. */
  paths: z.array(z.string()).max(100),
  truncated: z.boolean(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  historyBlocked: z.boolean(),
})
export type TaskCommitExclusionSummary = z.infer<typeof TaskCommitExclusionSummarySchema>

export const CommitPushMetaSchema = z.object({
  /** Absolute path to the repo worktree this commit row targets. */
  repoPath: z.string(),
  /** Local branch committed on (working branch or `agent-workflow/{taskId}`). */
  repoBranch: z.string(),
  /** Push target, e.g. `origin/<branch>`. */
  pushTarget: z.string(),
  /** Base ref the worktree was branched from. */
  baseRef: z.string(),
  /** Resolved commit SHA, or null when nothing was committed. */
  commitSha: z.string().nullable(),
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** How the commit message was produced. */
  messageSource: z.enum(['llm', 'llm-repair', 'fallback']),
  /** Number of repair-and-repush cycles performed (0 when first push succeeded). */
  repairAttempts: z.number().int().nonnegative(),
  pushOutcome: CommitPushOutcomeSchema,
  /** Redacted push stderr summary, or null. */
  pushError: z.string().nullable(),
  /** RFC-321 credential/endpoint provenance; optional for historical rows. */
  publicationReceipt: RepositoryPublicationReceiptSchema.optional(),
  /** RFC-308 strict platform exclusion receipt. Optional for historical rows. */
  exclusions: TaskCommitExclusionSummarySchema.optional(),
  /**
   * RFC-210: per-submodule results, deepest path first. Optional so pre-RFC-210
   * rows keep parsing — and note the schema is non-strict, so a field that is
   * NOT declared here gets silently stripped on the way out rather than
   * surfacing as an error.
   */
  subrepos: z.array(SubrepoPushResultSchema).optional(),
})
export type CommitPushMeta = z.infer<typeof CommitPushMetaSchema>

export const NodeRunSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  taskId: z.string(),
  nodeId: z.string(),
  parentNodeRunId: z.string().nullable(),
  iteration: z.number().int().nonnegative(),
  shardKey: z.string().nullable(),
  retryIndex: z.number().int().nonnegative(),
  /** RFC-189 — leader_worker workgroup round ordinal (wg_round column). NULL
   *  on non-workgroup / free_collab rows and on payloads from older daemons
   *  (defaulted, backward-safe). Nonnegative, NOT positive-only (Codex 实现门
   *  P2-3): out-of-band human `@` assignments persist round 0 and the 0095
   *  backfill copies those historical values verbatim — a positive-only
   *  contract would reject rows the backend actually emits. The AUTHORITATIVE
   *  round label — replaces inferring the round from overloaded retryIndex. */
  wgRound: z.number().int().nonnegative().nullable().default(null),
  /** RFC-182 P1-3: mint cause (rerun_cause column) — lets the drawer label a
   *  workgroup host run's history rows as 领导轮/派发轮/被@轮 instead of leaking
   *  raw shardKey strings. Nullable + defaulted for older cached payloads. */
  rerunCause: z.string().nullable().default(null),
  /**
   * RFC-005: bumped each time a review decision (reject/iterate) triggers a
   * regeneration of this node's upstream — decoupled from retryIndex (which
   * counts purely technical retries like process crashes).
   */
  reviewIteration: z.number().int().nonnegative().default(0),
  /**
   * RFC-354 — the execution FRAME: `containerRunId` is the wrapper generation
   * row this run hangs off (null at the top scope; `iteration` above is the
   * round INSIDE that frame), `scopePath` the derived root→here breadcrumb
   * (`wrapperId:iteration/…`, '' at the top). Defaulted for payloads from
   * older daemons.
   */
  containerRunId: z.string().nullable().default(null),
  scopePath: z.string().default(''),
  status: NodeRunStatusSchema,
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  pid: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  errorMessage: z.string().nullable(),
  /** RFC-203 T4 — RFC-145 machine-readable failure code (null for legacy
   *  rows / non-protocol failures). */
  failureCode: FailureCodeSchema.nullable().optional(),
  /** RFC-243: the child task this call node_run launched (call-workflow /
   *  call-workgroup rows only). The task-detail UI links the node card to the
   *  child task and subscribes its status by this id. Optional+nullable for
   *  older daemons' payloads. */
  childTaskId: z.string().nullable().optional(),
  /** RFC-145: structured review-supersede lineage — the frontend canceled-row
   *  classification (rollback vs superseded vs manual) reads these instead of
   *  parsing errorMessage prefixes. */
  supersededByReview: z.enum(['iterated', 'rejected']).nullable().default(null),
  rolledBack: z.boolean().nullable().default(null),
  /** User prompt sent to opencode (populated after runner builds it). */
  promptText: z.string().nullable(),
  tokInput: z.number().int().nullable(),
  tokOutput: z.number().int().nullable(),
  tokTotal: z.number().int().nullable(),
  tokCacheCreate: z.number().int().nullable(),
  tokCacheRead: z.number().int().nullable(),
  /**
   * RFC-026: opencode session id captured from the JSON event stream of this
   * run, when present. Used by the task-detail UI to show a "session=inline"
   * chip on clarify-resume runs (and as a copy-paste handle for local
   * `opencode --session <id>` debugging). NULL when the run never spawned
   * opencode (clarify / review / input / output / wrapper) or when opencode
   * exited before emitting any session event.
   */
  opencodeSessionId: z.string().nullable().default(null),
  /**
   * RFC-046: post-budget-clip snapshot of the approved memories injected into
   * this agent run's inline prompt (the `## Learned context` block produced
   * by `formatMemoryBlockWithSnapshot`). NULL for pre-RFC-046 rows, for non-agent kinds
   * that never call inject (input/output/wrapper/review/clarify), and for
   * runs where every scope returned zero memories (block was null — the
   * prompt was byte-for-byte unchanged). For envelope-followup retries
   * (RFC-042), the runner copies this column from the retry_index=0 sibling
   * row so the UI surfaces the same list the model is still seeing in its
   * resumed session. Optional+nullable to keep older API responses parseable.
   */
  injectedMemories: z.array(InjectedMemorySnapshotSchema).nullable().optional(),
  /**
   * RFC-049: structured failures captured when backend task-execution/application/portOutputValidation.ts threw
   * PortValidationError for one of this attempt's `markdown_file` (or any
   * future kind's) ports. The scheduler reads this column to route
   * same-session follow-up to the right OutputKindHandler and to compose
   * per-port repair prompt text without re-parsing errorMessage. NULL on
   * successful runs, runs that failed for any non-port-validation reason,
   * and pre-RFC-049 rows.
   */
  portValidationFailures: z
    .array(
      z.object({
        port: z.string(),
        kind: z.string(),
        subReason: z.string(),
        detail: z.string().optional(),
      }),
    )
    .nullable()
    .optional(),
  /**
   * RFC-075: present (non-null) only on framework-synthesized commit&push
   * node_runs. Carries the commit SHA / push outcome / repair count for the
   * detail-page commit row. NULL/absent for every regular node_run and all
   * pre-RFC-075 rows.
   */
  commitPush: CommitPushMetaSchema.nullable().optional(),
  /**
   * RFC-078: for REVIEW node_runs, the time the CURRENT review round's content
   * was produced — derived from the latest pending doc_version's created_at
   * (terminal reviews: the deciding version's created_at). This is the
   * meaningful "review started" anchor; the row's raw startedAt is the slot
   * first-open tick and is never re-stamped across refresh/iterate reuse, so it
   * can predate the reviewed run by hours. NULL/absent for non-review rows and
   * review rows with no doc_version yet (UI falls back to startedAt).
   */
  reviewRoundStartedAt: z.number().int().nullable().optional(),
  /**
   * RFC-078: for REVIEW node_runs, when the current round was decided (the
   * deciding doc_version's decided_at); NULL while awaiting a human decision.
   * Paired with reviewRoundStartedAt to render a meaningful human-review wait
   * time instead of (finishedAt − pinned startedAt).
   */
  reviewDecidedAt: z.number().int().nullable().optional(),
  /**
   * RFC-158: for REVIEW node_runs, the task-detail canvas click target — read-time
   * derived in taskNodeRunsProjection from the run's doc_versions (NOT persisted, no
   * migration):
   *   - 'awaiting'  — has a renderable current round AND status='awaiting_review'
   *                   (open the live review界面).
   *   - 'decided'   — has a renderable current round whose representative version
   *                   is a HUMAN conclusion (approve/reject/iterate, non-system);
   *                   the bare /reviews/{run} route replays it.
   *   - null/absent — no renderable round (no doc_version — incl. an empty
   *                   `list<md>` review — or the current round is pending / a
   *                   system-made supersede), OR a non-review run. The canvas
   *                   leaves the node un-clickable so it never routes to a 404 /
   *                   empty decided view. Gated on selectCurrentReviewRound !== null
   *                   so it strictly implies getReviewDetail can render.
   */
  reviewNavKind: z.enum(['awaiting', 'decided']).nullable().optional(),
  /**
   * RFC-161: for clarify / cross-clarify node_runs, the task-detail canvas click
   * target — read-time derived in taskNodeRunsProjection from the run's latest
   * clarify_round status (NOT persisted, no migration; see
   * clarifyNavKindForRoundStatus):
   *   - 'awaiting'  — latest round is awaiting_human AND the task is not dead
   *                   (canceled/failed) → open the interactive answer page.
   *   - 'answered'  — latest round is answered → open the read-only echo.
   *   - null/absent — no round (would 404), a canceled/abandoned round, an
   *                   orphaned awaiting on a canceled/failed task, or a
   *                   non-clarify run. The canvas leaves the node un-clickable.
   */
  clarifyNavKind: z.enum(['awaiting', 'answered']).nullable().optional(),
})
export type NodeRun = z.infer<typeof NodeRunSchema>

/** Output ports captured from an envelope. */
export const NodeRunOutputSchema = z.object({
  nodeRunId: z.string(),
  port: z.string(),
  value: z.string(),
  /**
   * RFC-072: resolved AgentOutputKind string at run time (agent.outputKinds[port]),
   * e.g. 'markdown_file' / 'path<md>' / 'markdown'. null/absent for legacy rows
   * or ports whose agent declared no kind. The task-detail Outputs tab uses it to
   * tell file-path ports (whose `value` is a worktree-relative path) from text.
   */
  kind: z.string().nullable().optional(),
  /**
   * RFC-306 — false when this port was closed by a branch marker
   * (`<port name="…" active="false">`). Its `value` is then the author's REASON
   * for closing the branch, not data: the Outputs tab renders it as "not
   * produced · <reason>" rather than as a result. Absent ⇒ active (every
   * pre-RFC-306 row and every ordinary port).
   */
  active: z.boolean().optional(),
})
export type NodeRunOutput = z.infer<typeof NodeRunOutputSchema>

/**
 * RFC-306 — the run TRACE: which parts of the graph this task actually took.
 *
 * Derived SERVER-SIDE from the same domain rule the dispatcher uses. The
 * frontend must not recompute it: two implementations of "is this edge live"
 * would drift, and the canvas would then disagree with what actually ran.
 *
 * DISPLAY SLICE (design-gate P2#13). A node/edge has no single activation state
 * once loops and fanout are involved — a loop edge can be active in iteration 0
 * and inactive in iteration 1; a fanout node is active in 3 shards and inactive
 * in 17. This payload deliberately reports ONE slice, the LATEST settled
 * generation per node (`iteration` says which), and carries per-shard counts
 * separately so the canvas can label a fanout wrapper "3/20 分片激活" instead of
 * pretending the wrapper is simply on or off.
 */
export const BranchTraceEdgeSchema = z.object({
  edgeId: z.string(),
  sourceNodeId: z.string(),
  sourcePortName: z.string(),
  targetNodeId: z.string(),
  /** Which generation this verdict was read from. */
  iteration: z.number().int().nonnegative(),
  reason: z.enum(['port-inactive', 'source-skipped']),
})
export type BranchTraceEdge = z.infer<typeof BranchTraceEdgeSchema>

export const BranchTraceNodeSchema = z.object({
  nodeId: z.string(),
  iteration: z.number().int().nonnegative(),
  /** Why the node did not run. */
  reason: z.string(),
  /**
   * True when an EARLIER generation of this node did run and merged its work
   * into the task worktree. RFC-306 does not roll that work back (a closed
   * branch means "do no more work", not "undo work already done"), so the trace
   * has to say so out loud instead of leaving a `skipped` badge implying the
   * repository is untouched.
   */
  hasEarlierProducedGeneration: z.boolean().optional(),
})
export type BranchTraceNode = z.infer<typeof BranchTraceNodeSchema>

export const BranchTraceSchema = z.object({
  skippedNodes: z.array(BranchTraceNodeSchema),
  inactiveEdges: z.array(BranchTraceEdgeSchema),
  /** Per-port decision reasons, keyed for the Outputs tab / node detail. */
  decisions: z.array(
    z.object({
      nodeId: z.string(),
      nodeRunId: z.string(),
      portName: z.string(),
      reason: z.string(),
    }),
  ),
  /** fanout wrapper id → how many shards stayed active this generation. */
  shardActivation: z.array(
    z.object({ nodeId: z.string(), active: z.number().int(), total: z.number().int() }),
  ),
})
export type BranchTrace = z.infer<typeof BranchTraceSchema>

/** Response shape of GET /api/tasks/:id/node-runs. */
export const TaskNodeRunsSchema = z.object({
  runs: z.array(NodeRunSchema),
  outputs: z.array(NodeRunOutputSchema),
  /**
   * RFC-306 — run trace, delivered on the response the task detail already
   * fetches and already invalidates on every node-status WS event. A separate
   * endpoint would need its own invalidation and could render a canvas whose
   * greying disagreed with the node table beside it.
   */
  branchTrace: BranchTraceSchema.optional(),
})
export type TaskNodeRuns = z.infer<typeof TaskNodeRunsSchema>

/** Response shape of GET /api/tasks/:id/node-runs/:nodeRunId/events. */

export const NODE_EVENT_KIND = [
  'tool_use',
  'text',
  'reasoning',
  'permission_asked',
  'error',
  'step_start',
  'step_finish',
  'stderr',
  // RFC-027: marker written by services/sessionCapture when the
  // post-run opencode SQLite read fails. SessionTab treats it as a
  // captureComplete=false signal for the affected child session.
  'subagent_capture_failed',
  // RFC-034: worktree creation succeeded but the post-`worktree add`
  // `submodule update --init --recursive` pass failed. Task continues; agents will see
  // empty submodule directories. No backend code emits this kind.
  'submodule_init_failed',
  // RFC-034: warm-fetch / refresh on a cached repo succeeded but
  // the `submodule sync && update` pass failed.
  'submodule_sync_failed',
] as const

export const NodeRunEventSchema = z.object({
  id: z.number().int(),
  nodeRunId: z.string(),
  ts: z.number().int(),
  kind: z.enum(NODE_EVENT_KIND),
  payload: z.unknown().optional(),
})
export type NodeRunEvent = z.infer<typeof NodeRunEventSchema>

export const NodeRunEventsResponseSchema = z.object({
  events: z.array(NodeRunEventSchema),
  /** Highest event id in this batch (or null when empty). */
  cursor: z.number().int().nullable(),
})
export type NodeRunEventsResponse = z.infer<typeof NodeRunEventsResponseSchema>

/** Response shape of GET /api/tasks/:id/diff. */
export const TaskDiffSchema = z.object({
  /** Empty string when nothing has changed since the worktree was created. */
  diff: z.string(),
  /** baseCommit used; null when the task failed before worktree creation. */
  baseCommit: z.string().nullable(),
  /** True when diff was truncated for transport. v1 caps at 1 MiB. */
  truncated: z.boolean(),
})
export type TaskDiff = z.infer<typeof TaskDiffSchema>

/**
 * RFC-109 — `POST /api/tasks/:id/sync-workflow` body. `expectedVersion` is the
 * `latestVersion` the user saw in the preview; the server rejects with
 * `workflow-sync-preview-stale` if the live workflow advanced since (TOCTOU).
 */
export const SyncWorkflowBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
})
export type SyncWorkflowBody = z.infer<typeof SyncWorkflowBodySchema>

// ---------------------------------------------------------------------------
// RFC-165 §4 — single-agent launch (POST /api/agents/:id/tasks)
// ---------------------------------------------------------------------------

/**
 * Single-agent launch body. Deliberately SHAPE-lenient like
 * StartWorkgroupTaskSchema: the service composes a full StartTask candidate
 * around the builtin `__agent_host__` workflow (inputs = {description}) and
 * runs StartTaskSchema on it, so repo-source cross-field rules stay
 * single-sourced above. `description` becomes the agent's task prompt via the
 * host snapshot's `{{description}}` template (port-injected — a literal
 * `{{...}}` in the text is never re-expanded).
 */
export const StartAgentTaskSchema = z.object({
  name: z.string().trim().min(1).check(utf16MaxLength(255)),
  /**
   * The task prompt for a ZERO-PORT agent (proposal: 描述即提示词). RFC-218
   * made it optional at the schema layer because port-declaring agents launch
   * with `inputs` instead; which one is required depends on the agent's
   * declared ports, so the conditional matrix lives in the service
   * (`validateAgentLaunchShape`), not here.
   */
  description: z.string().trim().min(1).check(utf16MaxLength(65536)).optional(),
  /**
   * RFC-218 — port-driven launch values for an agent that declares input
   * ports (`agent.inputs`, RFC-166). Keys must match declared port names
   * (service-validated); upload-kind ports are multipart-only and their
   * values are server-written (client strings ignored, design D14).
   */
  inputs: z.record(z.string(), z.string().check(utf16MaxLength(65536))).optional(),
  /**
   * RFC-165 D7: whether the host snapshot wires an OPTIONAL clarify channel
   * (the agent may ask the user questions before/instead of finishing).
   * Default ON; false ⇒ no clarify node at all.
   */
  allowClarify: z.boolean().default(true),
  /** RFC-165: temporary-space launch (see StartTaskSchema.scratch). */
  scratch: z.boolean().optional(),
  repoUrl: z.string().min(1).optional(),
  /** RFC-204: reuse a cached mirror by id (XOR `repoUrl`; enforced by StartTaskSchema downstream). */
  cachedRepoId: z.string().min(1).optional(),
  ref: z.string().min(1).optional(),
  /** RFC-248: 用仓库组作为执行空间（取代已退役的 `repos[]`）。 */
  repoGroupId: z.string().min(1).optional(),
  /** RFC-248 H9: 按另一任务的**冻结** task_repos 快照重放布局（重启）。 */
  sourceTaskId: z.string().min(1).optional(),
  /** RFC-702 重新发起的原任务。允许更换执行空间，不改变冻结布局的选择。 */
  relaunchFromTaskId: z.string().min(1).optional(),
  collaboratorUserIds: z.array(z.string().min(1)).max(64).optional(),
  gitUserName: ClientOwnedGitIdentityFieldSchema.optional(),
  gitUserEmail: ClientOwnedGitIdentityFieldSchema.optional(),
  workingBranch: z.string().optional(),
  autoCommitPush: z.boolean().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  /**
   * RFC-175 (§2e): immediate-submit-only OCC guard for relaunch. When present,
   * `startAgentTask` rejects (409 `agent-id-mismatch`, after the ACL-404 gate)
   * if the resolved agent's stable id differs — closing the delete+recreate-
   * same-name ABA for post-migration agent tasks. NEVER persisted into a
   * scheduled task (§2d overlay-only; scheduled payload schema rejects it).
   */
  expectedAgentId: z.string().optional(),
})
export type StartAgentTask = z.infer<typeof StartAgentTaskSchema>
