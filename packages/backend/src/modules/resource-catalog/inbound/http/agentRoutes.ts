// GET    /api/agents             — list
// GET    /api/agents/:id         — one
// POST   /api/agents             — create
// PUT    /api/agents/:id         — update (any subset of fields)
// DELETE /api/agents/:id         — delete (refuses if referenced)
// POST   /api/agents/:id/rename  — display-name change (refuses name collision)

import {
  agentReferenceIds,
  agentSkillReferences,
  type AgentClosureSummary,
  AgentNameSchema,
  CreateAgentSchema,
  ResolveAgentImportRefsRequestSchema,
  RenameAgentRequestSchema,
  ResourceRefSchema,
  SYSTEM_USER_ID,
} from '@agent-workflow/shared'
import { z } from 'zod'
import type { Hono } from 'hono'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type { AgentOperationDescriptors } from '../../application/agents/operationContracts'
import type { AgentOperationContext } from '@/modules/resource-catalog/public/participants'
import type { AgentQueries } from '@/modules/resource-catalog/public/queries'
import type {
  AgentDependencyQueries,
  AgentImportQueries,
  AgentReferenceQueries,
  AgentResourceIntegrityQueries,
} from '../../application/agents/queryContracts'
import type {
  AgentCatalogResource,
  GetResourceAclCatalogInput,
  UpdateResourceAclCatalogInput,
} from '@/modules/resource-catalog/public/types'
import type { AgentReferenceLabels } from '../../application/agents/queryContracts'
import type {
  CreateAgentCatalogInput,
  DeleteAgentCatalogInput,
  DeleteAgentCatalogReceipt,
  RenameAgentCatalogInput,
  UpdateAgentCatalogInput,
} from '../../application/agents/operationContracts'
import { registerRoute } from '@/platform/http/routeRegistry'
import { registerOperationRoute } from '@/platform/http/operationRoute'
import { captureDeleteSnapshot } from '@/platform/http/deleteSnapshot'
import { SKILL_MERGER_AGENT_ID } from '@/modules/resource-catalog/public/types'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type { Agent } from '@agent-workflow/shared'
import { safeJsonOrEmpty } from '@/platform/http/requestParsing'

export interface AgentRouteDependencies {
  readonly queries: AgentQueries
  readonly referenceQueries: AgentReferenceQueries
  readonly dependencyQueries: AgentDependencyQueries
  readonly resourceIntegrityQueries: AgentResourceIntegrityQueries
  readonly importQueries: AgentImportQueries
  readonly operations: AgentOperationDescriptors
  readonly authorityFor: (actor: Actor) => AgentOperationContext
  readonly listDigitalEmployeeTemplates: () => Promise<readonly AgentCatalogResource[]>
  // RFC-589: the agent launch (`POST /api/agents/:id/tasks`) is task-execution's binding (`mountAgentTaskLaunchRoutes`),
  // mounted right after this one in the same step.
}

interface ClosureRefNameMaps {
  readonly skill: ReadonlyMap<string, string>
  readonly mcp: ReadonlyMap<string, string>
  readonly plugin: ReadonlyMap<string, string>
}

function closureRefNameMaps(labels: AgentReferenceLabels): ClosureRefNameMaps {
  return {
    skill: new Map(labels.skills.map((entry) => [entry.id, entry.name])),
    mcp: new Map(labels.mcps.map((entry) => [entry.id, entry.name])),
    plugin: new Map(labels.plugins.map((entry) => [entry.id, entry.name])),
  }
}

async function filterVisibleAgentRows<T extends AgentCatalogResource>(
  queries: AgentQueries,
  authority: AgentOperationContext,
  rows: readonly T[],
): Promise<T[]> {
  const visible = await Promise.all(rows.map((row) => queries.get(authority, { id: row.id })))
  const visibleIds = new Set(visible.flatMap((row) => (row === null ? [] : [row.id])))
  return rows.filter((row) => visibleIds.has(row.id))
}

