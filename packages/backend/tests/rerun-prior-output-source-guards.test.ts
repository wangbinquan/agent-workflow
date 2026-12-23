// RFC-119 / RFC-141 — source-text regression guards for the scheduler wiring.
//
// The scheduler injection point lives inside a multi-thousand-line function that
// is impractical to drive end-to-end here, so these textual locks back-stop the
// behavioral tests:
//   - the generalized prior-output computation keeps the inline-resume skip gate,
//     and (RFC-141, user ruling) must NOT re-grow the two gates that were removed:
//     the RFC-119 D6 mandatory ask-back suppression (disproved premise — a node
//     with a done draft re-enters ask-back on every new answer batch; evidence
//     QMGP5 agent_m7p3n1 retry 17) and the RFC-120 §18 override-handoff
//     suppression. The ask-back round now renders the draft with the ask-back
//     directive variant (see shared/tests/rerun-prior-output.test.ts).
//   - priorDoneGenerationsForRun stays `done`-only. RFC-119 deliberately did NOT
//     relax it (that would let review-supersede canceled rows inflate the clarify
//     generation count); the broad lookup is the SEPARATE freshestPriorRunWithOutput.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  blindClauses,
  brokenClauses,
  regionOf,
  type SourceLock,
} from '../../shared/tests/helpers/sourceLock'

// RFC-405: the agent body and the run-history reads it calls left nodeMechanics.ts.
const TE_SRC = resolve(import.meta.dir, '..', 'src', 'modules', 'task-execution')
const NODE_MECHANICS_SRC = [
  readFileSync(resolve(TE_SRC, 'engine', 'node', 'agent-single', 'runAgentSingleNode.ts'), 'utf8'),
  readFileSync(resolve(TE_SRC, 'application', 'agentRunHistory.ts'), 'utf8'),
].join('\n')

const LOCKS = {
  selector: {
    says: [
      'export async function freshestPriorRunWithOutput',
      'export async function composePriorOutputBlock',
    ],
  },
  // RFC-132 (PR-C): a designer responding to feedback surfaces its working draft through this single generalized path.
  // RFC-141 (user ruling) removed two of the three skip gates: the RFC-120 §18 override-handoff suppression and the
  // RFC-119 D6 mandatory ask-back suppression. Only the inline-session-resume gate remains (the resumed session already
  // holds the prior output). The generation-only cross-clarify proxy and its ownership signal stay gone too.
  priorOutputUpdate: {
    says: ['!resumeDecision.inlineMode', 'freshestPriorRunWithOutput'],
    never: [
      '!suppressPriorOutput',
      '!effectiveHasClarifyChannel',
      '!isCrossClarifyTriggeredRerun',
      'crossClarifyOwnsPriorOutput',
    ],
  },
  priorDoneGenerations: { says: ["status: 'done'", 'snapshot.list({'] },
} satisfies Record<string, SourceLock>

describe('RFC-119 — node mechanics source guards', () => {
  test('the broad selector exists and is exported', () => {
    expect(brokenClauses(NODE_MECHANICS_SRC, LOCKS.selector)).toEqual([])
  })

  test('generalized priorOutputUpdate computation: inline gate stays, RFC-141-removed gates stay gone', () => {
    const region = regionOf(NODE_MECHANICS_SRC, 'let priorOutputUpdate:', 900)
    expect(brokenClauses(region, LOCKS.priorOutputUpdate)).toEqual([])
  })

  test('priorDoneGenerationsForRun stays done-only (must NOT be widened)', () => {
    const region = regionOf(NODE_MECHANICS_SRC, 'async function priorDoneGenerationsForRun', 700)
    expect(brokenClauses(region, LOCKS.priorDoneGenerations)).toEqual([])
  })

  test('each clause catches the text that breaks it', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
