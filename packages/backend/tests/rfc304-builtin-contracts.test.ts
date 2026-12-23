// RFC-304 — the registry's self-consistency check, actually run.
//
// `checkBuiltinContracts()` was written in PR-1a with a header saying it "runs
// in tests, not on the hot path". It had no caller anywhere. That is the same
// shape this RFC has hit repeatedly — a mechanism complete, tested in isolation
// and never joined to anything — and it is invisible precisely because an
// unrun check never reports a problem.
//
// What it catches is an authoring mistake: a stage whose input nothing upstream
// produces, two stages sharing a name (hooks mount by name, so one hook would
// fire twice or against the wrong stage), or an `invoke` range that does not
// exist in its target. Those are cheap to catch here and expensive to catch on
// someone's merge request, where the round fails halfway through with a missing
// artifact.
//
// The reverse half matters as much as the forward one: a checker that silently
// matches nothing would keep this file green forever.

import { describe, expect, test } from 'bun:test'
import { lookupStageContract } from '../src/modules/development-automation/domain/capability-templates/capabilityRegistry'
import type { StageContract } from '../src/modules/development-automation/domain/capability-templates/stageContract'
import {
  checkBuiltinContracts,
  registeredCapabilities,
  validateStageContract,
} from './helpers/stageContractChecks'

const MR_REVIEW_CONTRACT = lookupStageContract('mr-review')!
const MR_COMMENT_FIX_CONTRACT = lookupStageContract('mr-comment-fix')!
const REQUIREMENT_CONTRACT = lookupStageContract('requirement')!
const CI_FIX_CONTRACT = lookupStageContract('ci-fix')!

describe('RFC-304 — every shipped contract is self-consistent', () => {
  test('the registry has no issues', () => {
    expect(checkBuiltinContracts()).toEqual([])
  })

  test('the registry is not empty — the check has something to check', () => {
    // The precondition. An empty registry would make the assertion above pass
    // for the wrong reason, forever.
    expect(registeredCapabilities().length).toBeGreaterThan(0)
    expect(lookupStageContract('mr-review')).toBeDefined()
    expect(lookupStageContract('mr-comment-fix')).toBeDefined()
  })

  test('reverse: an unsatisfied input IS reported', () => {
    const broken: StageContract = {
      capability: 'ci-fix',
      version: 1,
      stages: [{ kind: 'program', name: 'push', requires: ['verified'], produces: [] }],
    }
    const issues = validateStageContract(broken)
    expect(issues.map((i) => i.code)).toContain('stage-requires-unsatisfied')
  })

  test('reverse: a duplicate stage name IS reported', () => {
    const broken: StageContract = {
      capability: 'ci-fix',
      version: 1,
      stages: [
        { kind: 'program', name: 'fix', requires: [], produces: ['a'] },
        { kind: 'program', name: 'fix', requires: [], produces: ['b'] },
      ],
    }
    expect(validateStageContract(broken).map((i) => i.code)).toContain('stage-name-duplicate')
  })
})

