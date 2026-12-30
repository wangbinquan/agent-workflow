import { graphMrNeedsPipeline, graphTimingConflict } from '@agent-workflow/shared'
import type {
  GraphDesignDocument,
  GraphMrFact,
  GraphObligation,
  GraphObligationV2,
} from '@agent-workflow/shared'
import { graphDigest } from './model'

export interface GraphDeliveryOptions {
  mergeRequest: boolean
  pipeline: boolean
}

export function confirmationDigest(item: GraphObligationV2, document: GraphDesignDocument) {
  // A check is confirmed in the context of its requirements and sources. Neither
  // the revision counter nor a layout change constitutes a change of meaning.
  const { revision: _revision, confirmation: _confirmation, ...check } = item
  return graphDigest({
    check,
    elements: document.elements.filter((e) => item.elementIds.includes(e.id)),
    concerns: document.concerns.filter((c) => item.concernIds.includes(c.id)),
    sources: document.sources.filter((s) => item.expectation.sourceIds.includes(s.id)),
    goals: document.goals,
  })
}

/** The checks a tool wrote, each with the confirmation of the design the tool was given. Only a person confirms a check:
 * a tool is told to leave the field out, and whatever it does with it neither gives a confirmation nor takes one away. */
export function withGivenConfirmations(
  written: readonly GraphObligation[],
  given: GraphDesignDocument,
): GraphObligation[] {
  return written.map((item) => {
    if (!item.stage) return item
    const { confirmation: _written, ...check } = item
    const confirmation = given.obligations.find((o) => o.id === item.id)?.confirmation
    return confirmation ? { ...check, confirmation } : check
  })
}

export function reconcileGraphConfirmations(
  previous: GraphDesignDocument,
  next: GraphDesignDocument,
  action?: { ids: readonly string[]; actor: string; at: number },
) {
  if (next.schemaVersion !== 2) return
  for (const item of next.obligations) {
    if (!item.stage) continue
    // A check that a proposal leaves alone is the same object in both documents: read before the deletion.
    const confirmed = previous.obligations.find((o) => o.id === item.id)?.confirmation
    const digest = confirmationDigest(item, next)
    delete item.confirmation
    if (action?.ids.includes(item.id))
      item.confirmation = { actor: action.actor, at: action.at, digest }
    else if (confirmed?.digest === digest) item.confirmation = confirmed
  }
}

export function observationScope(fact: GraphMrFact) {
  return fact === 'current-pipeline' ? 'head' : fact === 'single-mr' ? 'delivery' : 'event'
}

export function arrangementProblem(
  item: GraphObligation,
  options: GraphDeliveryOptions,
): string | null {
  if (!item.stage) return null
  const method = item.verification
  if (graphTimingConflict(item)) return 'manual-timing-conflict'
  if (method.kind === 'unassigned') return 'verification-unassigned'
  if (method.kind === 'mr') {
    if (!options.mergeRequest) return 'mr-required'
    if (observationScope(method.fact) !== method.scope) return 'mr-scope-mismatch'
    if (
      method.method === 'manual' &&
      (!method.instructions.trim() || !method.requiredEvidence.trim())
    )
      return 'manual-evidence-required'
    if (!options.pipeline && graphMrNeedsPipeline(method)) return 'pipeline-required'
  }
  if (method.kind === 'execution' && !method.testRefs.length) return 'tests-required'
  if (method.kind === 'manual' && !method.instructions.trim()) return 'manual-instructions-required'
  return null
}

export function freezeArrangements(
  document: GraphDesignDocument,
  obligations: GraphObligation[],
  options: GraphDeliveryOptions,
) {
  if (document.schemaVersion === 1) return undefined
  const candidateObligationIds: string[] = []
  const mrObservationIds: string[] = []
  for (const item of obligations) {
    const problem = arrangementProblem(item, options)
    if (problem) throw new Error('graph-baseline-' + problem + ':' + item.id)
    if (!item.stage || item.confirmation?.digest !== confirmationDigest(item, document))
      throw new Error('graph-baseline-confirm-stage:' + item.id)
    if (item.stage === 'mergeRequest') mrObservationIds.push(item.id)
    else candidateObligationIds.push(item.id)
  }
  if (!candidateObligationIds.length) throw new Error('graph-baseline-missing-obligation:scope')
  return { candidateObligationIds, mrObservationIds }
}
