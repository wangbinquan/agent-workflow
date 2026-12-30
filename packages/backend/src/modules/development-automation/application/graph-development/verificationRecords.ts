// The one reading of the stored verifications. A verification whose candidate could not be formed has a record without
// a candidate; only the list of failures looks at such a record, every other reader gets the ones with a candidate.
import {
  GraphEvidenceBindingSchema,
  graphExpectationConfirmed,
  type GraphImplementationBasis,
  type GraphVerificationFailure,
} from '@agent-workflow/shared'
import { z } from 'zod'
import type { ChangeCandidateParticipant } from '@/modules/source-control/public/types'
import { graphDigest, validateGraphDocument } from '../../domain/graph-development/model'
import {
  acceptanceFailures,
  verificationFailure,
  verificationFailures,
  verificationProfiles,
  type GraphNotRunStep,
  type GraphProfileFacts,
} from '../../domain/graph-development/verificationFailure'
import { verificationProfileContentSchema } from '../../domain/verificationProfile'
import type {
  ConfigRevisionRecord,
  VerificationProfilePersistence,
} from '../ports/configResourceStore'
import type { GraphDesignArtifacts } from '../ports/graphDesignArtifacts'
import type { GraphStoredLink, GraphStoredRecord } from '../ports/graphDesignStore'
import { graphResultSchemas } from './toolContracts'

export type GraphCandidate = Extract<
  Awaited<ReturnType<ChangeCandidateParticipant['derive']>>,
  { ok: true }
>['receipt']

/** Which step of the Case asked for a verification. */
export type GraphVerificationStarter =
  | 'verify-change'
  | 'prepare-change'
  | 'publish-mr'
  | 'publish-conflict'

/** What a completed verification leaves. The optional parts are missing in records of earlier versions. */
interface StoredVerification<Candidate> {
  readonly candidate: Candidate
  readonly basisId: string
  readonly basisDigest: string
  readonly implementationRoundRef: string
  readonly environmentDigest: string | null
  readonly profileDigests: Readonly<Record<string, string>>
  readonly checksPassed?: boolean
  readonly verificationLimitations?: readonly string[]
  readonly startedBy?: GraphVerificationStarter
  /** The commit the Case's workspace was based on. */
  readonly baselineSha?: string
  /** Everything it lacked except acceptances, which people give afterwards. */
  readonly failures?: readonly GraphVerificationFailure[]
  readonly notRun?: readonly GraphNotRunStep[]
  readonly result?: z.infer<(typeof graphResultSchemas)['verify-change']>
}
export type GraphVerificationRecord<Candidate = GraphCandidate | null> =
  StoredVerification<Candidate> & {
    /** `verification:<round>`. */
    readonly id: string
    readonly round: string
    readonly createdAt: number
  }

/** Everything that completed, newest first. For the list of failures only. */
export function everyVerification(rows: readonly GraphStoredRecord[]): GraphVerificationRecord[] {
  return rows
    .filter((row) => row.kind === 'verification' && row.status === 'completed')
    .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)
    .map((row) => ({
      ...(JSON.parse(row.payloadJson) as StoredVerification<GraphCandidate | null>),
      id: row.id,
      round: row.id.slice('verification:'.length),
      createdAt: row.createdAt,
    }))
}

/** The completed verifications of a candidate, newest first. */
export function completedVerifications(
  rows: readonly GraphStoredRecord[],
): GraphVerificationRecord<GraphCandidate>[] {
  return everyVerification(rows).filter(
    (record): record is GraphVerificationRecord<GraphCandidate> => record.candidate !== null,
  )
}

/** What a verification says about a manual check. A given acceptance makes exactly these sentences outdated. */
export const acceptanceSentences = {
  pending: (obligationId: string) => `待人工验收：${obligationId}`,
  required: (obligationId: string) => `需要有效且可读取的人工验收：${obligationId}`,
} as const

