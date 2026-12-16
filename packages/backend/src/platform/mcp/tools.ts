// RFC-247 §4.2 — the MCP tool set.
//
// One declarative surface. A tool names the permission points it needs, and
// `tools/list` filtering, the pre-call check and the generated documentation
// all read that same field — the `RouteMeta` discipline applied to the second
// channel, for the same reason: a capability list that is written twice is a
// capability list that disagrees with itself.
//
// RFC-672 (RFC-294 S18 step 3): this file is the mechanism. Each named tool is
// defined by the module whose route it terminates (`modules/<owner>/inbound/mcp/`,
// `defineMcpTool`), each resource kind likewise (`McpResourceKindDef`), and the
// composition root assembles them in their `tools/list` order
// (`bootstrap/mcpToolContributions.ts` → `assembleMcpToolSurface`). What stays
// here: the tool and context contracts, the call-error envelope, the assembly and
// its closure checks, the generic resource tools, `describe_capabilities`, and the
// catalog projection registered once the routes are mounted.
//
// Every handler invokes operation refs its owner declared next to its routes.
// The compatibility adapter targets the already-mounted main route table; no
// tool chooses a method/URL or creates a second transport stack.
//
// ## Why named task tools but converged resource tools (D11)
//
// The task domain is where a model spends its time and where mistakes are
// expensive, so those verbs are spelled out: each named tool carries its own
// description, its own argument names, and its own warnings. The resource domain
// is broad, uniform, and mostly CRUD; every resource kind × four verbs as named
// tools would be dozens of entries whose descriptions differ only in a noun,
// drowning the task tools that matter. `resource_read` / `resource_write` take
// `kind` + `method` instead, and `describe_resource` hands back the schema for a
// kind on request.

import { z } from 'zod'
import type { Permission, Role } from '@agent-workflow/shared'
import type { RequestPrincipal } from '@/platform/http/requestPrincipal'
import {
  compositeBinding,
  directBinding,
  localBinding,
  parameterizedBinding,
} from '@/platform/mcp/operationBindings'
import type { McpOperationHandles, McpOperationRefs } from '@/platform/mcp/operationClient'
import {
  bodySchemasFor,
  querySchemaFor,
  type McpResourceBodySchemas,
  type ResourceBodySchemas,
} from '@/platform/mcp/resourceSchemas'
import {
  lookupDeclaredHttpOperationById,
  lookupHttpOperationById,
  OperationCatalogError,
  registerMcpOperationProjection,
} from '@/platform/operations/catalog'
import type {
  HttpOperationRef,
  McpOperationBinding,
  OperationResult,
} from '@/platform/operations/contracts'

/** RFC-644 — the principal the MCP surface reads: the platform request principal plus the account role (display only). */
export interface McpPrincipal extends RequestPrincipal {
  readonly user: RequestPrincipal['user'] & { readonly role: Role }
}

export interface McpToolContext<R extends McpOperationRefs = Record<never, never>> {
  readonly actor: McpPrincipal
  readonly operations: McpOperationHandles<R>
  /** Progress heartbeat; a no-op when the client sent no progressToken. */
  readonly progress: (message: string) => Promise<void>
  readonly signal: AbortSignal
}

export interface McpToolDef<N extends string = string> {
  readonly name: N
  readonly title: string
  readonly description: string
  /**
   * Points required to CALL the tool, ANDed. Empty means "reads", which every
   * valid token has (D3) — those tools are always listed.
   */
  readonly permissions: ReadonlyArray<Permission>
  readonly inputSchema: Record<string, z.ZodType>
  readonly handler: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown>
  /**
   * RFC-326 (P7) — what the audit row should name for this call. The converged
   * resource tools carry `kind` / `id` in their arguments and need nothing here;
   * a named tool whose identity lives under another argument name (the review
   * tools: `nodeRunId`) declares it, so `token_audit.resource_kind/id` stop being
   * blank for every call on a human gate.
   */
  readonly audit?: (args: Record<string, unknown>) => { kind: string; id?: string }
  /** RFC-672 — the operations the handler calls by name (the generic tools reach theirs through `dependency`). */
  readonly operations: McpOperationRefs
  /** RFC-344 — the closed set of operations the tool may invoke; derived from `operations` for a named tool. */
  readonly binding: McpOperationBinding
  /**
   * RFC-712 — a read-only long poll (`watch_task`): the application's work admission aborts its signal when a provider
   * switch closes it, and the tool returns early. Every other tool is drained instead.
   */
  readonly longPoll?: true
}

