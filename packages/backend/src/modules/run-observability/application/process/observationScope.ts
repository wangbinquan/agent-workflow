// RFC-630 design §4.1 / §7 (design/RFC-630-observability-scope-aspect-navigation/design.md) —
// what a request asks for, and the scope a response echoes.
//
// Every response says which scope it was computed for: the type, the capability (with its name
// and whether it was deleted), the unit, and the "only" filter (with a label when its key has a
// name). The page keeps a response only when the echo matches what it asked for, so the echo
// repeats the request exactly: the capability id as sent, the filter's kind and key unchanged.
//
// Per-person detail (owners, handlers, deciders, the people rows, identities) is only for an
// account that may read every task.

import {
  isObservationPartKind,
  observationLevel,
  observationOnlyAllowed,
  parseObservationModelKey,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationLevel,
  type ObservationOnly,
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationScopeEcho,
  type ObservationType,
  type ObservationUnitRef,
  type ObservationViewerScope,
  type ProcessIdentity,
  type ProcessOrigin,
} from '@agent-workflow/shared'
import type { ProcessViewer } from '@/platform/contracts/processFacts'
import { NO_KEY } from '../../domain/process/breakdown'
import type { PlatformCalls } from '../../domain/process/measures'
import type { ProcessStage, ProcessUnitFacts } from '../../domain/process/model'
import type { ProcessPart } from '../../domain/process/parts'
import type { CallRow } from '../ports/callStore'
import {
  canReadTasks,
  observationUnsupported,
  viewerOf,
  type ObservationCaller,
} from './observationApi'
import type { PlatformFilter, ScopeTarget } from './scopeLoader'
import { chunked, type ProcessSources } from './sources'

export type RunAttributeKind = 'origin' | 'owner' | 'version'

export interface ObservationRequest {
  readonly viewer: ProcessViewer
  /** The account may read every task, and so see per-person detail. */
  readonly people: boolean
  readonly viewerScope: ObservationViewerScope
  /** false: the account may read no task; every answer is empty. */
  readonly readable: boolean
  readonly position: ObservationPosition
  readonly level: ObservationLevel
  readonly only: ObservationOnly | null
  /** The "only" filter when it narrows to a part of each run (stage, agent, model, cause, system kind). */
  readonly part: ProcessPart | null
  /** The "only" filter when it narrows which runs count (origin, owner, version). */
  readonly attribute: { readonly kind: RunAttributeKind; readonly key: string } | null
}

export function requestOf(
  actor: ObservationCaller,
  query: {
    readonly type?: ObservationType
    readonly capability?: string
    readonly onlyKind?: ObservationOnlyKind
    readonly only?: string
  },
  unit: string | null = null,
): ObservationRequest {
  const viewer = viewerOf(actor)
  const position: ObservationPosition = {
    type: query.type ?? null,
    capability: unit === null ? (query.capability ?? null) : null,
    unit,
  }
  const only: ObservationOnly | null =
    query.onlyKind !== undefined && query.only !== undefined
      ? { kind: query.onlyKind, key: query.only }
      : null
  return {
    viewer,
    people: viewer.canReadAll,
    viewerScope: viewer.canReadAll ? 'all' : 'own',
    readable: canReadTasks(actor),
    position,
    level: observationLevel(position),
    only,
    part:
      only !== null && isObservationPartKind(only.kind) ? { kind: only.kind, key: only.key } : null,
    attribute:
      only !== null && !isObservationPartKind(only.kind)
        ? { kind: only.kind as RunAttributeKind, key: only.key }
        : null,
  }
}

/**
 * 422 for an "only" filter the position does not offer (or does not offer this viewer:
 * the owner), and for a model key that cannot be read.
 */
export function assertOnlyOffered(request: ObservationRequest): void {
  const { only } = request
  if (only === null) return
  if (!observationOnlyAllowed(request.position, only.kind, request.viewerScope))
    throw observationUnsupported('only-not-allowed')
  if (only.kind === 'model' && parseObservationModelKey(only.key) === null)
    throw observationUnsupported('only-invalid')
}

/** The target of a position that holds units (never `platform`). */
export function scopeTargetOf(position: ObservationPosition): ScopeTarget {
  return {
    type: position.type === null || position.type === 'platform' ? null : position.type,
    capability: position.capability,
  }
}

/** The key of a run attribute, the same key the breakdowns by origin, owner and version use. */
export function runAttributeKey(
  fields: {
    readonly origin: ProcessOrigin
    readonly ownerUserId: string | null
    readonly subjectRevision: number | null
  },
  kind: RunAttributeKind,
): string {
  switch (kind) {
    case 'origin':
      return fields.origin
    case 'owner':
      return fields.ownerUserId ?? NO_KEY
    case 'version':
      return fields.subjectRevision === null ? NO_KEY : String(fields.subjectRevision)
  }
}

