import {
  GraphDecisionWatchSchema,
  GraphTraceLinkSchema,
  type GraphAcceptanceReview,
  type GraphDecisionSource,
  type GraphDesignDocument,
  type GraphObservationReceipt,
  type GraphObservationRequest,
  type GraphTraceLink,
  type GraphWatchAction,
  type GraphWatchChange,
} from '@agent-workflow/shared'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { graphContentRefs, graphDigest } from '../../domain/graph-development/model'
import {
  implementationBinding,
  verificationPlan,
} from '../../domain/graph-development/verificationPlan'
import { graphDecisionHistory } from '../../domain/graph-development/decisionHistory'
import {
  dependencyValue,
  projectGraphReview,
} from '../../domain/graph-development/acceptanceReview'
import type { EvidenceArtifactPort } from '../ports/evidenceArtifacts'
import { emptyGraphCare, readGraphCare } from './careHistory'
import type { GraphDesignCommands, GraphDesignDependencies } from './designCommands'
import type { createGraphEvidenceAcceptance } from './evidenceAcceptance'
import { latestGraphMrHandoff } from './mrCare'

export function createGraphAcceptanceReview(
  deps: GraphDesignDependencies & {
    commands: GraphDesignCommands
    acceptance: Pick<
      ReturnType<typeof createGraphEvidenceAcceptance>,
      'evidence' | 'latestVerification'
    >
    readCase(caseId: string): Promise<{ projectionJson: string }>
    evidenceStore: Pick<EvidenceArtifactPort, 'getBundle' | 'contents' | 'hasBlob'>
  },
) {
  const { commands, store, artifacts, acceptance } = deps
  const now = deps.now ?? Date.now

  async function sourceData(id: string, sourceId: string, revision?: number) {
    const [document, source] = await Promise.all([
      commands.document(id),
      commands.document(sourceId, revision),
    ])
    if (
      document.repositoryId !== source.repositoryId ||
      (source.id === id && source.revision >= document.revision)
    )
      throw new ValidationError('graph-source-not-previous', '请选择同仓库中已存在的历史设计版本')
    const verifications = (await store.records(source.id))
      .filter((r) => r.kind === 'verification' && r.status === 'completed')
      .sort((a, b) => b.createdAt - a.createdAt)
    let tree: string | null = null
    for (const record of verifications) {
      const verified = JSON.parse(record.payloadJson) as {
        basisId: string
        basisDigest: string
        candidate: { treeOid: string }
      }
      const frozen = await commands.basis(source.id, verified.basisId).catch(() => null)
      if (
        frozen?.basis.designRef.revision === source.revision &&
        frozen.basis.digest === verified.basisDigest
      ) {
        tree = verified.candidate.treeOid
        break
      }
    }
    const traces: GraphTraceLink[] = tree
      ? (await store.links(source.id))
          .filter((l) => l.kind === 'trace')
          .map((l) => GraphTraceLinkSchema.parse(JSON.parse(l.payloadJson)))
          .filter((t) => t.status !== 'proposed' && t.candidateTreeOid === tree)
      : []
    return { source, traces }
  }
  async function decisionSource(
    id: string,
    sourceId: string,
    revision?: number,
  ): Promise<GraphDecisionSource> {
    const revisions = (await store.revisions(sourceId)).map((s) => s.revision).sort((a, b) => b - a)
    if (sourceId === id) revisions.shift()
    const { source, traces } = await sourceData(id, sourceId, revision ?? revisions[0])
    return {
      id: sourceId,
      revision: source.revision,
      title: source.title,
      revisions,
      decisions: source.elements.filter((e) => e.kind === 'decision'),
      paths: [...new Set(traces.map((t) => t.path))],
    }
  }
  async function review(
    id: string,
    compareId?: string,
  ): Promise<
    GraphAcceptanceReview & { snapshot: Awaited<ReturnType<typeof acceptance.evidence>> }
  > {
    const [document, allRecords, latest, evidence, bases, links] = await Promise.all([
      commands.document(id),
      store.records(id),
      acceptance.latestVerification(id),
      acceptance.evidence(id),
      store.bases(id),
      store.links(id),
    ])
    const host = await deps.cases.inspect(document.caseId)
    const delivery = host.delivery ?? { pipeline: false, mergeRequest: false }
    const binding = implementationBinding(links)?.binding ?? null
    const basisId =
      binding?.basisId ??
      latest?.basisId ??
      [...bases].sort((a, b) => b.createdAt - a.createdAt)[0]?.id
    const readBasis = async (key?: string) =>
      key ? ((await commands.basis(id, key).catch(() => null))?.basis ?? null) : null
    const [basis, compare, handoff] = await Promise.all([
      readBasis(basisId),
      readBasis(compareId),
      latestGraphMrHandoff(store, id),
    ])
    const matches =
      !binding ||
      (latest?.implementationRoundRef === binding.implementationRoundRef &&
        latest.basisDigest === binding.basisDigest)
    const snapshot = matches ? evidence : { ...evidence, candidate: null }
    const verification = verificationPlan(document, binding, basis, latest, !!snapshot.candidate)
    const materials = await Promise.all(
      document.sources.flatMap((s) =>
        s.kind === 'material'
          ? [
              artifacts
                .read(s, 'request.md')
                .catch(() => null)
                .then((body) => ({ id: s.id, body })),
            ]
          : [],
      ),
    )
    const records = allRecords
      .filter((r) => r.status === 'completed')
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
    const receipts = await Promise.all(
      records
        .filter((r) => r.kind === 'mr-observation')
        .map(async (r) => {
          const receipt = JSON.parse(r.payloadJson) as GraphObservationReceipt
          return {
            ...receipt,
            readable: !!(await artifacts.read(receipt, 'observation.txt').catch(() => null)),
          }
        }),
    )
    const judgments = graphDecisionHistory(allRecords, links, document.revision)
    const history = delivery.mergeRequest
      ? await deps
          .readCase(document.caseId)
          .then((value) =>
            readGraphCare({
              ...value,
              caseId: document.caseId,
              records,
              artifacts: deps.evidenceStore,
              handoffHead:
                handoff && handoff.basisDigest === basis?.digest && handoff.basisId === basis.id
                  ? handoff.commitSha
                  : null,
            }),
          )
          .catch(() => emptyGraphCare(false))
      : emptyGraphCare()
    const verificationGaps = matches ? (latest?.result?.limitations.slice() ?? []) : []
    if (basisId && !basis) verificationGaps.push('graph-basis-content-missing')
    if (latest && !snapshot.candidate) verificationGaps.push('graph-candidate-reverify')
    if ((await store.find(id))?.revision !== document.revision)
      throw new ConflictError('graph-design-revision-conflict', String(document.revision))
    return {
      snapshot,
      materials,
      verification,
      ...projectGraphReview({
        document,
        basis,
        compare,
        delivery,
        history,
        receipts,
        judgments,
        verificationGaps,
        verification,
        tree: snapshot.candidate?.candidateTreeOid ?? null,
        traces: snapshot.traces,
        evidence: snapshot.evidence,
        comparisonUnavailable: !!compareId && !compare,
      }),
    }
  }
  function assertRevision(current: GraphDesignDocument, expected: number) {
    if (current.schemaVersion !== 2 || current.revision !== expected)
      throw new ConflictError('graph-design-revision-conflict', String(current.revision))
  }
  async function observe(id: string, input: GraphObservationRequest, actor: string) {
    const { material, ...metadata } = input
    const record = await commands.beginRecord(
      id,
      'mr-observation:' + input.requestId,
      'mr-observation',
      { ...metadata, actor, contentDigest: graphDigest(material) },
    )
    if (record.status === 'completed')
      return JSON.parse(record.payloadJson) as GraphObservationReceipt
    const document = await commands.document(id)
    assertRevision(document, input.expectedRevision)
    const value = await review(id)
    const item = value.requirements
      .flatMap((r) => r.items)
      .find((i) => i.obligation.id === input.obligationId)
    if (
      !item ||
      item.obligation.verification.kind !== 'mr' ||
      item.obligation.verification.method !== 'manual'
    )
      throw new ValidationError('graph-not-manual-observation', input.obligationId)
    if (
      input.expectedRevision !== value.target.revision ||
      value.target.basisId !== input.basisId ||
      value.target.basisDigest !== input.basisDigest ||
      value.target.mergeRequestRef !== input.mergeRequestRef ||
      item.binding !== input.binding
    )
      throw new ConflictError(
        'graph-observation-target-changed',
        'MR、事件或实现依据已变化，请重新取证',
      )
    const artifact = await artifacts.put([{ path: 'observation.txt', content: material }])
    if ((await artifacts.read(artifact, 'observation.txt')) !== material)
      throw new ValidationError('graph-observation-unreadable', input.obligationId)
    const receipt: GraphObservationReceipt = {
      ...metadata,
      ...artifact,
      actor,
      recordedAt: now(),
      readable: true,
      observed: item.observed,
    }
    await commands.finishRecord(record, 'completed', receipt)
    deps.changed?.(document.caseId)
    return receipt
  }
  async function observationMaterial(id: string, requestId: string) {
    const record = await store.record(id, 'mr-observation:' + requestId)
    if (record?.status !== 'completed')
      throw new NotFoundError('graph-observation-missing', requestId)
    const receipt = JSON.parse(record.payloadJson) as GraphObservationReceipt
    const material = await artifacts.read(receipt, 'observation.txt').catch(() => null)
    return { receipt: { ...receipt, readable: !!material }, material }
  }
  async function watch(id: string, action: GraphWatchAction, actor: string) {
    if (action.action === 'judge') {
      const record = await commands.beginRecord(
        id,
        'decision-judgment:' + action.requestId,
        'decision-judgment',
        { action, actor },
      )
      if (record.status === 'completed')
        return JSON.parse(record.payloadJson) as GraphWatchChange['judgments'][number]
      const current = await commands.document(id)
      assertRevision(current, action.expectedRevision)
      const value = await review(id)
      const watch = value.decisionChanges.find((c) => c.watch.id === action.watchId)
      if (
        !watch ||
        action.dependencyDigest !== watch.dependencyDigest ||
        value.target.revision !== action.expectedRevision
      )
        throw new ConflictError('graph-decision-dependencies-changed', '请重读变化及候选后再判断')
      const judgment = {
        ...action,
        actor,
        at: Math.max(now(), (watch.judgments[0]?.at ?? -1) + 1),
        tree: value.target.candidateTreeOid,
      }
      await commands.finishRecord(record, 'completed', judgment)
      deps.changed?.(current.caseId)
      return judgment
    }
    return await commands.changeWatches(id, action, { action, actor }, async (current) => {
      const previous = current.decisionWatches ?? []
      if (action.action === 'unlink') {
        if (!previous.some((w) => w.id === action.watchId))
          throw new NotFoundError('graph-watch-missing', action.watchId)
        return previous.filter((w) => w.id !== action.watchId)
      }
      const { source, traces } = await sourceData(id, action.sourceId, action.sourceRevision)
      const decision = source.elements.find((e) => e.id === action.anchor)
      if (decision?.kind !== 'decision')
        throw new ValidationError('graph-decision-anchor-missing', action.anchor)
      const fingerprints = graphContentRefs(current).filter(
        (r) => action.dependencyIds.includes(r.id) && current.elements.some((e) => e.id === r.id),
      )
      const blobs = action.paths.map((path) => {
        const trace = traces.find((t) => t.path === path)
        if (!trace) throw new ValidationError('graph-unverified-path', path)
        return { path, blobOid: trace.blobOid }
      })
      if (
        fingerprints.length !== action.dependencyIds.length ||
        !(fingerprints.length + blobs.length)
      )
        throw new ValidationError('graph-dependency-required', '选择至少一个已核对的引用或当前依赖')
      const key =
        'watch:' + graphDigest([source.id, source.revision, decision.id, action.requirementId])
      if (previous.some((w) => w.id === key))
        throw new ConflictError('graph-watch-already-exists', key)
      return [
        ...previous,
        GraphDecisionWatchSchema.parse({
          id: key,
          requirementId: action.requirementId,
          anchor: decision.id,
          source: { id: source.id, revision: source.revision, digest: graphDigest(source) },
          decision: {
            label: decision.label,
            description: decision.description,
            rationale: decision.decision?.rationale ?? '',
            tradeoff: decision.decision?.tradeoff ?? '',
          },
          premise: action.premise,
          alternatives: action.alternatives,
          revisitWhen: action.revisitWhen,
          dependencyIds: action.dependencyIds,
          dependencyValues: current.elements
            .filter((e) => action.dependencyIds.includes(e.id))
            .map((e) => ({ id: e.id, value: dependencyValue(e) })),
          sourceTitle: source.title,
          sourceCaseId: source.caseId,
          paths: action.paths,
          blobs,
          fingerprints,
        }),
      ]
    })
  }
  async function checkedFile(id: string, traceId: string) {
    const link = (await store.links(id)).find((l) => l.kind === 'trace' && l.id === traceId)
    if (!link) throw new NotFoundError('graph-trace-missing', traceId)
    const trace = GraphTraceLinkSchema.parse(JSON.parse(link.payloadJson))
    const saved = await store.record(id, 'trace-file:' + trace.blobOid)
    const content =
      saved && trace.status !== 'proposed'
        ? await artifacts.read(JSON.parse(saved.payloadJson), 'reference.txt').catch(() => null)
        : null
    if (content === null) throw new NotFoundError('graph-reference-unavailable', trace.path)
    return { trace, content }
  }
  return { review, decisionSource, watch, observe, observationMaterial, checkedFile }
}