/** RFC-672 — what an owner writes for one named tool. */
export interface McpToolSpec<N extends string, R extends McpOperationRefs> {
  readonly name: N
  readonly title: string
  readonly description: string
  readonly permissions: ReadonlyArray<Permission>
  readonly inputSchema: Record<string, z.ZodType>
  readonly audit?: (args: Record<string, unknown>) => { kind: string; id?: string }
  /**
   * `direct`: the tool is one operation. `composite`: the handler calls several (or
   * one of them, by its own logic); every one of them is still closed over here.
   */
  readonly binding: 'direct' | 'composite'
  /** The owner's operation refs, keyed by the handle names the handler calls. */
  readonly operations: R
  readonly handler: (args: Record<string, unknown>, ctx: McpToolContext<R>) => Promise<unknown>
  /** RFC-712 — see `McpToolDef.longPoll`; only a read-only tool that honours `ctx.signal` may declare it. */
  readonly longPoll?: true
}

/** RFC-672 — one named tool from its owner's spec; the binding is derived from the refs it names. */
export function defineMcpTool<const N extends string, const R extends McpOperationRefs>(
  spec: McpToolSpec<N, R>,
): McpToolDef<N> {
  const refs = Object.values(spec.operations)
  if (refs.length === 0 || (spec.binding === 'direct' && refs.length !== 1)) {
    throw new Error(
      `${spec.name}: a ${spec.binding} tool names ${spec.binding === 'direct' ? 'exactly one operation' : 'its operations'}`,
    )
  }
  const binding =
    spec.binding === 'direct'
      ? directBinding(spec.name, refs[0]!)
      : compositeBinding(spec.name, refs)
  return Object.freeze({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    permissions: spec.permissions,
    inputSchema: spec.inputSchema,
    ...(spec.audit === undefined ? {} : { audit: spec.audit }),
    operations: Object.freeze({ ...spec.operations }),
    binding,
    handler: spec.handler as McpToolDef['handler'],
    ...(spec.longPoll === true ? { longPoll: true as const } : {}),
  })
}

/** RFC-672 — an owner's tools keyed by name (a duplicate name is a load error in that owner). */
export function mcpToolsByName<const T extends ReadonlyArray<McpToolDef>>(
  tools: T,
): Readonly<{ [K in T[number]['name']]: McpToolDef<K> }> {
  const byName: Record<string, McpToolDef> = {}
  for (const tool of tools) {
    if (byName[tool.name] !== undefined) throw new Error(`duplicate MCP tool '${tool.name}'`)
    byName[tool.name] = tool
  }
  return Object.freeze(byName) as Readonly<{ [K in T[number]['name']]: McpToolDef<K> }>
}

// -----------------------------------------------------------------------------
// Call results
// -----------------------------------------------------------------------------

/** Everything a dispatch answer needs to become a tool result. */
export function unwrap(res: OperationResult): unknown {
  if (res.status >= 400) throw new McpCallError(res)
  return res.body
}

/**
 * A business refusal, carrying the code the REST channel would have returned.
 * `details` is deliberately dropped — it can hold internal structure (row ids,
 * file paths, actor permission dumps) that has no place in a model's context.
 */
export class McpCallError extends Error {
  readonly status: number
  readonly code: string
  constructor(res: OperationResult) {
    // The daemon's error envelope is FLAT — `{ok:false, code, message, details}`
    // (platform/errors/domainErrors.ts `toPayload`), not `{error:{…}}`. Reading the wrong shape
    // would degrade every business refusal to a generic "request failed",
    // throwing away the one part a model can act on.
    const body = res.body as { code?: string; message?: string } | null
    const code = body?.code ?? 'error'
    const message = body?.message ?? `request failed with status ${res.status}`
    super(message)
    this.name = 'McpCallError'
    this.status = res.status
    this.code = code
  }
}

// -----------------------------------------------------------------------------
// Resource domain (D11 — converged tools)
// -----------------------------------------------------------------------------

export type McpResourceVerb = 'list' | 'facets' | 'get' | 'create' | 'update' | 'delete'

