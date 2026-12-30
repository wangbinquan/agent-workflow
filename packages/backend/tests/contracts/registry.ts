// RFC-054 W1-2 — API contract registry.
//
// Every endpoint the daemon mounts must appear in `ENDPOINTS` below.
// `architecture/rfc317-route-contract-oracle.test.ts` asks the composed
// application for its routes and compares both ways: a new route without an
// entry → CI red, an entry without a route → CI red.
//
// Each entry can also declare:
//   - `public: true`          — public route; multiAuth skips it (no 401 case).
//   - `happy: HappyFixture`   — request fixture the contract test runs and
//                               schema-validates the 2xx response against.
//   - `contract` / `noContract` (RFC-743) — every new endpoint says one of the two:
//                               the shared contract it is registered with (the page
//                               calls it; its `happy` needs no schema then), or why
//                               it has none. `endpointsBeforeContracts.ts` lists the
//                               endpoints that existed before that rule.
//
// Without `happy`, an entry still gets:
//   - a 401 case (if not public) confirming the auth gate.
//   - the coverage-guard sanity check that it is registered.
//
// W1-2 deliberately keeps the happy-path coverage to a curated subset.
// Follow-ups (Wave 2 / Wave 3) can layer in detailed Zod schemas for the
// remaining ~110 endpoints incrementally — adding `happy: {...}` to an
// existing entry is non-breaking.

import { z } from 'zod'
import {
  AgentSchema,
  databaseMigrationListViewSchema,
  databaseRuntimeOverviewSchema,
  ErrorResponseSchema,
  McpSchema,
  MaintenanceStatusSchema,
  ExecutionStatusSchema,
  OBSERVATION_BUCKETS,
  OBSERVATION_CALL_PAGE_SIZE,
  OBSERVATION_LIVE_PAGE_SIZE,
  OBSERVATION_TYPES,
  OBSERVATION_UNIT_PAGE_SIZE,
  OverviewResponseSchema,
  ScheduledTaskListItemSchema,
  SkillSchema,
  TaskCatalogPageSchema,
  TaskCatalogSourcesDocumentSchema,
  TaskChildrenPageSchema,
  TaskListItemSchema,
  WorkgroupSchema,
  WorkflowDetailSchema,
  WorkflowDraftValidationReceiptSchema,
  WorkflowValidationReceiptSchema,
  serializeWorkflowDefinitionCandidateV1,
} from '@agent-workflow/shared'
import type { EndpointContract } from '@agent-workflow/shared/api/endpoint'
import { reinstallPluginEndpoint } from '@agent-workflow/shared/api/resourceCatalog'
import { cancelChangeNarrativeEndpoint } from '@agent-workflow/shared/api/workspaceInsight'
import { createHash } from 'node:crypto'
import type { ContractHarness } from './harness'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'

export interface HappyFixture {
  /** Static path-param overrides, e.g. `{ id: '01...' }` for `/api/x/:id`. */
  pathParams?: Record<string, string> | ((h: ContractHarness) => Record<string, string>)
  /** Static query string. */
  query?: Record<string, string>
  /** Static or dynamic body. */
  body?: unknown | ((h: ContractHarness) => unknown | Promise<unknown>)
  /** Extra headers (e.g. `content-type: multipart/form-data`). Auth is added. */
  headers?: Record<string, string>
  /** Expected HTTP status. Defaults to 200. */
  status?: number
  /** Schema the response body must satisfy. Defaults to a permissive z.unknown(). */
  schema?: z.ZodType
  /** Skip happy assertion with a reason — useful for endpoints whose happy
   *  path requires complex side-effect seeds we haven't built yet. */
  skipHappy?: string
}

export interface EndpointSpec {
  method: HttpMethod
  path: string
  /** true → multiAuth bypasses; no 401 case generated. Default: false. */
  public?: boolean
  /** Only a hosted deployment mounts it; a standalone daemon answers 404. */
  hosted?: true
  /** RFC-743: the shared contract of an endpoint the page calls. Its answer is checked by it: `happy.schema` stays out. */
  contract?: EndpointContract
  /** RFC-743: why a new endpoint has none: the page does not call it, or it is an upload, a download or other bytes. */
  noContract?: { readonly why: 'not-for-frontend' | 'not-json'; readonly note: string }
  happy?: HappyFixture
}

/** RFC-743: method and path come from the contract. */
const ofContract = (contract: EndpointContract) => ({
  method: contract.method,
  path: contract.path,
  contract,
})

// ----------------------------------------------------------------------------
// Permissive shape used as the default happy schema — every endpoint at least
// returns a JSON object (or array). When detailed schemas are added in later
// PRs, override this on the relevant entry.
// ----------------------------------------------------------------------------
const JsonValue: z.ZodType = z.unknown()