export const executionLinkId = (round: string, profileKey: string) =>
  `execution:${round}:${graphDigest(profileKey).slice(0, 16)}`

const executionSchema = z.object({
  receipt: z
    .object({
      steps: z.array(
        z.object({
          stepId: z.string(),
          ok: z.boolean(),
          exitCode: z.number().nullable(),
          timedOut: z.boolean(),
          notStarted: z.enum(['missing', 'failed']).optional(),
          outputTailRef: z.string().nullable(),
          evidenceFiles: z.array(
            z.object({ path: z.string(), sha256: z.string(), bytes: z.number() }),
          ),
        }),
      ),
    })
    .nullable(),
  behavior: z.array(
    z.object({
      result: z.enum(['passed', 'failed', 'inconclusive', 'not-run']),
      limitations: z.array(z.string()),
      cases: z.array(z.object({ passed: z.boolean() })),
    }),
  ),
  testReferencesChecked: z.boolean(),
})
/** One profile of a verification with what its execution left. */
export interface GraphStoredExecution extends GraphProfileFacts {
  readonly execution: z.infer<typeof executionSchema> | null
  /** `execution.json` as it was stored. */
  readonly text: string | null
}

export interface GraphVerificationReaderDependencies {
  readonly artifacts: Pick<GraphDesignArtifacts, 'read' | 'files'>
  readonly profiles: Pick<VerificationProfilePersistence, 'getById' | 'getRevision'>
}

