import type {
  GraphDesignDocument,
  GraphImplementationBasis,
  GraphVerificationBinding,
  GraphVerificationPlan,
} from '@agent-workflow/shared'
import { staleGraphReads } from './model'

export function implementationBinding(
  links: readonly { id: string; createdAt: number; payloadJson: string }[],
  round?: string,
) {
  const link = links
    .filter((row) =>
      round ? row.id === 'implementation:' + round : row.id.startsWith('implementation:'),
    )
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))[0]
  if (!link) return null
  const { basisId, basisDigest, roundRef, result } = JSON.parse(link.payloadJson) as {
    basisId: string
    basisDigest: string
    roundRef: string
    result: unknown
  }
  return { binding: { basisId, basisDigest, implementationRoundRef: roundRef }, result }
}

export function verificationPlan(
  document: GraphDesignDocument,
  binding: GraphVerificationBinding | null,
  basis: GraphImplementationBasis | null,
  latest?: {
    basisDigest: string
    implementationRoundRef: string
    result?: { passed: boolean }
  } | null,
  hasCandidate = false,
): GraphVerificationPlan {
  const unavailable = (state: 'missing' | 'unreadable' | 'stale'): GraphVerificationPlan => ({
    state,
    binding: null,
    checks: [],
    outcome: 'not-run',
  })
  if (!binding) return unavailable('missing')
  if (
    !basis ||
    binding.basisDigest !== basis.digest ||
    binding.basisId !== basis.id ||
    !basis.obligationIds.length
  )
    return unavailable('unreadable')
  if (staleGraphReads(document, basis.readSet).length) return unavailable('stale')
  const checks = basis.document.obligations
    .filter((o) => basis.obligationIds.includes(o.id))
    .map((o) => ({
      id: o.id,
      statement: o.statement,
      requirements: basis.document.elements
        .filter(
          (e) =>
            e.kind === 'requirement' &&
            o.elementIds.includes(e.id) &&
            basis.includedElementIds.includes(e.id),
        )
        .map((e) => e.label),
    }))
  const result =
    latest &&
    latest.basisDigest === basis.digest &&
    latest.implementationRoundRef === binding.implementationRoundRef
      ? latest.result
      : undefined
  return {
    state: 'ready',
    binding,
    checks,
    outcome: !result ? 'not-run' : result.passed && hasCandidate ? 'passed' : 'blocked',
  }
}
