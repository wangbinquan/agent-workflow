import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, test, expect } from 'bun:test'
import {
  GraphDesignDocumentSchema,
  GraphImplementationBasisSchema,
  GraphObservationRequestSchema,
  type GraphDesignDocument,
  type GraphEvidenceBinding,
  type GraphMrFact,
  type GraphObligationV2,
  type GraphTraceLink,
} from '@agent-workflow/shared'
import {
  graphContentRefs,
  graphDigest,
  staleGraphReads,
  validateGraphDocument,
} from '@/modules/development-automation/domain/graph-development/model'
import { createGraphImplementationBasis } from '@/modules/development-automation/domain/graph-development/implementationBasis'
import {
  reconcileGraphConfirmations,
  observationScope,
} from '@/modules/development-automation/domain/graph-development/arrangements'
import {
  graphWatchState,
  projectGraphMrFact,
  projectGraphReview,
  type GraphCareHistory,
} from '@/modules/development-automation/domain/graph-development/acceptanceReview'
import { createGraphAcceptanceReview } from '@/modules/development-automation/application/graph-development/acceptanceReview'
import { createGraphDesignCommands } from '@/modules/development-automation/application/graph-development/designCommands'
import { emptyGraphCare } from '@/modules/development-automation/application/graph-development/careHistory'
import {
  createGraphViewPlanning,
  graphDesignAssistPrompt,
} from '@/modules/development-automation/application/graph-development/viewPlanning'
import { graphDesignResult } from '@/modules/development-automation/application/graph-development/toolContracts'
import { bookingDesign, graphFixture } from './helpers/graphDesign'
import { describeEachProvider } from './helpers/eachProvider'

const delivery = { mergeRequest: true, pipeline: true }
const head = '1'.repeat(40),
  next = '2'.repeat(40),
  target = '3'.repeat(40)
const expectation = { sourceIds: ['request'], expected: '可查原始事件', inference: '', pending: '' }
function staged(facts: GraphMrFact[] = [], manual = false): GraphDesignDocument {
  const doc = bookingDesign()
  doc.schemaVersion = 2
  const first = doc.obligations[0]!
  doc.obligations = [
    {
      ...first,
      stage: 'candidate',
      expectation,
      verification: { kind: 'manual', owner: null, when: null, instructions: '查看事件历史' },
    },
    ...facts.map(
      (fact): GraphObligationV2 => ({
        id: fact,
        stage: 'mergeRequest',
        statement: fact,
        revision: 1,
        elementIds: ['booking'],
        concernIds: ['availability'],
        expectation,
        verification: {
          kind: 'mr',
          fact,
          scope: observationScope(fact),
          method: manual ? 'manual' : 'care',
          instructions: '观察记录',
          requiredEvidence: '原始回执',
        },
      }),
    ),
  ]
  doc.elements.find((e) => e.kind === 'requirement')!.obligationIds.push(...facts)
  return doc
}
function confirm(doc: GraphDesignDocument) {
  reconcileGraphConfirmations(doc, doc, {
    actor: 'human',
    at: 42,
    ids: doc.obligations.map((i) => i.id),
  })
  return doc
}
const freeze = (document: GraphDesignDocument, options = delivery) =>
  createGraphImplementationBasis({
    id: 'basis',
    document,
    includedElementIds: ['booking'],
    createdAt: 12,
    delivery: options,
  })
