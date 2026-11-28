// RFC-630 (design/RFC-630-observability-scope-aspect-navigation, proposal §7) — the display
// name of everything the observation page lists: capability types, capabilities, stages,
// members and work items, causes, kinds of system work, kinds of human gate, origins,
// models, versions and people. The server sends keys; the page names them here, in one
// place, so a scope-bar segment, a breakdown row and an "only" tag never disagree.
import type {
  ObservationBreakdownRow,
  ObservationBy,
  ObservationCapabilityRef,
  ObservationLabel,
  ObservationOnlyKind,
  ObservationType,
  ProcessCauseGroup,
  ProcessGateKind,
  ProcessIdentity,
  ProcessMemberRole,
  ProcessStageKind,
} from '@agent-workflow/shared'
import { OBSERVATION_NO_CAPABILITY, parseObservationModelKey } from '@agent-workflow/shared'
import { labelText, systemWorkLabel, type Translate } from './observationFormat'

/** What a name is resolved with. */
export interface ObservationNaming {
  readonly t: Translate
  readonly language: string
  readonly identities: readonly ProcessIdentity[]
  /** The scope's type; versions and stages are worded by it. */
  readonly type: ObservationType | null
}

export function typeName(type: ObservationType, t: Translate): string {
  return t(`observation.scope.type.${type}`)
}

/**
 * A capability by its name. One that no longer exists, or units without a source, get a
 * sentence instead of an id; a "capability" of the platform type is a kind of system work.
 */
export function capabilityName(capability: ObservationCapabilityRef, t: Translate): string {
  if (capability.type === 'platform') return systemWorkLabel(capability.id, t)
  if (capability.name !== null && capability.name !== '') return capability.name
  if (capability.id === OBSERVATION_NO_CAPABILITY && capability.type !== 'agent')
    return t(`observation.scope.noSource.${capability.type}`)
  return t(`observation.scope.deleted.${capability.type}`)
}

/** `system:repo-prep` → `system-repo-prep`: a colon would be read as a message namespace. */
export function systemStageMessageKey(stageKey: string): string {
  return stageKey.replace(':', '-')
}

export function stageName(
  stage: {
    readonly key: string
    readonly label: ObservationLabel
    readonly kind: ProcessStageKind
  },
  t: Translate,
  language: string,
): string {
  if (stage.kind === 'system' || stage.key === 'unattributed')
    return t(`observation.systemStage.${systemStageMessageKey(stage.key)}`, {
      defaultValue: labelText(stage.label, language),
    })
  const label = labelText(stage.label, language)
  // A member the server may not name (people folded together, an unnamed leader) arrives
  // with its key as its label: it is shown by its role, never by the key.
  if (
    label === stage.key &&
    (stage.kind === 'leader' || stage.kind === 'member-agent' || stage.kind === 'member-human')
  )
    return t(`observation.member.${stage.kind}`)
  return label
}

export function memberName(
  member: {
    readonly key: string
    readonly name: string | null
    readonly role: ProcessMemberRole
  },
  t: Translate,
): string {
  if (member.role === 'unattributed') return t('observation.member.unattributed')
  if (member.name !== null && member.name !== '') return member.name
  return t(`observation.member.${member.role}`)
}

/**
 * Stages as a tree in reading order: a wrapper directly before what runs inside it, at any
 * depth. The server lists stages in the order the definition stores its nodes, and a
 * wrapper drawn around existing nodes is stored after them.
 */
export function stageTree<T extends { readonly key: string; readonly parentKey: string | null }>(
  stages: readonly T[],
): { readonly stage: T; readonly depth: number }[] {
  const keys = new Set(stages.map((stage) => stage.key))
  const children = new Map<string | null, T[]>()
  for (const stage of stages) {
    // A parent that is not listed (or a stage naming itself) leaves the stage at the top.
    const parent =
      stage.parentKey !== null && stage.parentKey !== stage.key && keys.has(stage.parentKey)
        ? stage.parentKey
        : null
    const siblings = children.get(parent)
    if (siblings) siblings.push(stage)
    else children.set(parent, [stage])
  }
  const rows: { stage: T; depth: number }[] = []
  const placed = new Set<string>()
  const walk = (parent: string | null, depth: number) => {
    for (const stage of children.get(parent) ?? []) {
      if (placed.has(stage.key)) continue
      placed.add(stage.key)
      rows.push({ stage, depth })
      walk(stage.key, depth + 1)
    }
  }
  walk(null, 0)
  // Stages that only reach each other (a damaged definition) still get a row each.
  for (const stage of stages) {
    if (placed.has(stage.key)) continue
    placed.add(stage.key)
    rows.push({ stage, depth: 0 })
  }
  return rows
}

/**
 * A recorded human operation (`review.comment`, `task.retry-node`, …) by name. The vocabulary
 * keys it with the dot written as a dash; an action it does not know is shown as recorded.
 */
export function operationName(action: string, t: Translate): string {
  return t(`observation.unit.operations.action.${action.replace('.', '-')}`, {
    defaultValue: action,
  })
}

