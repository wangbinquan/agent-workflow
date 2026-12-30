import {
  canonicalJson,
  GraphEvidenceBindingSchema,
  graphExpectationConfirmed,
  GraphTraceLinkSchema,
  repositoryMaterializationCommit,
  type GraphEvidenceBinding,
  type GraphImplementationBasis,
  type GraphTraceLink,
  type GraphVerificationFailure,
} from '@agent-workflow/shared'
import type {
  CandidateDeliveryParticipant,
  ChangeCandidateParticipant,
  RepositoryRef,
  WorkspaceRef,
} from '@/modules/source-control/public/types'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { sha1Hex, sha256Hex } from '@/platform/contracts/hash'
import { implementationBinding } from '../../domain/graph-development/verificationPlan'
import { graphDigest, validateGraphDocument } from '../../domain/graph-development/model'
import { projectGraphEvidence } from '../../domain/graph-development/evidence'
import {
  candidateFailure,
  checkedTestRefs,
  limitationFailures,
  profileUnavailable,
  traceGaps,
  untracedRequirements,
  verificationBlockReason,
  verificationFailure,
  verificationFailures,
  verificationProfiles,
  type GraphProfileFacts,
} from '../../domain/graph-development/verificationFailure'
import { graphResultSchemas } from './toolContracts'
import { verificationProfileContentSchema } from '../../domain/verificationProfile'
import { runVerificationProfileWithEffects } from '../verificationRunner'
import type { VerificationProfilePersistence } from '../ports/configResourceStore'
import type { VerificationCommandEffectsFactory } from '../ports/verificationCommandEffects'
import type { GraphDesignArtifacts } from '../ports/graphDesignArtifacts'
import type { GraphDesignStore, GraphStoredRecord } from '../ports/graphDesignStore'
import type { EvidenceArtifactPort } from '../ports/evidenceArtifacts'
import type { GraphDesignCommands } from './designCommands'
import { verifyGraphBehavior } from './behaviorVerification'
import {
  acceptanceSentences,
  createGraphVerificationReader,
  everyVerification,
  executionLinkId,
  storedExecution,
  type GraphVerificationRecord,
  type GraphVerificationStarter,
} from './verificationRecords'

export interface GraphVerificationWorkspace {
  readonly targetBranch?: string
  readonly uploadPlan?: Parameters<ChangeCandidateParticipant['derive']>[0]['uploadPlan']
  readonly uploadsAlreadyPublished?: boolean
  readonly workspacePath: WorkspaceRef
  readonly baselineRepoPath: RepositoryRef
  readonly baseline: NonNullable<GraphImplementationBasis['document']['repositoryBaseline']>
  /** The commit the Case's own workspace is based on, when the candidate is taken from another copy or parent. */
  readonly caseBaselineSha?: string
}
export interface GraphVerificationRequest {
  readonly designId: string
  readonly roundRef: string
  /** The step of the Case that asks; without one it is `verify-change`. */
  readonly startedBy?: GraphVerificationStarter
  /** MR repair keeps the approved implementation contract, never the newest unrelated link. */
  readonly implementationRoundRef?: string
  readonly expectedBasisDigest?: string
}
/** What a verification takes as given when it runs again; everything else in its list stays as it was found. */
const RECHECKED: ReadonlySet<string> = new Set([
  'limitation-reported',
  'environment-changed',
  'profile-unavailable',
  'evidence-unreadable',
])
/** The stored answer of a round whose workspace gave no candidate. */
function candidateless(record: GraphStoredRecord | null) {
  if (record?.status !== 'completed') return null
  const saved = JSON.parse(record.payloadJson) as Pick<
    GraphVerificationRecord,
    'candidate' | 'result'
  >
  return saved.candidate === null ? graphResultSchemas['verify-change'].parse(saved.result) : null
}