describe('RFC-701 review boundaries', () => {
  test('old prompts and bases keep the old shape, v2 rejects a missing stage and ambiguous picks', () => {
    const old = bookingDesign()
    const current = staged()
    expect(graphDesignResult(1).safeParse({ document: old, candidates: [] }).success).toBe(true)
    expect(graphDesignResult(1).safeParse({ document: current, candidates: [] }).success).toBe(
      false,
    )
    expect(graphDesignResult(2).safeParse({ document: current, candidates: [] }).success).toBe(true)
    expect(GraphDesignDocumentSchema.safeParse({ ...old, schemaVersion: 2 }).success).toBe(false)
    expect(freeze(old)).toEqual(GraphImplementationBasisSchema.parse(freeze(old)))
    expect(freeze(old)).not.toHaveProperty('mrObservationIds')
    expect(() => freeze(current)).toThrow('confirm-stage')
    const automatic = staged([
      'first-failure',
      'repair',
      'retained-evidence',
      'current-pipeline',
      'merged-or-closed',
    ])
    const hosted = staged(['single-mr', 'merged'])
    for (const doc of [automatic, hosted]) {
      const basis = freeze(confirm(doc))
      expect(basis).toEqual(GraphImplementationBasisSchema.parse(basis))
      // The reviewer must be able to approve a scenario without deciphering the frozen JSON.
      const body = basis.files.find((f) => f.path === 'implementation.md')!.content
      expect(body).toContain('预期 / Expected')
      expect(body).toContain('核验方式 / How to verify')
      expect(body.indexOf('## Candidate checks')).toBeLessThan(
        body.indexOf('## Complete frozen semantics'),
      )
      for (const item of doc.obligations) expect(body).toContain(item.statement)
      expect(basis.candidateObligationIds).toEqual(['unique'])
      expect(basis.obligationIds).toEqual(['unique'])
      expect(basis.mrObservationIds).toEqual(doc.obligations.slice(1).map((o) => o.id))
      expect(basis.files.find((f) => f.path === 'implementation.md')?.content).toContain(
        'MR observations',
      )
      expect(
        GraphImplementationBasisSchema.safeParse({ ...basis, mrObservationIds: [] }).success,
      ).toBe(false)
      expect(
        GraphImplementationBasisSchema.safeParse({
          ...basis,
          obligationIds: doc.obligations.map((o) => o.id),
        }).success,
      ).toBe(false)
      expect(() => freeze(doc, { ...delivery, mergeRequest: false })).toThrow('mr-required')
    }
    expect(() => freeze(automatic, { ...delivery, pipeline: false })).toThrow('pipeline-required')
    expect(() =>
      freeze(confirm(staged(['current-pipeline'], true)), { ...delivery, pipeline: false }),
    ).not.toThrow()
    for (const fact of ['first-failure', 'retained-evidence', 'repair'] as const) {
      expect(() => freeze(confirm(staged([fact], true)), { ...delivery, pipeline: false })).toThrow(
        'pipeline-required',
      )
    }
    const bad = staged(['merged'])
    bad.obligations.shift()
    bad.elements.find((e) => e.kind === 'requirement')!.obligationIds = ['merged']
    expect(() => freeze(confirm(bad))).toThrow('missing-obligation')
    const mixed = staged()
    const method = mixed.obligations[0]!.verification
    if (method.kind === 'manual') method.when = 'MR 创建后'
    expect(() => freeze(confirm(mixed))).toThrow('manual-timing-conflict')
    const wrong = staged(['merged'])
    const mr = wrong.obligations[1]!.verification
    if (mr.kind === 'mr') mr.scope = 'head'
    expect(() => freeze(confirm(wrong))).toThrow('scope-mismatch')
    wrong.elements.find((e) => e.kind === 'requirement')!.obligationIds = ['unique']
    expect(validateGraphDocument(wrong).map((i) => i.code)).toContain(
      'requirement-obligation-mismatch',
    )
  })
  test('v2 cannot approve a decision without any candidate check, even with post-delivery checks', () => {
    const doc = staged(['merged'])
    doc.elements.push({
      id: 'design-decision',
      kind: 'decision',
      label: 'Delivery',
      description: 'deploy',
      revision: 1,
      sourceIds: ['request'],
    })
    const decisionBasis = () =>
      createGraphImplementationBasis({
        id: 'decision-basis',
        document: confirm(doc),
        includedElementIds: ['design-decision'],
        createdAt: 42,
        delivery,
      })
    expect(() => decisionBasis()).toThrow('missing-obligation')
    doc.obligations[1]!.elementIds.push('design-decision')
    expect(() => decisionBasis()).toThrow('missing-obligation')
    expect(
      GraphImplementationBasisSchema.safeParse({
        ...freeze(confirm(doc)),
        includedElementIds: ['design-decision'],
        excludedElementIds: ['booking'],
        obligationIds: [],
        candidateObligationIds: [],
      }).success,
    ).toBe(false)
    doc.obligations[0]!.elementIds.push('design-decision')
    expect(decisionBasis).toThrow('mr-requirement-required:merged')
    const valid = freeze(confirm(doc))
    expect(
      GraphImplementationBasisSchema.safeParse({
        ...valid,
        includedElementIds: ['design-decision'],
        excludedElementIds: ['booking'],
      }).success,
    ).toBe(false)
    const review = projectGraphReview({
      document: doc,
      delivery,
      basis: valid,
      compare: null,
      tree: null,
      history: emptyGraphCare(),
      evidence: [],
      traces: [],
      receipts: [],
      judgments: [],
      verificationGaps: [],
    })
    expect(review.requirements[0]!.items.map((item) => item.obligation.id)).toEqual([
      'unique',
      'merged',
    ])
    doc.obligations[1]!.elementIds = ['booking']
    expect(decisionBasis().candidateObligationIds).toEqual(['unique'])
  })
  test('confirmations describe exact semantics and layout does not change them', () => {
    const original = confirm(staged(['merged']))
    const doc = structuredClone(original)
    doc.revision++
    reconcileGraphConfirmations(original, doc)
    expect(doc.obligations).toEqual(original.obligations)
    doc.obligations[0]!.statement = '另一个条件'
    reconcileGraphConfirmations(original, doc)
    expect(doc.obligations[0]!.confirmation).toBeUndefined()
    expect(doc.obligations[1]!.confirmation).toBeDefined()
    expect(staleGraphReads(doc, graphContentRefs(original))).toContain('unique')
    const injected = staged()
    injected.obligations[0]!.confirmation = { digest: '0'.repeat(64), at: 0, actor: 'agent' }
    reconcileGraphConfirmations(staged(), injected)
    expect(injected.obligations[0]!.confirmation).toBeUndefined()
  })
  test('two scenarios under one requirement retain distinct observations and count once', () => {
    const document = staged(['single-mr'])
    const first = document.obligations[0]!
    document.obligations.push({
      ...first,
      id: 'visible',
      statement: '当时可见',
      stage: 'candidate',
      expectation: { ...expectation, expected: '', pending: '未定通知时限' },
      verification: { kind: 'manual', when: null, owner: null, instructions: '检查通知回执' },
    })
    document.elements.find((e) => e.kind === 'requirement')!.obligationIds.push('visible')
    const basis = freeze(confirm(document))
    const evidence: GraphEvidenceBinding = {
      kind: 'acceptance',
      id: 'receipt',
      obligationIds: ['unique'],
      readSet: basis.readSet,
      candidateTreeOid: head,
      basisDigest: basis.digest,
      summary: '历史可查',
      limitations: [],
      recordedAt: 2,
      artifactRef: 'record',
      artifactDigest: '0'.repeat(64),
      environmentDigest: null,
      result: 'passed',
      commitSha: null,
      executionRef: null,
      profileRef: null,
      ci: null,
    }
    const input = {
      document,
      delivery,
      basis,
      compare: basis,
      tree: head,
      history: emptyGraphCare(),
      traces: [],
      receipts: [],
      judgments: [],
      verificationGaps: [],
    }
    const read = projectGraphReview({
      ...input,
      evidence: [{ evidence, freshness: 'current', reasons: [] }],
    })
    // RFC-701 UX. A persistent gap is not a change. Only one receipt explains the current result.
    const old = {
      evidence: { ...evidence, id: 'old', candidateTreeOid: next, recordedAt: 1 },
      freshness: 'stale' as const,
      reasons: ['candidate-changed'],
    }
    for (const result of ['passed', 'failed', 'inconclusive'] as const) {
      const current = {
        evidence: { ...evidence, result },
        freshness: 'current' as const,
        reasons: [],
      }
      const row = projectGraphReview({ ...input, evidence: [current, old] }).requirements[0]!
      expect(row.items[0]!.reasons).not.toContain('candidate-changed')
      expect(row.items[0]!.state).toBe(result === 'inconclusive' ? 'unknown' : result)
      expect(row.items[0]!.evidence).toHaveLength(2)
      expect(row.changed).toBe(false)
      expect(row.requiresAttention).toBe(true)
    }
    expect(
      projectGraphReview({ ...input, compare: null, evidence: [] }).requirements[0]?.changed,
    ).toBe(false)
    expect(
      projectGraphReview({ ...input, evidence: [old] }).requirements[0]?.changes?.some(
        (c) => c.kind === 'expired',
      ),
    ).toBe(true)
    const other = structuredClone(basis)
    other.id = 'other'
    expect(
      projectGraphReview({ ...input, compare: other, evidence: [] }).requirements[0]?.changed,
    ).toBe(false)
    other.document.obligations[0]!.verification = {
      kind: 'manual',
      when: null,
      owner: null,
      instructions: 'previous steps',
    }
    expect(
      projectGraphReview({ ...input, compare: other, evidence: [] }).requirements[0]?.changes?.some(
        (c) => c.kind === 'method',
      ),
    ).toBe(true)
    const unsupported = projectGraphReview({
      ...input,
      evidence: [
        {
          evidence: { ...evidence, obligationIds: ['visible'] },
          freshness: 'current',
          reasons: [],
        },
      ],
    })
    const visible = unsupported.requirements[0]!.items.find((i) => i.obligation.id === 'visible')!
    expect(visible.state).toBe('pending')
    expect(visible.evidence[0]?.evidence.result).toBe('passed')
    expect(visible.reasons).toContain('expectation-unconfirmed')
    expect(read.attention).toBe(1)
    expect(read.blockers).toBe(1)
    expect(read.waiting).toBe(1)
    expect(read.requirements[0]!.items.map((i) => i.state)).toEqual([
      'passed',
      'waiting',
      'pending',
    ])
    expect(read.requirements[0]!.items[2]!.reasons).toContain('expectation-unconfirmed')
    expect(
      projectGraphReview({
        ...input,
        evidence: [{ evidence, freshness: 'unknown', reasons: ['unreadable'] }],
      }).requirements[0]!.items[0]!.state,
    ).toBe('unknown')
    expect(
      projectGraphReview({
        ...input,
        tree: next,
        evidence: [{ evidence, freshness: 'current', reasons: [] }],
      }).requirements[0]!.items[0]!.state,
    ).toBe('stale')
    expect(projectGraphReview({ ...input, evidence: [] }).blockers).toBe(1)
  })
  test('an explicit judgment can open and resolve a gap on an unchanged requirement', () => {
    const document = staged([])
    document.decisionWatches = [
      {
        id: 'watch',
        requirementId: 'booking',
        source: { id: 'before', revision: 1, digest: '0'.repeat(64) },
        anchor: 'retain',
        premise: 'still valid',
        revisitWhen: 'contract changes',
        alternatives: '',
        dependencyIds: ['booking'],
        paths: [],
        decision: { label: 'retain', description: 'keep', rationale: '', tradeoff: '' },
        fingerprints: graphContentRefs(document).filter((ref) => ref.id === 'booking'),
        blobs: [],
      },
    ]
    const basis = freeze(confirm(document))
    const input: Parameters<typeof projectGraphReview>[0] = {
      document,
      delivery,
      basis,
      compare: basis,
      tree: head,
      history: emptyGraphCare(),
      traces: [
        {
          id: 't',
          elementId: 'booking',
          obligationId: 'unique',
          candidateTreeOid: head,
          path: 'code',
          blobOid: 'a',
          symbol: null,
          testRef: null,
          status: 'coverage-reviewed',
          reason: 'ok',
        },
      ],
      receipts: [],
      judgments: [],
      verificationGaps: [],
      evidence: [
        {
          freshness: 'current',
          reasons: [],
          evidence: {
            kind: 'acceptance',
            id: 'receipt',
            obligationIds: ['unique'],
            readSet: basis.readSet,
            candidateTreeOid: head,
            basisDigest: basis.digest,
            summary: 'ok',
            limitations: [],
            recordedAt: 2,
            artifactRef: 'receipt',
            artifactDigest: '0'.repeat(64),
            environmentDigest: null,
            result: 'passed',
            commitSha: null,
            executionRef: null,
            profileRef: null,
            ci: null,
          },
        },
      ],
    }
    const dep = structuredClone(input)
    dep.document.elements.push({
      kind: 'constraint',
      id: 'booking-condition',
      revision: 1,
      label: '可预约',
      expression: '一次',
      description: '规则',
      sourceIds: [],
    })
    const watcher = dep.document.decisionWatches![0]!
    watcher.dependencyIds.push('booking-condition')
    watcher.fingerprints.push(
      graphContentRefs(dep.document).find((d) => d.id === 'booking-condition')!,
    )
    dep.compare = { ...basis, id: 'other', document: structuredClone(dep.document) }
    dep.document.elements.at(-1)!.description = '规则修订'
    expect(projectGraphReview(dep).requirements[0]?.changed).toBe(true)
    dep.compare = { ...basis, document: structuredClone(dep.document) }
    expect(projectGraphReview(dep).requirements[0]?.changed).toBe(false)
    const initial = projectGraphReview(input)
    expect(initial.attention).toBe(0)
    const { dependencyDigest, state } = initial.decisionChanges[0]!
    expect(state).toBe('unchanged')
    const judgment = {
      action: 'judge' as const,
      requestId: 'j',
      expectedRevision: document.revision,
      actor: 'reviewer',
      watchId: 'watch',
      dependencyDigest,
      tree: head,
      reason: 'review',
      at: 5,
    }
    for (const result of ['reconsider', 'needs-evidence'] as const) {
      const current = { ...judgment, result }
      const gaps = projectGraphReview({ ...input, judgments: [current] })
      expect(gaps.attention).toBe(1)
      expect(gaps.requirements[0]?.requiresAttention).toBe(true)
      expect(gaps.blockers).toBe(0)
      // New functional evidence alone cannot resolve a prior human concern.
      const candidate = {
        ...input,
        tree: next,
        traces: input.traces.map((t) => ({ ...t, candidateTreeOid: next })),
        evidence: input.evidence.map((e) => ({
          ...e,
          evidence: { ...e.evidence, id: 'new-acceptance', candidateTreeOid: next },
        })),
      }
      const recheck = projectGraphReview({ ...candidate, judgments: [current] })
      expect(recheck).toMatchObject({ attention: 1, blockers: 0 })
      expect(recheck.requirements[0]?.changed).toBe(true)
      const change = recheck.decisionChanges[0]!
      expect(change).toMatchObject({
        state: 'unchanged',
        needsFollowUp: true,
        judgments: [current],
      })
      const closed = {
        ...judgment,
        at: 6,
        result: 'maintain' as const,
        tree: next,
        requestId: 'resolve',
        dependencyDigest: change.dependencyDigest,
      }
      expect(projectGraphReview({ ...candidate, judgments: [closed, current] }).attention).toBe(0)
      // Returning to the earlier tree must not resurrect the closed question.
      expect(projectGraphReview({ ...input, judgments: [closed, current] }).attention).toBe(0)
      const reopened = { ...current, requestId: 'again', at: 7 }
      expect(
        projectGraphReview({ ...candidate, judgments: [reopened, closed, current] }).attention,
      ).toBe(1)
      expect(
        projectGraphReview({ ...input, judgments: [{ ...closed, dependencyDigest: 'old' }] })
          .attention,
      ).toBe(0)
      expect(
        projectGraphReview({
          ...input,
          judgments: [{ ...judgment, at: 6, result: 'maintain' }, current],
        }).attention,
      ).toBe(0)
    }
  })
  test('a repaired green head cannot erase first failure, the repair, or a final close', () => {
    const history: GraphCareHistory = {
      mr: { ref: 'mr', status: 'active', head: next, target, url: null },
      ids: ['mr'],
      originalHead: head,
      complete: true,
      pipelines: [
        {
          round: 'red',
          order: 1,
          head,
          target,
          status: 'failed',
          runIds: ['1'],
          attempt: 1,
          readable: true,
          files: ['log'],
        },
        {
          round: 'green',
          order: 3,
          head: next,
          target,
          status: 'passed',
          runIds: ['2'],
          attempt: 1,
          readable: true,
          files: [],
        },
      ],
      repairs: [{ round: 'fix', order: 2, head, nextHead: next }],
    }
    const status = (fact: GraphMrFact) => projectGraphMrFact(history, fact, true).state
    expect(status('single-mr')).toBe('waiting')
    for (const fact of [
      'first-failure',
      'repair',
      'retained-evidence',
      'current-pipeline',
    ] as const)
      expect(status(fact)).toBe('passed')
    expect(projectGraphMrFact({ ...history, repairs: [] }, 'repair', true).binding).toBeNull()
    expect(
      projectGraphMrFact({ ...history, pipelines: [] }, 'first-failure', true).binding,
    ).toBeNull()
    const pending = {
      ...history,
      pipelines: [{ ...history.pipelines[0]!, status: 'pending' as const }],
    }
    for (const fact of ['first-failure', 'retained-evidence', 'repair'] as const) {
      expect(projectGraphMrFact(pending, fact, true).binding).toBeNull()
      expect(projectGraphMrFact(history, fact, false).binding).toBeNull()
    }
    expect(projectGraphMrFact(history, 'current-pipeline', false).binding).toBeTruthy()
    const resolved = { ...pending, pipelines: [...pending.pipelines, history.pipelines[0]!] }
    expect(projectGraphMrFact(resolved, 'first-failure', true).binding).toBe(
      projectGraphMrFact(history, 'first-failure', true).binding,
    )
    const unreadableLater = {
      ...history,
      pipelines: [history.pipelines[0]!, { ...history.pipelines[1]!, readable: false, runIds: [] }],
    }
    expect(projectGraphMrFact(unreadableLater, 'current-pipeline', true).state).toBe('unknown')
    expect(projectGraphMrFact(unreadableLater, 'first-failure', true).state).toBe('passed')
    expect(projectGraphMrFact(unreadableLater, 'repair', true).state).toBe('passed')
    expect(projectGraphMrFact(unreadableLater, 'single-mr', true).state).toBe('waiting')
    const original = projectGraphMrFact(history, 'first-failure', true).binding
    history.mr!.target = '4'.repeat(40)
    expect(status('current-pipeline')).toBe('stale')
    history.mr!.status = 'closed'
    expect(status('merged-or-closed')).toBe('passed')
    expect(status('merged')).toBe('failed')
    expect(status('single-mr')).toBe('passed')
    expect(projectGraphMrFact(history, 'first-failure', true).binding).toBe(original)
    history.pipelines[0]!.readable = false
    expect(status('retained-evidence')).toBe('unknown')
    history.pipelines[0]!.attempt = 2
    expect(status('first-failure')).toBe('unknown')
    history.complete = false
    expect(status('single-mr')).toBe('unknown')
    history.ids.push('another')
    expect(status('single-mr')).toBe('failed')
  })
})