/** Keep what a run-attribute filter lets through. */
export function withAttribute<T>(
  list: readonly T[],
  attribute: ObservationRequest['attribute'],
  fieldsOf: (item: T) => Parameters<typeof runAttributeKey>[0],
): T[] {
  if (attribute === null) return [...list]
  return list.filter((item) => runAttributeKey(fieldsOf(item), attribute.kind) === attribute.key)
}

/**
 * Whether calls that belong to no task are part of the scope: in "everything", unless a run
 * attribute narrows the runs (those calls have no run) or the part is a stage or a cause other
 * than system work (those calls are all system work).
 */
export function platformInScope(request: ObservationRequest): boolean {
  if (request.position.type !== null || request.attribute !== null) return false
  const part = request.part
  if (part === null) return true
  if (part.kind === 'stage') return false
  return part.kind !== 'cause' || part.key === 'system'
}

/** The call-store conditions a part puts on calls that belong to no task. */
export function platformFilterOf(part: ProcessPart | null): PlatformFilter {
  if (part === null) return {}
  switch (part.kind) {
    case 'agent':
      return { agentKey: part.key }
    case 'model': {
      const model = parseObservationModelKey(part.key)
      return model === null ? {} : { model }
    }
    case 'system':
      return { systemKind: part.key }
    default:
      return {}
  }
}

/** A part the call store has to narrow platform calls by (rather than the engine). */
export const narrowsPlatform = (part: ProcessPart | null): boolean =>
  part !== null && (part.kind === 'agent' || part.kind === 'model' || part.kind === 'system')

/** The capability as the request names it, when nothing more is known (no read was allowed). */
export function bareCapabilityOf(position: ObservationPosition): ObservationCapabilityRef | null {
  return position.type === null || position.capability === null
    ? null
    : { type: position.type, id: position.capability, name: null, deleted: false }
}

/** What the label of an "only" filter is looked up in. */
export interface LabelSources {
  readonly stages?: readonly ProcessStage[]
  readonly facts?: readonly ProcessUnitFacts[]
  readonly platform?: PlatformCalls | null
  readonly calls?: readonly CallRow[]
  readonly identities?: readonly ProcessIdentity[]
}

/**
 * The name of an "only" key: a stage's label, an agent's name, a model with its runtime, a
 * person's display name. Null when the key has none (an origin, a revision, a cause, a system
 * kind and the unattributed model are named by the page itself) or none is known.
 */
export function onlyLabelOf(
  only: ObservationOnly | null,
  sources: LabelSources,
): ObservationLabel | null {
  if (only === null) return null
  switch (only.kind) {
    case 'stage':
      return sources.stages?.find((stage) => stage.key === only.key)?.label ?? null
    case 'agent': {
      // A call without an agent id is keyed by the agent's name.
      if (only.key.startsWith('~') && only.key.length > 1) return only.key.slice(1)
      for (const facts of sources.facts ?? [])
        for (const slice of facts.usage)
          if (slice.agentKey === only.key && slice.agentName !== '') return slice.agentName
      for (const row of sources.platform?.byAgent ?? [])
        if (row.key === only.key && row.label !== null && row.label !== '') return row.label
      for (const call of sources.calls ?? [])
        if (call.agentId === only.key && call.agentName !== '') return call.agentName
      return null
    }
    case 'model': {
      const key = parseObservationModelKey(only.key)
      if (key === null || key.model === '') return null
      let runtimeName: string | null = null
      for (const facts of sources.facts ?? [])
        for (const slice of facts.models)
          if (slice.runtimeKey === key.runtimeKey && slice.runtimeName !== null)
            runtimeName ??= slice.runtimeName
      for (const row of sources.platform?.byModel ?? [])
        if (row.model?.runtimeKey === key.runtimeKey && row.model.runtimeName !== null)
          runtimeName ??= row.model.runtimeName
      for (const call of sources.calls ?? [])
        if ((call.runtimeId ?? `builtin:${call.protocol}`) === key.runtimeKey)
          runtimeName ??= call.runtimeName
      return runtimeName === null ? key.model : `${key.model} (${runtimeName})`
    }
    case 'owner':
      return sources.identities?.find((identity) => identity.id === only.key)?.displayName ?? null
    default:
      return null
  }
}

/** The scope a response was computed for, repeating the request. */
export function echoOf(
  request: ObservationRequest,
  capability: ObservationCapabilityRef | null,
  unit: (ObservationUnitRef & { readonly taskId: string | null }) | null,
  label: ObservationLabel | null,
): ObservationScopeEcho {
  return {
    type: request.position.type,
    capability,
    unit,
    only: request.only === null ? null : { ...request.only, label },
  }
}

/** Display identities of the accounts a response names; none for a viewer without per-person detail. */
export async function identitiesOf(
  sources: Pick<ProcessSources, 'identities'>,
  request: Pick<ObservationRequest, 'people'>,
  userIds: Iterable<string | null | undefined>,
): Promise<ProcessIdentity[]> {
  if (!request.people) return []
  const ids = [...userIds].filter((id): id is string => typeof id === 'string')
  if (ids.length === 0) return []
  return await chunked(ids, async (chunk) => [...(await sources.identities.identities(chunk))])
}
