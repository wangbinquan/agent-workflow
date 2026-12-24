// RFC-643 — the token read rules live in @agent-workflow/shared (tokenReadRedaction.ts); this file applies them to
// resource-catalog's records: MCP, plugin, workflow and the workflow save receipt.

import {
  redactMcpRecord,
  redactWorkflowDefinitionFor,
  shouldRedactFor,
  type ReadChannelSource,
  type WorkflowReadLens,
} from '@agent-workflow/shared'
import { redactSensitiveString } from '@/platform/contracts/redact'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Serialize one MCP record for a specific caller.
 *
 * THE outlet. `redactMcpRecord` (@agent-workflow/shared) is the rule; this is where it is applied,
 * and routes call it instead of choosing for themselves — a per-route decision
 * is how five of six call sites end up redacting and the sixth does not.
 */
export function serializeMcpFor<T>(record: T, source: ReadChannelSource): T {
  return shouldRedactFor(source) ? redactMcpRecord(record) : record
}

/**
 * Serialize one workflow RECORD for a specific caller (RFC-253 T28).
 *
 * A workflow definition became a credential carrier the day script nodes
 * landed: their `env` map holds whatever the author typed, API keys included.
 * Same rule as MCP env — keys survive, values collapse to `***` on the token
 * channel — applied through the shared `maskWorkflowScriptEnv` walker so this
 * projection and the intent-dump projection can never disagree about which
 * nodes carry secrets. Records without script nodes come back as the SAME
 * reference.
 *
 * THE CONSTRAINT IS THE POINT. `definition` is REQUIRED on T, so passing a
 * save receipt here is a compile error rather than a silent no-op: a receipt
 * keeps its definition at `snapshot.definition`, so the original permissive
 * `<T>` signature read `record.definition === undefined`, hit the
 * same-reference short circuit, and returned the receipt untouched — a call
 * site that looked wired and did nothing. Receipts go through
 * `serializeWorkflowReceiptFor` below.
 *
 * That dead call site was NOT a leak, and the distinction is worth keeping
 * straight: the save path built the receipt snapshot from
 * `parsed.data.snapshot` (then `prepareWorkflowSave`) — the caller's OWN
 * submitted bytes, never the stored row — so the response echoed only what
 * the request already contained. A token cannot launder plaintext through it
 * either: it reads `***` from any GET, and submitting that back changes the
 * sensitive projection, which demands `scripts:author` — a system-domain
 * point no token carries (RFC-253 D19). This is defence in depth against the
 * day a receipt starts reflecting stored bytes.
 *
 * RFC-270 widened this from "the token channel masks script `env`" to "both
 * axes mask the whole privileged surface": script body / env / dependencies and
 * the code-host `params` / `request` template, for any caller lacking the
 * matching author point. See `redactWorkflowDefinitionFor` (@agent-workflow/shared).
 */
export function serializeWorkflowFor<T extends { definition: unknown }>(
  record: T,
  lens: WorkflowReadLens,
): T {
  const masked = redactWorkflowDefinitionFor(record.definition, lens)
  return masked === record.definition ? record : ({ ...record, definition: masked } as T)
}

/**
 * Serialize one save RECEIPT for a specific caller (RFC-253 T28).
 *
 * `PUT /api/workflows/:id` and the overwrite arm of the YAML import both
 * answer with a `SaveWorkflowReceipt`, whose `snapshot` carries the complete
 * definition that was just written. Same masking walker, different shape —
 * kept as its own function (rather than one helper sniffing for both) so the
 * required-property constraint on each can do the routing at compile time.
 */
export function serializeWorkflowReceiptFor<T extends { snapshot: { definition: unknown } }>(
  receipt: T,
  lens: WorkflowReadLens,
): T {
  const current = receipt.snapshot.definition
  const masked = redactWorkflowDefinitionFor(current, lens)
  return masked === current
    ? receipt
    : ({ ...receipt, snapshot: { ...receipt.snapshot, definition: masked } } as T)
}

/**
 * Serialize one plugin record for a specific caller.
 *
 * `PluginSpecSchema` says so itself: the spec is "the raw spec string as the
 * user typed it", capped at a length chosen to fit "git URLs with embedded
 * tokens". So `GET /api/plugins` handed any token — including an empty-matrix
 * read-only one — the git credential of every plugin its owner can see.
 */
export function serializePluginFor<T>(record: T, source: ReadChannelSource): T {
  if (!shouldRedactFor(source) || !isPlainObject(record)) return record
  const spec = record.spec
  if (typeof spec !== 'string') return record
  return { ...record, spec: redactSensitiveString(spec) } as T
}
