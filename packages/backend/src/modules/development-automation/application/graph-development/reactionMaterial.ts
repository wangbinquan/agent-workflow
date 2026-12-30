import { z } from 'zod'
import type { EmployeeReactionRoundQueryPort } from '@/modules/digital-employee/public/types'
import { graphContext } from './employeeCodec'
import { GRAPH_EMPLOYEE_TYPE } from './employeeType'
import type { GraphDesignCommands } from './designCommands'
import type { GraphDesignStore } from '../ports/graphDesignStore'
import type { GraphDesignArtifacts, GraphArtifactReference } from '../ports/graphDesignArtifacts'
import type { GraphDesignCasePort } from '../ports/graphDesignExecution'

export const GraphReactionPlanSchema = z
  .object({
    roundRef: z.string(),
    executionNonce: z.string(),
    caseRef: z.object({ id: z.string() }).passthrough(),
    employeeTypeRef: z.object({ typeId: z.string(), revision: z.number() }),
    workItemRef: z.enum([
      'understand-request',
      'design-and-clarify',
      'review-design',
      'implement-change',
      'verify-change',
      'deliver-result',
    ]),
    inputEnvelopeJson: z.string(),
    triggeringEventRef: z.string().optional(),
  })
  .passthrough()
export type GraphReactionPlan = z.infer<typeof GraphReactionPlanSchema>
export function isGraphPlan(json: string) {
  const parsed = GraphReactionPlanSchema.safeParse(JSON.parse(json))
  return parsed.success && parsed.data.employeeTypeRef.typeId === GRAPH_EMPLOYEE_TYPE.typeId
}
export function graphWork(plan: GraphReactionPlan) {
  const envelope = z
    .object({ contextsJson: z.string(), eventJson: z.string().optional() })
    .passthrough()
    .parse(JSON.parse(plan.inputEnvelopeJson))
  const { value } = graphContext(envelope.contextsJson)
  if (value.caseId !== plan.caseRef.id) throw new Error('graph-work-case-mismatch')
  return value
}

export interface GraphReactionDependencies {
  readonly commands: Pick<GraphDesignCommands, 'document' | 'basis'>
  readonly store: GraphDesignStore
  readonly artifacts: GraphDesignArtifacts
  readonly cases: Pick<GraphDesignCasePort, 'work'>
  readonly rounds: Pick<EmployeeReactionRoundQueryPort, 'frozenPlan'>
}
/** What a round of implementation was asked to do. */
export interface GraphImplementationOrder {
  readonly requestId: string
  readonly basisId: string
  readonly reviewReceiptId: string
  /** The failed verification it repairs. */
  readonly repair?: { readonly verificationId: string } | undefined
  /** Somebody chose to go on after the round that had this request stopped. */
  readonly continued: boolean
}
const implementationOrderSchema = z.object({
  requestId: z.string(),
  basisId: z.string(),
  reviewReceiptId: z.string(),
  repair: z.object({ verificationId: z.string() }).optional(),
})

/** What a round answers. The event that goes on with stopped work names no request. */
function triggerOf(plan: GraphReactionPlan) {
  const { eventJson } = JSON.parse(plan.inputEnvelopeJson) as { eventJson?: string }
  const event = eventJson
    ? (JSON.parse(eventJson) as {
        eventId?: string
        payloadArtifactRef?: string | null
      } | null)
    : null
  return {
    eventId: event?.eventId ?? plan.triggeringEventRef,
    payloadArtifactRef: event?.payloadArtifactRef ?? null,
  }
}
/** The request that is still open when implementation work goes on. Only a round that did not finish leaves the step due,
 * and the plan of that round names the request even if it failed before its tool started. */
async function openImplementationTrigger(plan: GraphReactionPlan, deps: GraphReactionDependencies) {
  const { rounds } = await deps.cases.work(plan.caseRef.id)
  // Newest first.
  const earlier = rounds.slice(rounds.findIndex((round) => round.id === plan.roundRef) + 1)
  for (const round of earlier) {
    if (round.workItemRef !== 'implement-change') continue
    const frozen = await deps.rounds.frozenPlan(round.id)
    const trigger = frozen && triggerOf(GraphReactionPlanSchema.parse(JSON.parse(frozen.planJson)))
    if (trigger?.payloadArtifactRef) return trigger
  }
  return null
}

