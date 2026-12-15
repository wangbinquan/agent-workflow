import {
  canonicalJson,
  unscopedGraphObservations,
  type GraphDesignDocument,
  type GraphObligation,
  type GraphImplementationBasis,
} from '@agent-workflow/shared'
import { graphScopeContentRefs, graphDigest, validateGraphDocument } from './model'
import { freezeArrangements, type GraphDeliveryOptions } from './arrangements'
import { renderGraphModel } from './renderViews'

// Only new staged bases use this presentation. The exact machine contract stays in
// design.json and in the frozen appendix so archived reviews never need rewriting.
function reviewChecklist(doc: GraphDesignDocument, items: GraphObligation[]) {
  const group = (stage: 'candidate' | 'mergeRequest') => {
    const rows = items.filter((i) => i.stage === stage)
    if (!rows.length) return ['本次未安排 / None planned', '']
    return rows.flatMap((i, n) => {
      const v = i.verification
      const how =
        v.kind === 'manual'
          ? [v.instructions, v.owner, v.when]
          : v.kind === 'execution'
            ? [v.profileRef.id + ' v' + v.profileRef.revision, ...v.testRefs]
            : v.kind === 'mr'
              ? [v.fact, v.method, v.scope, v.instructions, v.requiredEvidence]
              : [v.reason]
      const sources =
        i.expectation?.sourceIds.map((id) => {
          const s = doc.sources.find((s) => s.id === id)
          return s?.kind === 'material'
            ? s.label
            : s?.kind === 'clarify'
              ? s.originalAnswer
              : s?.kind === 'code'
                ? s.path
                : id
        }) ?? []
      return [
        '### ' + (n + 1) + '. ' + i.statement,
        '',
        '- **预期 / Expected**　' + (i.expectation?.expected || '待确认 / Unconfirmed'),
        '- **核验方式 / How to verify**　' + how.filter(Boolean).join(' · '),
        '- **依据 / Sources**　' + (sources.join(' · ') || '未提供 / Not supplied'),
        ...(i.expectation?.pending ? ['- **待澄清 / Open**　' + i.expectation.pending] : []),
        ...(i.expectation?.inference ? ['- **推断 / Inference**　' + i.expectation.inference] : []),
        '',
      ]
    })
  }
  const decisions = doc.decisionWatches ?? []
  return [
    '## Candidate checks (required before delivery)',
    '候选必查项，交付前须通过。',
    '',
    ...group('candidate'),
    '## MR observations (tracked after creation)',
    '创建 MR 后跟踪，不阻塞候选交付。',
    '',
    ...group('mergeRequest'),
    '## Architecture assumptions and review decisions',
    '',
    ...(decisions.length
      ? decisions.flatMap((w) => [
          '### ' + w.decision.label,
          '',
          w.premise,
          '',
          w.decision.tradeoff,
          '',
          '重议条件 / Reconsider when　' + w.revisitWhen,
          '',
        ])
      : ['本次未关联架构决定 / No decisions linked', '']),
  ]
}

