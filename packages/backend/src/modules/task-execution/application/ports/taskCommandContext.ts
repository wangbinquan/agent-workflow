// RFC-663 (RFC-294 W9-C) — the operation context a task command carries from its inbound adapter.
//
// identity-access mints the `CommandContext` (operationId / correlationId / causationId) from the request's admitted
// authority; the route takes it through this port, the way `./actor.ts` takes the principal, so the binding keeps to its
// own module. The context object travels by reference and is never spread or serialized (a copy is no longer the
// trusted context); a command reads the three ids only where it writes an event or a log line.
import type { CommandContext } from '@/modules/identity-access/public/participants'
import type { Actor } from './actor'

/** How the request reached the route: the bound MCP invoker marks its requests; every other request is HTTP. */
export type TaskCommandTransport = 'http' | 'mcp'

/** One task command's operation context, as the inbound adapter created it. */
export interface TaskCommandContext {
  readonly operation: CommandContext
  /** The context's transport, kept beside it for the command's log line (the context's own copy is not readable here). */
  readonly transport: TaskCommandTransport
}

/** Bootstrap binds identity-access's direct context factory; the route calls it once per command request. */
export interface TaskCommandContextFactory {
  forRequest(actor: Actor, transport: TaskCommandTransport): TaskCommandContext
}
