// RFC-707. Full-tier discovery verifies the coverage claims. Only selected
// mandatory cases require execution evidence, independently of timing eligibility.
import {
  readCapabilityLedger,
  statusShapeViolations,
  tierWiringMismatches,
  type CapabilityLedger,
} from '../../packages/backend/tests/architecture/capabilityLedger'
import {
  canonicalE2ETestLookupKey,
  e2eSpecPath,
  type DiscoveredE2ETest,
  type E2EShardPlan,
} from './e2e-shards'

type Scope = 'pr' | 'nightly'
type Scenario = { scenarioId: string; file: string; titlePath: readonly string[] }
const restart = 'e2e/rfc707-room-restart.spec.ts'
const execution = 'e2e/rfc707-execution.spec.ts'
const gates = 'e2e/rfc294-human-gate-restart-review.spec.ts'

// Deliberately independent of Playwright discovery, the spec loops and LPT.
export const recoveryScenarios: readonly Scenario[] = [
  {
    scenarioId: 'AC02.parked',
    file: 'e2e/rfc294-human-gate-restart.spec.ts',
    titlePath: ['clarify and review keep their durable identities across separate daemon crashes'],
  },
  {
    scenarioId: 'AC02.review-clarify',
    file: gates,
    titlePath: [
      'clarify and review continuations recover when SIGKILL lands after commit but before wake',
    ],
  },
  {
    scenarioId: 'AC02.questions',
    file: gates,
    titlePath: ['question dispatch recovers the committed continuation after SIGKILL before wake'],
  },
  {
    scenarioId: 'AC02.free.manual',
    file: restart,
    titlePath: ['RFC-707 restart freeCollab manual'],
  },
  {
    scenarioId: 'AC02.free.auto',
    file: restart,
    titlePath: ['RFC-707 restart freeCollab automatic'],
  },
  {
    scenarioId: 'AC02.leader.manual',
    file: restart,
    titlePath: ['RFC-707 restart leaderWorker manual'],
  },
  {
    scenarioId: 'AC02.leader.auto',
    file: restart,
    titlePath: ['RFC-707 restart leaderWorker automatic'],
  },
  {
    scenarioId: 'AC02.graph.manual',
    file: restart,
    titlePath: ['RFC-707 restart dynamicWorkflow manual'],
  },
  {
    scenarioId: 'AC02.graph.auto',
    file: restart,
    titlePath: ['RFC-707 restart dynamicWorkflow automatic'],
  },
  {
    scenarioId: 'RFC708.free.throw',
    file: restart,
    titlePath: ['RFC-707 observe first wake failure freeCollab'],
  },
  {
    scenarioId: 'RFC708.free.late',
    file: restart,
    titlePath: ['RFC-708 late first wake freeCollab'],
  },
  {
    scenarioId: 'RFC708.free.exhaust',
    file: restart,
    titlePath: ['RFC-708 exhausted wakes freeCollab'],
  },
  {
    scenarioId: 'RFC708.leader.throw',
    file: restart,
    titlePath: ['RFC-707 observe first wake failure leaderWorker'],
  },
  {
    scenarioId: 'RFC708.leader.late',
    file: restart,
    titlePath: ['RFC-708 late first wake leaderWorker'],
  },
  {
    scenarioId: 'RFC708.leader.exhaust',
    file: restart,
    titlePath: ['RFC-708 exhausted wakes leaderWorker'],
  },
  {
    scenarioId: 'RFC708.graph.throw',
    file: restart,
    titlePath: ['RFC-707 observe first wake failure dynamicWorkflow'],
  },
  {
    scenarioId: 'RFC708.graph.late',
    file: restart,
    titlePath: ['RFC-708 late first wake dynamicWorkflow'],
  },
  {
    scenarioId: 'RFC708.graph.exhaust',
    file: restart,
    titlePath: ['RFC-708 exhausted wakes dynamicWorkflow'],
  },
  {
    scenarioId: 'AC06.G1.A.independent',
    file: execution,
    titlePath: ['RFC-707 G1 retry A independent'],
  },
  {
    scenarioId: 'AC06.G1.A.connected',
    file: execution,
    titlePath: ['RFC-707 G1 retry A connected'],
  },
  {
    scenarioId: 'AC06.G1.B.independent',
    file: execution,
    titlePath: ['RFC-707 G1 retry B independent'],
  },
  {
    scenarioId: 'AC06.G1.B.connected',
    file: execution,
    titlePath: ['RFC-707 G1 retry B connected'],
  },
  { scenarioId: 'AC06.G2.done', file: execution, titlePath: ['RFC-707 G2 sync done'] },
  { scenarioId: 'AC06.G2.failed', file: execution, titlePath: ['RFC-707 G2 sync failed'] },
  {
    scenarioId: 'AC06.G2.report',
    file: execution,
    titlePath: ['RFC-707 G2 change producer then report'],
  },
  {
    scenarioId: 'AC06.G3',
    file: execution,
    titlePath: ['RFC-707 G3 retry a frozen call after restart'],
  },
  { scenarioId: 'AC06.G4.before.append', file: execution, titlePath: ['RFC-707 G4 before append'] },
  { scenarioId: 'AC06.G4.after.append', file: execution, titlePath: ['RFC-707 G4 after append'] },
  { scenarioId: 'AC06.G4.before.keyed', file: execution, titlePath: ['RFC-707 G4 before keyed'] },
  { scenarioId: 'AC06.G4.after.keyed', file: execution, titlePath: ['RFC-707 G4 after keyed'] },
]