export function createGraphImplementationBasis(input: {
  readonly id: string
  readonly document: GraphDesignDocument
  readonly includedElementIds: readonly string[]
  readonly createdAt: number
  readonly delivery?: GraphDeliveryOptions | undefined
}): GraphImplementationBasis {
  const { document } = input
  const issues = validateGraphDocument(document)
  if (issues.length) throw new Error(`graph-baseline-invalid:${canonicalJson(issues)}`)
  if (!document.repositoryBaseline) throw new Error('graph-baseline-repository-unresolved')
  const included = new Set(input.includedElementIds)
  if (!included.size) throw new Error('graph-baseline-empty-scope')
  for (const id of included)
    if (!document.elements.some((item) => item.id === id))
      throw new Error(`graph-baseline-unknown-element:${id}`)
  const scopeRefs = graphScopeContentRefs(document, [...included])
  const scopeIds = new Set(scopeRefs.map((ref) => ref.id))
  for (const concern of document.concerns) {
    const relevant = scopeIds.has(concern.id) || concern.resolutionIds.length === 0
    if (relevant && concern.priority === 'required' && concern.disposition === 'open')
      throw new Error(`graph-baseline-unresolved-concern:${concern.id}`)
  }
  const obligations = document.obligations.filter((item) =>
    item.elementIds.some((id) => included.has(id)),
  )
  const arrangement = freezeArrangements(
    document,
    obligations,
    input.delivery ?? { mergeRequest: false, pipeline: false },
  )
  if (arrangement) {
    const orphan = unscopedGraphObservations(document, obligations, included)[0]
    if (orphan) throw new Error('graph-baseline-mr-requirement-required:' + orphan.id)
  }
  for (const element of document.elements.filter(
    (item) => included.has(item.id) && item.kind === 'requirement',
  )) {
    if (
      !obligations.some(
        (item) => item.stage !== 'mergeRequest' && item.elementIds.includes(element.id),
      )
    )
      throw new Error(`graph-baseline-missing-obligation:${element.id}`)
  }
  for (const obligation of obligations)
    if (obligation.verification.kind === 'unassigned')
      throw new Error(`graph-baseline-verification-unassigned:${obligation.id}`)
  const excludedElementIds = document.elements
    .filter((item) => !included.has(item.id))
    .map((item) => item.id)
    .sort()
  const basisContent = {
    schemaVersion: document.schemaVersion,
    ...arrangement,
    designId: document.id,
    revision: document.revision,
    includedElementIds: [...included].sort(),
    excludedElementIds,
    document,
  }
  const contentFiles = [
    { path: 'design.json', mediaType: 'application/json', content: canonicalJson(basisContent) },
    {
      path: 'acceptance.json',
      mediaType: 'application/json',
      content: canonicalJson(
        arrangement
          ? {
              schemaVersion: 2,
              ...arrangement,
              obligations,
              decisionWatches: document.decisionWatches ?? [],
            }
          : obligations,
      ),
    },
    {
      path: 'implementation.md',
      mediaType: 'text/markdown',
      content: [
        `# ${document.title}`,
        '',
        `Design: ${document.id} / revision ${document.revision}`,
        '',
        'Implement only the included scope. Preserve the original human answers, provisional judgments and unknowns below.',
        `Included: ${[...included].sort().join(', ')}`,
        `Excluded: ${excludedElementIds.join(', ') || '(none)'}`,
        '',
        '## Requirements and design',
        ...document.elements
          .filter((item) => included.has(item.id))
          .map(
            (item) =>
              `- ${item.id}: ${item.label}\n  ${item.description}${item.kind === 'assumption' ? `\n  Conditional on: ${item.condition}\n  Unknown: ${item.unknowns}` : ''}`,
          ),
        '',
        ...(arrangement ? reviewChecklist(document, obligations) : []),
        '## Complete frozen semantics',
        'The following exact values are part of this review. Dependencies outside Included are context only and must not expand implementation scope.',
        '```json',
        JSON.stringify(
          {
            goals: document.goals,
            concerns: document.concerns,
            sources: document.sources,
            elements: document.elements,
            relations: document.relations,
            models: document.models,
            views: document.views,
            repositoryBaseline: document.repositoryBaseline,
          },
          null,
          2,
        ),
        '```',
        '',
        '## Original human input',
        ...document.sources
          .filter((source) => source.kind === 'clarify')
          .map(
            (source) =>
              `- ${source.roundId}/${source.questionId}: ${JSON.stringify(source.originalAnswer)}\n  User notes: ${canonicalJson(source.decision ?? {})}`,
          ),
        '',
        ...(arrangement
          ? [
              '## 核验原始记录 / Exact check records',
              '```json',
              canonicalJson({ obligations, decisions: document.decisionWatches ?? [] }),
              '```',
            ]
          : ['## Acceptance obligations']),
        ...(arrangement ? [] : obligations).map(
          (item) =>
            `- ${item.id}: ${item.statement}\n  Arrangement: ${canonicalJson(item.verification)}`,
        ),
        '',
        'Generate complete code and tests before executing the planned checks. A graph, a trace link or a model statement is not an execution receipt.',
        '',
      ].join('\n'),
    },
    ...document.models.map((model, index) => {
      const rendered = renderGraphModel(document, model)
      return {
        path: `views/${index + 1}-${model.kind}.${rendered.format === 'mermaid' ? 'mmd' : 'md'}`,
        mediaType: rendered.format === 'mermaid' ? 'text/vnd.mermaid' : 'text/markdown',
        content: rendered.source,
      }
    }),
  ]
  const files = contentFiles.map((file) => ({ ...file, digest: graphDigest(file.content) }))
  const manifest = canonicalJson({
    schemaVersion: document.schemaVersion,
    ...arrangement,
    designDigest: graphDigest(document),
    files: files.map(({ path, digest, mediaType }) => ({ path, digest, mediaType })),
  })
  files.push({
    path: 'manifest.json',
    mediaType: 'application/json',
    content: manifest,
    digest: graphDigest(manifest),
  })
  return {
    schemaVersion: document.schemaVersion,
    ...arrangement,
    id: input.id,
    designRef: { id: document.id, revision: document.revision, digest: graphDigest(document) },
    document,
    includedElementIds: [...included].sort(),
    excludedElementIds,
    obligationIds: arrangement?.candidateObligationIds ?? obligations.map((item) => item.id),
    readSet: scopeRefs,
    toolContractVersion: document.schemaVersion,
    files,
    digest: graphDigest(files),
    createdAt: input.createdAt,
  }
}
