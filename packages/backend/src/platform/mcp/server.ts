// RFC-247 §4.1 — the MCP endpoint.
//
// `POST /api/mcp`, stateless Streamable HTTP. Every request carries its own
// credential and its own transport instance; nothing about one call survives
// into the next, which is what makes a daemon restart mid-conversation a
// non-event for the client.
//
// ## Transport choice (design §4.1 said `StreamableHTTPServerTransport`)
//
// The SDK ships two implementations of the same wire protocol. The one named
// in the design is the Node `IncomingMessage`/`ServerResponse` wrapper; this
// daemon is Bun + Hono, where a request IS a web-standard `Request`. Using the
// wrapper would mean adapting web-standard objects into Node stream shims and
// back. `WebStandardStreamableHTTPServerTransport` is the same transport
// underneath — the Node one wraps it — and its own docstring gives the Hono
// call as the usage example, so this is the intended entry point rather than a
// clever detour.

import type { Hono, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { withInputJsonSchema } from '@/platform/operations/zodJsonSchema'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { Config } from '@agent-workflow/shared'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { createBoundMcpOperationHandles } from '@/platform/mcp/operationClient'
import {
  McpCallError,
  type McpPrincipal,
  type McpToolContext,
  type McpToolSurface,
} from '@/platform/mcp/tools'
import type { OperationInvoker } from '@/platform/operations/contracts'
import { isMcpSurfaceEnabled } from '@/platform/configuration/mcpSurface'
import { redactSensitiveString } from '@/platform/contracts/redact'
import { ForbiddenError, UnauthorizedError } from '@/platform/errors/domainErrors'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('mcp')

/** Advertised to clients on initialize. */
const SERVER_INFO = { name: 'agent-workflow', version: '1' } as const

/** RFC-639 — what one MCP tool call records; the token call audit adds the PAT and the time. */
export interface McpToolCallAuditRecord {
  /** MCP only — which tool was invoked. */
  readonly toolName?: string
  readonly method?: string
  readonly path?: string
  readonly resourceKind?: string
  readonly resourceId?: string
  readonly statusCode: number
  /** For deletes: the row as it was, before it went away. */
  readonly deletedSnapshot?: unknown
}

/** RFC-644 — the record the audit port receives: one tool call plus who made it, on the MCP channel. */
export interface McpTokenCallRecord<P extends McpPrincipal> extends McpToolCallAuditRecord {
  readonly actor: P
  readonly channel: 'mcp'
}

/**
 * RFC-639 — the one audit call this binding makes. Bootstrap hands in identity-access's token call audit, which
 * satisfies it structurally, so the binding takes no identity-access type.
 */
export interface McpTokenCallAudit<P extends McpPrincipal = McpPrincipal> {
  record(record: McpTokenCallRecord<P>): Promise<unknown>
}

/** RFC-644 — the one configuration fact the transport reads; system-operations' configuration queries satisfy it. */
export interface McpSurfaceSettings {
  read(): Pick<Config, 'mcpSurfaceEnabled'> | Promise<Pick<Config, 'mcpSurfaceEnabled'>>
}

/**
 * RFC-712 — how a tool call reaches the application's work admission. A tool executes on its own response stream,
 * after `handleRequest` has handed the response headers back, so the HTTP gates of a provider switch never see it; the
 * admission does. A read-only long poll (a tool declaring `longPoll`) is aborted when the admission closes and returns
 * early; every other tool is drained.
 */
export interface McpToolExecution {
  readonly work: ApplicationWork
  /** Awaited inside the admitted work, so a drained call's audit row lands before the freeze completes. */
  readonly audit?: (record: McpToolCallAuditRecord) => Promise<void>
}

/** RFC-712: the answer to a tool call that arrived while the admission was closed (the REST 503's code and text). */
const MAINTENANCE_TOOL_RESULT = Object.freeze({
  isError: true as const,
  content: [
    {
      type: 'text' as const,
      text: 'database-maintenance: database migration maintenance is in progress',
    },
  ],
})

export function buildMcpServer(
  surface: McpToolSurface,
  actor: McpPrincipal,
  operationInvoker: OperationInvoker,
  execution: McpToolExecution,
): McpServer {
  const server = new McpServer(SERVER_INFO)
  const audit = execution.audit

  for (const tool of surface.toolsFor(actor)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: withInputJsonSchema(z.object(tool.inputSchema)),
      },
      // The SDK types the callback against the tool's own schema; the registry
      // is heterogeneous by construction, so the shape is re-widened here and
      // the zod schema above is what actually validates the arguments.
      (async (args: Record<string, unknown>, extra: ToolExtra) => {
        const longPoll = tool.longPoll === true
        const outcome = await execution.work.run(
          longPoll ? 'mcp-long-poll' : 'mcp-tool',
          async (workSignal) => {
            // The snapshot a delete route captured rides back on the dispatch
            // result; hold the most recent one so the audit below can carry it.
            let deletedSnapshot: unknown
            const ctx: McpToolContext = {
              actor,
              operations: createBoundMcpOperationHandles({
                binding: tool.binding,
                operations: tool.operations,
                invoke: operationInvoker,
                observe(result) {
                  if (result.auditSnapshot !== undefined) {
                    deletedSnapshot = result.auditSnapshot
                  }
                },
              }),
              progress: async (message) => {
                const token = extra._meta?.progressToken
                // D9 / F9 — no progressToken means the client did not ask to be
                // kept informed. Skipping silently is correct; the call's blocking
                // and timeout behaviour must not change either way.
                if (token === undefined) return
                await extra.sendNotification({
                  method: 'notifications/progress',
                  params: { progressToken: token, message },
                })
              },
              // RFC-712: a long poll also stops when the admission closes (the work signal); other tools never see it
              // aborted, they are drained.
              signal: longPoll ? AbortSignal.any([extra.signal, workSignal]) : extra.signal,
            }
            // RFC-326 (P7): a tool may declare what its audit row names; the
            // converged tools keep reading `kind` / `id` from their arguments.
            const identity = tool.audit?.(args)
            const resourceKind = identity?.kind ?? stringArg(args.kind)
            const resourceId = identity?.id ?? stringArg(args.id)
            // RFC-712: an audit row that fails to write is logged, never turned into the tool's answer (it used to
            // be a detached `void`; awaiting it must not make a completed call read as failed).
            const recordAudit = async (record: McpToolCallAuditRecord): Promise<void> => {
              try {
                await audit?.(record)
              } catch (error) {
                log.warn('mcp token call audit failed', {
                  toolName: tool.name,
                  error: error instanceof Error ? error.message : String(error),
                })
              }
            }
            let result: unknown
            try {
              result = await tool.handler(args, ctx)
            } catch (err) {
              await recordAudit({
                toolName: tool.name,
                resourceKind,
                resourceId,
                statusCode: err instanceof McpCallError ? err.status : 400,
              })
              return toolError(err)
            }
            // Audited per TOOL, not per HTTP request: every MCP call is the same
            // `POST /api/mcp`, so the request line carries no information an
            // operator can use. The tool name and its arguments' resource
            // identity do.
            await recordAudit({
              toolName: tool.name,
              resourceKind,
              resourceId,
              statusCode: 200,
              deletedSnapshot,
            })
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
            }
          },
          { abortOnClose: longPoll },
        )
        // RFC-712: not admitted — a provider switch is freezing the database. Nothing ran, so nothing is audited.
        return outcome.admitted ? outcome.value : MAINTENANCE_TOOL_RESULT
      }) as never,
    )
  }
  return server
}

