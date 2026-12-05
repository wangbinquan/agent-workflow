// RFC-247 D9 — the rules that decide what a TOKEN may see.
//
// "Reads are always on" (D3) is what makes a token usable: a client that can
// create a workflow but cannot list agents to reference is useless. The cost is
// that every read surface is reachable by every token, including one whose
// matrix is empty. So the read path has to be the thing that hides secrets,
// not the permission matrix.
//
// WHY EACH RULE LIVES IN ONE PLACE AND NOT IN A FEW `if`s AT THE CALL SITES
//
// The redaction has to hold on every channel a token can reach. There are two —
// the REST response serialiser and the WebSocket frame path — and a rule that
// lives only in the first is not a rule, it is a coincidence. `/ws/*` is
// upgraded in `Bun.serve`'s fetch handler, entirely outside `multiAuth`
// (cli/start.ts), and accepts PATs; a token that cannot read a secret over REST
// could simply subscribe for it.
//
// RFC-643 split the legacy `auth/tokenRedaction.ts` by owner. The rules several
// contexts share live here: the mask marker, the MCP record mask, the channel
// axis and the workflow-definition read lens. Each outlet's serializer lives with
// the data it serializes: resource-catalog's domain (MCP, plugin, workflow and its
// save receipt) and task-execution's domain (task snapshot, node events, stdout).
// Both channels call the same owner function: the task routes and the WebSocket
// replay take one `redactEventPayload`.
//
// WHAT IS **NOT** REDACTED, ON PURPOSE
//
// Node stdout is passed through `redactSensitiveString` (task-execution), but worktree file
// contents are not touched at all — they are the repository working tree, and
// whatever an agent wrote into `.env` reads back verbatim. That is a deliberate
// limit, not an oversight: the platform cannot classify arbitrary file bytes.
// It is stated here so the account page and the generated docs never promise
// "read-only tokens can't leak secrets", which would be false.

import { maskWorkflowScriptEnv } from './intentSecretSlots'
import {
  privilegedNodeLensFor,
  redactPrivilegedNodes,
  type PrivilegedNodeLens,
} from './privilegedNodeRedaction'
import type { Permission } from './schemas/permission'

/** The caller channel a read is answered on. */
export type ReadChannelSource = 'session' | 'pat' | 'daemon'

/** What a masked value reads as on the token channel; keys survive, values collapse to this. */
export const REDACTED = '***'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function maskValues(value: unknown): unknown {
  if (!isPlainObject(value)) return value
  return Object.fromEntries(Object.keys(value).map((key) => [key, REDACTED]))
}

/**
 * MCP record secrets — `env` and `headers` values and the OAuth client secret — collapse to `REDACTED`; keys survive.
 * identity-access's token call audit applies it before persisting a snapshot, resource-catalog's MCP read outlet before
 * answering a token (RFC-349 kept it below both; RFC-643 moved it here from identity-access's domain).
 */
export function redactMcpRecord<T>(record: T): T {
  if (!isPlainObject(record)) return record
  const config = record.config
  if (!isPlainObject(config)) return record
  const nextConfig: Record<string, unknown> = { ...config }
  if ('env' in nextConfig) nextConfig.env = maskValues(nextConfig.env)
  if ('headers' in nextConfig) nextConfig.headers = maskValues(nextConfig.headers)
  if (isPlainObject(nextConfig.oauth) && 'clientSecret' in nextConfig.oauth) {
    nextConfig.oauth = { ...nextConfig.oauth, clientSecret: REDACTED }
  }
  return { ...record, config: nextConfig } as T
}

/**
 * The CHANNEL axis. Token callers get MCP/plugin/stdout secrets masked; session
 * and daemon actors do not — a human who can already open the MCP editor in the
 * browser gains nothing from having the same bytes hidden from them.
 *
 * RFC-270 correction: this axis alone is NOT sufficient for workflow
 * definitions. Script bodies and code-host request templates are governed by
 * `scripts:author` / `code-host-calls:author`, which a browser session may well
 * lack — so "the browser can already see it" was true for MCP config and false
 * here. Definition reads therefore go through `WorkflowReadLens` below, which
 * carries this channel axis AND a permission axis, applied together.
 */
export function shouldRedactFor(source: ReadChannelSource): boolean {
  return source === 'pat'
}

/**
 * RFC-270 §2.2 — the two orthogonal axes a workflow definition is read through.
 *
 * Kept as an explicit value object rather than passing the `Actor` itself: this
 * module stays decoupled from auth internals, and a test can state the exact
 * lens it means in one literal instead of assembling a plausible actor.
 *
 * The definition outlets (resource-catalog's and task-execution's
 * `domain/tokenReadRedaction.ts`) take this lens rather than the bare channel
 * source on purpose: when they switched from the source to the lens it was a
 * DELIBERATE compile-time break at every call site — the same argument their
 * required-`definition` constraint makes: "I forgot this outlet also returns a
 * definition" has to be a compile error, because a redaction that covers seven
 * of eight outlets is not a redaction.
 */
export interface WorkflowReadLens {
  source: ReadChannelSource
  privileged: PrivilegedNodeLens
}

export function workflowReadLensFor(principal: {
  readonly source: ReadChannelSource
  readonly permissions: ReadonlySet<Permission>
}): WorkflowReadLens {
  return { source: principal.source, privileged: privilegedNodeLensFor(principal) }
}

/**
 * Apply both axes to one definition-shaped value.
 *
 * Order is irrelevant to the result (both write `REDACTED`), but is fixed
 * channel-then-permission so a reader of a masked payload can reason about it
 * in one direction. Unchanged input comes back as the SAME reference on both
 * steps, so a transparent lens costs one comparison.
 */
export function redactWorkflowDefinitionFor<T>(value: T, lens: WorkflowReadLens): T {
  const channelMasked = shouldRedactFor(lens.source)
    ? maskWorkflowScriptEnv(value, REDACTED)
    : value
  return redactPrivilegedNodes(channelMasked, lens.privileged, REDACTED)
}