export function createGraphVerification(deps: {
  readonly store: GraphDesignStore
  readonly commands: GraphDesignCommands
  readonly artifacts: GraphDesignArtifacts
  readonly candidates: ChangeCandidateParticipant & CandidateDeliveryParticipant
  readonly content: RepositoryRevisionContentFactory
  readonly profiles: VerificationProfilePersistence
  readonly verification: VerificationCommandEffectsFactory
  readonly evidence: EvidenceArtifactPort
}) {
  const stored = createGraphVerificationReader(deps)
  async function approved(input: GraphVerificationRequest) {
    const selected = implementationBinding(
      await deps.store.links(input.designId),
      input.implementationRoundRef,
    )
    if (!selected) throw new Error('graph-verification-implementation-missing')
    const implementation = {
      ...selected.binding,
      roundRef: selected.binding.implementationRoundRef,
      result: selected.result,
    }
    const basis = (await deps.commands.basis(input.designId, implementation.basisId)).basis
    if (basis.digest !== implementation.basisDigest)
      throw new Error('graph-verification-basis-mismatch')
    if (input.expectedBasisDigest && basis.digest !== input.expectedBasisDigest)
      throw new Error('graph-verification-approved-basis-mismatch')
    return { implementation, basis }
  }
  /** A workspace that gives no candidate has failed the verification: the reason is kept like any other. */
  async function withoutCandidate(
    input: GraphVerificationRequest & { readonly caseBaselineSha: string },
    failure: { readonly code: string; readonly detail: string },
  ) {
    const { implementation, basis } = await approved(input)
    const record = await deps.commands.beginRecord(
      input.designId,
      `verification:${input.roundRef}`,
      'verification',
      { candidate: null, basisDigest: basis.digest },
    )
    const answered = candidateless(record)
    if (answered) return answered
    const value = {
      candidateRef: null,
      candidateTreeOid: null,
      evidenceIds: [],
      passed: false,
      limitations: [`${failure.code}: ${failure.detail}`],
      ...(failure.code === 'candidate-empty' ? { unchanged: true as const } : {}),
    }
    await deps.commands.finishRecord(record, 'completed', {
      candidate: null,
      basisId: basis.id,
      basisDigest: basis.digest,
      implementationRoundRef: implementation.roundRef,
      environmentDigest: null,
      profileDigests: {},
      checksPassed: false,
      verificationLimitations: value.limitations,
      startedBy: input.startedBy ?? 'verify-change',
      baselineSha: input.caseBaselineSha,
      failures: [candidateFailure(failure.code, failure.detail)],
      notRun: [],
      result: value,
    })
    return value
  }
  return {
    withoutCandidate,
    /** Why the Case stops after this result, in one sentence. */
    async blockReason(
      designId: string,
      roundRef: string,
      result: NonNullable<GraphVerificationRecord['result']>,
    ): Promise<string> {
      const verification = everyVerification(await deps.store.records(designId)).find(
        (record) => record.round === roundRef,
      )
      // A candidate that is not the one to publish is refused before it gets a record of its own.
      if (!verification?.result || graphDigest(verification.result) !== graphDigest(result))
        return verificationBlockReason(
          result.limitations.map((text, index) =>
            verificationFailure('other', text, { subject: String(index) }),
          ),
        )
      const { basis } = await deps.commands.basis(designId, verification.basisId)
      const links = await deps.store.links(designId)
      return verificationBlockReason((await stored.failures(verification, basis, links)).failures)
    },
    async run(
      input: GraphVerificationRequest & {
        readonly workspace: GraphVerificationWorkspace
        readonly expectedCandidateTreeOid?: string
      },
    ) {
      // A round that had no candidate says the same again, even if the workspace gives one by now.
      const answered = candidateless(
        await deps.store.record(input.designId, `verification:${input.roundRef}`),
      )
      if (answered) return answered
      const { implementation, basis } = await approved(input)
      const result = graphResultSchemas['implement-change'].parse(implementation.result)
      const workspace = input.workspace
      const baselineSha = repositoryMaterializationCommit(workspace.baseline)
      const caseBaselineSha = workspace.caseBaselineSha ?? baselineSha
      const candidateInput = {
        baselineRepoPath: workspace.baselineRepoPath,
        baselineSha,
        repositoryBaseline: workspace.baseline,
        overlayRoot: workspace.workspacePath,
        uploadPlan: workspace.uploadPlan,
        uploadsAlreadyPublished: workspace.uploadsAlreadyPublished,
      }
      const derived = await deps.candidates.derive({
        ...candidateInput,
        excludePolicyDigest: graphDigest(['.git', '.agent-workflow']),
        agentOutcomeRef: implementation.roundRef,
      })
      if (!derived.ok) return await withoutCandidate({ ...input, caseBaselineSha }, derived)
      const candidate = derived.receipt
      if (input.expectedCandidateTreeOid && candidate.treeOid !== input.expectedCandidateTreeOid)
        return {
          candidateRef: candidate.candidateRef,
          candidateTreeOid: candidate.treeOid,
          evidenceIds: [],
          passed: false,
          limitations: ['待发布候选已变化，必须重新形成候选并校验。'],
        }
      const record = await deps.commands.beginRecord(
        input.designId,
        `verification:${input.roundRef}`,
        'verification',
        { candidate, basisDigest: basis.digest },
      )
      const environment = (await deps.verification.environment?.(workspace.workspacePath)) ?? null
      const obligations = basis.document.obligations.filter((obligation) =>
        basis.obligationIds.includes(obligation.id),
      )
      async function latestAcceptance(obligationId: string) {
        return (await deps.store.links(input.designId))
          .filter((link) => link.kind === 'evidence')
          .map((link) => GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson)))
          .filter(
            (e) =>
              e.kind === 'acceptance' &&
              e.basisDigest === basis.digest &&
              e.candidateTreeOid === candidate.treeOid &&
              e.obligationIds.includes(obligationId),
          )
          .sort((a, b) => b.recordedAt - a.recordedAt || b.id.localeCompare(a.id))[0]
      }
      async function hasReadableArtifact(evidence: GraphEvidenceBinding | undefined | null) {
        if (!evidence?.artifactRef || !evidence.artifactDigest) return false
        try {
          await deps.artifacts.files({
            artifactRef: evidence.artifactRef,
            digest: evidence.artifactDigest,
          })
          return true
        } catch {
          return false
        }
      }
      const currentDocument = await deps.commands.document(input.designId)
      const limitationReview = (await deps.store.links(input.designId))
        .filter((link) => link.kind === 'evidence')
        .map((link) => GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson)))
        .filter(
          (evidence) =>
            evidence.kind === 'limitation-review' &&
            evidence.result === 'passed' &&
            evidence.executionRef === implementation.roundRef &&
            graphDigest(evidence.limitations) === graphDigest(result.limitations) &&
            projectGraphEvidence(evidence, {
              document: currentDocument,
              basisDigest: basis.digest,
              candidateTreeOid: candidate.treeOid,
              profileDigests: {},
              environmentDigest: null,
              commitSha: null,
            }).freshness === 'current',
        )
        .sort((a, b) => b.recordedAt - a.recordedAt || b.id.localeCompare(a.id))[0]
      const reviewed = limitationReview && (await hasReadableArtifact(limitationReview))
      const implementationLimitations = reviewed ? [] : result.limitations
      if (record.status === 'completed') {
        const saved = JSON.parse(record.payloadJson) as GraphVerificationRecord
        const previous = graphResultSchemas['verify-change'].parse(saved.result)
        const unavailable: string[] = [],
          unavailableProfiles = new Set<string>(),
          lacking: GraphVerificationFailure[] = limitationFailures(implementationLimitations)
        if (saved.environmentDigest !== (environment?.digest ?? null)) {
          unavailable.push('校验环境已变化，请启动新的校验，不能复用旧环境的通过结果。')
          lacking.push(
            verificationFailure('environment-changed', '校验环境和上次不同，要重新验证候选'),
          )
        }
        for (const obligation of obligations) {
          if (obligation.verification.kind === 'manual') {
            const acceptance = await latestAcceptance(obligation.id)
            if (acceptance?.result !== 'passed' || !(await hasReadableArtifact(acceptance)))
              unavailable.push(acceptanceSentences.required(obligation.id))
            continue
          }
          if (obligation.verification.kind !== 'execution')
            throw new Error(`graph-baseline-verification-unassigned:${obligation.id}`)
          const ref = obligation.verification.profileRef
          const revision = await deps.profiles.getRevision(ref.id, ref.revision)
          if (
            !revision ||
            revision.contentDigest !== ref.digest ||
            (saved.profileDigests[`${ref.id}@${ref.revision}`] ?? saved.profileDigests[ref.id]) !==
              ref.digest
          ) {
            unavailable.push(`冻结的校验版本暂不可用：${ref.id}@${ref.revision}`)
            unavailableProfiles.add(`${ref.id}@${ref.revision}`)
          }
        }
        for (const profile of verificationProfiles(basis))
          if (unavailableProfiles.has(profile.key))
            lacking.push(profileUnavailable(await stored.profileFacts(profile, null)))
        const links = await deps.store.links(input.designId)
        const retained: GraphEvidenceBinding[] = []
        for (const evidenceId of previous.evidenceIds) {
          const link = links.find((item) => item.kind === 'evidence' && item.id === evidenceId)
          const evidence = link
            ? GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson))
            : null
          if (evidence?.kind === 'limitation-review') continue
          if (evidence) retained.push(evidence)
          if (!(await hasReadableArtifact(evidence))) {
            unavailable.push(`原始校验证据暂不可读：${evidenceId}`)
            lacking.push(
              verificationFailure('evidence-unreadable', `存下的校验证据暂不可读：${evidenceId}`, {
                subject: evidenceId,
              }),
            )
          }
        }
        // Older receipts stored model limitations as the exact prefix. Preserve
        // every other failure, including structure failures with no summary text.
        const verificationLimitations =
          saved.verificationLimitations ??
          (graphDigest(previous.limitations.slice(0, result.limitations.length)) ===
          graphDigest(result.limitations)
            ? previous.limitations.slice(result.limitations.length)
            : previous.limitations)
        const checksPassed =
          saved.checksPassed ??
          (previous.passed ||
            (result.limitations.length > 0 &&
              verificationLimitations.length === 0 &&
              retained.some((evidence) => evidence.kind === 'structure') &&
              retained.every((evidence) => evidence.result === 'passed')))
        const value = {
          ...previous,
          passed:
            checksPassed && implementationLimitations.length === 0 && unavailable.length === 0,
          evidenceIds: previous.evidenceIds.filter(
            (id) =>
              id === (reviewed ? limitationReview.id : null) ||
              !links.some(
                (link) =>
                  link.id === id &&
                  link.kind === 'evidence' &&
                  GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson)).kind ===
                    'limitation-review',
              ),
          ),
          limitations: [...implementationLimitations, ...verificationLimitations, ...unavailable],
        }
        if (reviewed && !value.evidenceIds.includes(limitationReview.id))
          value.evidenceIds.push(limitationReview.id)
        if (graphDigest(value) !== graphDigest(previous)) {
          const recorded = await stored.recorded({ ...saved, round: input.roundRef }, basis, links)
          await deps.commands.finishRecord(record, 'completed', {
            ...saved,
            checksPassed,
            verificationLimitations,
            failures: [
              ...recorded.failures.filter((failure) => !RECHECKED.has(failure.kind)),
              ...lacking,
            ],
            notRun: recorded.notRun,
            result: value,
          })
        }
        return value
      }
      const evidenceIds: string[] = reviewed ? [limitationReview.id] : [],
        limitations: string[] = []
      let passed = environment !== null
      if (!environment) limitations.push('执行端未提供环境快照，证据不完整。')
      async function evidence(
        value: Omit<
          GraphEvidenceBinding,
          'basisDigest' | 'candidateTreeOid' | 'commitSha' | 'ci' | 'recordedAt'
        >,
      ) {
        const binding = GraphEvidenceBindingSchema.parse({
          ...value,
          basisDigest: basis.digest,
          candidateTreeOid: candidate.treeOid,
          commitSha: null,
          ci: null,
          recordedAt: record.createdAt,
        })
        await deps.store.insertLink({
          designId: input.designId,
          id: binding.id,
          kind: 'evidence',
          payloadJson: canonicalJson(binding),
          createdAt: record.createdAt,
        })
        evidenceIds.push(binding.id)
      }
      const structural = validateGraphDocument(basis.document)
      const structureId = `structure:${input.roundRef}`
      const previousStructure = (await deps.store.links(input.designId)).find(
        (link) => link.id === structureId,
      )
      const structureFiles = [
        {
          path: 'structure.json',
          content: canonicalJson({
            issues: structural,
            limitation:
              'Only typed design structure is checked; this does not prove implementation behavior.',
          }),
        },
      ]
      const savedStructure = previousStructure
        ? GraphEvidenceBindingSchema.parse(JSON.parse(previousStructure.payloadJson))
        : null
      if (
        savedStructure &&
        (!savedStructure.artifactRef ||
          !savedStructure.artifactDigest ||
          (await deps.artifacts.read(
            { artifactRef: savedStructure.artifactRef, digest: savedStructure.artifactDigest },
            'structure.json',
          )) !== structureFiles[0]!.content)
      )
        throw new Error('graph-verification-recovery-evidence-missing')
      const structureArtifact = savedStructure
        ? { artifactRef: savedStructure.artifactRef!, digest: savedStructure.artifactDigest! }
        : await deps.artifacts.put(structureFiles)
      await evidence({
        id: structureId,
        kind: 'structure',
        obligationIds: basis.obligationIds,
        readSet: basis.readSet,
        profileRef: null,
        environmentDigest: null,
        executionRef: null,
        artifactRef: structureArtifact.artifactRef,
        artifactDigest: structureArtifact.digest,
        result: structural.length ? 'failed' : 'passed',
        summary: structural.length ? '设计结构存在问题' : '设计结构检查通过',
        limitations: ['结构一致性不证明代码正确。'],
      })
      if (structural.length) passed = false
      const staged = await deps.candidates.stage(candidateInput)
      if (!staged.ok) throw new Error(`${staged.code}: ${staged.detail}`)
      try {
        if (staged.treeOid !== candidate.treeOid)
          throw new Error('graph-verification-candidate-drifted')
        const reader = deps.content.bind(staged.ws)
        const paths = [
          ...new Set(
            result.traceProposals
              .flatMap((trace) => [
                trace.path,
                ...(trace.testRef ? [trace.testRef.split('#')[0]!] : []),
              ])
              .concat(result.testRefs.map((ref) => ref.split('#')[0]!)),
          ),
        ]
        const files = await reader.readRevision({
          rev: candidate.treeOid,
          paths,
          maxBytes: 2 * 1024 * 1024,
        })
        const textOf = (path: string) => {
          const file = files.get(path)
          return file?.kind === 'text' ? file.content : null
        }
        const checkedTraces = new Map<number, GraphTraceLink>()
        const gapsOfTraces = new Map<number, readonly string[]>()
        for (const [index, trace] of result.traceProposals.entries()) {
          const content = textOf(trace.path)
          const gaps = traceGaps(trace, basis, textOf)
          if (content === null || gaps.length) {
            limitations.push(`追溯引用未通过候选内容核对：${trace.elementId} → ${trace.path}`)
            gapsOfTraces.set(index, gaps)
            passed = false
            continue
          }
          const bytes = Buffer.from(content)
          const blob = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])
          const blobOid = candidate.treeOid.length === 64 ? sha256Hex(blob) : sha1Hex(blob)
          const verified = GraphTraceLinkSchema.parse({
            ...trace,
            id: `trace:${input.roundRef}:${index}`,
            candidateTreeOid: candidate.treeOid,
            blobOid,
            status: 'reference-checked',
          })
          await deps.store.insertLink({
            designId: input.designId,
            id: verified.id,
            kind: 'trace',
            payloadJson: canonicalJson(verified),
            createdAt: record.createdAt,
          })
          if (basis.schemaVersion === 2) {
            // Keep a content-addressed snapshot of exactly the bytes the checker
            // located. The workspace can disappear after MR delivery.
            const key = 'trace-file:' + blobOid
            if (!(await deps.store.record(input.designId, key))) {
              const fileRef = await deps.artifacts.put([{ path: 'reference.txt', content }])
              await deps.store.insertRecord({
                designId: input.designId,
                id: key,
                kind: 'trace-file',
                version: 1,
                status: 'completed',
                requestDigest: graphDigest(blobOid),
                createdAt: record.createdAt,
                updatedAt: record.createdAt,
                payloadJson: canonicalJson(fileRef),
              })
            }
          }
          checkedTraces.set(index, verified)
        }
        const checkedTests = checkedTestRefs(checkedTraces.values())
        for (const element of untracedRequirements(basis, checkedTraces.values())) {
          passed = false
          limitations.push(`需求缺少有效代码追溯：${element.id}`)
        }
        const profileDigests: Record<string, string> = {}
        const profiles: GraphProfileFacts[] = []
        for (const approvedProfile of verificationProfiles(basis)) {
          const { key, ref, checks: covered } = approvedProfile
          const revision = await deps.profiles.getRevision(ref.id, ref.revision)
          const facts = await stored.profileFacts(approvedProfile, revision)
          const evidenceId = executionLinkId(input.roundRef, key)
          const previous = (await deps.store.links(input.designId)).find(
            (link) => link.id === evidenceId,
          )
          if (previous) {
            const saved = GraphEvidenceBindingSchema.parse(JSON.parse(previous.payloadJson))
            if (
              saved.basisDigest !== basis.digest ||
              saved.candidateTreeOid !== candidate.treeOid ||
              saved.profileRef?.digest !== revision?.contentDigest ||
              saved.environmentDigest !== (environment?.digest ?? null)
            )
              throw new Error('graph-verification-recovery-input-changed')
            const text =
              saved.artifactRef && saved.artifactDigest
                ? await deps.artifacts.read(
                    { artifactRef: saved.artifactRef, digest: saved.artifactDigest },
                    'execution.json',
                  )
                : null
            if (!text) throw new Error('graph-verification-recovery-evidence-missing')
            profiles.push({ ...facts, execution: storedExecution(text) })
            evidenceIds.push(saved.id)
            profileDigests[ref.id] = revision!.contentDigest
            profileDigests[key] = revision!.contentDigest
            if (saved.result !== 'passed') {
              passed = false
              limitations.push(`保留原执行结果：${key} / ${saved.result}`)
            }
            continue
          }
          const validTests = covered.every(
            ({ verification }) =>
              verification.testRefs.length > 0 &&
              verification.testRefs.every((test) => checkedTests.has(test)),
          )
          let receipt: Awaited<ReturnType<typeof runVerificationProfileWithEffects>> | null = null
          const profile =
            revision && revision.contentDigest === ref.digest
              ? verificationProfileContentSchema.parse(JSON.parse(revision.contentJson))
              : null
          const behavior: Awaited<ReturnType<typeof verifyGraphBehavior>>[] = []
          if (profile && profile.steps.length && validTests) {
            const checking = await deps.candidates.stage(candidateInput)
            if (!checking.ok) throw new Error(`${checking.code}: ${checking.detail}`)
            try {
              if (checking.treeOid !== candidate.treeOid)
                throw new Error('graph-verification-candidate-drifted')
              receipt = await runVerificationProfileWithEffects(
                deps.verification.create({ evidence: deps.evidence }),
                { workspacePath: checking.ws, profile },
              )
            } finally {
              await checking.cleanup()
            }
            for (const { verification } of covered)
              if (verification.modelCheck) {
                const checking = await deps.candidates.stage(candidateInput)
                if (!checking.ok) throw new Error(`${checking.code}: ${checking.detail}`)
                try {
                  if (checking.treeOid !== candidate.treeOid)
                    throw new Error('graph-verification-candidate-drifted')
                  behavior.push(
                    await verifyGraphBehavior({
                      document: basis.document,
                      check: verification.modelCheck,
                      workspaceRef: checking.ws,
                      effects: deps.verification.create({ evidence: deps.evidence }),
                    }),
                  )
                } finally {
                  await checking.cleanup()
                }
              }
          }
          const logs = await Promise.all(
            (receipt?.steps ?? []).flatMap((step, index) =>
              step.outputTailRef
                ? [
                    Promise.resolve(deps.evidence.contents.readText(step.outputTailRef)).then(
                      (content) => ({
                        path: `logs/${index}-output-tail.txt`,
                        content:
                          content ??
                          'Retained command output is unavailable. See execution.json for the original reference.',
                      }),
                    ),
                  ]
                : [],
            ),
          )
          const artifact = await deps.artifacts.put([
            ...logs,
            ...(await Promise.all(
              (receipt?.steps ?? []).flatMap((step, stepIndex) =>
                step.evidenceFiles.map(async (file, fileIndex) => {
                  const chunks: Buffer[] = []
                  let offset = 0
                  for (;;) {
                    const read = await deps.evidence.contents.readRange({
                      sha256: file.sha256,
                      offsetBytes: offset,
                      limitBytes: 4 * 1024 * 1024,
                    })
                    if (!read.ok)
                      throw new Error(`graph-report-unreadable:${file.path}:${read.code}`)
                    chunks.push(Buffer.from(read.bytes))
                    if (!read.truncated) break
                    if (read.nextOffset === null || read.nextOffset <= offset)
                      throw new Error('graph-report-range-not-advancing')
                    offset = read.nextOffset
                  }
                  const bytes = Buffer.concat(chunks)
                  if (bytes.length !== file.bytes || sha256Hex(bytes) !== file.sha256)
                    throw new Error(`graph-report-content-mismatch:${file.path}`)
                  const decoded = bytes.toString('utf8')
                  return {
                    path: `reports/${stepIndex}-${fileIndex}.json`,
                    content: canonicalJson({
                      kind: 'graph-retained-file',
                      sourcePath: file.path,
                      sha256: file.sha256,
                      bytes: file.bytes,
                      text: Buffer.from(decoded, 'utf8').equals(bytes) ? decoded : null,
                      base64: bytes.toString('base64'),
                    }),
                  }
                }),
              ),
            )),
            {
              path: 'execution.json',
              content: canonicalJson({
                candidate,
                basisDigest: basis.digest,
                profile: ref,
                environment,
                receipt,
                behavior,
                testReferencesChecked: validTests,
              }),
            },
          ])
          profiles.push({
            ...facts,
            execution: { receipt, behavior, testReferencesChecked: validTests },
          })
          const ok =
            receipt?.ok === true &&
            behavior.every((check) => check.result === 'passed') &&
            environment !== null
          if (!ok) {
            passed = false
            limitations.push(`校验未通过或未运行：${key}`)
          }
          profileDigests[ref.id] = revision?.contentDigest ?? ''
          profileDigests[key] = revision?.contentDigest ?? ''
          const incomplete =
            behavior.some((check) => ['inconclusive', 'not-run'].includes(check.result)) ||
            !environment
          await evidence({
            id: evidenceId,
            kind: 'execution',
            obligationIds: covered.map((o) => o.id),
            readSet: basis.readSet,
            profileRef: ref,
            environmentDigest: environment?.digest ?? null,
            executionRef: receipt ? `${input.roundRef}:${key}:${receipt.receiptDigest}` : null,
            artifactRef: artifact.artifactRef,
            artifactDigest: artifact.digest,
            result: receipt ? (ok ? 'passed' : incomplete ? 'inconclusive' : 'failed') : 'not-run',
            summary: `${key}: ${ok ? '执行通过' : receipt ? (incomplete ? '检查不完整' : '执行失败') : '未执行'}`,
            limitations: [
              ...(validTests
                ? [
                    '测试执行通过不代表已证明所有输入上的行为；环境快照不包含远端服务或未声明的外部依赖。',
                  ]
                : ['缺少有效测试引用或准确的 profile 版本。']),
              ...behavior.flatMap((check) => check.limitations),
            ],
          })
        }
        for (const obligation of obligations.filter(
          (obligation) => obligation.verification.kind === 'manual',
        )) {
          const acceptance = await latestAcceptance(obligation.id)
          const accepted =
            graphExpectationConfirmed(basis.document, obligation) &&
            acceptance?.result === 'passed' &&
            (await hasReadableArtifact(acceptance))
          if (!accepted) {
            passed = false
            limitations.push(acceptanceSentences.pending(obligation.id))
          } else if (acceptance && !evidenceIds.includes(acceptance.id))
            evidenceIds.push(acceptance.id)
        }
        const value = {
          candidateRef: candidate.candidateRef,
          candidateTreeOid: candidate.treeOid,
          evidenceIds,
          passed: passed && implementationLimitations.length === 0,
          limitations: [...implementationLimitations, ...limitations],
        }
        await deps.commands.finishRecord(record, 'completed', {
          candidate,
          basisId: basis.id,
          basisDigest: basis.digest,
          implementationRoundRef: implementation.roundRef,
          environmentDigest: environment?.digest ?? null,
          profileDigests,
          checksPassed: passed,
          verificationLimitations: limitations,
          startedBy: input.startedBy ?? 'verify-change',
          baselineSha: caseBaselineSha,
          ...verificationFailures({
            basis,
            traces: result.traceProposals,
            checkedTraces,
            traceGaps: gapsOfTraces,
            limitations: implementationLimitations,
            structure: structural,
            environmentKnown: environment !== null,
            profiles,
          }),
          result: value,
        })
        return value
      } finally {
        await staged.cleanup()
      }
    },
  }
}