const RESOURCE_VERBS: ReadonlyArray<McpResourceVerb> = [
  'list',
  'facets',
  'get',
  'create',
  'update',
  'delete',
]
const READ_VERBS: ReadonlyArray<McpResourceVerb> = ['list', 'facets', 'get']
const WRITE_VERBS: ReadonlyArray<McpResourceVerb> = ['create', 'update', 'delete']

export interface McpResourceOperationPresentation {
  /**
   * The route ALSO demands `?confirm=true` as an irreversibility ack, separate
   * from RFC-247's type-to-confirm body.
   */
  readonly confirmQuery?: boolean
  /**
   * RFC-248: 这个 kind 的 delete 支持 `?force=1`（摘除引用 / 停发计划）。
   * 没有它的话，MCP 调用方收到 409 后**无路可走**——`resource_write` 不接
   * 任何 query，往 body 里塞 `force` 也会被 REST 路由忽略（它读的是查询串）。
   */
  readonly forceQuery?: boolean
}

export interface McpResourcePresentation {
  readonly create?: McpResourceOperationPresentation
  readonly update?: McpResourceOperationPresentation
  readonly delete?: McpResourceOperationPresentation
  /** Surfaced by describe_resource when the shape is not the obvious one. */
  readonly note?: string
}

/**
 * RFC-672 — one resource kind the converged tools address, as its owner declares it.
 *
 * What each kind actually supports is read off its owner's real routes rather
 * than assumed from the kind name: a kind lists only the verbs it has, the refs
 * carry their own method and path, and a missing verb is an honest refusal.
 * RFC-248 T30c: the kind is NOT always the permission domain — a kind whose
 * writes are gated on another matrix resource's points names it.
 */
export interface McpResourceKindDef {
  readonly kind: string
  /** The matrix resource whose points gate writes; the kind itself when absent. */
  readonly permissionDomain?: string
  readonly operations: Readonly<Partial<Record<McpResourceVerb, HttpOperationRef>>>
  /** The zod objects the create / update routes validate with (converted on demand). */
  readonly bodySchemas?: McpResourceBodySchemas
  /** RFC-327: `resource_read`'s `query` contract for this kind, when it has one. */
  readonly querySchema?: z.ZodType
  readonly presentation?: McpResourcePresentation
}

export interface McpResourceDescription {
  kind: string
  operations: Array<{ operation: string; method: string; path: string; permission: string | null }>
  bodySchemas: ResourceBodySchemas
  /** RFC-327: `resource_read`'s `query` contract for this kind, when it has one. */
  querySchema?: unknown
  note?: string
}

export interface McpCapabilities {
  role: Role
  granted: Permission[]
  toolsAvailable: string[]
  toolsUnavailable: Array<{ tool: string; missing: Permission[] }>
}

/**
 * RFC-672 — the wording of the platform's generic tools where it names the
 * assembled kinds (or a permission point) by example. It describes the set the
 * composition root assembles, so that is where it is written.
 */
export interface McpGenericToolWording {
  readonly resourceRead: {
    readonly description: string
    readonly method: string
    readonly query: string
  }
  readonly resourceWrite: { readonly force: string }
  readonly describeResource: { readonly description: string }
  readonly describeCapabilities: { readonly description: string }
}

/** RFC-672 — the assembled surface: every tool in `tools/list` order, the kinds, and the reads over them. */
export interface McpToolSurface {
  readonly tools: ReadonlyArray<McpToolDef>
  readonly kinds: ReadonlyArray<McpResourceKindDef>
  /**
   * RFC-247 D10 — the tools a given token may see.
   *
   * Filtering `tools/list` is not a security boundary (the route gate is); it is
   * an accuracy one. A model shown a tool it may not call will eventually try it,
   * and spending a turn to learn it was never allowed is worse than never having
   * been offered it.
   */
  toolsFor(actor: McpPrincipal): ReadonlyArray<McpToolDef>
  describeResource(kind: string): McpResourceDescription
  describeCapabilities(actor: McpPrincipal): McpCapabilities
}

const DESCRIBE_RESOURCE_OPERATION = 'mcp.describe-resource.v1'
const DESCRIBE_CAPABILITIES_OPERATION = 'mcp.describe-capabilities.v1'