// ----------------------------------------------------------------------------
// Registry. Keep ordered by route file then path for readability.
// ----------------------------------------------------------------------------
export const ENDPOINTS: EndpointSpec[] = [
  // ---- health ----
  {
    method: 'GET',
    path: '/health',
    public: true,
    happy: {
      schema: z
        .object({
          ok: z.literal(true),
          opencodeVersion: z.string().nullable(),
          dbVersion: z.number(),
          uptime: z.number(),
          runningTasks: z.number(),
          identityAccess: z.object({
            accessUpdate: z.object({
              success: z.number(),
              noOp: z.number(),
              conflict: z.number(),
              rejected: z.number(),
            }),
            authorityReresolution: z.number(),
            invalidStoredGrant: z.number(),
            wsTargetedRefreshFailure: z.number(),
          }),
        })
        .passthrough(),
    },
  },
  // RFC-370 v2 §3.7 — platform probes; readiness never waits for execution authority.
  {
    method: 'GET',
    path: '/live',
    public: true,
    happy: { schema: z.object({ alive: z.literal(true) }).strict() },
  },
  {
    method: 'GET',
    path: '/ready',
    public: true,
    happy: { schema: z.object({ ready: z.literal(true) }).strict() },
  },

  // ---- auth (RFC-036) ----
  { method: 'POST', path: '/api/auth/login', public: true },
  { method: 'GET', path: '/api/auth/bootstrap/status' },
  { method: 'POST', path: '/api/auth/bootstrap/admin' },
  { method: 'POST', path: '/api/auth/logout' },
  { method: 'GET', path: '/api/auth/me' },
  { method: 'GET', path: '/api/whoami' },
  { method: 'PATCH', path: '/api/auth/me/profile' },
  { method: 'POST', path: '/api/auth/change-password' },
  { method: 'GET', path: '/api/auth/sessions' },
  { method: 'POST', path: '/api/auth/sessions/:id/revoke' },
  { method: 'GET', path: '/api/auth/pats' },
  { method: 'POST', path: '/api/auth/pats' },
  { method: 'DELETE', path: '/api/auth/pats/:id' },
  // RFC-247 D16 — the owner's own token call log.
  { method: 'GET', path: '/api/auth/pats/audit' },
  { method: 'GET', path: '/api/auth/identities' },
  { method: 'DELETE', path: '/api/auth/identities/:id' },

  // RFC-321 — interactive-account-only repository publication credentials.
  // Route metadata additionally rejects PATs; the contract registry still
  // owns the complete method/path inventory used by the HTTP coverage gate.
  { method: 'GET', path: '/api/account/code-host-push-credentials' },
  { method: 'PUT', path: '/api/account/code-host-push-credentials/:provider' },
  { method: 'POST', path: '/api/account/code-host-push-credentials/:provider/test' },
  { method: 'DELETE', path: '/api/account/code-host-push-credentials/:provider' },

  // ---- RFC-247 admin token inventory + audit (read-only, admin identity) ----
  { method: 'GET', path: '/api/tokens' },
  { method: 'GET', path: '/api/tokens/audit' },

  // ---- RFC-247 generated documentation ----
  { method: 'GET', path: '/api/docs/api' },
  // Discovery: answers before any credential exists, by definition.
  { method: 'GET', path: '/.well-known/mcp', public: true },
  // RFC-257 — code-host webhook ingress: public by design (caller is GitLab),
  // authenticated by per-endpoint secret + URL token inside the handler.
  { method: 'POST', path: '/webhooks/:provider/:urlToken', public: true },
  // RFC-370 M3 — CrewStation event delivery: public at the AW session layer
  // (the caller is the platform), authenticated inside the handler by the
  // CrewStation service source token; mounted only in hosted deployments.
  { method: 'POST', path: '/integrations/crewstation/events', public: true, hosted: true },
  // RFC-257 — management surfaces (T7 endpoints / T8 triggers / T9 deliveries).
  { method: 'GET', path: '/api/webhook-endpoints' },
  { method: 'POST', path: '/api/webhook-endpoints' },
  { method: 'GET', path: '/api/webhook-endpoints/:id' },
  { method: 'PUT', path: '/api/webhook-endpoints/:id' },
  { method: 'DELETE', path: '/api/webhook-endpoints/:id' },
  { method: 'POST', path: '/api/webhook-endpoints/:id/rotate-secret' },
  { method: 'POST', path: '/api/webhook-endpoints/:id/rotate-url-token' },
  { method: 'GET', path: '/api/webhook-triggers' },
  { method: 'POST', path: '/api/webhook-triggers' },
  { method: 'GET', path: '/api/webhook-triggers/:id' },
  { method: 'PUT', path: '/api/webhook-triggers/:id' },
  { method: 'DELETE', path: '/api/webhook-triggers/:id' },
  { method: 'GET', path: '/api/webhook-triggers/:id/fires' },
  { method: 'POST', path: '/api/webhook-triggers/:id/streams/reset' },
  { method: 'GET', path: '/api/webhook-deliveries' },
  { method: 'GET', path: '/api/webhook-deliveries/repos' },
  { method: 'GET', path: '/api/webhook-deliveries/:id' },
  { method: 'POST', path: '/api/webhook-deliveries/:id/replay' },

  // RFC-310 Digital Employee OS — the Event Center is a shared platform
  // mechanism.  It owns localized event catalogs, durable subscriptions and
  // on-demand observer cycles; employee types only consume these contracts.
  { method: 'GET', path: '/api/event-center/catalog' },
  { method: 'GET', path: '/api/event-center/committed-deliveries/page' },
  {
    method: 'POST',
    path: '/api/event-center/committed-deliveries/:eventId/:consumerId/retry',
  },
  { method: 'GET', path: '/api/event-center/subscriptions' },
  { method: 'GET', path: '/api/event-center/subscriptions/page' },
  { method: 'GET', path: '/api/event-center/observers' },
  { method: 'GET', path: '/api/event-center/deliveries' },
  { method: 'GET', path: '/api/event-center/deliveries/page' },
  { method: 'GET', path: '/api/event-center/events/page' },
  { method: 'POST', path: '/api/event-center/subscriptions' },
  { method: 'DELETE', path: '/api/event-center/subscriptions/:id' },
  { method: 'GET', path: '/api/event-center/response-rules' },
  { method: 'POST', path: '/api/event-center/response-rules' },
  { method: 'PUT', path: '/api/event-center/response-rules/:id' },
  { method: 'DELETE', path: '/api/event-center/response-rules/:id' },
  { method: 'POST', path: '/api/event-center/observations' },
  { method: 'POST', path: '/api/event-center/observers/run-due' },
  { method: 'GET', path: '/api/event-center/sources' },
  { method: 'POST', path: '/api/event-center/sources' },
  { method: 'GET', path: '/api/event-center/sources/:id' },
  { method: 'PUT', path: '/api/event-center/sources/:id' },
  { method: 'POST', path: '/api/event-center/sources/:id/validate' },
  { method: 'POST', path: '/api/event-center/sources/:id/publish' },
  { method: 'POST', path: '/api/event-center/sources/:id/retire' },

  // RFC-269 — 代码平台连接（出站凭据面）。全部 admin（settings:*）且
  // tokenAccess:'never'：一枚 PAT 既读不到 base URL 也改不了 token。
  { method: 'GET', path: '/api/code-hosts' },
  { method: 'PUT', path: '/api/code-hosts/:provider' },
  { method: 'DELETE', path: '/api/code-hosts/:provider' },
  { method: 'POST', path: '/api/code-hosts/:provider/test' },

  // RFC-304 T31b — `/code` 的最小读写面。权限复用 `repos:*`：启用一个能力就是
  // 仓库配置，而权限是闭合集合，为最小面新增 `code:*` 会波及角色预设与 i18n。
  // 部门层（framework，含以 daemon 身份执行的脚本）刻意不在此面，它走
  // `scripts:author`。
  { method: 'GET', path: '/api/code/matrix/:repoId' },
  // RFC-304 T63 — the same cell change across many repositories. POST rather
  // than PUT because it is not addressed at one resource, and one endpoint with
  // a `preview` flag rather than two so the preview cannot describe something
  // the apply does not do.
  // RFC-309 — start a round from a template. The entrance RFC-304 promised
  // (T46b) and shipped only the issue-label half of.
  // RFC-310 PR-1B — 数字员工配置（字面路径端点；五资源的模板化 CRUD 端点由
  // mountConfigResource 生成，registry 按字面路径扫描不到，故不在此表）。
  { method: 'GET', path: '/api/code/repository-assignments' },
  { method: 'PUT', path: '/api/code/repository-assignments' },
  { method: 'DELETE', path: '/api/code/repository-assignments/:scopeKind' },
  { method: 'POST', path: '/api/code/automation-policies/preview-decision' },
  { method: 'POST', path: '/api/code/digital-employees/preview-selection' },
  // RFC-310 PR-11/PR-13 —— 业务说明书聚合面与零配置操作链：一次读/写完整
  // playbook（内部 ActionTemplate/VerificationProfile/policy 闭包由平台编译），
  // validate 只编译不落库，setup-journey 是服务端拥有的"下一步"投影。
  { method: 'GET', path: '/api/code/digital-employees/:id/playbook' },
  { method: 'PUT', path: '/api/code/digital-employees/:id/playbook' },
  { method: 'POST', path: '/api/code/digital-employees/:id/playbook/validate' },
  { method: 'GET', path: '/api/code/setup-journey' },
  // RFC-310 PR-2 — Mission 生命周期（handoff/attach/resume/upgrade 随后续批次）。
  { method: 'POST', path: '/api/code/missions' },
  { method: 'GET', path: '/api/code/missions' },
  { method: 'GET', path: '/api/code/missions/outcome-summaries' },
  // RFC-310 的 mission 预览端点。
  { method: 'POST', path: '/api/code/missions/preview' },
  { method: 'GET', path: '/api/code/missions/:id' },
  { method: 'POST', path: '/api/code/missions/:id/requirement-source' },
  { method: 'POST', path: '/api/code/missions/:id/cancel' },
  { method: 'POST', path: '/api/code/missions/:id/retry' },
  { method: 'GET', path: '/api/code/missions/:id/decision-trace' },
  // RFC-310 PR-3 — direct 输入上传会话与落点 preview。
  { method: 'POST', path: '/api/code/mission-input-uploads' },
  { method: 'DELETE', path: '/api/code/mission-input-uploads/:uploadRef' },
  { method: 'POST', path: '/api/code/missions/direct-input/preview' },
  // RFC-310 PR-3 — requirement bundle 读面 / 平台答复 / 外部源 refresh。
  { method: 'GET', path: '/api/code/missions/:id/requirement-manifest' },
  { method: 'GET', path: '/api/code/missions/:id/requirement-files/:sha256' },
  { method: 'GET', path: '/api/code/missions/:id/pipeline-evidence/:sha256' },
  { method: 'POST', path: '/api/code/missions/:id/answers' },
  { method: 'POST', path: '/api/code/missions/:id/confirm-no-change' },
  { method: 'POST', path: '/api/code/missions/:id/handoff' },
  { method: 'POST', path: '/api/code/missions/:id/attach-mr' },
  { method: 'POST', path: '/api/code/missions/:id/resume' },
  { method: 'POST', path: '/api/code/missions/:id/source-refresh/preview' },
  { method: 'POST', path: '/api/code/missions/:id/source-refresh' },
  // RFC-310 PR-9 — cutover runbook（T97 对账读面 + materialize + 三命令 + adopt）。
  { method: 'GET', path: '/api/code/cutover' },
  { method: 'POST', path: '/api/code/cutover/materialize' },
  { method: 'POST', path: '/api/code/cutover/freeze' },
  { method: 'POST', path: '/api/code/cutover/flip' },
  { method: 'POST', path: '/api/code/cutover/rollback' },
  { method: 'POST', path: '/api/code/cutover/adopt-mr' },
  { method: 'GET', path: '/api/code/work-items' },
  // RFC-304 T61 — the troubleshooting chain's read side.
  { method: 'GET', path: '/api/code/deliveries' },
  // RFC-304 T55 — the state view's third level. Its own endpoint rather than a
  // field on the work-item page: attempts are the widest rows in the model and
  // most rounds are never expanded.
  { method: 'GET', path: '/api/code/rounds/:roundId/attempts' },
  // RFC-304 T58 — adoption buckets and round outcomes.
  { method: 'GET', path: '/api/code/metrics' },
  // RFC-304 — the capability catalog the configuration UI derives from.
  { method: 'GET', path: '/api/code/capabilities' },
  // RFC-307 — the stage sequence as a DAG. Same permission as the catalog it
  // expands, and deliberately free of any repository or round: the question it
  // answers is "what does this capability do", which someone needs answered
  // BEFORE they enable it anywhere.
  { method: 'GET', path: '/api/code/capabilities/:capability/graph' },

  // RFC-304 T57 → RFC-309 — ONE capability template resource. The pair this
  // replaced had separate permission points because the department layer
  // carried scripts that run as the daemon; that boundary is now a field-level
  // `scripts:author` check inside the row, so the endpoints are one family and
  // an ordinary token may carry them without gaining script authorship.
  { method: 'GET', path: '/api/capability-templates' },
  { method: 'POST', path: '/api/capability-templates' },
  { method: 'GET', path: '/api/capability-templates/:id' },
  { method: 'PUT', path: '/api/capability-templates/:id' },
  { method: 'DELETE', path: '/api/capability-templates/:id' },
  { method: 'POST', path: '/api/capability-templates/:id/copy' },
  // RFC-309 T16 — the T64 upstream link, read and acted on.
  { method: 'GET', path: '/api/capability-templates/:id/upstream' },
  { method: 'POST', path: '/api/capability-templates/:id/upstream/merge' },

  // RFC-310 Digital Employee OS — the authoring hierarchy is intentionally
  // fixed at employee area -> employee type -> work item -> tool.  Tool routes
  // therefore always carry both the exact type revision and work-item ref;
  // there is no global tool picker or stage-selection endpoint.
  { method: 'POST', path: '/api/digital-employee-input-uploads' },
  { method: 'DELETE', path: '/api/digital-employee-input-uploads/:uploadRef' },
  { method: 'GET', path: '/api/digital-employee-types' },
  { method: 'GET', path: '/api/execution-contracts' },
  { method: 'GET', path: '/api/execution-contracts/:contractRef' },
  { method: 'POST', path: '/api/execution-contracts/:contractRef/agent-candidates' },
  { method: 'GET', path: '/api/digital-employees/migration-status' },
  // RFC-396 graph workspace; positive and rejection paths use the actual app in rfc396-http.test.ts.
  { method: 'GET', path: '/api/content-links/:id' },
  { method: 'GET', path: '/api/employee-cases/:caseId/design' },
  // RFC-701/702/703: review evidence, check trials and paired evaluations.
  { method: 'GET', path: '/api/development-designs/:id/checked-files/:traceId' },
  { method: 'GET', path: '/api/development-designs/:id/acceptance-review' },
  { method: 'GET', path: '/api/development-designs/:id/decision-sources' },
  { method: 'POST', path: '/api/development-designs/:id/decision-watches' },
  { method: 'POST', path: '/api/development-designs/:id/mr-observations' },
  { method: 'GET', path: '/api/development-designs/:id/mr-observations/:requestId' },
  {
    method: 'GET',
    path: '/api/review-runs/targets',
    happy: { schema: z.object({ items: z.array(z.unknown()) }) },
  },
  {
    method: 'GET',
    path: '/api/review-runs/methods',
    happy: { schema: z.object({ items: z.array(z.unknown()) }) },
  },
  { method: 'GET', path: '/api/review-checks/source' },
  { method: 'GET', path: '/api/review-checks' },
  { method: 'POST', path: '/api/review-checks' },
  { method: 'GET', path: '/api/review-checks/:id' },
  { method: 'POST', path: '/api/review-checks/:id/revisions' },
  { method: 'POST', path: '/api/review-checks/:id/actions' },
  { method: 'POST', path: '/api/review-checks/:id/suggestions' },
  { method: 'POST', path: '/api/review-checks/:id/trials/preview' },
  { method: 'POST', path: '/api/review-checks/:id/trials' },
  { method: 'GET', path: '/api/check-trials/:id' },
  { method: 'POST', path: '/api/check-trials/:id/observations' },
  { method: 'POST', path: '/api/check-trials/:id/judgments' },
  { method: 'POST', path: '/api/check-trials/:id/cancel' },
  {
    method: 'GET',
    path: '/api/workflow-evaluations',
    happy: { schema: z.object({ items: z.array(z.unknown()) }) },
  },
  { method: 'POST', path: '/api/workflow-evaluations/preview' },
  { method: 'POST', path: '/api/workflow-evaluations' },
  { method: 'GET', path: '/api/workflow-evaluations/:id' },
  { method: 'GET', path: '/api/workflow-evaluations/:id/reviews' },
  { method: 'GET', path: '/api/workflow-evaluations/:id/reviews/:reviewId/material' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/stop' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/resume' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/finish' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/reveal' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/cells/:cellId/retries' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/verdicts' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/oracle' },
  { method: 'POST', path: '/api/workflow-evaluations/:id/candidate' },
  { method: 'GET', path: '/api/observability/evaluations/:id/report' },
  { method: 'GET', path: '/api/observability/capability-groups' },
  { method: 'GET', path: '/api/observability/capability-groups/:id' },
  { method: 'POST', path: '/api/observability/capability-groups/preview' },
  { method: 'POST', path: '/api/observability/capability-groups' },
  { method: 'GET', path: '/api/development-designs/:id' },
  { method: 'GET', path: '/api/development-designs/:id/views/:viewId' },
  { method: 'GET', path: '/api/development-designs/:id/proposals/:proposalId' },
  { method: 'GET', path: '/api/development-designs/:id/bases/:basisId' },
  { method: 'GET', path: '/api/development-designs/:id/evidence' },
  { method: 'GET', path: '/api/development-designs/:id/evidence/:evidenceId/artifacts' },
  { method: 'GET', path: '/api/development-designs/:id/verification-profiles' },
  { method: 'GET', path: '/api/development-designs/:id/bases/:basisId/export' },
  { method: 'POST', path: '/api/development-designs/:id/changes' },
  { method: 'PUT', path: '/api/development-designs/:id/presentation' },
  { method: 'POST', path: '/api/development-designs/:id/actions' },
  { method: 'POST', path: '/api/development-designs/:id/actions/:requestId/cancel' },
  { method: 'POST', path: '/api/development-designs/:id/actions/:requestId/retry' },
  { method: 'POST', path: '/api/development-designs/:id/proposals/:proposalId/apply' },
  { method: 'POST', path: '/api/development-designs/:id/proposals/:proposalId/limitation-review' },
  { method: 'POST', path: '/api/development-designs/:id/baseline-previews' },
  { method: 'POST', path: '/api/development-designs/:id/review-requests' },
  { method: 'POST', path: '/api/development-designs/:id/implementation-requests' },
  { method: 'POST', path: '/api/development-designs/:id/clarification-requests' },
  { method: 'POST', path: '/api/development-designs/:id/acceptance' },
  { method: 'POST', path: '/api/development-designs/:id/verification-requests' },
  { method: 'GET', path: '/api/employee-cases/:id' },
  { method: 'POST', path: '/api/digital-employees/:id/cases' },
  { method: 'POST', path: '/api/employee-cases/:id/policy-upgrade-preview' },
  { method: 'POST', path: '/api/employee-cases/policy-upgrade-apply' },
  { method: 'POST', path: '/api/employee-cases/:id/resume' },
  { method: 'POST', path: '/api/employee-cases/:id/terminate' },
  { method: 'POST', path: '/api/employee-cases/worker/run-one' },
  { method: 'GET', path: '/api/digital-employee-types/:typeRef' },
  { method: 'GET', path: '/api/digital-employee-types/:typeRef/authoring-manifest' },
  {
    method: 'GET',
    path: '/api/digital-employee-types/:typeRef/work-items/:workItemRef/tools',
  },
  {
    method: 'POST',
    path: '/api/digital-employee-types/:typeRef/work-items/:workItemRef/tools',
  },
  {
    method: 'GET',
    path: '/api/digital-employee-types/:typeRef/work-items/:workItemRef/tools/:toolId',
  },
  {
    method: 'PUT',
    path: '/api/digital-employee-types/:typeRef/work-items/:workItemRef/tools/:toolId',
  },
  {
    method: 'POST',
    path: '/api/digital-employee-types/:typeRef/work-items/:workItemRef/tools/:toolId/retire',
  },
  { method: 'GET', path: '/api/digital-employee-types/:typeRef/job-templates' },
  { method: 'POST', path: '/api/digital-employee-types/:typeRef/job-templates' },
  { method: 'PUT', path: '/api/digital-employee-job-templates/:id' },
  { method: 'POST', path: '/api/digital-employee-job-templates/:id/publish' },
  { method: 'GET', path: '/api/digital-employee-types/:typeRef/employees' },
  { method: 'POST', path: '/api/digital-employee-types/:typeRef/employees' },
  { method: 'GET', path: '/api/digital-employees' },
  { method: 'GET', path: '/api/digital-employees/launchable' },
  { method: 'GET', path: '/api/digital-employees/outcome-summaries' },
  { method: 'GET', path: '/api/digital-employees/:id' },
  { method: 'PUT', path: '/api/digital-employees/:id' },

  // ---- oidc-auth (mixed: providers list + login flow are public) ----
  { method: 'GET', path: '/api/auth/oidc/providers', public: true },
  { method: 'POST', path: '/api/auth/oidc/:slug/login/start', public: true },
  { method: 'GET', path: '/api/auth/oidc/:slug/callback', public: true },

  // ---- oidc (admin) ----
  { method: 'GET', path: '/api/oidc/login-policy' },
  { method: 'PUT', path: '/api/oidc/login-policy' },
  { method: 'GET', path: '/api/oidc/providers' },
  { method: 'POST', path: '/api/oidc/providers' },
  { method: 'GET', path: '/api/oidc/providers/:id' },
  { method: 'PATCH', path: '/api/oidc/providers/:id' },
  { method: 'DELETE', path: '/api/oidc/providers/:id' },
  { method: 'POST', path: '/api/oidc/providers/:id/test' },

  // ---- agents ----
  {
    method: 'GET',
    path: '/api/agents',
    happy: { schema: z.array(z.any()) },
  },
  {
    method: 'GET',
    path: '/api/agents/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.agentId }),
      schema: AgentSchema,
    },
  },
  {
    method: 'GET',
    path: '/api/agents/:id/resource-status',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.agentId }),
      schema: z.object({
        ok: z.boolean(),
        references: z.array(z.object({}).passthrough()),
        issues: z.array(z.object({}).passthrough()),
      }),
    },
  },
  { method: 'GET', path: '/api/agents/builtins/skill-merger' },
  { method: 'GET', path: '/api/agents/builtins/digital-employee-templates' },
  { method: 'POST', path: '/api/agents' },
  { method: 'POST', path: '/api/agents/import-resolve' },
  { method: 'PUT', path: '/api/agents/:id' },
  { method: 'DELETE', path: '/api/agents/:id' },
  { method: 'POST', path: '/api/agents/:id/rename' },
  // RFC-165 §4: single-agent launch (service-level entry; tasks:launch gate).
  { method: 'POST', path: '/api/agents/:id/tasks' },
  {
    method: 'GET',
    path: '/api/agents/:id/closure',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.agentId }),
      schema: z.object({ ok: z.literal(true) }).passthrough(),
    },
  },
  { method: 'POST', path: '/api/agents/closure-preview' },

  // ---- mcps (RFC-028) ----
  {
    method: 'GET',
    path: '/api/mcps',
    happy: { schema: z.array(z.any()) },
  },
  {
    method: 'GET',
    path: '/api/mcps/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.mcpId }),
      schema: McpSchema,
    },
  },
  { method: 'POST', path: '/api/mcps' },
  { method: 'PUT', path: '/api/mcps/:id' },
  { method: 'DELETE', path: '/api/mcps/:id' },
  { method: 'POST', path: '/api/mcps/:id/rename' },
  { method: 'GET', path: '/api/mcps/probes' },
  { method: 'GET', path: '/api/mcps/:id/probe' },
  { method: 'POST', path: '/api/mcps/:id/probe' },
  { method: 'GET', path: '/api/mcps/:id/runtime-test-session' },
  { method: 'POST', path: '/api/mcps/:id/runtime-test-sessions' },
  { method: 'GET', path: '/api/mcps/:id/runtime-test-sessions/:sessionId' },
  { method: 'POST', path: '/api/mcps/:id/runtime-test-sessions/:sessionId/messages' },
  { method: 'POST', path: '/api/mcps/:id/runtime-test-sessions/:sessionId/cancel-turn' },
  { method: 'POST', path: '/api/mcps/:id/runtime-test-sessions/:sessionId/end' },
  { method: 'GET', path: '/api/mcps/:id/runtime-test-sessions/:sessionId/session' },

  // ---- plugins (RFC-031) ----
  {
    method: 'GET',
    path: '/api/plugins',
    happy: { schema: z.array(z.any()) },
  },
  { method: 'GET', path: '/api/plugins/:id' },
  { method: 'POST', path: '/api/plugins' },
  { method: 'PUT', path: '/api/plugins/:id' },
  { method: 'DELETE', path: '/api/plugins/:id' },
  { method: 'POST', path: '/api/plugins/:id/rename' },
  { method: 'POST', path: '/api/plugins/:id/check-update' },
  { method: 'POST', path: '/api/plugins/:id/upgrade' },
  { ...ofContract(reinstallPluginEndpoint) },

  // ---- skills ----
  {
    method: 'GET',
    path: '/api/skills',
    happy: { schema: z.array(z.any()) },
  },
  {
    method: 'GET',
    path: '/api/skills/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.skillId }),
      schema: SkillSchema,
    },
  },
  { method: 'POST', path: '/api/skills' },
  { method: 'PUT', path: '/api/skills/:id' },
  { method: 'DELETE', path: '/api/skills/:id' },
  { method: 'GET', path: '/api/skills/:id/content' },
  { method: 'PUT', path: '/api/skills/:id/content' },
  { method: 'POST', path: '/api/skills/:id/save' }, // RFC-170 T4 combined-save (token OCC)
  { method: 'GET', path: '/api/skills/:id/files' },
  { method: 'GET', path: '/api/skills/:id/file' },
  { method: 'PUT', path: '/api/skills/:id/file' },
  { method: 'DELETE', path: '/api/skills/:id/file' },
  { method: 'POST', path: '/api/skills/import-zip/parse' },
  { method: 'POST', path: '/api/skills/import-zip/commit' },
  // RFC-101: skill content version history.
  { method: 'GET', path: '/api/skills/:id/versions' },
  { method: 'GET', path: '/api/skills/:id/versions/diff' },
  { method: 'GET', path: '/api/skills/:id/versions/:v/content' },
  { method: 'POST', path: '/api/skills/:id/versions/:v/restore' },
  // RFC-353 T9: 技能来源追溯——逐版本列出融入的记忆（实现归 knowledge-evolution 的 inbound）。
  { method: 'GET', path: '/api/skills/:id/provenance' },

  // ---- intent sessions (RFC-234 intent builder) ----
  { method: 'POST', path: '/api/intent-sessions' },
  { method: 'GET', path: '/api/intent-sessions' },
  { method: 'GET', path: '/api/intent-sessions/:id' },
  { method: 'GET', path: '/api/intent-sessions/:id/turns/:turnId/session' },
  { method: 'POST', path: '/api/intent-sessions/:id/messages' },
  { method: 'POST', path: '/api/intent-sessions/:id/answers' },
  { method: 'POST', path: '/api/intent-sessions/:id/mount-approvals' },
  { method: 'POST', path: '/api/intent-sessions/:id/mounts' },
  { method: 'DELETE', path: '/api/intent-sessions/:id/mounts/:handle' },
  { method: 'POST', path: '/api/intent-sessions/:id/working-set' },
  { method: 'DELETE', path: '/api/intent-sessions/:id/working-set/:changeId' },
  { method: 'POST', path: '/api/intent-sessions/:id/working-set/:changeId/retry' },
  { method: 'POST', path: '/api/intent-sessions/:id/iterations' },
  { method: 'POST', path: '/api/intent-sessions/:id/current-action' },
  { method: 'POST', path: '/api/intent-sessions/:id/rebase' },
  { method: 'POST', path: '/api/intent-sessions/:id/retry' },
  { method: 'POST', path: '/api/intent-sessions/:id/cancel-turn' },
  { method: 'POST', path: '/api/intent-sessions/:id/commit' },
  { method: 'POST', path: '/api/intent-sessions/:id/archive' },
  { method: 'POST', path: '/api/intent-sessions/:id/reopen' },
  { method: 'GET', path: '/api/intent-provenance/:resourceType/:resourceId' },
  // ---- fusions (RFC-101 memory→skill fusion) ----
  { method: 'POST', path: '/api/fusions' },
  { method: 'GET', path: '/api/fusions' },
  { method: 'GET', path: '/api/fusions/pending-count' },
  { method: 'GET', path: '/api/fusions/:id' },
  { method: 'POST', path: '/api/fusions/:id/approve' },
  { method: 'POST', path: '/api/fusions/:id/reject' },
  { method: 'POST', path: '/api/fusions/:id/cancel' },

  // ---- workflows ----
  {
    method: 'GET',
    path: '/api/workflows',
    happy: { schema: z.array(z.any()) },
  },
  {
    method: 'GET',
    path: '/api/workflows/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.workflowId }),
      schema: WorkflowDetailSchema,
    },
  },
  {
    method: 'POST',
    path: '/api/workflows',
    happy: {
      body: {
        name: 'contract-created-workflow',
        description: '',
        definition: { $schema_version: 4, inputs: [], nodes: [], edges: [] },
      },
      status: 201,
      schema: WorkflowDetailSchema,
    },
  },
  { method: 'POST', path: '/api/workflows/:id/copy' },
  { method: 'PUT', path: '/api/workflows/:id' },
  { method: 'DELETE', path: '/api/workflows/:id' },
  {
    method: 'POST',
    path: '/api/workflows/:id/validate',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.workflowId }),
      body: (h: ContractHarness) => ({
        expectedVersion: h.fixtures.workflowVersion,
        expectedSnapshotHash: h.fixtures.workflowSnapshotHash,
      }),
      schema: WorkflowValidationReceiptSchema,
    },
  },
  {
    method: 'POST',
    path: '/api/workflows/:id/validate-draft',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.workflowId }),
      body: () => {
        const definition = { $schema_version: 4 as const, inputs: [], nodes: [], edges: [] }
        return {
          definition,
          claimedCandidateHash: createHash('sha256')
            .update(serializeWorkflowDefinitionCandidateV1(definition), 'utf8')
            .digest('hex'),
        }
      },
      schema: WorkflowDraftValidationReceiptSchema,
    },
  },

  // ---- workgroups (RFC-164) ----
  {
    method: 'GET',
    path: '/api/workgroups',
    happy: { schema: z.array(z.any()) },
  },
  {
    method: 'GET',
    path: '/api/workgroups/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.workgroupId }),
      schema: WorkgroupSchema,
    },
  },
  {
    method: 'GET',
    path: '/api/workgroups/:id/resource-status',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.workgroupId }),
      schema: z.object({
        ok: z.boolean(),
        issues: z.array(z.object({}).passthrough()),
      }),
    },
  },
  // RFC-271 配置包：六条导出 + 两条导入。
  // 导出返回 `application/zip`（不是 JSON），所以不带 `happy` schema —— 覆盖守卫
  // 与 401 用例仍然生效，那正是这份注册表存在的理由。
  { method: 'GET', path: '/api/agents/:id/export-package' },
  { method: 'GET', path: '/api/skills/:id/export-package' },
  { method: 'GET', path: '/api/mcps/:id/export-package' },
  { method: 'GET', path: '/api/plugins/:id/export-package' },
  { method: 'GET', path: '/api/workflows/:id/export-package' },
  { method: 'GET', path: '/api/workgroups/:id/export-package' },
  // RFC-304 T17a — the two capability template layers travel as packages too.
  { method: 'GET', path: '/api/capability-templates/:id/export-package' },
  { method: 'POST', path: '/api/resource-packages/preview' },
  { method: 'POST', path: '/api/resource-packages/commit' },
  { method: 'POST', path: '/api/workgroups' },
  { method: 'POST', path: '/api/workgroups/:id/copy' },
  { method: 'PUT', path: '/api/workgroups/:id' },
  { method: 'DELETE', path: '/api/workgroups/:id' },
  { method: 'POST', path: '/api/workgroups/:id/rename' },
  { method: 'POST', path: '/api/workgroups/:id/tasks' },
  { method: 'GET', path: '/api/workgroup-tasks/pending-count' },
  { method: 'GET', path: '/api/workgroup-tasks/pending' },
  { method: 'GET', path: '/api/workgroup-tasks/:taskId/room' },
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/messages' },
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel' },
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver' },
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/confirm' },
  { method: 'PUT', path: '/api/workgroup-tasks/:taskId/config' },
  // RFC-167 — dynamic-workflow confirm gate + one-shot save-as
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/dw-confirm' },
  { method: 'POST', path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow' },

  // ---- repos (path / refs / file system) ----
  { method: 'GET', path: '/api/repos/files' },
  { method: 'GET', path: '/api/repos/refs' },

  // ---- cached-repos (RFC-024 / RFC-033) ----
  { method: 'GET', path: '/api/cached-repos' },
  { method: 'POST', path: '/api/cached-repos/:id/refresh' },
  { method: 'DELETE', path: '/api/cached-repos/:id' },
  { method: 'POST', path: '/api/cached-repos/batch-import' },
  { method: 'GET', path: '/api/cached-repos/imports/:batchId' },
  { method: 'POST', path: '/api/cached-repos/imports/:batchId/rows/:rowId/retry' },

  // ---- repo groups (RFC-248) ----
  // 六条都只声明存在性，不挂 happy schema：建组要真实的 cached_repos 行，
  // 而契约夹具跑在空库上——覆盖走 rfc248-repo-groups-http.test.ts 的真实 HTTP 断言。
  { method: 'GET', path: '/api/repo-groups' },
  { method: 'POST', path: '/api/repo-groups' },
  { method: 'GET', path: '/api/repo-groups/:id' },
  { method: 'GET', path: '/api/repo-groups/:id/layout' },
  // RFC-248 T36: 编辑器实时预览——未保存成员表的干跑展平（纯读、零副作用）。
  { method: 'POST', path: '/api/repo-groups/preview' },
  { method: 'PUT', path: '/api/repo-groups/:id' },
  { method: 'DELETE', path: '/api/repo-groups/:id' },

  // ---- tasks ----
  {
    method: 'GET',
    path: '/api/tasks',
    happy: {
      query: { include_owner: 'true' },
      schema: z.array(TaskListItemSchema),
    },
  },
  {
    method: 'GET',
    path: '/api/task-catalog',
    happy: {
      query: { view: 'all', scope: 'all' },
      schema: TaskCatalogPageSchema,
    },
  },
  {
    method: 'GET',
    path: '/api/task-catalog/sources',
    happy: { schema: TaskCatalogSourcesDocumentSchema },
  },
  {
    method: 'GET',
    path: '/api/tasks/:id',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.taskId }),
      schema: z.object({ task: z.any().optional() }).passthrough(),
    },
  },
  {
    method: 'GET',
    path: '/api/tasks/:id/children',
    happy: {
      pathParams: (h) => ({ id: h.fixtures.taskId }),
      query: { limit: '100' },
      schema: TaskChildrenPageSchema,
    },
  },
  { method: 'POST', path: '/api/tasks' },
  // RFC-311 T19 — settings:write batch archive of settled task trees. Dry-run
  // by default; `dryRun:false` exports then DELETES, so it is not exercised
  // with a happy-path body here.
  { method: 'POST', path: '/api/tasks/archive' },
  // RFC-311 T20 — settings:write disk maintenance. The cleanup POST deletes a
  // directory, so it is registered without a happy-path body.
  { method: 'GET', path: '/api/maintenance/disk' },
  { method: 'POST', path: '/api/maintenance/disk/cleanup' },
  {
    method: 'GET',
    path: '/api/maintenance/status',
    happy: { schema: MaintenanceStatusSchema },
  },
  // RFC-222 — admin-only hard delete (tasks:delete + type-to-confirm body).
  { method: 'DELETE', path: '/api/tasks/:id' },
  { method: 'POST', path: '/api/tasks/:id/cancel' },
  { method: 'POST', path: '/api/tasks/:id/resume' },
  // RFC-109 — workflow re-sync
  { method: 'GET', path: '/api/tasks/:id/workflow-sync-preview' },
  { method: 'POST', path: '/api/tasks/:id/sync-workflow' },
  { method: 'POST', path: '/api/tasks/:id/diagnose' },
  { method: 'GET', path: '/api/tasks/:id/alerts' },
  // RFC-108 T3: per-task system-recovery audit trail.
  { method: 'GET', path: '/api/tasks/:id/recovery-events' },
  // RFC-108 T11: clear an auto-recovery quarantine.
  { method: 'POST', path: '/api/tasks/:id/clear-recovery-suspension' },
  // RFC-057: Diagnose-Panel repair options.
  { method: 'GET', path: '/api/tasks/:id/alerts/:alertId/repair-options' },
  { method: 'POST', path: '/api/tasks/:id/alerts/:alertId/repair' },
  { method: 'GET', path: '/api/tasks/:id/diff' },
  // ---- scheduled tasks (RFC-159) ----
  {
    method: 'GET',
    path: '/api/scheduled-tasks',
    happy: { schema: z.array(ScheduledTaskListItemSchema) },
  },
  { method: 'GET', path: '/api/scheduled-tasks/:id' },
  { method: 'POST', path: '/api/scheduled-tasks' },
  { method: 'PUT', path: '/api/scheduled-tasks/:id' },
  { method: 'DELETE', path: '/api/scheduled-tasks/:id' },
  { method: 'POST', path: '/api/scheduled-tasks/:id/run-now' },
  { method: 'GET', path: '/api/tasks/:id/structural-diff' },
  // RFC-239 — unified structural-change view
  { method: 'GET', path: '/api/tasks/:id/file-content' },
  { method: 'GET', path: '/api/tasks/:id/file-symbols' }, // RFC-258
  { method: 'GET', path: '/api/tasks/:id/code-intel' }, // RFC-258
  { method: 'GET', path: '/api/tasks/:id/change-narrative' },
  { method: 'POST', path: '/api/tasks/:id/change-narrative' },
  {
    ...ofContract(cancelChangeNarrativeEndpoint),
    // RFC-731: nothing is running for the seeded task, and that still answers 204.
    happy: { pathParams: (h) => ({ id: h.fixtures.taskId }), status: 204 },
  },
  { method: 'GET', path: '/api/tasks/:id/call-targets' },
  { method: 'GET', path: '/api/tasks/:id/node-runs' },
  { method: 'GET', path: '/api/tasks/:id/node-runs/:nodeRunId/events' },
  { method: 'GET', path: '/api/tasks/:id/node-runs/:nodeRunId/inventory' },
  { method: 'GET', path: '/api/tasks/:id/node-runs/:nodeRunId/startup-verification' },
  { method: 'GET', path: '/api/tasks/:id/node-runs/:nodeRunId/session' },
  { method: 'GET', path: '/api/tasks/:id/nodes/:nodeRunId/stdout' },
  { method: 'POST', path: '/api/tasks/:id/nodes/:nodeRunId/retry' },
  // RFC-099 (D6): the per-node assignments endpoint was removed — task
  // membership is the answer-rights boundary. Members panel replaces it.
  { method: 'GET', path: '/api/tasks/:id/members' },
  { method: 'PUT', path: '/api/tasks/:id/members' },
  // RFC-340 — owner/admin full-replace configuration for opinion-only reviewers.
  { method: 'GET', path: '/api/tasks/:id/reviewers' },
  { method: 'PUT', path: '/api/tasks/:id/reviewers' },
  // RFC-065: task detail page "工作目录" tab — list + read worktree files.
  { method: 'GET', path: '/api/tasks/:id/worktree-tree' },
  { method: 'GET', path: '/api/tasks/:id/worktree-file' },

  // ---- worktree-files ----
  { method: 'GET', path: '/api/worktree-files/:taskId' },
  { method: 'GET', path: '/api/worktree-files/:taskId/*' },
  // ---- port-artifacts (RFC-193) ----
  { method: 'GET', path: '/api/tasks/:taskId/port-artifacts/:nodeRunId/:portName' },

  // ---- reviews (RFC-005) ----
  { method: 'GET', path: '/api/reviews' },
  { method: 'GET', path: '/api/reviews/pending-count' },
  { method: 'GET', path: '/api/reviews/:nodeRunId' },
  { method: 'GET', path: '/api/reviews/:nodeRunId/versions' },
  { method: 'GET', path: '/api/reviews/:nodeRunId/versions/:versionId' },
  // RFC-142: multi-doc round history (list expand + read-only historical-round view).
  { method: 'GET', path: '/api/reviews/:nodeRunId/rounds' },
  { method: 'POST', path: '/api/reviews/:nodeRunId/decision' },
  { method: 'POST', path: '/api/reviews/:nodeRunId/comments' },
  { method: 'PATCH', path: '/api/reviews/:nodeRunId/comments/:commentId' },
  { method: 'DELETE', path: '/api/reviews/:nodeRunId/comments/:commentId' },
  // RFC-079: multi-document review per-item selection.
  { method: 'PATCH', path: '/api/reviews/:nodeRunId/documents/:docVersionId/selection' },

  // ---- clarify (RFC-023) ----
  { method: 'GET', path: '/api/clarify' },
  { method: 'GET', path: '/api/clarify/pending-count' },
  { method: 'GET', path: '/api/clarify/:nodeRunId' },
  { method: 'POST', path: '/api/clarify/:nodeRunId/answers' },
  { method: 'POST', path: '/api/clarify/:nodeRunId/followup' },
  { method: 'DELETE', path: '/api/clarify/:nodeRunId/followup/:requestId' },
  // RFC-099 (D8): collaborative per-question answer draft.
  { method: 'PUT', path: '/api/clarify/:nodeRunId/draft' },

  // ---- task question list / 任务中心 (RFC-120) ----
  { method: 'GET', path: '/api/tasks/:id/questions' },
  { method: 'POST', path: '/api/tasks/:id/questions/manual' },
  { method: 'POST', path: '/api/tasks/:id/questions/:entryId/confirm' },
  { method: 'POST', path: '/api/tasks/:id/questions/:entryId/reassign' },
  { method: 'POST', path: '/api/tasks/:id/questions/:entryId/stage' },
  { method: 'POST', path: '/api/tasks/:id/questions/dispatch' },

  // ---- per-(task, asking-node) clarify directive toggle (RFC-122) ----
  { method: 'GET', path: '/api/tasks/:id/clarify-directives' },
  { method: 'POST', path: '/api/tasks/:id/nodes/:nodeId/clarify-directive' },

  // ---- memories (RFC-041 / RFC-043 / RFC-045) ----
  { method: 'GET', path: '/api/memories' },
  // RFC-327：标签 facets（读面，与 list 同权限档）。
  { method: 'GET', path: '/api/memories/facets' },
  { method: 'POST', path: '/api/memories' },
  { method: 'GET', path: '/api/memories/:id' },
  { method: 'PATCH', path: '/api/memories/:id' },
  { method: 'POST', path: '/api/memories/:id/move' },
  { method: 'DELETE', path: '/api/memories/:id' },
  { method: 'POST', path: '/api/memories/:id/archive' },
  { method: 'POST', path: '/api/memories/:id/unarchive' },
  { method: 'POST', path: '/api/memories/:id/promote' },

  // ---- memory-distill-jobs (RFC-043) ----
  { method: 'GET', path: '/api/memory-distill-jobs' },
  { method: 'GET', path: '/api/memory-distill-jobs/:id' },
  { method: 'GET', path: '/api/memory-distill-jobs/:id/session' },
  { method: 'POST', path: '/api/memory-distill-jobs/:id/retry' },
  { method: 'POST', path: '/api/memory-distill-jobs/:id/cancel' },

  // ---- taskFeedback (RFC-044 ish) ----
  { method: 'GET', path: '/api/tasks/:taskId/feedback' },
  { method: 'POST', path: '/api/tasks/:taskId/feedback' },

  // ---- users (RFC-036) ----
  { method: 'GET', path: '/api/users' },
  { method: 'GET', path: '/api/users/search' },
  // RFC-099: batch id → public fields for attribution chips.
  { method: 'POST', path: '/api/users/lookup' },
  { method: 'GET', path: '/api/users/:id' },
  { method: 'POST', path: '/api/users' },
  { method: 'PATCH', path: '/api/users/:id' },
  { method: 'DELETE', path: '/api/users/:id' },
  { method: 'POST', path: '/api/users/:id/reset-password' },

  // ---- config (admin) ----
  {
    method: 'GET',
    path: '/api/config',
    happy: { schema: z.object({}).passthrough() },
  },
  { method: 'PUT', path: '/api/config' },

  // ---- daemon effective binding (settings:read; Network tab readout) ----
  { method: 'GET', path: '/api/daemon' },
  { method: 'GET', path: '/api/execution/status', happy: { schema: ExecutionStatusSchema } },

  // ---- plantuml proxy (RFC-105 WP-B; any logged-in user) ----
  // No endpoint configured in the contract harness → 200 { unconfigured: true }.
  {
    method: 'POST',
    path: '/api/plantuml/render',
    happy: { body: { source: '@startuml\nA->B\n@enduml' }, schema: z.object({}).passthrough() },
  },

  // ---- runtime ----
  // RFC-135: the legacy GET /api/runtime/opencode + /api/runtime/claude probes
  // were removed with their last consumer (homepage → /api/runtimes/status).
  { method: 'GET', path: '/api/runtime/models' },

  // ---- runtime registry (RFC-112) ----
  {
    method: 'GET',
    path: '/api/runtimes',
    happy: { schema: z.object({}).passthrough() },
  },
  // RFC-135: per-enabled-runtime live status (homepage hero).
  {
    method: 'GET',
    path: '/api/runtimes/status',
    happy: { schema: z.object({ runtimes: z.array(z.object({}).passthrough()) }) },
  },

  // ---- overview (RFC-190) ----
  // Homepage capability portal: per-actor-visible resource counts + 7d task
  // stats. Validated against the real shared schema (backend writes it).
  {
    method: 'GET',
    path: '/api/overview',
    happy: { schema: OverviewResponseSchema },
  },
  { method: 'POST', path: '/api/runtimes/probe' },
  { method: 'POST', path: '/api/runtimes' },
  { method: 'PUT', path: '/api/runtimes/:name' },
  { method: 'DELETE', path: '/api/runtimes/:name' },
  { method: 'POST', path: '/api/runtimes/:name/probe' },
  { method: 'POST', path: '/api/runtimes/:name/enabled' },

  // RFC-630: the run-observation page; RFC-633: read from the statistics projection (the harness
  // seeds a complete coverage, `seedCompleteStatisticsCoverage`). The numbers are covered by
  // rfc630-*/rfc633-*.test.ts and the routes by rfc630-observation-http.test.ts; this inventory
  // covers the mounted app.
  ...((): EndpointSpec[] => {
    // Thirty whole UTC days: a weekly trend and exactly thirty daily actual-spend buckets.
    const from = Date.UTC(2026, 8, 1)
    const to = from + 30 * 86_400_000
    const window = { from: String(from), to: String(to) }
    const count = z.number().int().nonnegative()
    const tokens = z.object({ input: count, cacheRead: count, cacheWrite: count, output: count })
    const everything = z.object({
      type: z.null(),
      capability: z.null(),
      unit: z.null(),
      only: z.null(),
    })
    const coverage = z.object({
      coveredFrom: z.number().nullable(),
      complete: z.boolean(),
      lagMs: z.number().nullable(),
      failedUnits: count,
      unfinishedProjected: z.boolean(),
      version: count,
    })
    const envelope = {
      asOf: z.number(),
      scope: everything,
      viewerScope: z.enum(['all', 'own']),
      identities: z.array(z.object({ id: z.string() })),
      coverage,
    }
    const page = <T extends z.ZodType>(item: T, pageSize: number) =>
      z.object({
        items: z.array(item),
        total: count,
        page: z.literal(1),
        pageSize: z.literal(pageSize),
      })
    return [
      {
        method: 'GET' as const,
        path: '/api/observability/scopes',
        happy: {
          query: window,
          schema: z.object({
            asOf: z.number(),
            from: z.literal(from),
            to: z.literal(to),
            viewerScope: z.enum(['all', 'own']),
            coverage,
            types: z.array(
              z.object({
                type: z.enum(OBSERVATION_TYPES),
                units: count,
                capabilities: z.array(z.object({ id: z.string(), units: count })),
              }),
            ),
            recentUnits: z.null(),
            revisions: z.null(),
          }),
        },
      },
      {
        method: 'GET' as const,
        path: '/api/observability/summary',
        happy: {
          query: window,
          schema: z.object({
            ...envelope,
            from: z.literal(from),
            to: z.literal(to),
            grain: z.literal('unit'),
            runsAre: z.literal('executions'),
            totals: z.object({ units: count, calls: count, costNano: count, tokens }),
            baseline: z.null(),
            trend: z.object({
              bucket: z.enum(OBSERVATION_BUCKETS),
              points: z.array(z.object({ start: z.number(), end: z.number() })),
            }),
            breakdowns: z.object({}).passthrough(),
            capability: z.null(),
            invoked: z.null(),
            hints: z.array(z.unknown()),
            candidates: z.object({}).passthrough(),
            resolvedAlerts: page(z.unknown(), OBSERVATION_LIVE_PAGE_SIZE),
          }),
        },
      },
      {
        method: 'GET' as const,
        path: '/api/observability/units',
        happy: {
          query: window,
          schema: z.object({
            ...envelope,
            from: z.literal(from),
            to: z.literal(to),
            items: z.array(
              z.object({ type: z.string(), capability: z.object({ id: z.string() }) }),
            ),
            total: count,
            page: z.literal(1),
            pageSize: z.literal(OBSERVATION_UNIT_PAGE_SIZE),
          }),
        },
      },
      {
        method: 'GET' as const,
        path: '/api/observability/calls',
        happy: {
          query: window,
          schema: z.object({
            ...envelope,
            items: z.array(z.object({ id: z.string() })),
            total: count,
            page: z.literal(1),
            pageSize: z.literal(OBSERVATION_CALL_PAGE_SIZE),
          }),
        },
      },
      { method: 'GET' as const, path: '/api/observability/units/:type/:unitId' },
      { method: 'GET' as const, path: '/api/observability/units/:type/:unitId/calls' },
      {
        method: 'GET' as const,
        path: '/api/observability/live',
        happy: {
          schema: z.object({
            ...envelope,
            counts: z.object({
              running: count,
              waiting: count,
              interrupted: count,
              openAlerts: count,
            }),
            longestWaitMs: z.number().nullable(),
            waiting: page(z.unknown(), OBSERVATION_LIVE_PAGE_SIZE),
            alerts: page(z.unknown(), OBSERVATION_LIVE_PAGE_SIZE),
          }),
        },
      },
      {
        method: 'GET' as const,
        path: '/api/observability/actual',
        happy: {
          query: window,
          schema: z.object({
            ...envelope,
            from: z.literal(from),
            to: z.literal(to),
            totals: z.object({ calls: count, failedCalls: count, costNano: count, tokens }),
            earlier: z.object({ units: count, tokens: count, costNano: count }),
            // Scope "all": calls of deleted tasks and retired task kinds, inside the totals.
            detached: z.object({ calls: count, tokens: count, costNano: count }),
            bucket: z.literal('day'),
            buckets: z
              .array(
                z.object({ start: z.number(), end: z.number(), spend: z.object({ calls: count }) }),
              )
              .length(30),
          }),
        },
      },

      // RFC-633 §9: statistic jobs of custom windows (state and result shapes locked by the
      // rfc633-projection-* tests; the default e2e run hits all three).
      { method: 'POST' as const, path: '/api/observability/jobs' },
      { method: 'GET' as const, path: '/api/observability/jobs/:id' },
      { method: 'DELETE' as const, path: '/api/observability/jobs/:id' },

      // RFC-371 v2: price lines per runtime and actual model (paths unchanged by RFC-630).
      {
        method: 'GET' as const,
        path: '/api/observability/pricing',
        happy: {
          schema: z.object({
            runtimes: z.array(
              z.object({
                runtimeId: z.string(),
                name: z.string(),
                configuredModel: z.string().nullable(),
                models: z.array(z.object({ model: z.string(), calls: z.number().int() })),
              }),
            ),
          }),
        },
      },
      {
        method: 'GET' as const,
        path: '/api/observability/pricing/:runtimeId/history',
        happy: {
          pathParams: { runtimeId: 'contract-pricing-empty-history' },
          query: { model: 'provider/model' },
          schema: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                model: z.string(),
                rates: z.object({ input: z.string().nullable(), output: z.string().nullable() }),
              }),
            ),
          }),
        },
      },
      { method: 'POST' as const, path: '/api/observability/pricing/:runtimeId' },

      // RFC-616: text-theme analyses of one subject (paths unchanged by RFC-630).
      {
        method: 'GET' as const,
        path: '/api/observability/process/subjects/:kind/:subjectId/insight',
        happy: {
          pathParams: { kind: 'digital-employee', subjectId: 'contract-process-none' },
          query: window,
          schema: z.object({
            asOf: z.number(),
            scope: z.enum(['all', 'own']),
            schedule: z.enum(['manual', 'weekly']),
            result: z.null(),
            active: z.null(),
            failure: z.null(),
            stale: z.literal(false),
          }),
        },
      },
      {
        method: 'POST' as const,
        path: '/api/observability/process/subjects/:kind/:subjectId/insight',
        happy: {
          // Nothing to read, so nothing is queued and no model is called.
          pathParams: { kind: 'workflow', subjectId: 'contract-process-none' },
          body: { from, to },
          status: 202,
          schema: z.object({ id: z.literal(''), status: z.literal('empty') }),
        },
      },
    ]
  })(),

  // ---- RFC-349 database provider + one-click migration ----
  {
    method: 'GET',
    path: '/api/database',
    happy: { schema: databaseRuntimeOverviewSchema },
  },
  { method: 'POST', path: '/api/database/migrations/preflight' },
  {
    method: 'GET',
    path: '/api/database/migrations',
    happy: { schema: databaseMigrationListViewSchema },
  },
  { method: 'POST', path: '/api/database/migrations' },
  { method: 'GET', path: '/api/database/migrations/:id' },
  { method: 'POST', path: '/api/database/migrations/:id/resume' },
  { method: 'POST', path: '/api/database/migrations/:id/cancel' },
  { method: 'POST', path: '/api/database/migrations/:id/rollback' },
  { method: 'POST', path: '/api/database/migrations/:id/finalize' },
  { method: 'GET', path: '/api/database/migrations/:id/artifacts/:kind' },
  { method: 'GET', path: '/api/database/migrations/:id/legacy/:table' },
  { method: 'GET', path: '/api/database/migrations/:id/legacy/:table/chunks/:chunk' },

  // ---- backup ----
  { method: 'POST', path: '/api/backup' },
  // RFC-370 v3 V5 — hosted backup catalog and complete-archive verification.
  { method: 'GET', path: '/api/backup', hosted: true },
  // RFC-716 — a standalone installation's local backup catalog (receipts, attempts, stale temporaries).
  { method: 'GET', path: '/api/backup/local' },
  { method: 'POST', path: '/api/backup/:backupId/verify', hosted: true },
  // RFC-718 — hosted only: delete a completed backup that is not the active restore source.
  { method: 'DELETE', path: '/api/backup/:backupId', hosted: true },
  // ---- RFC-213 disaster recovery ----
  { method: 'POST', path: '/api/restore' },
  // RFC-213 impl-gate P1-5 — staged-restore visibility + cancel (admin-only).
  { method: 'GET', path: '/api/restore/pending' },
  { method: 'DELETE', path: '/api/restore/pending' },
  // ---- RFC-099 resource ACL (mounted via mountAclEndpoints in resource-catalog's resourceAclRoutes.ts) ----
  //
  // These twelve were absent for their entire life: `mountAclEndpoints` builds
  // the path at runtime (`${cfg.base}/:${cfg.param}/acl`), and the scanner of
  // that time only matched string literals — so it reported the registry as
  // complete while the owner-transfer and grant-editing entry point of every
  // ACL'd resource type sat outside the contract suite entirely (no 401 gate,
  // no shape check, nothing). See design/test-guard-audit-2026-07-21 gap B1-routes-3.
  { method: 'GET', path: '/api/agents/:id/acl' },
  { method: 'PUT', path: '/api/agents/:id/acl' },
  { method: 'GET', path: '/api/skills/:id/acl' },
  { method: 'PUT', path: '/api/skills/:id/acl' },
  { method: 'GET', path: '/api/mcps/:id/acl' },
  { method: 'PUT', path: '/api/mcps/:id/acl' },
  { method: 'GET', path: '/api/plugins/:id/acl' },
  { method: 'PUT', path: '/api/plugins/:id/acl' },
  { method: 'GET', path: '/api/workflows/:id/acl' },
  { method: 'PUT', path: '/api/workflows/:id/acl' },
  { method: 'GET', path: '/api/workgroups/:id/acl' },
  { method: 'PUT', path: '/api/workgroups/:id/acl' },
  { method: 'GET', path: '/api/capability-templates/:id/acl' },
  { method: 'PUT', path: '/api/capability-templates/:id/acl' },
  { method: 'GET', path: '/api/digital-employee-job-templates/:id/acl' },
  { method: 'PUT', path: '/api/digital-employee-job-templates/:id/acl' },
  { method: 'GET', path: '/api/digital-employee-tools/:id/acl' },
  { method: 'PUT', path: '/api/digital-employee-tools/:id/acl' },
  { method: 'GET', path: '/api/digital-employees/:id/acl' },
  { method: 'PUT', path: '/api/digital-employees/:id/acl' },
  // RFC-317 T8 —— 员工定义（第 13 类 ACL 资源）。
  //
  // 注意本清单**只有**这 7 类，而 ACL 资源今天有 13 类：RFC-310 的五类配置资源经
  // routes/developmentConfig.ts 的工厂挂载（`type: cfg.aclType`，一个变量），
  // 上游扫描器的字面量正则看不见它们，于是它们从未被要求登记（findings.md ACL-03
  // 的同一处结构性盲区；RFC-317 T9b 已把**入网**判据换成运行时预言，本清单的
  // 补齐属 TP-01 的契约覆盖扫描器改造，另批处理）。
  { method: 'GET', path: '/api/employee-cases/:id/members' },
  { method: 'PUT', path: '/api/employee-cases/:id/members' },
  // RFC-324 §7 —— 定时任务借用同一张 grants 表拿到两档授权，但它**不是** ACL 资源
  // （没有 visibility / builtin / owner×name 唯一域），所以这对端点由
  // routes/scheduledTasks.ts 自己挂载，而不是走 mountAclEndpoints。
  { method: 'GET', path: '/api/scheduled-tasks/:id/acl' },
  { method: 'PUT', path: '/api/scheduled-tasks/:id/acl' },
]

// ----------------------------------------------------------------------------
// Re-export for tests + small helpers.
// ----------------------------------------------------------------------------

export { ErrorResponseSchema, JsonValue }

/** Endpoints that should respond 401 when called without auth. */
export const AUTH_REQUIRED_ENDPOINTS = ENDPOINTS.filter((e) => !e.public)

/** Public endpoints (no 401 expected). */
export const PUBLIC_ENDPOINTS = ENDPOINTS.filter((e) => e.public === true)
