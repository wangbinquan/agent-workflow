// What becomes of the work of a graph delivery once news of its merge request has been looked at. The news can have
// pushed a step aside, and changes of the last implementation can wait in the workspace of the Case. That workspace is
// rebuilt when the merge request gets a commit from elsewhere: what was not published is gone then, and going on with the
// step would verify or publish something else.

export interface InterruptedGraphWork {
  /** Null when no step was due. */
  readonly step: string | null
  /** What the design context says about the last implementation, and the tree it verified last. */
  readonly result: string
  readonly verifiedTreeOid: string | null
  /** The candidate handed to the merge request last. */
  readonly candidate: {
    readonly status: string
    readonly treeOid: string
    readonly baselineSha: string
    readonly commitSha: string | null
  } | null
  /** The problems a care round worked on last. */
  readonly problems: {
    readonly source: string
    readonly status: string
    readonly headSha: string | null
  } | null
  /** The commit of the merge request before the news was looked at, and now. */
  readonly head: { readonly before: string; readonly now: string }
}

/** Whether changes of the last implementation lie in the workspace and nowhere else. */
function implementationWaits({
  result,
  verifiedTreeOid,
  candidate,
  head,
}: InterruptedGraphWork): boolean {
  if (result === 'implemented') return true
  if (verifiedTreeOid === null) return false
  if (candidate?.treeOid === verifiedTreeOid) {
    // It arrived when the merge request is on its commit, whether the answer of the code host did or not.
    if (candidate.status === 'prepared')
      return head.before === candidate.baselineSha && head.now !== candidate.commitSha
    // Published work can be verified once more. When somebody pushed on top of it, the same tree is new work: it takes
    // their change back.
    if (candidate.status === 'published' && head.before === candidate.commitSha) return false
  }
  return result === 'verified' || result === 'verification-failed'
}

/**
 * - `go-on`: the step starts before anything the news asks for.
 * - `lost`: changes that a person had asked for are gone, and somebody has to hear it.
 * - null: nothing is owed.
 */
export function interruptedGraphWork(work: InterruptedGraphWork): 'go-on' | 'lost' | null {
  const { step, result, candidate, problems, head } = work
  // Its round is not over. On a new commit it begins on the new code and is told so.
  if (step === 'implement-change') return 'go-on'
  if (
    step === 'publish-mr' &&
    candidate?.status === 'prepared' &&
    // The new commit is its own when it was pushed and only the answer of the code host was missing.
    (head.now === candidate.baselineSha || head.now === candidate.commitSha)
  )
    return 'go-on'
  const waits = implementationWaits(work)
  // Nobody asked for the changes of a care round: the merge request itself says what it still needs.
  if (head.before !== head.now) return waits ? 'lost' : null
  switch (step) {
    case 'verify-change':
      return waits ? 'go-on' : null
    case 'deliver-result':
      return result === 'verified' ? 'go-on' : null
    case 'prepare-change':
      // The review ledger brings back the repair of a comment; a pipeline repair has only this.
      return problems?.source === 'pipeline' &&
        problems.status === 'resolved' &&
        problems.headSha === head.now
        ? 'go-on'
        : null
    default:
      return null
  }
}