/** Resolve the accepted request through its exact Event Center payload reference. */
export async function graphReactionMaterial(
  plan: GraphReactionPlan,
  deps: GraphReactionDependencies,
) {
  const work = graphWork(plan)
  const document = await deps.commands.document(work.designId)
  const own = triggerOf(plan)
  const continued = plan.workItemRef === 'implement-change' && !own.payloadArtifactRef
  const event = continued ? await openImplementationTrigger(plan, deps) : own
  let request: Record<string, unknown> | null = null
  let basis: Awaited<ReturnType<GraphDesignCommands['basis']>> | null = null
  let implementation: GraphImplementationOrder | null = null
  if (
    ['review-design', 'implement-change', 'design-and-clarify'].includes(plan.workItemRef) &&
    event?.payloadArtifactRef
  ) {
    const requestRecord = (await deps.store.records(work.designId)).find((record) => {
      if (
        !['review', 'implementation', 'clarification'].includes(record.kind) ||
        !['prepared', 'accepted'].includes(record.status)
      )
        return false
      const value = JSON.parse(record.payloadJson) as {
        eventId?: string
        payload?: GraphArtifactReference
      }
      return (
        (!value.eventId || value.eventId === event.eventId) &&
        value.payload?.artifactRef === event.payloadArtifactRef
      )
    })
    if (!requestRecord) throw new Error('graph-request-receipt-missing')
    const receipt = JSON.parse(requestRecord.payloadJson) as { payload: GraphArtifactReference }
    const json = await deps.artifacts.read(receipt.payload, 'request.json')
    if (!json) throw new Error('graph-request-material-missing')
    request = z.record(z.string(), z.unknown()).parse(JSON.parse(json))
    if (plan.workItemRef !== 'design-and-clarify') {
      const ref = z
        .object({ basisId: z.string(), basisDigest: z.string() })
        .passthrough()
        .parse(request)
      basis = await deps.commands.basis(work.designId, ref.basisId)
      if (basis.basis.digest !== ref.basisDigest) throw new Error('graph-request-basis-mismatch')
      if (plan.workItemRef === 'implement-change') {
        const review = z
          .object({ decision: z.literal('approved'), basisDigest: z.literal(ref.basisDigest) })
          .passthrough()
          .parse(request.review)
        if (!review) throw new Error('graph-request-approval-missing')
        implementation = { ...implementationOrderSchema.parse(request), continued }
      }
    }
  } else if (plan.workItemRef === 'review-design' || plan.workItemRef === 'implement-change')
    throw new Error('graph-explicit-work-request-missing')
  return { work, document, request, basis, implementation }
}

/** Explicit user rechecks use the exact acknowledged implementation.
 * Automatic verification and the v1 request format have no such record. */
export async function requestedVerification(
  plan: GraphReactionPlan,
  id: string,
  deps: { store: GraphDesignStore; artifacts: GraphDesignArtifacts },
) {
  const event = triggerOf(plan)
  if (!event.payloadArtifactRef) return null
  for (const row of await deps.store.records(id)) {
    if (row.kind !== 'verification-request' || !['prepared', 'accepted'].includes(row.status))
      continue
    const receipt = JSON.parse(row.payloadJson) as {
      eventId?: string
      payload: GraphArtifactReference
    }
    if (
      receipt.payload.artifactRef !== event.payloadArtifactRef ||
      (receipt.eventId && receipt.eventId !== event.eventId)
    )
      continue
    const body = await deps.artifacts.read(receipt.payload, 'request.json')
    if (!body) throw new Error('graph-request-material-missing')
    return z
      .object({
        designId: z.literal(id),
        basisDigest: z.string(),
        implementationRoundRef: z.string(),
      })
      .parse(JSON.parse(body))
  }
  return null
}
