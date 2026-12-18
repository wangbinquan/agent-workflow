// RFC-247 D17 / §7 — the API + MCP documentation, generated at runtime.
//
// Everything here is DERIVED: endpoint, tool and resource projections come
// from the closed operation catalog; the permission list comes from shared.
// Nothing is retyped from route or MCP adapter source.
//
// That is the whole design constraint, and it is not about saving effort.
// Hand-written API docs are wrong within a release and stay wrong, because
// nothing fails when they drift. A user reading "needs `workflows:create`" and
// finding that their token 403s has been failed twice — once by the gate and
// once by the page that told them what to ask for. AC-22 locks this: change an
// operation projection or add a tool binding, and this output changes with it.
//
// The docs are trimmed against the caller's effective account permissions.
// `role` remains response/display metadata and a preset-only fallback for pure
// tests; authorization consumers receive the already-resolved permission set.

import {
  grantableMatrixPoints,
  resolveEffectiveAccountPermissions,
  MATRIX_RESOURCES,
  MATRIX_VERBS,
  READ_POINTS,
  type MatrixResource,
  type Permission,
  type Role,
} from '@agent-workflow/shared'
import {
  allOperationResources,
  allOperationRoutes,
  allOperationTools,
} from '@/platform/operations/catalog'

export interface ApiDocEndpoint {
  readonly method: string
  readonly path: string
  readonly summary: string
  readonly permissions: ReadonlyArray<Permission>
  /** True when no permission point is required (see `publicReason`). */
  readonly open: boolean
}

export interface ApiDocTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly permissions: ReadonlyArray<Permission>
  /** Whether the current account can place the points on a token. */
  readonly grantable: boolean
}

export interface ApiDocs {
  readonly role: Role
  /** Every point this account can put on a token, grouped for the matrix UI. */
  readonly grantablePermissions: ReadonlyArray<{
    readonly resource: MatrixResource
    readonly verbs: ReadonlyArray<{ readonly verb: string; readonly permission: Permission }>
  }>
  /** Points every token carries without ticking anything (D3). */
  readonly alwaysGranted: ReadonlyArray<Permission>
  readonly endpoints: ReadonlyArray<ApiDocEndpoint>
  readonly tools: ReadonlyArray<ApiDocTool>
  readonly resourceKinds: ReadonlyArray<{
    readonly kind: string
    readonly operations: ReadonlyArray<unknown>
    readonly bodySchemas: unknown
    readonly querySchema?: unknown
    readonly note?: string
  }>
  readonly mcp: {
    readonly endpoint: string
    readonly transport: string
    readonly auth: string
  }
}

/**
 * Build the documentation for one effective account authority.
 *
 * `tokenAccess: 'never'` endpoints are omitted entirely rather than listed as
 * forbidden: this page documents what a TOKEN can do, and an endpoint no token
 * can reach is not part of that story. (The account and ACL surfaces are the
 * bulk of them — see D6.)
 */
export function buildApiDocs(
  role: Role,
  currentAccountPermissions?: ReadonlySet<Permission>,
): ApiDocs {
  const accountPermissions =
    currentAccountPermissions ??
    resolveEffectiveAccountPermissions({ role, additionalPermissions: [] })
  const grantable = new Set(grantableMatrixPoints(accountPermissions))

  const endpoints = allOperationRoutes()
    .filter((m) => m.tokenAccess !== 'never')
    // Effective-authority trimming: an endpoint whose points the account cannot hold is not
    // "advanced", it is unreachable, and listing it teaches the wrong thing.
    .filter((m) => m.permissions.every((p) => grantable.has(p) || READ_POINTS.includes(p)))
    .map((m) => ({
      method: m.method,
      path: m.path,
      summary: m.summary,
      permissions: m.permissions,
      open: m.permissions.length === 0,
    }))
    .sort((a, b) =>
      a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
    )

  const tools = allOperationTools().map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    permissions: t.permissions,
    grantable: t.permissions.every((p) => grantable.has(p)),
  }))

  const resourceKinds = allOperationResources().map(
    (entry) => entry.description as ApiDocs['resourceKinds'][number],
  )
  // RFC-719: the rows are DERIVED too. Every resource on the shared permission matrix is a row a token can hold, so
  // every one is listed: first those the owners' MCP resource kinds name, in kind order (the order the tools present
  // them), then the matrix resources no kind names, in matrix order. A kind that is not a matrix resource (an
  // addressing unit whose writes reuse another resource's points, RFC-248 T30c) gets no row of its own.
  const matrix: readonly string[] = MATRIX_RESOURCES
  const kindRows = resourceKinds.map((entry) => entry.kind).filter((kind) => matrix.includes(kind))
  const rows = [...kindRows, ...matrix.filter((resource) => !kindRows.includes(resource))]
  const grantablePermissions = rows.flatMap((row) => {
    const resource = row as MatrixResource
    const verbs = MATRIX_VERBS.filter((v) => grantable.has(`${resource}:${v}` as Permission)).map(
      (v) => ({ verb: v, permission: `${resource}:${v}` as Permission }),
    )
    return verbs.length > 0 ? [{ resource, verbs }] : []
  })

  return {
    role,
    grantablePermissions,
    alwaysGranted: READ_POINTS.filter((p) => !p.endsWith(':own') && !p.endsWith(':all')),
    endpoints,
    tools,
    resourceKinds,
    mcp: {
      endpoint: '/api/mcp',
      transport: 'Streamable HTTP (stateless)',
      auth: 'Bearer <personal access token>',
    },
  }
}

