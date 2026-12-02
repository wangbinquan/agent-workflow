// RFC-630 proposal §5.1 item 1 — the scope bar of the observation page, the shared `ScopeBar` fed
// from the scopes endpoint:
//
//   全部 › 能力类型 › 能力 › 任务或交办        [只看 …]
//
//   · an earlier segment goes up to its level;
//   · the current segment switches to a sibling: another of the five types, another capability of
//     the type, another of the capability's newest units;
//   · "选择…" enters the next level: at "all" the capabilities grouped by type (each group opens
//     with the type itself), inside a type its capabilities, inside a capability its newest 50
//     units (more are under Records);
//   · beside the current segment a link to the object's own page while the object still exists
//     (`capabilityPageLink`, the one rule the capability names in the tables follow too);
//   · the "only" picker lists the values that really occur in this scope and window for the kinds
//     this position offers — RFC-633 §8.4: the summary's `candidates`, every value of each kind,
//     no longer the rows of its breakdowns (which now carry only the dimensions the page shows);
//     one unit offers the values of its own breakdowns; an active filter is a removable tag.
//
// The scope and the aspect never reset each other: moving the scope keeps the aspect, the time
// and, where it is still valid, the "only" filter (`withPosition`).
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_ONLY_KINDS,
  OBSERVATION_TYPES,
  observationLevel,
  observationOnlyAllowed,
  type ObservationCapabilityRef,
  type ObservationOnlyCandidate,
  type ObservationOnlyKind,
  type ObservationScopes,
  type ObservationSummary,
  type ObservationType,
  type ObservationUnitDetail,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { ScopeBar, type ScopeBarOption, type ScopeBarSegment } from '@/components/ScopeBar'
import { capabilityPageLink } from './CapabilityName'
import { count, dateTime, scopeWords, systemWorkLabel, type Translate } from './observationFormat'
import { onlySearch } from './observationLinks'
import {
  breakdownRowName,
  capabilityName,
  dimensionName,
  onlyName,
  typeName,
  type ObservationNaming,
} from './observationNames'
import {
  observationOnlyOf,
  observationOnlyParam,
  observationPositionOf,
  parseObservationOnly,
  withPosition,
  type ObservationSearch,
} from './observationSearch'

/** Keys of breakdown rows that are not values one can filter to. */
const NOT_A_VALUE: Readonly<Partial<Record<string, readonly string[]>>> = {
  origin: ['platform'],
  owner: ['platform', '-'],
  version: ['-'],
}

/**
 * The values each "only" kind can take here: the summary's candidates above one unit; for one
 * unit, the rows of its own breakdowns (a unit's are complete, and carry the same names).
 */
export function onlyCandidatesOf(
  summary: Pick<ObservationSummary, 'candidates'> | undefined,
  unit: Pick<ObservationUnitDetail, 'breakdowns'> | undefined,
  level: ReturnType<typeof observationLevel>,
): Readonly<Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>> {
  if (level !== 'unit') return summary?.candidates ?? {}
  const candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>> = {}
  for (const [kind, breakdown] of Object.entries(unit?.breakdowns ?? {}))
    if (breakdown !== undefined)
      candidates[kind as ObservationOnlyKind] = breakdown.rows.map((row) => ({
        key: row.key,
        label: row.label,
        sub: row.sub,
        ...(row.userId === undefined ? {} : { userId: row.userId }),
        ...(row.model === undefined ? {} : { model: row.model }),
        ...(row.stage === undefined ? {} : { stage: row.stage }),
      }))
  return candidates
}

/** The size of a type or a capability, for the picker's descriptions. */
function sizeText(type: ObservationType, units: number, t: Translate, language: string): string {
  if (type === 'platform') return t('observation.scope.calls', { count: count(units, language) })
  return t('observation.scope.units', {
    count: count(units, language),
    noun: scopeWords(type, t).noun,
  })
}