describe('RFC-304 §6.2 — the mr-comment-fix sequence', () => {
  const stages = MR_COMMENT_FIX_CONTRACT.stages
  const names = stages.map((s) => s.name)

  test('the design’s stage list is the implemented one, in order', () => {
    expect(names).toEqual([
      'resolve-target',
      'collect-thread',
      'prepare-worktree',
      'apply-change',
      'validate-change',
      'decide-form',
      'publish-suggestion',
      'post-patch',
      'verify-baseline',
      'push',
    ])
  })

  test('exactly ONE stage involves a model, and it is the one that writes code', () => {
    // Constitution R1, read straight off the contract. Reading the thread,
    // judging the edit, choosing the form, checking the base and pushing are
    // all decisions a program makes.
    const ai = stages.filter((s) => s.kind === 'ai')
    expect(ai.map((s) => s.name)).toEqual(['apply-change'])
  })

  test('the model stage is sealed by a schema and bound to a named slot', () => {
    // R3: a schema-less AI stage is a hole through the determinism guarantee.
    const apply = stages.find((s) => s.name === 'apply-change')
    expect(apply?.kind).toBe('ai')
    expect(apply?.kind === 'ai' && apply.aiSchema).toBeDefined()
    expect(apply?.kind === 'ai' && apply.agentSlot).toBe('fixer')
  })

  test('the fixer slot is distinct from the reviewer slot', () => {
    // Reviewing and editing are different jobs with different prompts. A team
    // that wants one agent for both points both slots at it; merging the slots
    // would take that choice away.
    const reviewer = MR_REVIEW_CONTRACT.stages.find((s) => s.kind === 'ai')
    const fixer = stages.find((s) => s.kind === 'ai')
    expect(reviewer?.kind === 'ai' && reviewer.agentSlot).not.toBe(
      fixer?.kind === 'ai' && fixer.agentSlot,
    )
  })

  test('both terminal forms are declared stages, not a branch hidden in one', () => {
    // A hook mounts on a stage NAME. Deciding the form inside a single
    // "publish" stage would silently give teams half the mount points the
    // contract promises them.
    expect(names).toContain('publish-suggestion')
    expect(names).toContain('post-patch')
  })

  test('the push path can only be reached through a baseline check', () => {
    // The C7 guard, expressed structurally: `push` requires what
    // `verify-baseline` produces, so a sequence that skipped the check could
    // not satisfy the contract.
    const push = stages.find((s) => s.name === 'push')
    expect(push?.requires).toContain('verified')
    const verify = stages.find((s) => s.name === 'verify-baseline')
    expect(verify?.produces).toContain('verified')
    // …and the verification is about the frozen artifact, not a fresh change.
    expect(verify?.requires).toContain('pendingArtifact')
  })

  test('the fixer may be given extra context by a hook, but not the whole change', () => {
    // The injectable allowlist is what keeps "program stages are deterministic"
    // true in the presence of a creative hook.
    const apply = stages.find((s) => s.name === 'apply-change')
    expect(apply?.injectable).toEqual(['promptSuffix', 'extraContext'])
    for (const stage of stages) {
      if (stage.name === 'apply-change') continue
      expect(stage.injectable ?? []).toEqual([])
    }
  })
})

describe('RFC-304 §6.3 — the requirement sequence', () => {
  const stages = REQUIREMENT_CONTRACT.stages
  const names = stages.map((s) => s.name)

  test('the design’s stage list is the implemented one, in order', () => {
    expect(names).toEqual([
      'resolve-input',
      'materialize-attachments',
      'prepare-worktree',
      'comprehend',
      'clarify',
      'implement',
      'run-target-gate',
      'self-review',
      'open-mr',
      'ledger',
    ])
  })

  test('comprehending and implementing are SEPARATE model stages', () => {
    // Merged into one there would be nowhere to stop and ask — and an agent
    // that cannot ask will not ask: it fills the gap with the most plausible
    // reading and produces a merge request implementing a requirement nobody
    // wrote. That result compiles, has tests, and solves the wrong problem.
    const ai = stages.filter((s) => s.kind === 'ai').map((s) => s.name)
    expect(ai).toEqual(['comprehend', 'implement'])
  })

  test('the two model stages use DIFFERENT agent slots', () => {
    // Reading a specification and writing a system are different jobs; a team
    // that wants one agent for both points both slots at it.
    const [comprehend, implement] = stages.filter((s) => s.kind === 'ai')
    expect(comprehend?.kind === 'ai' && comprehend.agentSlot).toBe('analyst')
    expect(implement?.kind === 'ai' && implement.agentSlot).toBe('implementer')
  })

  test('self-review invokes the review’s READING half, never its publishing half', () => {
    // Running past `validate-findings` reaches `publish`, which on a
    // requirement round means posting review comments to a merge request that
    // does not exist yet.
    const selfReview = stages.find((s) => s.name === 'self-review')
    expect(selfReview?.kind).toBe('invoke')
    if (selfReview?.kind !== 'invoke') return
    expect(selfReview.invokes).toEqual({
      capability: 'mr-review',
      from: 'split-diff',
      to: 'validate-findings',
      // The input half of the contract, added when the invoke was actually
      // wired: which parent artifact holds the tree the sub-sequence reads, and
      // which holds the LEFT side of its diff. The right side is a snapshot of
      // the parent tree taken at the invoke — without it every review shard
      // would build from the baseline and read the code as it was BEFORE this
      // round changed it, which is a self-review of nothing.
      worktreeFrom: 'worktree',
      diffLeftFrom: 'worktree',
    })

    const reviewNames = MR_REVIEW_CONTRACT.stages.map((s) => s.name)
    const from = reviewNames.indexOf(selfReview.invokes.from)
    const to = reviewNames.indexOf(selfReview.invokes.to)
    expect(reviewNames.slice(from, to + 1)).not.toContain('publish')
    expect(reviewNames.slice(from, to + 1)).not.toContain('settle-stale')
  })

  test('every invoked output says which sub-artifact it comes from', () => {
    // The two vocabularies differ on purpose: `mr-review` calls it `findings`,
    // and here it is findings about our OWN work. Matching by name would
    // produce `undefined`, and the next stage would read an empty review as a
    // clean one.
    for (const stage of stages) {
      if (stage.kind !== 'invoke') continue
      for (const output of stage.produces) {
        expect(Object.keys(stage.collect)).toContain(output)
      }
    }
  })

  test('the merge request is opened only after the gate AND the self-review', () => {
    // Structural, not conventional: `open-mr` requires what both produce, so a
    // sequence that skipped either could not satisfy the contract.
    const openMr = stages.find((s) => s.name === 'open-mr')
    expect(openMr?.requires).toContain('selfFindings')
    expect(stages.find((s) => s.name === 'run-target-gate')?.produces).toContain('gateResult')
    expect(stages.find((s) => s.name === 'self-review')?.requires).toContain('gateResult')
  })
})