/**
 * Client configuration snippets.
 *
 * Kept as data (not prose in the page) so the base URL is substituted once and
 * every snippet stays consistent with the others. The REST example's path is the
 * caller's (RFC-719: the route's owner hands it in through the composition root).
 *
 * The opencode snippet sets `oauth: false` explicitly. Its MCP client
 * auto-detects OAuth otherwise, and against a bearer-token server that
 * detection costs a failed round trip and an error the user has to interpret —
 * verified in the opencode source, recorded in docs/dev-gotchas.md.
 */
export function clientSnippets(
  baseUrl: string,
  restExamplePath: string,
  tokenPlaceholder = '<your-token>',
): Array<{
  id: string
  label: string
  language: string
  code: string
}> {
  const url = `${baseUrl.replace(/\/$/, '')}/api/mcp`
  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      language: 'bash',
      code: `claude mcp add --transport http agent-workflow ${url} \\\n  --header "Authorization: Bearer ${tokenPlaceholder}"`,
    },
    {
      id: 'opencode',
      label: 'opencode',
      language: 'json',
      code: JSON.stringify(
        {
          mcp: {
            'agent-workflow': {
              type: 'remote',
              url,
              headers: { Authorization: `Bearer ${tokenPlaceholder}` },
              // Without this the client probes for OAuth first; this server
              // takes a bearer token.
              oauth: false,
              enabled: true,
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'generic',
      label: 'Any MCP client',
      language: 'json',
      code: JSON.stringify(
        {
          mcpServers: {
            'agent-workflow': {
              type: 'streamable-http',
              url,
              headers: { Authorization: `Bearer ${tokenPlaceholder}` },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'curl',
      label: 'curl (REST)',
      language: 'bash',
      code: `curl -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  ${baseUrl.replace(/\/$/, '')}${restExamplePath}`,
    },
  ]
}

/**
 * `GET /.well-known/mcp` — the discovery document (D18).
 *
 * Deliberately unauthenticated and deliberately empty of anything specific:
 * it says where the endpoint is and how to authenticate, which is what
 * discovery is for. Listing tools here would be an unauthenticated inventory of
 * the platform's capabilities, and the tool list is per-token anyway.
 *
 * `enabled` reflects the live master switch (RFC-247 D10). The first version
 * omitted it, so with `mcpSurfaceEnabled: false` the document still advertised
 * a working endpoint and every client that followed it got refused on each
 * call — a discovery document that describes a surface which is not there is
 * worse than no document, because the failure surfaces as an auth problem at
 * the caller rather than as "this deployment does not expose MCP". It stays
 * unauthenticated-safe: the switch state is an operator posture, not a secret,
 * and anyone can observe it by making one request to the endpoint anyway.
 */
export function wellKnownMcp(baseUrl: string, opts: { enabled: boolean }): Record<string, unknown> {
  const base = baseUrl.replace(/\/$/, '')
  return {
    version: '1',
    endpoint: `${base}/api/mcp`,
    transport: 'streamable-http',
    enabled: opts.enabled,
    authentication: { type: 'bearer', description: 'Personal access token issued from /account' },
    documentation: `${base}/docs/api`,
  }
}