function publication(headSha: string) {
  const mr = {
    status: 'closed',
    mergeRequestRef: 'mr',
    headSha,
    targetSha: target,
    issueHandlingContextRef: 'issue',
    readyToMerge: false,
  }
  const candidate = {
    status: 'published',
    candidateRef: 'a'.repeat(64),
    baselineSha: target,
    treeOid: headSha,
    summarySource: 'ok',
    changedPaths: ['record.ts'],
    commitSha: headSha,
  }
  const contexts = [
    { typeId: 'development.merge-request', stateJson: JSON.stringify(mr) },
    { typeId: 'development.change-candidate', stateJson: JSON.stringify(candidate) },
  ]
  return {
    projectionJson: JSON.stringify({
      case: { id: 'case-b' },
      contexts,
      rounds: [
        {
          id: 'pub',
          state: 'completed',
          caseRevision: 1,
          workItemRef: 'publish-mr',
          createdAt: 1,
          planJson: '{}',
          outputJson: JSON.stringify({
            roundRef: 'pub',
            status: 'ok',
            contextPatches: contexts.map(({ typeId, stateJson }) => ({
              contextTypeId: typeId,
              stateJson,
            })),
          }),
        },
      ],
    }),
  }
}

describeEachProvider('RFC-701 original receipts and decisions survive a new reader', (harness) => {
  async function setup() {
    const f = await graphFixture(harness.db)
    const cases = { ...f.cases, inspect: async () => ({ ...f.host, caseId: 'case-b', delivery }) }
    const commands = createGraphDesignCommands({ ...f, cases })
    const doc = staged(['merged'], true)
    doc.id = 'design-b'
    doc.caseId = 'case-b'
    await commands.ensure({
      id: doc.id,
      caseId: doc.caseId,
      repositoryId: doc.repositoryId,
      title: doc.title,
      body: doc.goals[0]!,
      materialSources: doc.sources,
      designVersion: 2,
    })
    const saved = await commands.change(
      doc.id,
      { requestId: 'edit', expectedRevision: 1, document: doc, confirmIds: ['unique', 'merged'] },
      'reviewer',
    )
    const { basis } = await commands.preview(doc.id, {
      requestId: 'freeze',
      expectedRevision: saved.revision,
      includedElementIds: ['booking'],
    })
    const handoff = { basisId: basis.id, basisDigest: basis.digest, commitSha: head }
    await f.store.insertRecord({
      designId: doc.id,
      id: 'handoff',
      kind: 'mr-handoff',
      status: 'completed',
      version: 1,
      requestDigest: graphDigest(handoff),
      createdAt: 3,
      updatedAt: 3,
      payloadJson: JSON.stringify({ handoff }),
    })
    const reader = (artifactAvailable = true) =>
      createGraphAcceptanceReview({
        ...f,
        commands,
        cases,
        artifacts: artifactAvailable ? f.artifacts : { ...f.artifacts, read: async () => null },
        readCase: async () => publication(head),
        evidenceStore: {
          hasBlob: () => false,
          getBundle: () => null,
          contents: {
            readText: () => null,
            readRange: () => ({ ok: false, code: 'evidence-file-missing' }),
          },
        },
        acceptance: {
          latestVerification: async () => null,
          evidence: async () => ({
            candidate: null,
            evidence: [],
            traces: [],
            obligations: [],
            repair: null,
          }),
        },
      })
    return { ...f, commands, reader, basis, saved, id: doc.id }
  }
  test('verification follows the executed round, refuses a draft-only scope and does not retarget an old click', async () => {
    const { reader, id, commands, store, basis, saved, requests } = await setup()
    expect((await reader().review(id)).verification?.state).toBe('missing')
    const binding = { basisId: basis.id, basisDigest: basis.digest, implementationRoundRef: 'impl' }
    await expect(commands.requestBoundVerification(id, 'no-impl', binding)).rejects.toThrow()
    const link = async (roundRef: string, createdAt: number) =>
      store.insertLink({
        designId: id,
        id: 'implementation:' + roundRef,
        kind: 'execution',
        createdAt,
        payloadJson: JSON.stringify({
          kind: 'implementation',
          roundRef,
          basisId: basis.id,
          basisDigest: basis.digest,
        }),
      })
    await link('impl', 7)
    const plan = (await reader().review(id)).verification
    expect(plan).toMatchObject({
      state: 'ready',
      binding,
      checks: [{ id: 'unique' }],
      outcome: 'not-run',
    })
    await commands.requestBoundVerification(id, 'same', binding)
    await link('later', 8)
    await commands.requestBoundVerification(id, 'same', binding)
    expect(requests).toHaveLength(1)
    await expect(commands.requestBoundVerification(id, 'old', binding)).rejects.toThrow()
    const changed = structuredClone(saved)
    changed.elements[0]!.description += ' deadline'
    await commands.change(
      id,
      { requestId: 'amend', expectedRevision: saved.revision, document: changed },
      'reviewer',
    )
    expect((await reader().review(id)).verification?.state).toBe('stale')
  })
  test('terminal MR material has its own idempotent request and may conflict with the system record', async () => {
    const f = await setup()
    const { reader, id, basis, saved } = f
    const initial = await reader().review(id)
    const mr = initial.requirements[0]!.items[1]!
    expect(mr.state).toBe('pending')
    const input = GraphObservationRequestSchema.parse({
      requestId: 'receipt',
      expectedRevision: saved.revision,
      basisId: basis.id,
      basisDigest: basis.digest,
      mergeRequestRef: 'mr',
      binding: mr.binding,
      obligationId: 'merged',
      result: 'passed',
      summary: '合入',
      material: 'source',
    })
    await expect(
      reader().observe(id, { ...input, binding: 'other', requestId: 'stale' }, 'human'),
    ).rejects.toThrow('已变化')
    await expect(
      reader().observe(id, { ...input, obligationId: 'unique', requestId: 'wrong' }, 'human'),
    ).rejects.toThrow()
    const result = await reader().observe(id, input, 'human')
    expect(await reader().observe(id, input, 'human')).toEqual(result)
    await expect(reader().observe(id, { ...input, material: 'other' }, 'human')).rejects.toThrow()
    expect((await reader().review(id)).requirements[0]!.items[1]!.state).toBe('conflict')
    expect((await reader(false).review(id)).requirements[0]!.items[1]!.state).toBe('unknown')
    const frozen = await reader().review(id, basis.id)
    expect(frozen.requirements[0]?.changes?.some((c) => c.kind === 'expired')).toBe(false)
    const expired = projectGraphReview({
      document: saved,
      basis,
      compare: basis,
      tree: head,
      delivery,
      history: emptyGraphCare(),
      traces: [],
      evidence: [],
      receipts: [{ ...result, binding: 'other' }],
      judgments: [],
      verificationGaps: [],
    })
    expect(expired.requirements[0]?.changes?.some((c) => c.kind === 'expired')).toBe(true)
    expect((await reader().observationMaterial(id, 'receipt')).material).toBe('source')
    expect(f.requests).toHaveLength(0)
    expect((await f.commands.document(id)).revision).toBe(saved.revision)
    expect((await reader().review(id, 'missing')).comparisonUnavailable).toBe(true)
  })
  async function setupWatch() {
    const fixture = await setup()
    const { commands, reader, id, saved } = fixture
    const before = await commands.document('design-a')
    before.elements.push({
      kind: 'decision',
      id: 'retain',
      label: '保留事件',
      description: '合并告警前保留原始事件',
      revision: 1,
      sourceIds: ['request'],
    })
    const source = await commands.change(before.id, {
      document: before,
      requestId: 'decide',
      expectedRevision: before.revision,
    })
    expect((await reader().decisionSource(id, before.id)).decisions[0]?.id).toBe('retain')
    await reader().watch(
      id,
      {
        expectedRevision: saved.revision,
        requestId: 'link',
        action: 'link',
        requirementId: 'booking',
        dependencyIds: ['booking'],
        paths: [],
        sourceId: before.id,
        sourceRevision: source.revision,
        anchor: 'retain',
        premise: '原始事件可查',
        revisitWhen: '数据源改变',
        alternatives: '保留原始副本',
      },
      'owner',
    )
    const linked = await commands.document(id)
    const initial = (await reader().review(id)).decisionChanges[0]!
    expect(initial.state).toBe('unchanged')
    return { ...fixture, initial, linked, source, before }
  }
  test('view planning keeps platform-only watch values out of agent contracts and restores them on proposals', async () => {
    const f = await setupWatch()
    const watches = f.linked.decisionWatches!
    expect(watches[0]?.sourceCaseId).toBe(f.source.caseId)
    expect(watches[0]?.dependencyValues?.[0]?.value).toContain(f.saved.elements[0]!.description)
    expect(graphDesignResult(2).safeParse({ document: f.linked, candidates: [] }).success).toBe(
      false,
    )
    let material = ''
    const planner = createGraphViewPlanning({
      work: openApplicationWork(),
      ...f,
      assist: {
        async generate(input) {
          material = graphDesignAssistPrompt(input)
          return {
            invocationRef: 'assist-linked',
            outputJson: JSON.stringify({
              document: input.document,
              candidates: [],
              explanation: '保留关联决定',
            }),
          }
        },
      },
    })
    await planner.start(f.id, {
      requestId: 'replan-linked',
      expectedRevision: f.linked.revision,
      action: 'replan',
      instruction: '重新选择视图',
      anchor: null,
    })
    await planner.settled(f.id, 'replan-linked')
    expect(JSON.parse(material).document.decisionWatches[0].id).toBe(watches[0]!.id)
    for (const field of ['sourceCaseId', 'sourceTitle', 'dependencyValues'])
      expect(material).not.toContain('"' + field + '"')
    const proposal = await f.queries.proposal(f.id, 'action:replan-linked')
    if (proposal.document.schemaVersion !== 2) throw new Error('proposal-lost-design-version')
    expect(proposal.document.decisionWatches).toEqual(watches)
    const applied = await f.commands.applyProposal(f.id, proposal.id, 'accept-replan-linked')
    if (applied.status !== 'accepted') throw new Error('unexpected-stale-replan')
    expect(applied.document.decisionWatches).toEqual(watches)
  })
  test('terminal assessments and confirmed follow-on cases survive refresh without changing the frozen design', async () => {
    const { commands, reader, id, queries, linked, initial, host, basis, requests } =
      await setupWatch()
    Object.assign(host, { state: 'terminal' })
    const judgment = {
      requestId: 'review-terminal',
      action: 'judge' as const,
      result: 'reconsider' as const,
      watchId: initial.watch.id,
      dependencyDigest: initial.dependencyDigest,
      expectedRevision: linked.revision,
      reason: '数据来源改变，需重新核对',
    }
    const saved = await reader().watch(id, judgment, 'owner')
    expect(await reader().watch(id, judgment, 'owner')).toEqual(saved)
    const read = async () => (await reader().review(id)).decisionChanges[0]!
    expect((await read()).judgments).toMatchObject([
      { requestId: judgment.requestId, followOnCaseIds: [] },
    ])
    expect(requests).toHaveLength(0)
    const request = {
      expectedRevision: linked.revision,
      requestId: 'follow-up',
      anchor: null,
      decisionJudgmentId: judgment.requestId,
      instruction: judgment.reason,
      withdrawReview: false,
      previousSourceIds: [],
    }
    for (let i = 0; i < 2; i++)
      expect(await commands.requestClarification(id, request)).toMatchObject({
        caseId: 'follow-on',
      })
    expect((await read()).judgments).toMatchObject([
      { requestId: judgment.requestId, followOnCaseIds: ['follow-on'] },
    ])
    await expect(
      commands.requestClarification(id, { ...request, requestId: 'other-tab' }),
    ).rejects.toMatchObject({ code: 'graph-reconsideration-changed' })
    expect((await queries.workspace(id)).decisionHistory).toMatchObject([
      { requestId: judgment.requestId, followOnCaseIds: ['follow-on'] },
    ])
    await expect(
      reader().watch(
        id,
        {
          action: 'unlink',
          expectedRevision: linked.revision,
          requestId: 'unlink-terminal',
          watchId: initial.watch.id,
        },
        'owner',
      ),
    ).rejects.toMatchObject({ code: 'graph-design-closed' })
    await reader().watch(id, { ...judgment, requestId: 'second-reconsideration' }, 'owner')
    await reader().watch(
      id,
      { ...judgment, requestId: 'resolved', result: 'maintain', reason: '复核已归档原始记录' },
      'owner',
    )
    expect((await read()).needsFollowUp).toBeFalsy()
    expect((await read()).judgments).toHaveLength(3)
    await expect(
      commands.requestClarification(id, {
        ...request,
        requestId: 'stale-draft',
        decisionJudgmentId: 'second-reconsideration',
      }),
    ).rejects.toMatchObject({ code: 'graph-reconsideration-changed' })
    expect(await commands.document(id)).toEqual(linked)
    expect((await commands.basis(id, basis.id)).basis).toEqual(basis)
    expect(requests).toHaveLength(0)
  })
  test('link, dependency change, judgment and unlink leave both original decisions and old bases intact', async () => {
    const { commands, reader, id, basis, saved, queries, linked, initial, source, before } =
      await setupWatch()
    expect(await queries.designMatches(id, source.title, async () => true)).toContainEqual({
      id: source.id,
      title: source.title,
      revision: source.revision,
    })
    expect(await queries.designMatches(id, source.title, async () => false)).toEqual([])
    expect(staleGraphReads(linked, basis.readSet).length).toBeGreaterThan(0)
    await queries.savePresentation(id, {
      expectedRevision: 1,
      views: {
        overview: {
          viewId: 'overview',
          revision: 1,
          positions: {},
          collapsedIds: [],
          viewport: { x: 50, y: 50, zoom: 1 },
        },
      },
    })
    expect((await reader().review(id)).decisionChanges[0]!.dependencyDigest).toBe(
      initial.dependencyDigest,
    )
    linked.elements[0]!.description = '改用摘要'
    const changed = await commands.change(id, {
      requestId: 'edit-again',
      document: linked,
      expectedRevision: linked.revision,
    })
    const decision = (await reader().review(id)).decisionChanges[0]!
    expect(decision.state).toBe('changed')
    expect(decision.dependencies?.[0]?.before).toContain(saved.elements[0]!.description)
    expect(decision.dependencies?.[0]?.after).toContain('改用摘要')
    const judgment = {
      requestId: 'judge',
      action: 'judge' as const,
      expectedRevision: changed.revision,
      watchId: decision.watch.id,
      reason: '核实原始数据',
      result: 'needs-evidence' as const,
      dependencyDigest: decision.dependencyDigest,
    }
    await expect(
      reader().watch(
        id,
        { ...judgment, requestId: 'previous', dependencyDigest: initial.dependencyDigest },
        'owner',
      ),
    ).rejects.toThrow()
    await reader().watch(id, judgment, 'owner')
    expect((await reader().review(id)).decisionChanges[0]!.judgments).toHaveLength(1)
    const withPath = {
      ...decision.watch,
      blobs: [{ path: 'a.ts', blobOid: head }],
      paths: ['a.ts'],
      dependencyIds: [],
      fingerprints: [],
    }
    const trace: GraphTraceLink = {
      path: 'a.ts',
      blobOid: next,
      candidateTreeOid: next,
      elementId: 'booking',
      obligationId: null,
      status: 'reference-checked',
      reason: 'path',
      symbol: null,
      testRef: null,
      id: 'trace',
    }
    expect(graphWatchState(withPath, changed, [trace], next, []).state).toBe('changed')
    expect(graphWatchState(withPath, changed, [], next, []).state).toBe('unknown')
    await reader().watch(
      id,
      {
        requestId: 'unlink',
        expectedRevision: changed.revision,
        action: 'unlink',
        watchId: decision.watch.id,
      },
      'owner',
    )
    expect((await reader().review(id)).decisionChanges).toEqual([])
    expect((await queries.workspace(id, changed.revision)).decisionHistory).toMatchObject([
      { requestId: 'judge', reason: judgment.reason },
    ])
    expect((await queries.workspace(id)).decisionHistory).toMatchObject([
      { requestId: 'judge', watchId: decision.watch.id },
    ])
    expect((await queries.workspace(id, saved.revision)).decisionHistory).toEqual([])
    expect(await commands.document(before.id)).toEqual(source)
    expect((await commands.basis(id, basis.id)).basis).toEqual(basis)
    expect((await commands.document(id, changed.revision)).decisionWatches).toHaveLength(1)
  })
})