describe('RFC-304 §6.4 — the ci-fix sequence', () => {
  const stages = CI_FIX_CONTRACT.stages
  const names = stages.map((s) => s.name)

  test('the design’s stage list is the implemented one, in order', () => {
    expect(names).toEqual([
      'collect',
      'classify',
      'arbitrate',
      'select',
      'prepare-worktree',
      'fix',
      'validate-fix',
      'self-review',
      'anti-cheat-check',
      'push',
      'ledger',
    ])
  })

  test('the four front stages are SCRIPTS — the platform does not guess at a CI system', () => {
    // Which pipeline, which logs, what counts as an issue, which agent handles
    // it: none of that is knowable about somebody else's CI. §3.1.
    const scripts = stages.filter((s) => s.kind === 'script').map((s) => s.name)
    expect(scripts).toEqual(['collect', 'classify', 'arbitrate', 'select'])
  })

  test('exactly one stage involves a model, and it is the one that edits code', () => {
    expect(stages.filter((s) => s.kind === 'ai').map((s) => s.name)).toEqual(['fix'])
  })

  test('the fixer has its OWN agent slot', () => {
    // Repairing a build is a different job from reviewing a diff or
    // implementing a specification, and this is the capability that runs most
    // often — a team may well want a cheaper model for it.
    const fix = stages.find((s) => s.name === 'fix')
    expect(fix?.kind === 'ai' && fix.agentSlot).toBe('ci-fixer')
    const slots = new Set(
      [...MR_REVIEW_CONTRACT.stages, ...MR_COMMENT_FIX_CONTRACT.stages, ...stages]
        .filter((s) => s.kind === 'ai')
        .map((s) => (s.kind === 'ai' ? s.agentSlot : '')),
    )
    expect(slots.has('ci-fixer')).toBe(true)
    expect(slots.size).toBeGreaterThan(1)
  })

  test('the push can only be reached through the integrity check', () => {
    // Structural: `push` requires what `anti-cheat-check` produces, so a
    // sequence that skipped it could not satisfy the contract. The cheapest way
    // to make CI green is to delete the test, and this is what stands in the
    // way.
    expect(stages.find((s) => s.name === 'push')?.requires).toContain('integrity')
    expect(stages.find((s) => s.name === 'anti-cheat-check')?.produces).toContain('integrity')
  })

  test('the integrity check sees the frozen BASELINE, not just the change', () => {
    // Without the baseline it cannot answer the only question with adjudicating
    // power — was this test failing before? — and would be left grading the
    // agent's own justification.
    expect(stages.find((s) => s.name === 'anti-cheat-check')?.requires).toContain('baseline')
  })

  test('self-review runs BEFORE the integrity check, in a separate session', () => {
    // A deleted assertion is a conspicuous finding to a reader that is not the
    // author. Not a guarantee, but not self-assessment either.
    expect(names.indexOf('self-review')).toBeLessThan(names.indexOf('anti-cheat-check'))
    const selfReview = stages.find((s) => s.name === 'self-review')
    expect(selfReview?.kind).toBe('invoke')
  })

  test('the gate decides whether the fix worked — not the agent', () => {
    // `validate-fix` produces `fixResult`, and everything downstream reads it.
    // An agent-supplied "succeeded" flag would look authoritative, cost nothing
    // to set, and be wrong exactly when it matters.
    expect(stages.find((s) => s.name === 'validate-fix')?.produces).toContain('fixResult')
    expect(stages.find((s) => s.name === 'anti-cheat-check')?.requires).toContain('fixResult')
  })
})