const permissionDomainOf = (kind: McpResourceKindDef): string => kind.permissionDomain ?? kind.kind

/**
 * RFC-672 — assemble the surface from the owners' tools and kinds (in the order
 * given) and append the four generic tools. A duplicate tool or kind name is an
 * assembly error; so is an empty kind set (`z.enum` needs one).
 */
export function assembleMcpToolSurface(input: {
  readonly tools: ReadonlyArray<McpToolDef>
  readonly kinds: ReadonlyArray<McpResourceKindDef>
  readonly wording: McpGenericToolWording
}): McpToolSurface {
  const kinds = new Map<string, McpResourceKindDef>()
  for (const kind of input.kinds) {
    if (kind.kind === '' || kinds.has(kind.kind)) {
      throw new Error(`MCP resource kind '${kind.kind}' is empty or declared twice`)
    }
    kinds.set(kind.kind, kind)
  }
  const kindNames = [...kinds.keys()]
  if (kindNames.length === 0) throw new Error('the MCP surface needs at least one resource kind')
  const kindEnum = () => z.enum(kindNames as [string, ...string[]])

  const resourcePresentationFor = (kind: unknown): McpResourcePresentation => {
    const entry = kinds.get(String(kind))
    if (entry === undefined) throw new Error(`unknown resource kind: ${String(kind)}`)
    return entry.presentation ?? {}
  }

  const resourceOperationFor = (kind: unknown, method: McpResourceVerb): HttpOperationRef => {
    const operation = kinds.get(String(kind))?.operations[method]
    if (operation === undefined) {
      if (method === 'facets') {
        throw new Error(`${String(kind)} has no facets`)
      }
      const note = resourcePresentationFor(kind).note
      throw new Error(
        `unknown resource operation: ${String(kind)}:${method}` +
          (note === undefined ? '' : ` — ${note}`),
      )
    }
    return operation
  }

  const describeResource = (kind: string): McpResourceDescription => {
    const presentation = resourcePresentationFor(kind)
    const entry = kinds.get(kind)!
    const ops: McpResourceDescription['operations'] = []
    for (const operation of RESOURCE_VERBS) {
      const op = entry.operations[operation]
      if (op === undefined) continue
      ops.push({
        operation,
        method: op.method,
        path: op.path,
        // Reads need no point (D3); writes need the matching verb.
        // RFC-248 T30c: 权限点用**权限域**拼，不是 kind——一个借用别的矩阵资源
        // 权限的 kind，它的写点是那个域的 `<domain>:update` 之类。
        permission: READ_VERBS.includes(operation)
          ? null
          : `${permissionDomainOf(entry)}:${operation}`,
      })
    }
    // The field contract, derived from the same zod objects the routes validate
    // with. `resource_write` points callers here for it; before this it was the
    // one question this tool could not answer.
    const bodySchemas = bodySchemasFor(entry.bodySchemas)
    const querySchema = querySchemaFor(entry.querySchema)
    const base = { kind, operations: ops, bodySchemas }
    const withQuery = querySchema === undefined ? base : { ...base, querySchema }
    return presentation.note === undefined ? withQuery : { ...withQuery, note: presentation.note }
  }

  const resourceCases = (
    verbs: ReadonlyArray<McpResourceVerb>,
  ): Array<{ selector: string; operation: HttpOperationRef }> => {
    const cases: Array<{ selector: string; operation: HttpOperationRef }> = []
    for (const [kind, entry] of kinds) {
      for (const verb of verbs) {
        const operation = entry.operations[verb]
        if (operation !== undefined) cases.push({ selector: `${kind}:${verb}`, operation })
      }
    }
    return cases
  }

  const resourceTools: ReadonlyArray<McpToolDef> = [
    Object.freeze({
      name: 'resource_read',
      title: 'Read resources',
      description: input.wording.resourceRead.description,
      permissions: [],
      inputSchema: {
        kind: kindEnum().describe('Resource type'),
        method: z.enum(['list', 'get', 'facets']).describe(input.wording.resourceRead.method),
        id: z.string().min(1).optional().describe('Required when method is "get"'),
        // RFC-327：过滤参数直通到 REST 的查询串。之前这个工具一个参数都不收,于是
        // 「按 scope / 标签找知识」在 MCP 上只能全量拉回来自己筛——正文还要逐条 get。
        query: z
          .record(z.string(), z.string())
          .optional()
          .describe(input.wording.resourceRead.query),
      },
      operations: Object.freeze({}),
      binding: parameterizedBinding('resource_read', resourceCases(READ_VERBS)),
      handler: async (args: Record<string, unknown>, ctx: McpToolContext) => {
        const method = args.method === 'get' ? 'get' : args.method === 'facets' ? 'facets' : 'list'
        const operation = resourceOperationFor(args.kind, method)
        return unwrap(
          await ctx.operations.dependency(operation, {
            ...(method === 'get' ? { params: { id: String(args.id) } } : {}),
            query: args.query as Record<string, string> | undefined,
          }),
        )
      },
    }),
    Object.freeze({
      name: 'resource_write',
      title: 'Create, update or delete a resource',
      description:
        'Write to a resource of any kind. The token must hold the matching permission for that kind and verb — ' +
        'call describe_capabilities to see which it has. Deletion is irreversible and requires the resource ' +
        "name in `confirm`; call describe_resource for a kind's field schema before creating or updating.",
      // Declared empty and checked PER CALL against (kind, method): a token that
      // may create one kind but not delete it still needs this tool listed.
      // The real gate is the route's own, which cannot be bypassed from here.
      permissions: [],
      inputSchema: {
        kind: kindEnum().describe('Resource type'),
        method: z.enum(['create', 'update', 'delete']),
        id: z.string().min(1).optional().describe('Required for update and delete'),
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Field values for create/update — see describe_resource'),
        confirm: z
          .string()
          .min(1)
          .optional()
          .describe('Required for delete: the exact resource name'),
        force: z.boolean().optional().describe(input.wording.resourceWrite.force),
      },
      operations: Object.freeze({}),
      binding: parameterizedBinding('resource_write', resourceCases(WRITE_VERBS)),
      handler: async (args: Record<string, unknown>, ctx: McpToolContext) => {
        const method = args.method as 'create' | 'update' | 'delete'
        const operation = resourceOperationFor(args.kind, method)
        const presentation = resourcePresentationFor(args.kind)[method]
        if (method === 'create') {
          return unwrap(await ctx.operations.dependency(operation, { body: args.body ?? {} }))
        }
        if (typeof args.id !== 'string' || args.id === '') {
          throw new Error(`resource_write: \`id\` is required for ${method}`)
        }
        if (method === 'update') {
          return unwrap(
            await ctx.operations.dependency(operation, {
              params: { id: args.id },
              body: args.body ?? {},
            }),
          )
        }
        if (typeof args.confirm !== 'string' || args.confirm === '') {
          throw new Error(
            'resource_write: `confirm` must carry the exact resource name to delete it',
          )
        }
        // `body` is merged in, not dropped: several kinds fence their deletes on
        // a revision (`expectedUpdatedAt` / `expectedVersion` / …). Those fields
        // arrive here the same way they arrive from the web UI — read first, pass
        // what you read. Filling them in on the caller's behalf would defeat the
        // fence exactly when it matters, which is when two writers race.
        return unwrap(
          await ctx.operations.dependency(operation, {
            params: { id: args.id },
            // A kind may gate hard-delete on a `?confirm=true` QUERY (its own
            // irreversibility ack) IN ADDITION to the token's type-to-confirm
            // body. Sending only the body made every such delete fail with
            // `confirm-required`.
            query: {
              ...(presentation?.confirmQuery === true ? { confirm: 'true' } : {}),
              // RFC-248: 强制删除走查询串（REST 路由读的是 `?force=1`）。
              ...(presentation?.forceQuery === true && args.force === true ? { force: '1' } : {}),
            },
            body: { ...(args.body ?? {}), confirm: args.confirm },
          }),
        )
      },
    }),
    Object.freeze({
      name: 'describe_resource',
      title: 'Describe a resource kind',
      description: input.wording.describeResource.description,
      permissions: [],
      inputSchema: { kind: kindEnum() },
      operations: Object.freeze({}),
      binding: localBinding('describe_resource', DESCRIBE_RESOURCE_OPERATION),
      handler: async (args: Record<string, unknown>) => describeResource(String(args.kind)),
    }),
  ]

  // ---------------------------------------------------------------------------
  // Introspection
  // ---------------------------------------------------------------------------

  const describeCapabilities = (actor: McpPrincipal): McpCapabilities => {
    const granted = [...actor.permissions].sort()
    const available: string[] = []
    const unavailable: Array<{ tool: string; missing: Permission[] }> = []
    for (const tool of tools) {
      const missing = tool.permissions.filter((p) => !actor.permissions.has(p))
      if (missing.length === 0) available.push(tool.name)
      else unavailable.push({ tool: tool.name, missing })
    }
    return {
      role: actor.user.role,
      granted,
      toolsAvailable: available,
      toolsUnavailable: unavailable,
    }
  }

  const introspectionTools: ReadonlyArray<McpToolDef> = [
    Object.freeze({
      name: 'describe_capabilities',
      title: 'What can this token do',
      description: input.wording.describeCapabilities.description,
      permissions: [],
      inputSchema: {},
      operations: Object.freeze({}),
      binding: localBinding('describe_capabilities', DESCRIBE_CAPABILITIES_OPERATION),
      handler: async (_args: Record<string, unknown>, ctx: McpToolContext) =>
        describeCapabilities(ctx.actor),
    }),
  ]

  const tools: ReadonlyArray<McpToolDef> = Object.freeze([
    ...input.tools,
    ...resourceTools,
    ...introspectionTools,
  ])
  const names = new Set<string>()
  for (const tool of tools) {
    if (names.has(tool.name)) throw new Error(`duplicate MCP tool '${tool.name}'`)
    names.add(tool.name)
    if (tool.binding.toolName !== tool.name) {
      throw new Error(`${tool.name}: binding toolName is '${tool.binding.toolName}'`)
    }
  }

  return Object.freeze({
    tools,
    kinds: Object.freeze([...kinds.values()]),
    toolsFor: (actor: McpPrincipal) =>
      tools.filter((tool) =>
        tool.permissions.every((permission) => actor.permissions.has(permission)),
      ),
    describeResource,
    describeCapabilities,
  })
}

