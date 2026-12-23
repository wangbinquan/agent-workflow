// RFC-099 (D15) — SQLite provider adapter for save-time reference usability.
//
// Editing a workflow (or an agent) is the ONLY place per-resource use rights
// are enforced: launching a task checks just the workflow itself (D3), so the
// save-time gate is what stops a user from referencing a private agent /
// skill / mcp / plugin they cannot see. Per D15 the check covers NEW
// references only — references already present in the stored row are
// grandfathered, so losing a grant never bricks saving your own resource.
//
// Ids that do not resolve to any row are NOT this module's business — the
// existing existence validators (validateDependsOn / validateMcpReferences /
// validatePluginReferences; workflows tolerate dangling agent names until
// launch validation) keep their behavior. We only reject names that resolve
// to a row the editor cannot view, and the error deliberately echoes ONLY the
// name the editor typed (no id / description / owner — D1).

import type { AclResourceType, WorkflowDefinition } from '@agent-workflow/shared'
import { collectWorkflowCallRefs, collectWorkgroupCallRefs } from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  hasResourceAclBypass,
  isVisibleRow,
  type AclRow,
} from '@/modules/resource-catalog/domain/resourceAccess'
import { listAclResourceIdentityRowsByNames } from '@/modules/resource-catalog/infrastructure/sqliteAclReadRepository'
import { listGrantedResourceIds } from '@/modules/resource-catalog/infrastructure/sqliteResourceGrantRepository'

/**
 * RFC-243 (§5.3) — workflow references of a workflow definition (call-workflow
 * nodes). Unlike agent refs these are NAME selectors (the authoritative field;
 * `workflowId` is a local cache), deduped in declaration order. A malformed
 * call node without a `workflowName` is skipped — the validator owns that
 * error, exactly like the agent extractor's name-only fail-closed stance.
 */
export function extractWorkflowWorkflowRefs(defn: WorkflowDefinition): string[] {
  return [...new Set(collectWorkflowCallRefs(defn).map((ref) => ref.workflowName))]
}

/** RFC-243 PR-4 — call-workgroup selectors (same name-domain semantics). */
export function extractWorkflowWorkgroupRefs(defn: WorkflowDefinition): string[] {
  return [...new Set(collectWorkgroupCallRefs(defn).map((ref) => ref.workgroupName))]
}

/**
 * RFC-223 (PR-2) — portable EXPORT form of a workflow definition: drop the
 * internal `agentId` from every agent-single node so exported YAML is a
 * name-based selector that resolves against the TARGET environment's agents on
 * import (an id is meaningless across installs). `agentName` is retained as the
 * portable identity. Pure; only agent-single nodes are touched.
 */
export function stripWorkflowNodeAgentIds(def: WorkflowDefinition): WorkflowDefinition {
  return {
    ...def,
    nodes: (def.nodes ?? []).map((node) => {
      if (node.kind !== 'agent-single') return node
      const rec = node as Record<string, unknown>
      if (!('agentId' in rec)) return node
      const { agentId: _drop, ...rest } = rec
      return rest as typeof node
    }),
  }
}

/**
 * RFC-243 (§5.3) — async preflight twin of `resolveRefsUsableById` for the
 * NAME token domain. Existence is not enforced (zero matching rows = dangling,
 * legal to persist); a name is `missing` only when at least one row matches
 * and none is visible to the enforcing actor. Never throws — callers
 * aggregate `missing` across groups into one `acl-missing-refs`.
 */
export async function resolveRefsUsableByName(
  db: PersistenceDb,
  actor: Actor | null,
  type: AclResourceType,
  names: readonly string[],
  /**
   * RFC-282 D4 — D15 grandfathering lives IN the resolver, symmetric with
   * `resolveRefsUsableById`'s `grandfatheredIds`: pass the FULL next name set
   * plus the previously-stored names, and only genuinely-new names are
   * ACL-checked. Callers no longer diff by hand (a forgotten diff silently
   * dropped grandfathering with zero type-level signal).
   */
  opts: { grandfatheredNames?: ReadonlySet<string> } = {},
): Promise<{ missing: Array<{ type: AclResourceType; name: string }> }> {
  const grandfathered = opts.grandfatheredNames ?? new Set<string>()
  const refs = [...new Set(names)].filter((n) => n.length > 0 && !grandfathered.has(n))
  const missing: Array<{ type: AclResourceType; name: string }> = []
  const enforce = actor !== null && !hasResourceAclBypass(actor)
  if (refs.length === 0 || !enforce) return { missing }
  const rows = await listAclResourceIdentityRowsByNames(db, type, refs)
  if (rows.length === 0) return { missing }
  const granted = await listGrantedResourceIds(db, actor, type)
  const byName = groupRowsByName(rows)
  for (const ref of refs) {
    const matched = byName.get(ref)
    if (matched === undefined) continue // dangling until launch
    if (!matched.some((row) => isVisibleRow(actor, row, granted))) {
      missing.push({ type, name: ref }) // echo INPUT token (D1/P2-2)
    }
  }
  return { missing }
}

function groupRowsByName(
  rows: ReadonlyArray<AclRow & { name: string }>,
): Map<string, Array<AclRow & { name: string }>> {
  const byName = new Map<string, Array<AclRow & { name: string }>>()
  for (const row of rows) {
    const bucket = byName.get(row.name)
    if (bucket === undefined) byName.set(row.name, [row])
    else bucket.push(row)
  }
  return byName
}