export function ObservationScopeBar(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
  viewerScope: ObservationViewerScope
  scopes: ObservationScopes | undefined
  /** The summary on screen (above one unit). */
  summary: ObservationSummary | undefined
  /** The unit on screen (one unit). */
  unit: ObservationUnitDetail | undefined
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { search, viewerScope, scopes } = props
  const language = i18n.language
  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const only = observationOnlyOf(search)
  const type = position.type
  const echo = props.summary?.scope ?? props.unit?.scope
  // A link into one unit may not name its capability; the unit's answer does.
  const capabilityId =
    position.capability ?? (level === 'unit' ? (echo?.capability?.id ?? null) : null)
  const move = (next: {
    type: ObservationType | null
    capability: string | null
    unit: string | null
  }) => props.onSearch(withPosition(search, next, viewerScope))

  const typeEntry = (of: ObservationType) => scopes?.types.find((entry) => entry.type === of)
  const capabilitiesOf = (of: ObservationType) => typeEntry(of)?.capabilities ?? []
  const capabilityRef: ObservationCapabilityRef | null =
    type === null || capabilityId === null
      ? null
      : (capabilitiesOf(type).find((ref) => ref.id === capabilityId) ??
        (echo?.capability?.id === capabilityId ? echo.capability : null))
  const capabilityLabel =
    type === null || capabilityId === null
      ? ''
      : capabilityRef !== null
        ? capabilityName(capabilityRef, t)
        : type === 'platform'
          ? systemWorkLabel(capabilityId, t)
          : capabilityId === '-'
            ? capabilityName({ type, id: capabilityId, name: null, deleted: false }, t)
            : // Not named by any answer (still loading, or nothing of it can be observed): an agent
              // addressed by its name shows that name, anything else its kind — never a raw id.
              type === 'agent' && capabilityId.startsWith('~')
              ? capabilityId.slice(1)
              : t(`observation.scope.unnamed.${type}`)

  const capabilityOption = (
    ref: ObservationCapabilityRef & { readonly units: number },
    value: string,
    group?: string,
  ): ScopeBarOption => ({
    value,
    label: capabilityName(ref, t),
    description: sizeText(ref.type, ref.units, t, language),
    ...(group === undefined ? {} : { group }),
  })

  const segments: ScopeBarSegment[] = [
    {
      key: 'all',
      label: t('observation.scope.all'),
      onGo: () => move({ type: null, capability: null, unit: null }),
    },
  ]
  if (type !== null)
    segments.push({
      key: 'type',
      label: typeName(type, t),
      onGo: () => move({ type, capability: null, unit: null }),
      picker: {
        ariaLabel: t('observation.scope.pick.type'),
        value: type,
        options: OBSERVATION_TYPES.map((value) => {
          const entry = typeEntry(value)
          return {
            value,
            label: typeName(value, t),
            ...(entry === undefined
              ? {}
              : { description: sizeText(value, entry.units, t, language) }),
          }
        }),
        onPick: (value) => move({ type: value as ObservationType, capability: null, unit: null }),
      },
    })
  if (type !== null && capabilityId !== null) {
    const link =
      level === 'capability' && capabilityRef !== null
        ? capabilityPageLink(capabilityRef, props.summary?.capability ?? null, t)
        : undefined
    segments.push({
      key: 'capability',
      label: capabilityLabel,
      onGo: () => move({ type, capability: capabilityId, unit: null }),
      picker: {
        ariaLabel: t('observation.scope.pick.capability'),
        value: capabilityId,
        options: capabilitiesOf(type).map((ref) => capabilityOption(ref, ref.id)),
        onPick: (value) => move({ type, capability: value, unit: null }),
      },
      ...(link === undefined ? {} : { link }),
    })
  }
  if (level === 'unit' && type !== null && position.unit !== null) {
    const unitId = position.unit
    const recent = scopes?.recentUnits ?? []
    const name = echo?.unit?.name ?? recent.find((entry) => entry.id === unitId)?.name ?? unitId
    const isCase = type === 'digital-employee'
    segments.push({
      key: 'unit',
      label: name,
      picker: {
        ariaLabel: t('observation.scope.pick.unit', {
          noun: t(`observation.scope.one.${isCase ? 'case' : 'task'}`),
        }),
        value: unitId,
        options: recent
          .filter((entry) => entry.archived !== true || entry.id === unitId)
          .map((entry) => ({
            value: entry.id,
            label: entry.name,
            description: dateTime(entry.startedAt, language),
          })),
        onPick: (value) => move({ type, capability: capabilityId, unit: value }),
      },
      link: isCase
        ? {
            label: t('observation.unit.openCase'),
            to: '/tasks/employee-cases/$caseId',
            params: { caseId: unitId },
          }
        : {
            label: t('observation.unit.openTask'),
            to: '/tasks/$id',
            params: { id: echo?.unit?.taskId ?? unitId },
          },
    })
  }

  // "选择…": the next level down.
  let nextOptions: ScopeBarOption[] = []
  let onNext: (value: string) => void = () => undefined
  if (level === 'all') {
    const types = scopes?.types.map((entry) => entry.type) ?? [...OBSERVATION_TYPES]
    nextOptions = types.flatMap((value) => {
      const group = typeName(value, t)
      const entry = typeEntry(value)
      return [
        {
          value: `t:${value}`,
          label: t('observation.scope.wholeType', { type: group }),
          group,
          ...(entry === undefined
            ? {}
            : { description: sizeText(value, entry.units, t, language) }),
        },
        ...capabilitiesOf(value).map((ref) => capabilityOption(ref, `c:${value}:${ref.id}`, group)),
      ]
    })
    onNext = (value) => {
      if (value.startsWith('t:'))
        return move({ type: value.slice(2) as ObservationType, capability: null, unit: null })
      const rest = value.slice(2)
      const at = rest.indexOf(':')
      move({
        type: rest.slice(0, at) as ObservationType,
        capability: rest.slice(at + 1),
        unit: null,
      })
    }
  } else if (level === 'type' && type !== null) {
    nextOptions = capabilitiesOf(type).map((ref) => capabilityOption(ref, ref.id))
    onNext = (value) => move({ type, capability: value, unit: null })
  } else if (level === 'capability' && type !== null && type !== 'platform') {
    // RFC-633 §7.3: an archived unit keeps only its statistics — there is no whole course to open.
    nextOptions = (scopes?.recentUnits ?? [])
      .filter((entry) => entry.archived !== true)
      .map((entry) => ({
        value: entry.id,
        label: entry.name,
        description: dateTime(entry.startedAt, language),
      }))
    onNext = (value) => move({ type, capability: capabilityId, unit: value })
  }

  // "只看": the values this scope offers, for the kinds this position offers.
  const naming: ObservationNaming = {
    t,
    language,
    identities: props.summary?.identities ?? props.unit?.identities ?? [],
    type,
  }
  const capabilityType = level === 'capability' || level === 'unit' ? type : null
  const candidates = onlyCandidatesOf(props.summary, props.unit, level)
  const filterOptions: ScopeBarOption[] = OBSERVATION_ONLY_KINDS.filter(
    (kind) =>
      observationOnlyAllowed(position, kind, viewerScope) &&
      !(kind === 'version' && search.compare === 'version'),
  ).flatMap((kind) =>
    (candidates[kind] ?? [])
      .filter((candidate) => !(NOT_A_VALUE[kind] ?? []).includes(candidate.key))
      .map((candidate) => ({
        value: observationOnlyParam({ kind, key: candidate.key }),
        label: breakdownRowName(kind, candidate, naming),
        group: dimensionName(kind, t, capabilityType),
      })),
  )

  const onlyText =
    only === null
      ? null
      : onlyName({ kind: only.kind, key: only.key, label: echo?.only?.label ?? null }, naming)

  return (
    <ScopeBar
      label={t('observation.scope.label')}
      segments={segments}
      {...(nextOptions.length === 0
        ? {}
        : {
            next: {
              placeholder: t('observation.scope.choose'),
              ariaLabel: t('observation.scope.pick.next'),
              options: nextOptions,
              onPick: onNext,
            },
          })}
      {...(only !== null && onlyText !== null
        ? {
            filter: {
              text: t('observation.only.chip', {
                dimension: dimensionName(only.kind, t, capabilityType),
                name: onlyText,
              }),
              clearLabel: t('observation.only.clear', { name: onlyText }),
              onClear: () => props.onSearch(onlySearch(search, null, viewerScope)),
            },
          }
        : filterOptions.length === 0
          ? {}
          : {
              filterPicker: {
                placeholder: t('observation.only.add'),
                ariaLabel: t('observation.only.pickerLabel'),
                options: filterOptions,
                onPick: (value: string) => {
                  const picked = parseObservationOnly(value)
                  if (picked !== null) props.onSearch(onlySearch(search, picked, viewerScope))
                },
              },
            })}
      testid="observation-scope-bar"
    />
  )
}