/**
 * RFC-672 — register the assembled surface with the operation catalog, once the
 * application's routes are mounted and before the catalog's closure check
 * (`createComposedApp`). Every ref a tool or kind names must match the operation
 * the catalog declared for its id (method and path), and a kind's advertised
 * permissions must be what its routes demand: a read needs no point beyond the
 * domain's read, a write needs `<domain>:<verb>`. The surface itself stays usable
 * without this (describe_resource answers from the refs).
 */
export function registerMcpToolSurface(surface: McpToolSurface): void {
  const problems: string[] = []
  const check = (owner: string, ref: HttpOperationRef): void => {
    const declared = lookupDeclaredHttpOperationById(ref.id)
    if (declared === undefined) {
      problems.push(`${owner}: operation '${ref.id}' is not declared`)
    } else if (declared.method !== ref.method || declared.path !== ref.path) {
      problems.push(
        `${owner}: '${ref.id}' is declared as ${declared.method} ${declared.path}, not ${ref.method} ${ref.path}`,
      )
    }
  }
  for (const tool of surface.tools) {
    for (const ref of Object.values(tool.operations)) check(tool.name, ref)
  }
  for (const kind of surface.kinds) {
    const domain = permissionDomainOf(kind)
    for (const verb of RESOURCE_VERBS) {
      const ref = kind.operations[verb]
      if (ref === undefined) continue
      check(`${kind.kind}:${verb}`, ref)
      const route = lookupHttpOperationById(ref.id)
      if (route === undefined) continue
      const expected = READ_VERBS.includes(verb)
        ? route.permissions.every((permission) => permission === `${domain}:read`)
        : route.permissions.includes(`${domain}:${verb}` as Permission)
      if (!expected) {
        problems.push(
          `${kind.kind}:${verb}: the route demands [${route.permissions.join(', ')}], which describe_resource does not report`,
        )
      }
    }
  }
  if (problems.length > 0) {
    throw new OperationCatalogError(
      `MCP surface does not match the operation catalog: ${problems.join('; ')}`,
    )
  }
  registerMcpOperationProjection(
    surface.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      permissions: tool.permissions,
      binding: tool.binding,
    })),
    surface.kinds.map((kind) => ({
      kind: kind.kind,
      description: surface.describeResource(kind.kind),
    })),
  )
}