export function mountAgentRoutes(app: Hono, module: AgentRouteDependencies): void {
  const {
    queries,
    referenceQueries,
    dependencyQueries,
    resourceIntegrityQueries,
    importQueries,
    operations,
  } = module
  // RFC-099: load-or-404 that treats "missing" and "not visible" identically
  // (same code + message) so existence never leaks to non-granted users.
  async function loadVisibleAgent(actor: Actor, id: string): Promise<AgentCatalogResource> {
    const agent = await queries.get(module.authorityFor(actor), { id })
    if (agent === null) {
      throw new NotFoundError('agent-not-found', 'agent not found')
    }
    return agent
  }

  async function loadClosureNames(
    actor: Actor,
    closure: readonly AgentCatalogResource[],
    visibleAgentIds: ReadonlySet<string>,
  ): Promise<ClosureRefNameMaps> {
    const labels = await referenceQueries.labels(module.authorityFor(actor), {
      agents: closure,
      visibleAgentIds: [...visibleAgentIds],
    })
    return closureRefNameMaps(labels)
  }

  registerOperationRoute(app, {
    descriptor: operations.list,
    method: 'GET',
    path: '/api/agents',
    tokenAccess: 'allow',
    decode: () => ({}),
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/agents/builtins/digital-employee-templates',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Built-in code-writing, diagnosis and pipeline-repair agent templates',
    },
    async (c) =>
      c.json(
        await filterVisibleAgentRows(
          queries,
          module.authorityFor(requestPrincipalOf<Actor>(c)),
          await module.listDigitalEmployeeTemplates(),
        ),
      ),
  )

  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/agents/import-resolve',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Resolve an agent import (pure, no side effect)',
    },
    async (c) => {
      const parsed = ResolveAgentImportRefsRequestSchema.safeParse(await safeJsonOrEmpty(c.req.raw))
      if (!parsed.success) {
        throw new ValidationError('agent-import-invalid', 'invalid agent import references', {
          issues: parsed.error.issues,
        })
      }
      const actor = requestPrincipalOf<Actor>(c)
      return c.json(await importQueries.resolve(module.authorityFor(actor), parsed.data))
    },
  )

  // Stable semantic seam for the hidden Settings resource. PR4 seeds and
  // repairs this exact id; never fall back to its mutable display name.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/agents/builtins/skill-merger',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Built-in skill-merger agent definition',
    },
    async (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      const agent = await queries.get(module.authorityFor(actor), { id: SKILL_MERGER_AGENT_ID })
      if (
        agent === null ||
        agent.id !== SKILL_MERGER_AGENT_ID ||
        agent.builtin !== true ||
        agent.ownerUserId !== SYSTEM_USER_ID
      ) {
        throw new NotFoundError('agent-not-found', 'agent not found')
      }
      return c.json(agent)
    },
  )

  registerOperationRoute(app, {
    descriptor: operations.get,
    method: 'GET',
    path: '/api/agents/:id',
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, agent) => {
      if (agent === null) throw new NotFoundError('agent-not-found', 'agent not found')
      return c.json(agent)
    },
  })

  // RFC-228: actor-safe labels + integrity for the edit form. Existence is
  // computed from the unfiltered inventory; visibility is applied only while
  // projecting names, so a private-but-existing ref is never misreported as
  // deleted and its name is never leaked.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/agents/:id/resource-status',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Referenced-resource status for an agent',
    },
    async (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      const agent = await loadVisibleAgent(actor, c.req.param('id'))
      return c.json(
        await resourceIntegrityQueries.status(module.authorityFor(actor), { root: agent }),
      )
    },
  )

  registerOperationRoute(app, {
    descriptor: operations.create,
    method: 'POST',
    path: '/api/agents',
    tokenAccess: 'allow',
    decode: async (c) => {
      const body = await safeJsonOrEmpty(c.req.raw)
      const parsed = CreateAgentSchema.safeParse(body)
      if (!parsed.success) {
        throw new ValidationError('agent-invalid', 'invalid agent payload', {
          issues: parsed.error.issues,
        })
      }
      return parsed.data satisfies CreateAgentCatalogInput
    },
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, created) => c.json(created, 201),
  })

  registerOperationRoute(app, {
    descriptor: operations.update,
    method: 'PUT',
    path: '/api/agents/:id',
    tokenAccess: 'allow',
    decode: async (c) => {
      const id = c.req.param('id')
      const body = await safeJsonOrEmpty(c.req.raw)
      // RFC-099 (D15) / RFC-223 (PR-1, Codex impl-gate P1-2): reference ACL is
      // enforced INSIDE the agent write participant, bound to the same single resolution that
      // produces the persisted ids. Only NEWLY-added references (diffed by RESOLVED
      // ID, not raw token) are checked — a grandfathered ref re-submitted by name is
      // not mis-flagged as new.
      return {
        id,
        submission: {
          kind: 'json-body',
          body: JSON.stringify(body) ?? '{}',
        },
      } satisfies UpdateAgentCatalogInput
    },
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, updated) => c.json(updated),
  })

  registerOperationRoute(app, {
    descriptor: operations.delete,
    method: 'DELETE',
    path: '/api/agents/:id',
    tokenAccess: 'allow',
    decode: async (c) =>
      ({
        id: c.req.param('id'),
        submission: {
          kind: 'json-body',
          body: await c.req.raw.text().catch(() => ''),
        },
      }) satisfies DeleteAgentCatalogInput,
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, receipt: DeleteAgentCatalogReceipt) => {
      captureDeleteSnapshot(c, requestPrincipalOf<Actor>(c), receipt.deleted)
      return c.body(null, 204)
    },
  })

  registerOperationRoute(app, {
    descriptor: operations.rename,
    method: 'POST',
    path: '/api/agents/:id/rename',
    tokenAccess: 'allow',
    decode: async (c) => {
      const id = c.req.param('id')
      const body = await safeJsonOrEmpty(c.req.raw)
      const parsed = RenameAgentRequestSchema.safeParse(body)
      if (!parsed.success) {
        throw new ValidationError('agent-rename-invalid', 'invalid rename payload', {
          issues: parsed.error.issues,
        })
      }
      return {
        id,
        rename: parsed.data,
      } satisfies RenameAgentCatalogInput
    },
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, renamed) => c.json(renamed),
  })

  // RFC-022: closure read-only endpoint. Returns the BFS-ordered agent list
  // for the named agent's dependsOn closure (root first). Missing closure
  // members surface as `{ name, masked, missing }` placeholders so the UI can
  // distinguish ACL-hidden rows from deleted references.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/agents/:id/closure',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Resolved dependency closure of an agent',
    },
    async (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      const root = await loadVisibleAgent(actor, c.req.param('id'))
      const closure = await dependencyQueries.closure(module.authorityFor(actor), {
        root,
        onMissing: 'skip',
      })
      // `onMissing:'skip'` never produces ok:false (cycles only arise when a
      // name appears on the active path — which agent.ts save guard prevents),
      // but defensively handle the type anyway.
      if (closure.ok === false) {
        return c.json({
          ok: false,
          code: 'agent-dependency-cycle',
          cyclePath: closure.cyclePath,
        })
      }
      // RFC-099 / RFC-223 (PR-1, Codex impl-gate P2-1 + P2-2): project stored id
      // refs to display NAMES (skills/mcp/plugins/dependsOn — never raw ULIDs in the
      // UI), and mask closure members the viewer cannot see. A masked member no
      // longer discloses its NAME: its display identity collapses to its opaque id
      // (and other agents' dependsOn projections keep that id opaque too), so a
      // private dependency's name never leaks (D1 — mirrors the "无权限占位" rule).
      const visible = await filterVisibleAgentRows(
        queries,
        module.authorityFor(actor),
        closure.agents,
      )
      const visibleAgentIds = new Set(visible.map((a) => a.id))
      const names = await loadClosureNames(actor, closure.agents, visibleAgentIds)
      const masked = toAgentClosureSummaries(closure.agents, {
        names,
        visibleAgentIds,
      })
      return c.json({ ok: true, agents: masked })
    },
  )

  // RFC-022: preview endpoint used by AgentForm while editing. Returns
  // HTTP 200 with `ok: false` on validation errors (instead of a 4xx)
  // because every keystroke would otherwise flash red in the browser's
  // network panel. Save-time POST/PUT keep their 400 path.
  const ClosurePreviewBodySchema = z.object({
    /** Existing resource identity; absent for an unsaved create form. */
    id: z.string().min(1).optional(),
    name: AgentNameSchema,
    // RFC-223: the edit form's dependsOn is canonical-id only.
    dependsOn: z.array(ResourceRefSchema).max(64).default([]),
  })
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/agents/closure-preview',
      permissions: ['agents:read'],
      tokenAccess: 'allow',
      summary: 'Preview a closure (pure, no side effect)',
    },
    async (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      const body = await safeJsonOrEmpty(c.req.raw)
      const parsed = ClosurePreviewBodySchema.safeParse(body)
      if (!parsed.success) {
        return c.json({
          ok: false,
          code: 'agent-closure-preview-invalid',
          details: { issues: parsed.error.issues },
        })
      }
      // The closure guard is keyed by the existing agent's immutable id. A new
      // draft has no id and stays synthetic; mutable name is display-only.
      const authority = module.authorityFor(actor)
      const resolved = await dependencyQueries.resolveUsableIds(authority, {
        ids: parsed.data.dependsOn,
      })
      if (resolved.missing.length > 0) {
        return c.json({
          ok: false,
          code: 'acl-missing-refs',
          details: { missing: resolved.missing },
        })
      }
      const dependsOn = resolved.ids
      const existing =
        parsed.data.id === undefined ? null : await loadVisibleAgent(actor, parsed.data.id)
      const selfId = existing?.id ?? ''
      try {
        await dependencyQueries.validate(authority, { selfId, dependsOn })
      } catch (err) {
        if (err instanceof DomainError) {
          return c.json({ ok: false, code: err.code, details: err.details })
        }
        throw err
      }
      // Build a synthetic root agent for closure expansion (self may not exist in
      // DB yet — new-agent flow). validateDependsOn already vetted ids exist + no
      // cycle, so onMissing:'fail' is safe here.
      const syntheticRoot: Agent = existing
        ? { ...existing, dependsOn: [...dependsOn] }
        : ({
            id: selfId,
            name: parsed.data.name,
            description: '',
            outputs: [],
            inputs: [], // RFC-166
            syncOutputsOnIterate: true,
            permission: {},
            skills: [],
            dependsOn: [...dependsOn],
            mcp: [],
            plugins: [],
            frontmatterExtra: {},
            bodyMd: '',
            schemaVersion: 1,
            createdAt: 0,
            updatedAt: 0,
          } satisfies Agent)
      const closure = await dependencyQueries.closure(authority, {
        root: syntheticRoot,
        onMissing: 'fail',
      })
      if (closure.ok === false) {
        // Shouldn't happen — validateDependsOn already screened cycles — but
        // surface defensively so a race doesn't 500.
        return c.json({
          ok: false,
          code: 'agent-dependency-cycle',
          details: { cyclePath: closure.cyclePath },
        })
      }
      const visible = await filterVisibleAgentRows(
        queries,
        module.authorityFor(actor),
        closure.agents,
      )
      const visibleAgentIds = new Set(visible.map((a) => a.id))
      // The unsaved root is a request-local synthetic row, not a persistence
      // record that the catalog visibility query can load. It is nevertheless
      // always visible to the caller who supplied the draft; only its persisted
      // dependency closure is filtered by catalog authority.
      if (existing === null) visibleAgentIds.add(selfId)
      return c.json({
        ok: true,
        agents: toAgentClosureSummaries(closure.agents, {
          names: await loadClosureNames(actor, closure.agents, visibleAgentIds),
          visibleAgentIds,
        }),
      })
    },
  )

  registerOperationRoute(app, {
    descriptor: operations.getAcl,
    method: 'GET',
    path: '/api/agents/:id/acl',
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }) satisfies GetResourceAclCatalogInput,
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, acl) => c.json(acl),
  })

  registerOperationRoute(app, {
    descriptor: operations.updateAcl,
    method: 'PUT',
    path: '/api/agents/:id/acl',
    tokenAccess: 'never',
    decode: async (c) =>
      ({
        id: c.req.param('id'),
        submission: {
          kind: 'json-body',
          body: JSON.stringify(await safeJsonOrEmpty(c.req.raw)) ?? '{}',
        },
      }) satisfies UpdateResourceAclCatalogInput,
    context: (c) => module.authorityFor(requestPrincipalOf<Actor>(c)),
    encode: (c, acl) => c.json(acl),
  })
}