export function createGraphVerificationReader(deps: GraphVerificationReaderDependencies) {
  /** The steps of the approved version and the name people know. */
  async function profileFacts(
    { key, ref, checks }: ReturnType<typeof verificationProfiles>[number],
    revision: ConfigRevisionRecord | null,
  ): Promise<Omit<GraphProfileFacts, 'execution'>> {
    const name = (await deps.profiles.getById(ref.id))?.name ?? ref.id
    return {
      key,
      label: `${name}@${ref.revision}`,
      checks,
      steps:
        revision?.contentDigest === ref.digest
          ? verificationProfileContentSchema.parse(JSON.parse(revision.contentJson)).steps
          : null,
    }
  }
  async function executions(
    verification: GraphVerificationRecord,
    basis: GraphImplementationBasis,
    links: readonly GraphStoredLink[],
  ): Promise<GraphStoredExecution[]> {
    return await Promise.all(
      verificationProfiles(basis).map(async (profile) => {
        const { key, ref } = profile
        const link = links.find((item) => item.id === executionLinkId(verification.round, key))
        const evidence = link && GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson))
        const text =
          evidence?.artifactRef && evidence.artifactDigest
            ? await deps.artifacts
                .read(
                  { artifactRef: evidence.artifactRef, digest: evidence.artifactDigest },
                  'execution.json',
                )
                .catch(() => null)
            : null
        return {
          ...(await profileFacts(profile, await deps.profiles.getRevision(ref.id, ref.revision))),
          execution: text === null ? null : storedExecution(text),
          text,
        }
      }),
    )
  }
  /** The list in the record. One written before there was a list says it through what that verification stored. */
  async function recorded(
    verification: GraphVerificationRecord,
    basis: GraphImplementationBasis,
    links: readonly GraphStoredLink[],
  ): Promise<{
    readonly failures: readonly GraphVerificationFailure[]
    readonly notRun: readonly GraphNotRunStep[]
  }> {
    if (verification.failures)
      return { failures: verification.failures, notRun: verification.notRun ?? [] }
    const byId = new Map(links.map((link) => [link.id, link]))
    const implementation = byId.get(`implementation:${verification.implementationRoundRef}`)
    const report = implementation
      ? graphResultSchemas['implement-change'].parse(
          (JSON.parse(implementation.payloadJson) as { result: unknown }).result,
        )
      : null
    const traces = report?.traceProposals ?? []
    return verificationFailures({
      basis,
      traces,
      checkedTraces: new Map(
        [...traces.entries()].filter(([index]) => byId.has(`trace:${verification.round}:${index}`)),
      ),
      // A limitation somebody had ruled on is not among the sentences.
      limitations: (report?.limitations ?? []).filter((text) =>
        verification.result?.limitations.includes(text),
      ),
      structure: validateGraphDocument(basis.document),
      environmentKnown: Boolean(verification.environmentDigest),
      profiles: await executions(verification, basis, links),
    })
  }
  /** The approved manual checks, each with the newest judgment of exactly this candidate. */
  async function judgments(
    verification: GraphVerificationRecord,
    basis: GraphImplementationBasis,
    links: readonly GraphStoredLink[],
  ) {
    if (!verification.candidate) return []
    const { treeOid } = verification.candidate
    const given = links
      .filter((link) => link.kind === 'evidence')
      .map((link) => GraphEvidenceBindingSchema.parse(JSON.parse(link.payloadJson)))
      .filter(
        (evidence) =>
          evidence.kind === 'acceptance' &&
          evidence.basisDigest === verification.basisDigest &&
          evidence.candidateTreeOid === treeOid,
      )
      .sort((a, b) => b.recordedAt - a.recordedAt || b.id.localeCompare(a.id))
    return await Promise.all(
      manualChecks(basis).map(async (check) => {
        const latest = given.find((evidence) => evidence.obligationIds.includes(check.id))
        return {
          id: check.id,
          statement: check.statement,
          expectationConfirmed: graphExpectationConfirmed(basis.document, check),
          judgment:
            latest && latest.result !== 'not-run'
              ? {
                  result: latest.result,
                  comment: latest.summary,
                  readable: await readable(latest),
                }
              : null,
        }
      }),
    )
  }
  async function readable(evidence: { artifactRef: string | null; artifactDigest: string | null }) {
    if (!evidence.artifactRef || !evidence.artifactDigest) return false
    return await deps.artifacts
      .files({ artifactRef: evidence.artifactRef, digest: evidence.artifactDigest })
      .then(() => true)
      .catch(() => false)
  }
  return {
    profileFacts,
    executions,
    recorded,
    judgments,
    /** What a verification that did not pass lacks today: never empty. */
    async failures(
      verification: GraphVerificationRecord,
      basis: GraphImplementationBasis,
      links: readonly GraphStoredLink[],
    ): Promise<{ failures: GraphVerificationFailure[]; notRun: GraphNotRunStep[] }> {
      const found = await recorded(verification, basis, links)
      const failures = [
        ...found.failures,
        ...acceptanceFailures(await judgments(verification, basis, links)),
      ]
      return {
        failures: failures.length ? failures : unnamedFailures(verification, basis),
        notRun: [...found.notRun],
      }
    },
  }
}

/** Null when the text is not what a verification stores. */
export function storedExecution(text: string) {
  try {
    return executionSchema.parse(JSON.parse(text))
  } catch {
    return null
  }
}

function manualChecks(basis: GraphImplementationBasis) {
  return basis.document.obligations.filter(
    (obligation) =>
      obligation.verification.kind === 'manual' && basis.obligationIds.includes(obligation.id),
  )
}

/** A verification can say why it did not pass although nothing it stored is lacking any more. */
function unnamedFailures(verification: GraphVerificationRecord, basis: GraphImplementationBasis) {
  const manual = manualChecks(basis)
  const accepted = new Set(
    manual.flatMap(({ id }) => [acceptanceSentences.pending(id), acceptanceSentences.required(id)]),
  )
  const reasons = (verification.result?.limitations ?? []).filter((text) => !accepted.has(text))
  const texts = reasons.length
    ? reasons
    : [
        manual.length
          ? '人工验收已经补齐，请重新验证候选。'
          : '这次验证没有留下原因，请重新验证候选。',
      ]
  return texts.map((text, index) => verificationFailure('other', text, { subject: String(index) }))
}