function stringArg(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

interface ToolExtra {
  signal: AbortSignal
  _meta?: { progressToken?: string | number }
  sendNotification: (n: {
    method: 'notifications/progress'
    params: { progressToken: string | number; message: string }
  }) => Promise<void>
}

/**
 * RFC-247 §4.3 — a refusal a model can act on.
 *
 * A permission failure names the missing point, because the useful next step is
 * for the model to tell its user "this token needs `workflows:create`" rather
 * than to retry the same call. Every text goes through the redactor first:
 * opencode's MCP client concatenates `isError` content and throws it, so the
 * error path is as much of a leak surface as the success path (§2.4).
 */
function toolError(err: unknown): {
  isError: true
  content: Array<{ type: 'text'; text: string }>
} {
  let text: string
  if (err instanceof McpCallError) {
    text =
      err.code === 'forbidden'
        ? `permission denied: ${err.message}. Call describe_capabilities to see what this token holds.`
        : `${err.code}: ${err.message}`
  } else if (err instanceof Error) {
    text = err.message
  } else {
    text = String(err)
  }
  return { isError: true, content: [{ type: 'text', text: redactSensitiveString(text) }] }
}

export interface McpTransportDeps<P extends McpPrincipal> {
  /** RFC-672 — the assembled tool surface (the composition root's `composeMcpToolSurface`). */
  readonly tools: McpToolSurface
  readonly tokenCallAudit: McpTokenCallAudit<P>
  readonly configuration: McpSurfaceSettings
  readonly operationInvokerFor: (actor: P) => OperationInvoker
  /**
   * RFC-712 — the application's work admission; every tool execution, its audit row included, runs through it. The
   * admission is the audit's write window: a call it admitted finishes before a freeze completes (or the freeze fails
   * and the source reopens), and a call it refused runs and records nothing.
   */
  readonly work: ApplicationWork
}

export function mountMcpTransport<P extends McpPrincipal>(
  app: Hono,
  deps: McpTransportDeps<P>,
): void {
  // Deliberately NOT registerRoute: `/api/mcp` is a transport, not a REST
  // endpoint with a permission point. Its authorization happens per TOOL, from
  // the same declarations `tools/list` filters on. The exemption is recorded in
  // `EXEMPT_MOUNTS` (platform/http/routeRegistry.ts) so the coverage self-check treats it as
  // a decision rather than an oversight.
  //
  // `app.all` rather than `app.post`: in stateless mode the transport answers
  // GET and DELETE with 405, which is what the Streamable HTTP spec asks for.
  // Mounting POST alone would turn those into a 404 — "no such endpoint" —
  // which tells a client to look elsewhere for a server that is right here.
  const handler: MiddlewareHandler = async (c) => {
    const actor = requestPrincipalOf<P>(c)
    // D10 — one switch closes both the MCP endpoint and token minting.
    if (!isMcpSurfaceEnabled(await deps.configuration.read())) {
      throw new ForbiddenError('mcp-surface-disabled', 'the MCP surface is disabled')
    }
    // Only PATs. A session cookie reaching this endpoint would mean a browser
    // was talked into driving the platform on someone's behalf; the daemon
    // token would mean the deployment's root credential is being used as an
    // agent credential. Neither is a thing anyone needs.
    if (actor.source !== 'pat') {
      // 401, not 403 — D10 says so explicitly, and the distinction is
      // meaningful here: the caller presented a credential this endpoint does
      // not accept AT ALL, so the actionable answer is "authenticate with a
      // personal access token", not "your permissions are insufficient". The
      // first version used 403 and a test asserted it, so implementation and
      // test agreed with each other while both disagreed with the contract.
      throw new UnauthorizedError('the MCP endpoint accepts personal access tokens only')
    }

    const server = buildMcpServer(deps.tools, actor, deps.operationInvokerFor(actor), {
      work: deps.work,
      // RFC-712: awaited inside the admitted tool execution (no longer `void`): the drain counts the call until its
      // audit row has landed.
      async audit(record) {
        await deps.tokenCallAudit.record({ ...record, actor, channel: 'mcp' })
      },
    })
    const transport = new WebStandardStreamableHTTPServerTransport({
      // Stateless: no session id, no server-side conversation state. A blocking
      // tool still streams its progress on ITS OWN response, which is why
      // watch_task works without sessions.
      sessionIdGenerator: undefined,
    })
    await server.connect(transport)
    // NOT closed here. `handleRequest` returns as soon as the response HEADERS
    // are ready; its body is a stream the transport is still writing into, so
    // closing on the way out truncates every answer to zero bytes (observed:
    // 200 with an empty body, which reads exactly like a working endpoint that
    // has nothing to say). The transport ends its own stream when the request's
    // responses are all sent, and the server/transport pair — referenced only
    // by each other — becomes collectable then.
    return await transport.handleRequest(c.req.raw)
  }

  app.all('/api/mcp', handler)
}