/**
 * RFC-022 closure response shape — minimal projection over `Agent` that the
 * `<DependencyTree>` renderer needs. `skillCount` is computed from
 * `agent.skills.length`; dependency-missing names appear as placeholder rows.
 *
 * RFC-223: skill/MCP/plugin ids are projected to display names via
 * `opts.names`; dependency edges stay in `dependsOnIds`. When
 * `opts.visibleAgentIds` is supplied (the GET closure endpoint), members the
 * viewer cannot see are masked — their display identity collapses to their
 * opaque id, owner is hidden, and their other fields are blanked (D1).
 */
function toAgentClosureSummaries(
  closure: readonly AgentCatalogResource[],
  opts: { names: ClosureRefNameMaps; visibleAgentIds?: ReadonlySet<string> },
): AgentClosureSummary[] {
  const { names, visibleAgentIds } = opts
  const isVisible = (id: string): boolean =>
    visibleAgentIds === undefined || visibleAgentIds.has(id)
  const closureIds = new Set(closure.map((a) => a.id))
  const skillName = (ref: Agent['skills'][number]): string =>
    ref.kind === 'managed' ? (names.skill.get(ref.skillId) ?? ref.skillId) : ref.name

  const out: AgentClosureSummary[] = []
  for (const a of closure) {
    if (!isVisible(a.id)) {
      // Masked: opaque id as identity, everything else blanked.
      out.push({
        id: a.id,
        name: a.id,
        ownerUserId: null,
        description: '',
        skills: [],
        skillCount: 0,
        dependsOnIds: [],
        mcp: [],
        plugins: [],
        masked: true,
        missing: false,
      })
      continue
    }
    out.push({
      id: a.id,
      name: a.name,
      ownerUserId: a.ownerUserId ?? null,
      description: a.description,
      skills: agentSkillReferences(a).map(skillName),
      skillCount: a.skills.length,
      dependsOnIds: a.dependsOn,
      mcp: agentReferenceIds(a, 'mcp').map((id) => names.mcp.get(id) ?? id),
      plugins: agentReferenceIds(a, 'plugin').map((id) => names.plugin.get(id) ?? id),
      masked: false,
      missing: false,
    })
  }
  // Append placeholder rows for dependency IDS referenced by any closure member
  // but not present in the resolved list (dangling / removed). A missing member's
  // name is unknown, so its id stands in as the placeholder identity.
  const missing = new Set<string>()
  for (const a of closure) {
    if (!isVisible(a.id)) continue
    for (const depId of agentReferenceIds(a, 'agent')) {
      if (!closureIds.has(depId)) missing.add(depId)
    }
  }
  for (const id of missing) {
    out.push({
      id,
      name: id,
      ownerUserId: null,
      description: '',
      skills: [],
      skillCount: 0,
      dependsOnIds: [],
      mcp: [],
      plugins: [],
      masked: false,
      missing: true,
    })
  }
  return out
}