export function checkCapabilityDiscovery(
  scope: Scope,
  tests: readonly DiscoveredE2ETest[],
  ledger: CapabilityLedger,
  scenarios: readonly Scenario[] = recoveryScenarios,
) {
  const invalid = [...statusShapeViolations(ledger), ...tierWiringMismatches(ledger)]
  if (invalid.length) throw new Error(invalid.join('\n'))
  const required = new Map<string, string>()
  const files = new Map<string, DiscoveredE2ETest[]>()
  for (const test of tests) {
    const file = e2eSpecPath(test.file)
    const rows = files.get(file) ?? []
    rows.push(test)
    files.set(file, rows)
  }
  function match(key: string, file: string, title: string | readonly string[]) {
    const found =
      files
        .get(e2eSpecPath(file))
        ?.filter(
          (t) =>
            t.titlePath &&
            (typeof title === 'string'
              ? t.titlePath.at(-1) === title
              : canonicalE2ETestLookupKey(file, t.titlePath) ===
                canonicalE2ETestLookupKey(file, title)),
        ) ?? []
    const label = [scope, key, file, JSON.stringify(title)].join(' ')
    if (found.length !== 1) throw new Error(label + ' matches=' + found.length)
    const test = found[0]!
    if (test.expectedStatus !== 'passed')
      throw new Error(label + ' expectedStatus=' + test.expectedStatus)
    if (test.titlePath!.some((part) => part.includes('@nightly')) !== (scope === 'nightly'))
      throw new Error(label + ' wrong tier')
    return test.id
  }
  let bun = 0,
    browser = 0
  for (const row of ledger.rows) {
    if (row.status !== 'covered' || row.tier !== scope) continue
    for (const ev of row.evidence!) {
      if (ev.file.startsWith('packages/backend/tests/') && ev.file.endsWith('.test.ts')) {
        if (row.id === 'HUMAN-02') throw new Error('HUMAN-02 needs browser execution')
        bun++
        continue
      }
      for (const title of ev.expectedTitlePaths ?? [ev.test]) {
        const id = match(row.id, ev.file, title)
        if (row.id === 'HUMAN-02') required.set(id, row.id)
        browser++
      }
    }
  }
  if (scope === 'pr') {
    const keys = new Set<string>()
    for (const scenario of scenarios) {
      const id = match(scenario.scenarioId, scenario.file, scenario.titlePath)
      if (keys.has(scenario.scenarioId) || required.has(id))
        throw new Error('Duplicate mandatory scenario ' + scenario.scenarioId)
      required.set(id, scenario.scenarioId)
      keys.add(scenario.scenarioId)
    }
  }
  return { required, browser, bun }
}

export function capabilityScope(
  value: string | undefined,
  plan: Pick<E2EShardPlan, 'platform' | 'tier' | 'project'>,
): Scope | undefined {
  if (!value) return
  if (
    (value !== 'pr' && value !== 'nightly') ||
    plan.platform !== 'linux' ||
    (plan.project ?? 'chromium') !== 'chromium' ||
    plan.tier !== value + '-full'
  )
    throw new Error(
      'Invalid full Chromium evidence scope: ' +
        value +
        ' ' +
        plan.platform +
        ' ' +
        plan.tier +
        ' ' +
        plan.project,
    )
  return value
}

export function checkFullDiscovery(
  root: string,
  scope: Scope,
  tests: readonly DiscoveredE2ETest[],
) {
  const result = checkCapabilityDiscovery(scope, tests, readCapabilityLedger(root))
  console.log(
    'Chromium ' +
      scope +
      ' evidence: ' +
      result.browser +
      ' discovered, ' +
      result.bun +
      ' separate Bun references, ' +
      result.required.size +
      ' mandatory',
  )
  return result.required
}

type Attempts = readonly { status: string; retry: number }[]
export function executionEvidence(
  plan: E2EShardPlan,
  required: ReadonlyMap<string, string>,
  results: ReadonlyMap<string, Attempts>,
) {
  const report: string[] = []
  for (const [id, key] of required) {
    const test = plan.tests.find((t) => t.id === id)
    const owner = plan.assignments.flatMap((files, index) =>
      files.filter((file) => file === test?.file).map(() => index + 1),
    )
    if (!test || owner.length !== 1)
      throw new Error(key + ' ' + id + ' must belong to exactly one shard')
    if (owner[0] !== plan.shard.current) continue
    const attempts = results.get(id) ?? []
    const label = [
      'linux',
      plan.project ?? 'chromium',
      plan.tier,
      owner[0] + '/' + plan.shard.total,
      key,
      test.file,
      test.titlePath?.join(' > '),
      id,
      JSON.stringify(attempts),
    ].join(' ')
    if (attempts.at(-1)?.status !== 'passed') throw new Error('Missing final pass: ' + label)
    report.push(label)
  }
  return report
}
