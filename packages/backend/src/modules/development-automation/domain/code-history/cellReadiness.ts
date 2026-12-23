// RFC-304 §3.1 — whether one cell of the capability matrix (a repository × a capability) can run, and what it still needs.
// (A delivery mission's readiness is another question: `../readiness.ts`.)

export type ReadinessState = 'disabled' | 'misconfigured' | 'ready'

export interface ReadinessIssue {
  /** Machine code so the UI can offer the matching one-click fix. */
  code:
    | 'no-binding'
    | 'no-trigger'
    | 'code-host-unconfigured'
    | 'agent-not-visible'
    | 'framework-missing'
    | 'no-wake-source'
  /** One human line naming what is missing. */
  detail: string
}

export interface CellReadinessInput {
  enabled: boolean
  hasBinding: boolean
  frameworkExists: boolean
  hasTrigger: boolean
  codeHostConfigured: boolean
  /** Agent slots whose agent is missing or invisible to this repo's audience. */
  invisibleAgentSlots: readonly string[]
  /**
   * Whether a wake source exists. Required only for capabilities that have no
   * other way to be woken — `ci-fix` in particular (AC-14d): without this it
   * would show `ready` while nothing could ever start it.
   */
  requiresWakeSource: boolean
  hasWakeSource: boolean
}

/**
 * Derive a cell's readiness.
 *
 * Every non-ready answer carries the SPECIFIC missing pieces, because the
 * failure this state exists to prevent is "configured, silent, and no way to
 * tell why" — the most common reason a platform like this gets abandoned.
 */
export function deriveReadiness(input: CellReadinessInput): {
  state: ReadinessState
  issues: readonly ReadinessIssue[]
} {
  if (!input.enabled) return { state: 'disabled', issues: [] }

  const issues: ReadinessIssue[] = []
  if (!input.hasBinding) {
    issues.push({ code: 'no-binding', detail: 'no capability binding is selected for this repo' })
  } else if (!input.frameworkExists) {
    // Only meaningful once a binding exists; reporting both would send the user
    // looking for a framework they never chose.
    issues.push({
      code: 'framework-missing',
      detail: 'the selected binding references a framework that no longer exists',
    })
  }
  if (!input.hasTrigger) {
    issues.push({ code: 'no-trigger', detail: 'no webhook trigger is wired for this repo' })
  }
  if (!input.codeHostConfigured) {
    issues.push({
      code: 'code-host-unconfigured',
      detail: 'no code-host connection is configured, so results cannot be published',
    })
  }
  for (const slot of input.invisibleAgentSlots) {
    issues.push({
      code: 'agent-not-visible',
      detail: `the agent bound to slot '${slot}' is missing or not visible here`,
    })
  }
  if (input.requiresWakeSource && !input.hasWakeSource) {
    issues.push({
      code: 'no-wake-source',
      detail: 'this capability has no pipeline event or wake entry point, so nothing can start it',
    })
  }

  return issues.length === 0 ? { state: 'ready', issues: [] } : { state: 'misconfigured', issues }
}