export function causeName(cause: ProcessCauseGroup, t: Translate): string {
  return t(`observation.cause.${cause}`)
}

export function gateName(kind: ProcessGateKind, t: Translate): string {
  return t(`observation.gate.${kind}`)
}

export function originName(origin: string, t: Translate): string {
  return t(`observation.origin.${origin}`, { defaultValue: origin })
}

/** `r3` for a digital employee, `v3` everywhere else. */
export function versionName(revision: string | number, type: ObservationType | null): string {
  return `${type === 'digital-employee' ? 'r' : 'v'}${revision}`
}

/** The model of a model key; one the runtime did not name has its own name. */
export function modelName(model: string, t: Translate): string {
  return model === '' ? t('observation.breakdown.noModel') : model
}

/** A person as plain text, for sentences and tags; cells use the shared `OwnerLabel`. */
export function personText(userId: string, identities: readonly ProcessIdentity[]): string {
  const identity = identities.find((item) => item.id === userId)
  return identity === undefined ? userId : identity.displayName || identity.username
}

/** What a dimension is called; inside one capability a stage keeps its own word. */
export function dimensionName(
  dimension: ObservationBy,
  t: Translate,
  /** The type of the capability the scope is inside, or null above it. */
  capabilityType: ObservationType | null = null,
): string {
  if (
    dimension === 'stage' &&
    (capabilityType === 'workflow' ||
      capabilityType === 'workgroup' ||
      capabilityType === 'digital-employee')
  )
    return t(`observation.dimension.stageOf.${capabilityType}`)
  return t(`observation.dimension.${dimension}`)
}

/**
 * The name of a key of one "only" kind when all there is is the key and, if the server
 * sent one, its label: the tag of the active filter, the options of the filter picker.
 */
export function onlyName(
  only: {
    readonly kind: ObservationOnlyKind
    readonly key: string
    readonly label?: ObservationLabel | null
  },
  naming: ObservationNaming,
): string {
  const { t, language } = naming
  const label = only.label === null || only.label === undefined ? null : only.label
  switch (only.kind) {
    case 'cause':
      return causeName(only.key as ProcessCauseGroup, t)
    case 'system':
      return systemWorkLabel(only.key, t)
    case 'origin':
      return originName(only.key, t)
    case 'version':
      return versionName(only.key, naming.type)
    case 'owner':
      return personText(only.key, naming.identities)
    case 'model': {
      const parsed = parseObservationModelKey(only.key)
      return label !== null
        ? labelText(label, language)
        : modelName(parsed === null ? only.key : parsed.model, t)
    }
    case 'stage':
      // A platform stage arrives with its key; the vocabulary names it.
      return t(`observation.systemStage.${systemStageMessageKey(only.key)}`, {
        defaultValue: label === null ? only.key : labelText(label, language),
      })
    case 'agent':
      return label !== null
        ? labelText(label, language)
        : only.key.startsWith('~')
          ? only.key.slice(1)
          : only.key
  }
}

/**
 * The active "only" filter as the notes that name it say it ("Agent：coder"): the note of a
 * "按…看" table whose rows cannot be selected under it, and the stage overview's under it.
 */
export function onlyFilterText(
  only: {
    readonly kind: ObservationOnlyKind
    readonly key: string
    readonly label?: ObservationLabel | null
  },
  naming: ObservationNaming,
  /** The type of the capability the scope is inside, or null above it. */
  capabilityType: ObservationType | null,
): string {
  return `${dimensionName(only.kind, naming.t, capabilityType)}：${onlyName(only, naming)}`
}

/**
 * The name of a breakdown row. The server labels what has a name of its own (a stage, an
 * agent, a model, a capability, a person through the identities); the page names the rest
 * from the key.
 */
export function breakdownRowName(
  dimension: ObservationBy,
  row: Pick<ObservationBreakdownRow, 'key' | 'label' | 'capability' | 'stage' | 'model' | 'userId'>,
  naming: ObservationNaming,
): string {
  const { t, language } = naming
  switch (dimension) {
    case 'type':
      return typeName(row.key as ObservationType, t)
    case 'capability':
      return row.capability !== undefined
        ? capabilityName(row.capability, t)
        : row.label !== null
          ? labelText(row.label, language)
          : row.key
    case 'stage':
      return row.stage !== undefined
        ? stageName(
            { key: row.key, label: row.label ?? row.key, kind: row.stage.kind },
            t,
            language,
          )
        : onlyName({ kind: 'stage', key: row.key, label: row.label }, naming)
    case 'model':
      return modelName(
        row.model?.model ?? (row.label === null ? row.key : labelText(row.label, language)),
        t,
      )
    case 'owner':
    case 'handler':
      return personText(row.userId ?? row.key, naming.identities)
    case 'gate':
      return gateName(row.key as ProcessGateKind, t)
    case 'unit':
      return row.label === null ? row.key : labelText(row.label, language)
    case 'agent':
    case 'cause':
    case 'system':
    case 'origin':
    case 'version':
      return onlyName({ kind: dimension, key: row.key, label: row.label }, naming)
  }
}
