// RFC-467 — moved verbatim from `src/services/agentDeps.ts`: its only production importer was the RFC-349 injection
// behaviour oracle (`legacyTaskExecutionInjectionResolver`, unreachable from production entry points), which moved here too.
// RFC-022: dependency-closure helpers shared by agent CRUD, the scheduler,
// the workflow validator, and the two closure HTTP endpoints.
//
// The scope here is deliberately small: pure traversal + guard-checking. No
// DB writes; no inline-config building. Callers compose with the rest of the
// services layer.
//
//   resolveDependsClosure(lookup, root, { call })
//     BFS over agent.dependsOn. Returns ok:true with agents in BFS order
//     (root first) or ok:false with the offending cycle path. Missing ids
//     either throw `agent-dependency-not-found` or are silently skipped, per
//     the caller's `RefCallPolicy.onMissing` (RFC-271 T6f) — save-time
//     validation fails, tolerant UI preview skips. The policy is REQUIRED:
//     "什么都不传" 曾经默认成硬失败，读起来像是域的固有语义，实际是调用点的选择。
//
//   validateDependsOn(lookup, selfId, dependsOn)
//     Save-time dependency guard (the agent write path, RFC-022). Runs
//     dedupe → self-check → existence-check → closure (cycle) and throws
//     DomainError with one of the four RFC-022 codes on the first failure.
//     Safe to call before the row exists (new agent path) — the synthetic
//     root carries the proposed dependsOn list rather than requiring a row.
//
//   findAgentsDependingOn(lookup, id)
//     Reverse index used by compatibility consumers. The injected provider
//     owns its exact storage predicate and returns closed identity rows.

import { validateAgentDependencies } from '@/modules/resource-catalog/application/agents/agentDependencyValidation'
import type { Agent, RefCallPolicy } from '@agent-workflow/shared'
import { agentReferenceIds, resourceRefKey } from '@agent-workflow/shared'
import { DomainError } from '@/platform/errors/domainErrors'

export interface AgentDependencyLookup {
  get(id: string): Promise<Agent | null>
}

export interface AgentReverseDependencyLookup {
  findDependents(
    agentId: string,
  ): Promise<readonly { readonly id: string; readonly name: string }[]>
}

export type DependsClosureResult =
  | { ok: true; agents: Agent[] }
  | { ok: false; cyclePath: string[] }

export interface ResolveClosureOpts {
  /**
   * RFC-271 T6f —— 「解析不到怎么办」是**调用级**属性，不是 dependsOn 这个域的
   * 固有语义：同一条引用，保存期校验要硬失败、tolerant UI preview 要静默跳过。
   * 所以它走 `RefCallPolicy`（`VALIDATE_CALL_POLICY` / `PREVIEW_CALL_POLICY` /
   * `DISPATCH_CALL_POLICY`），而不是域级的 `dangle`——`dangle` 的语义是「按契约
   * 允许解析不到、留到启动再 fail closed」，dependsOn 从来不是那样。
   *
   * 只有 `onMissing:'skip'` 会跳过；`'fail'` 抛 `agent-dependency-not-found`。
   */
  call: RefCallPolicy
}

/**
 * BFS over `agent.dependsOn`. The `path` carried with each queued entry is
 * the ordered list of ancestor names from the BFS root down to (but not
 * including) the entry itself; revisiting any name on that path is a cycle.
 *
 * Already-visited names that arrived via a *different* path are not cycles —
 * the DAG can re-converge through diamonds; we just don't expand again to
 * avoid redundant work (and the tree-rendering layer collapses repeats into
 * `↑ see above` regardless).
 */
