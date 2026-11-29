// RFC-630 proposal §9 "从观测页出去" (design/RFC-630-observability-scope-aspect-navigation) — a
// capability leads to its own page: the workflow editor, the workgroup page, the digital
// employee's page, the agent page. One rule decides where, for the link beside the scope bar's
// current segment and for the capability names in the tables (the records, "现在在等谁", the most
// expensive units): a capability that was deleted, units without a source (`-`), an agent known
// only by its name (`~name`) and a kind of system work have no page, and are plain text.
//
// A digital employee lives on its type's page, and only the employee's own summary names the type:
// the scope bar has it, a table row does not, so there the employee is plain text.
//
// Rows of a breakdown *by capability* are not this: they move the scope (proposal §4.3).
import type { ReactElement } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type { ObservationCapabilityDetail, ObservationCapabilityRef } from '@agent-workflow/shared'
import type { ScopeBarSegment } from '@/components/ScopeBar'
import type { Translate } from './observationFormat'
import { capabilityName } from './observationNames'

export type CapabilityPageLink = NonNullable<ScopeBarSegment['link']>

/** The capability's own page, while it still exists and has one; undefined otherwise. */
export function capabilityPageLink(
  ref: ObservationCapabilityRef,
  /** The capability's own summary, when the scope is that capability (a digital employee's type). */
  detail: ObservationCapabilityDetail | null,
  t: Translate,
): CapabilityPageLink | undefined {
  if (ref.deleted || ref.name === null || ref.name === '' || ref.id === '-') return undefined
  switch (ref.type) {
    case 'workflow':
      return {
        label: t('observation.scope.open.workflow'),
        to: '/workflows/$id',
        params: { id: ref.id },
      }
    case 'workgroup':
      return {
        label: t('observation.scope.open.workgroup'),
        to: '/workgroups/$id',
        params: { id: ref.id },
      }
    case 'agent':
      // An agent task without an agent id is grouped by its name; there is no page to open.
      return ref.id.startsWith('~')
        ? undefined
        : { label: t('observation.scope.open.agent'), to: '/agents/$id', params: { id: ref.id } }
    case 'digital-employee':
      // The employee lives on the page of the type revision it is on now, which comes with its own
      // summary. Not the revision its cases ran under: after an upgrade that page lists nobody.
      return detail?.kind === 'digital-employee' && detail.employeeTypeRef !== null
        ? {
            label: t('observation.scope.open.digital-employee'),
            to: '/digital-employees/$typeRef',
            params: {
              typeRef: `${detail.employeeTypeRef.typeId}@${detail.employeeTypeRef.revision}`,
            },
          }
        : undefined
    case 'platform':
      return undefined
  }
}

/** A capability's name in a table cell: a link to its own page where it has one, else plain text. */
export function CapabilityName(props: {
  capability: ObservationCapabilityRef
  detail?: ObservationCapabilityDetail | null
}): ReactElement {
  const { t } = useTranslation()
  const name = capabilityName(props.capability, t)
  const link = capabilityPageLink(props.capability, props.detail ?? null, t)
  if (link === undefined) return <>{name}</>
  return (
    <Link className="link" to={link.to as never} params={link.params as never} title={link.label}>
      {name}
    </Link>
  )
}