export async function resolveDependsClosure(
  lookup: AgentDependencyLookup,
  root: Agent,
  opts: ResolveClosureOpts,
): Promise<DependsClosureResult> {
  // RFC-223 (PR-1): dependsOn stores agent IDS; the closure BFS resolves by id
  // (getAgentById) and the cycle path is expressed in ids. A rename never
  // re-routes a closure because ids are stable.
  const allowMissing = opts.call.onMissing === 'skip'
  // RFC-271 决策 29（T6f 的**第四处**）：去重键走 `runtimeRefKey`，与 skills /
  // mcp / plugins 三处同源。
  //
  // 收益不在「今天会撞键」——`dependsOn` 数组里只有 agent 一种类型，跨类型碰撞在
  // 这里不可能发生。收益在于 `runtimeIdRef` 的注释本来就把 dependsOn 算进「同一条
  // 读取点」，而这个 BFS 却自带一套裸 id 去重：**注释声称覆盖、实际没接**，正是
  // RFC-271 自己总结的那条根因（机制在 N 处各写一遍）的下一个复发位。接上之后
  // 「引用身份只有一处定义」才真的成立。
  //
  // ⚠️ 只有**去重键**换成 canonical 形态；`path` / `cyclePath` 保持**裸 id**——
  // 它们会进 HTTP 响应（`routes/agents.ts:459/564`）给人读。
  //
  // ⚠️ 直接用 shared 的 `resourceRefKey`，**不经过** backend 的
  // `services/ref/runtimeRef.ts`：后者为了 `agentSkillRef` 需要 `getAgentById`，
  // 从而 import `services/agent`，而 `services/agent` 又 import 本文件的
  // `validateDependsOn` —— 走它会形成 agentDeps → runtimeRef → agent → agentDeps
  // 的环（`bun run depcheck` 的 no-circular 会红）。
  // 2026-10-23 更正：以上为当时的依赖环；RFC-395 II-b O 已删除 Agent facade，
  // 实现路径为 modules/resource-catalog/infrastructure/legacy/agent.ts；RFC-460 起 RuntimeRef 在 shared 的
  // `ref/runtime.ts`。
  //
  // 这不是绕开统一入口：`runtimeRefKey` 本身**就只是** `resourceRefKey` 的一行
  // 转发，shared 的那个才是键的单一定义。三处运行期消费者走 runtimeRef 是因为它们
  // 还要 `agentSkillRef` 那些解析；这里只需要键。
  const keyOf = (id: string): string => resourceRefKey({ k: 'id', type: 'agent', id })
  const visited = new Map<string, Agent>([[keyOf(root.id), root]])
  const order: Agent[] = [root]
  const queue: Array<{ id: string; path: string[] }> = []
  for (const dep of agentReferenceIds(root, 'agent')) {
    queue.push({ id: dep, path: [root.id] })
  }
  while (queue.length > 0) {
    const entry = queue.shift()
    if (entry === undefined) break
    const { id, path } = entry
    // Cycle: this id reappears on the active ancestor path. Slice from the
    // first sighting so the reported path is "B → C → B" (the loop itself)
    // rather than including unrelated prefix.
    const cycleIdx = path.indexOf(id)
    if (cycleIdx >= 0) {
      return { ok: false, cyclePath: [...path.slice(cycleIdx), id] }
    }
    if (visited.has(keyOf(id))) continue
    const agent = await lookup.get(id)
    if (agent === null) {
      if (allowMissing) continue
      throw new DomainError(
        'agent-dependency-not-found',
        `agent '${id}' not found`,
        'invalid-request',
        {
          notFound: [id],
        },
      )
    }
    visited.set(keyOf(id), agent)
    order.push(agent)
    for (const next of agentReferenceIds(agent, 'agent')) {
      queue.push({ id: next, path: [...path, id] })
    }
  }
  return { ok: true, agents: order }
}

/**
 * Save-time guard. Throws on the first violation; callers should let the
 * exception bubble up to the HTTP layer where errorHandler renders the
 * standard `{ ok:false, code, message, details? }` envelope.
 *
 * selfId may not yet exist in the DB (new-agent flow — the create path mints the id
 * up front); the closure is built from a synthetic root carrying the proposed
 * dependsOn list, so the BFS still detects cycles like A → B → A even before A
 * is persisted. RFC-223 (PR-1): keyed by id, so a self-dependency and cycles are
 * detected against stable ids rather than names.
 */
export async function validateDependsOn(
  lookup: AgentDependencyLookup,
  selfId: string,
  dependsOn: readonly string[],
): Promise<void> {
  if (dependsOn.length === 0) return
  await validateAgentDependencies(lookup, selfId, dependsOn)
}

/**
 * "Who depends on me?" — agent.ts uses this in the delete / rename guard so
 * the platform refuses to break references silently. RFC-223 (PR-1): dependsOn
 * stores agent IDS, so the lookup key is the target agent's `agentId`; the
 * returned list keeps both the referencing agents' stable ids and display
 * names. Callers MUST continue to bind disclosure/filtering by id: names are
 * not unique across owners after RFC-223.
 *
 * The provider owns its storage-specific prefilter and exact membership check;
 * this facade exposes only closed dependent identities.
 */
export async function findAgentsDependingOn(
  lookup: AgentReverseDependencyLookup,
  agentId: string,
): Promise<Array<{ id: string; name: string }>> {
  return [...(await lookup.findDependents(agentId))]
}
