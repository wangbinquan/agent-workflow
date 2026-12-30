// Whether the failures of the latest verification can go back to the implementing tool, and what that round then gets.
// The page, a request and the start of the round all ask here, so no button offers what a request refuses.
import {
  repositoryMaterializationCommit,
  type GraphImplementationBasis,
  type GraphVerificationFailure,
  type GraphVerificationRepair,
} from '@agent-workflow/shared'
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import {
  repairable,
  REPAIR_LIMITS,
  verificationFailure,
  type GraphNotRunStep,
} from '../../domain/graph-development/verificationFailure'
import type { EvidenceArtifactPort } from '../ports/evidenceArtifacts'
import type {
  GraphCaseWork,
  GraphDesignCasePort,
  GraphReviewReceipt,
} from '../ports/graphDesignExecution'
import type { GraphDesignStore, GraphStoredLink } from '../ports/graphDesignStore'
import { caseFinished } from './caseIntake'
import type { GraphDesignCommands } from './designCommands'
import { saysWorkIsLost } from './interruptedWork'
import {
  buildRepairMaterial,
  implementationReports,
  selectRepairFiles,
  type GraphImplementationReport,
  type GraphRepairMaterial,
} from './repairMaterial'
import type { GraphRoundStart, GraphRoundStarts } from './roundStarts'
import type { GraphVerificationWorkspace } from './verification'
import {
  createGraphVerificationReader,
  everyVerification,
  type GraphVerificationReaderDependencies,
  type GraphVerificationRecord,
} from './verificationRecords'

/** The rounds that write into the Case's own workspace. The repair of a merge conflict works in a copy. */
const WRITING: ReadonlySet<string> = new Set([
  'implement-change',
  'repair-feedback',
  'repair-pipeline',
])
const RUNNING: ReadonlySet<string> = new Set(['planned', 'running', 'settling'])
/** What a person can ask a Case for: the step that does it, and the record the request leaves. */
const REQUESTS = {
  implementation: { step: 'implement-change', record: 'implementation' },
  verification: { step: 'verify-change', record: 'verification-request' },
  clarification: { step: 'design-and-clarify', record: 'clarification' },
  review: { step: 'review-design', record: 'review' },
} as const
/** What says that the merge request changed. A pipeline recheck that is due says only that some time went by. */
const MERGE_REQUEST_CHANGES: readonly string[] = [
  'development.lifecycle-updated',
  'development.review-updated',
  'development.conflict-updated',
]

export interface GraphWorkspaceHead {
  /** Null when the workspace is gone. */
  readonly baselineSha: string | null
  readonly published: boolean
}
export interface GraphRepairStart {
  /** The failure belongs to a state of the code that is gone; nothing may be put back. */
  readonly superseded: boolean
  /** The workspace may differ from the candidate that failed. */
  readonly workspaceChanged: boolean
  /** What the first unfinished round after the verification started on. */
  readonly unfinished: GraphRoundStart | null
}

export type GraphVerificationRepairs = ReturnType<typeof createGraphVerificationRepairs>

export function createGraphVerificationRepairs(
  deps: GraphVerificationReaderDependencies & {
    readonly store: Pick<GraphDesignStore, 'find' | 'records' | 'links'>
    readonly commands: Pick<GraphDesignCommands, 'basis' | 'assertImplementationApproved'>
    readonly cases: Pick<GraphDesignCasePort, 'work'>
    readonly evidence: Pick<EvidenceArtifactPort, 'contents' | 'hasBlob'>
    readonly roundStart: GraphRoundStarts
    /** Since the handoff to a merge request; null before it. */
    readonly continuationHead: (designId: string) => Promise<GraphWorkspaceHead | null>
    readonly workspaceState: (
      designId: string,
    ) => Promise<Pick<GraphVerificationWorkspace, 'baseline'>>
    readonly now?: () => number
  },
) {
  const now = deps.now ?? Date.now
  const reader = createGraphVerificationReader(deps)

  /** What the Case's workspace is based on now. */
  const workspaceHead = async (designId: string): Promise<GraphWorkspaceHead> =>
    (await deps.continuationHead(designId)) ?? {
      baselineSha: repositoryMaterializationCommit((await deps.workspaceState(designId)).baseline),
      published: false,
    }

  async function read(designId: string) {
    const design = await deps.store.find(designId)
    if (!design) throw new NotFoundError('graph-design-not-found', '设计不存在')
    const [records, links, work] = await Promise.all([
      deps.store.records(designId),
      deps.store.links(designId),
      deps.cases.work(design.caseId),
    ])
    return { designId, records, links, work, verifications: everyVerification(records) }
  }
  type Facts = Awaited<ReturnType<typeof read>>

  /** From the moment the request is accepted, about a second before its event reaches the Case, until its step ends. */
  function underWay({ records, work }: Facts, request: keyof typeof REQUESTS): boolean {
    const { step, record: kind } = REQUESTS[request]
    const arrived = new Set(work.inbox.map((event) => event.eventId))
    return (
      waiting(work, [`graph-development.${request}-requested`]) ||
      work.rounds.some((round) => round.workItemRef === step && RUNNING.has(round.state)) ||
      records.some(
        (record) =>
          record.kind === kind &&
          record.status === 'accepted' &&
          !arrived.has((JSON.parse(record.payloadJson) as { eventId: string }).eventId),
      )
    )
  }
  /** What came after the verification; null when it is still about the code in the workspace. */
  function movedOn(
    { work }: Facts,
    verification: GraphVerificationRecord,
    head: GraphWorkspaceHead,
  ): 'superseded' | 'unverified' | null {
    if (waiting(work, MERGE_REQUEST_CHANGES) || rebased(verification, head)) return 'superseded'
    return writingRoundsAfter(work, verification).some(finished) ? 'unverified' : null
  }

  /** What the Case says, before anybody looks into the failure: it holds nothing up any more, a state that closes the
   * way, or an open way. */
  function caseState(
    facts: Facts,
    verification: GraphVerificationRecord,
    head: GraphWorkspaceHead,
  ): GraphVerificationRepair['state'] | 'past' | 'open' {
    const { work } = facts
    const requested = underWay(facts, 'implementation')
    const verifying = underWay(facts, 'verification')
    const moved = movedOn(facts, verification, head)
    // A failed verification stops the Case. One that waits has gone on since, to a clarification or a review, or to new
    // commits of the merge request: after these the failure is about code that is gone. A record of an earlier version
    // cannot tell the two apart.
    if (
      work.state === 'waiting' &&
      !requested &&
      !verifying &&
      (moved !== null || verification.baselineSha === undefined)
    )
      return 'past'
    if (work.expiresAt !== null && work.expiresAt <= now()) return 'expired'
    // Nothing goes on before a person has read this stop, not even what was asked for before it.
    if (saysWorkIsLost(work.blockReason)) return 'superseded'
    if (requested) return 'requested'
    // A Case that waits says so all the while it does the first step of something. What a person asked for counts; a look
    // at the pipeline, which it takes again and again, keeps nobody from starting a repair.
    if (
      work.state === 'active' ||
      (['verification', 'clarification', 'review'] as const).some(
        (request) => underWay(facts, request) && !behindTheStop(work, request),
      )
    )
      return 'busy'
    return moved ?? 'open'
  }

  async function firstStart(
    { records }: Facts,
    /** Newest first. */
    rounds: GraphCaseWork['rounds'],
  ): Promise<GraphRoundStart | null> {
    for (const round of [...rounds].reverse()) {
      const start = await deps.roundStart(records, round.id)
      if (start) return start
    }
    return null
  }

  /** Whether a tool has begun changes and not finished them: it still works, or it stopped halfway. */
  async function halfDone({ designId, records, work }: Facts): Promise<boolean> {
    const [last] = work.rounds
    // The repair of a conflict works in a copy, so it leaves nothing in the workspace; the task repeats it all the same.
    if (last?.workItemRef === 'repair-conflict' && !finished(last)) return true
    const begun = roundsNotFinished(work)
    if (begun.some((round) => RUNNING.has(round.state))) return true
    if (begun.length === 0) return false
    const { baselineSha } = await workspaceHead(designId)
    for (const { id } of begun) {
      // Without a start it never had its tool. On another commit, what it left went away with that workspace.
      const start = await deps.roundStart(records, id)
      if (start && (start.baselineSha ?? baselineSha) === baselineSha) return true
    }
    return false
  }

  /** What a verification lacked, and the approved basis it was about; null when that basis cannot be read any more. */
  async function lacking(
    designId: string,
    verification: GraphVerificationRecord,
    links: readonly GraphStoredLink[],
  ): Promise<{
    readonly basis: GraphImplementationBasis | null
    readonly failures: readonly GraphVerificationFailure[]
    readonly notRun: readonly GraphNotRunStep[]
  }> {
    const approved = await deps.commands.basis(designId, verification.basisId).catch(() => null)
    if (approved)
      return {
        basis: approved.basis,
        ...(await reader.failures(verification, approved.basis, links)),
      }
    return {
      basis: null,
      failures: verification.failures?.length
        ? verification.failures
        : [verificationFailure('evidence-unreadable', '批准的实现依据暂不可读')],
      notRun: verification.notRun ?? [],
    }
  }
  async function files(
    verification: GraphVerificationRecord,
    basis: GraphImplementationBasis,
    links: readonly GraphStoredLink[],
    reports: readonly GraphImplementationReport[],
  ) {
    return await selectRepairFiles({
      verification,
      executions: await reader.executions(verification, basis, links),
      reports,
      evidence: deps.evidence,
    })
  }

  /** Whether a repair could work under this approval: the same questions as for any request of an implementation. */
  async function approved(designId: string, basisId: string, reviewReceiptId: string | null) {
    if (reviewReceiptId === null) return false
    try {
      await deps.commands.assertImplementationApproved(designId, { basisId, reviewReceiptId })
      return true
    } catch (error) {
      if (error instanceof DomainError) return false
      throw error
    }
  }

  async function describe(facts: Facts): Promise<GraphVerificationRepair | null> {
    const { designId, links, work, verifications } = facts
    const verification = verifications[0]
    if (!verification || !failed(verification) || work.state === 'terminal') return null
    const head = await workspaceHead(designId)
    const said = caseState(facts, verification, head)
    if (said === 'past') return null
    const reports = implementationReports(links, verification.basisDigest)
    const { basis, failures, notRun } = await lacking(designId, verification, links)
    const selected =
      said === 'open' && basis ? await files(verification, basis, links, reports) : null
    const repairs = repairRounds(reports, verification, verifications)
    const last = verifications.find((item) => item.implementationRoundRef === repairs[0]?.round)
    const reviewReceiptId = approvalOf(links, verification.basisDigest)
    return {
      state:
        said !== 'open'
          ? said
          : selected === null
            ? 'unreadable'
            : isConflictCandidate(verification, work)
              ? 'conflict'
              : !failures.some(repairable)
                ? 'nothing-to-repair'
                : (await approved(designId, verification.basisId, reviewReceiptId))
                  ? 'available'
                  : 'unapproved',
      verificationId: verification.id,
      basisId: verification.basisId,
      reviewReceiptId: reviewReceiptId ?? '',
      failures: failures.filter(repairable),
      forPeople: failures.filter((failure) => !repairable(failure)),
      notRun: [...notRun],
      omitted: [...(selected?.omitted ?? [])],
      repairs: {
        rounds: repairs.length,
        lastChangedNothing: last !== undefined && changedFiles(last, verifications) === false,
      },
      unfinishedRound:
        verification.baselineSha !== undefined &&
        (await firstStart(facts, writingRoundsAfter(work, verification).filter(ended))) !== null,
      published: head.published,
      limits: work.limited,
    }
  }

  return {
    /** For the page. Null when no failure holds the Case up. */
    async state(designId: string): Promise<GraphVerificationRepair | null> {
      const latest = everyVerification(await deps.store.records(designId))[0]
      // Every open page asks this again and again; the Case is read only after a failure.
      return latest && failed(latest) ? await describe(await read(designId)) : null
    },
    /** Refuses a request that the page does not offer. */
    async assertAvailable(
      designId: string,
      asked: { readonly verificationId: string; readonly basisId: string },
    ): Promise<void> {
      const facts = await read(designId)
      if (facts.work.state === 'terminal') throw caseFinished()
      const repair = await describe(facts)
      if (repair?.state === 'expired')
        throw new ConflictError(
          'graph-case-expired',
          '任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。',
        )
      if (repair?.state === 'requested') throw alreadyRequested()
      if (repair?.state === 'busy')
        throw new ConflictError('graph-repair-busy', '任务正在进行，等这一步的结果。')
      if (
        repair?.verificationId !== asked.verificationId ||
        repair.state === 'superseded' ||
        repair.state === 'unverified'
      )
        throw new ConflictError(
          'graph-repair-verification-outdated',
          '这次失败之后又有了新的改动或验证结果，请先看最新的。',
        )
      if (repair.state === 'unreadable') throw evidenceUnreadable()
      if (repair.state !== 'available' && repair.state !== 'unapproved')
        throw new ConflictError(
          'graph-repair-nothing-to-repair',
          '这次验证没有可以交给工具修复的失败项。',
        )
      if (repair.basisId !== asked.basisId)
        throw new ValidationError('graph-request-invalid', '这次验证用的是另一份实现依据')
      // Says which part of the approval no longer holds.
      if (repair.state === 'unapproved')
        await deps.commands.assertImplementationApproved(designId, repair)
    },
    /** A candidate verified now would be compared with a report that is about to be replaced, and after a round that
     * stopped halfway it would hold whatever that one had written. */
    async assertNoUnfinishedWork(designId: string): Promise<void> {
      const facts = await read(designId)
      if (underWay(facts, 'implementation') || (await halfDone(facts))) throw alreadyRequested()
    },
    /** How a repair round begins. The merge request can have changed since its request was accepted. */
    async start(
      designId: string,
      round: { readonly roundRef: string; readonly verificationId: string },
    ): Promise<GraphRepairStart> {
      const facts = await read(designId)
      const verification = facts.verifications.find((item) => item.id === round.verificationId)
      if (!verification) throw evidenceUnreadable()
      const since = writingRoundsAfter(facts.work, verification).filter(
        ({ id }) => id !== round.roundRef,
      )
      if (
        verification !== facts.verifications[0] ||
        rebased(verification, await workspaceHead(designId)) ||
        since.some(finished)
      )
        return { superseded: true, workspaceChanged: true, unfinished: null }
      // A record of an earlier version does not say what the workspace was based on, so nothing is put back.
      if (verification.baselineSha === undefined)
        return { superseded: false, workspaceChanged: true, unfinished: null }
      return {
        superseded: false,
        workspaceChanged: false,
        unfinished: await firstStart(facts, since),
      }
    },
    async material(
      designId: string,
      round: {
        readonly verificationId: string
        /** The folder of the round, relative to the workspace. */
        readonly directory: string
        readonly superseded: boolean
        readonly workspaceChanged: boolean
      },
    ): Promise<GraphRepairMaterial> {
      const { links, work, verifications } = await read(designId)
      const verification = verifications.find((item) => item.id === round.verificationId)
      if (!verification) throw evidenceUnreadable()
      const reports = implementationReports(links, verification.basisDigest)
      const { basis, failures, notRun } = await lacking(designId, verification, links)
      const selected = basis && (await files(verification, basis, links, reports))
      if (!basis || !selected) throw evidenceUnreadable()
      return buildRepairMaterial({
        verification,
        failures,
        notRun,
        comments: (await reader.judgments(verification, basis, links)).flatMap(
          ({ statement, judgment }) =>
            judgment?.result === 'failed' ? [{ statement, comment: judgment.comment }] : [],
        ),
        files: selected,
        others: await Promise.all(
          verifications
            .filter(
              (item) =>
                item !== verification &&
                item.basisDigest === verification.basisDigest &&
                failed(item),
            )
            .slice(0, REPAIR_LIMITS.earlierReports)
            .map(async (item) => ({
              verification: item,
              failures: (await reader.failures(item, basis, links)).failures,
              changedFiles: changedFiles(item, verifications),
            })),
        ),
        rounds: repairRounds(reports, verification, verifications).length,
        superseded: round.superseded,
        workspaceChanged: round.workspaceChanged,
        published: (await workspaceHead(designId)).published,
        contexts: work.contexts,
        materialDirectory: round.directory,
      })
    },
  }
}

const alreadyRequested = () =>
  new ConflictError(
    'graph-repair-already-requested',
    '有一轮实现或修复还没有做完，做完后会自动重新验证。停住了的话，请到“概览”页签点“已处理，继续工作”；那里没有这个按钮，就重新发起实现。',
  )
export const evidenceUnreadable = () =>
  new ConflictError(
    'graph-repair-evidence-unreadable',
    '失败的执行记录暂不可读，请先重新验证候选。',
  )

const failed = (verification: GraphVerificationRecord) => verification.result?.passed === false
const finished = (round: GraphCaseWork['rounds'][number]) => round.state === 'completed'
const ended = (round: GraphCaseWork['rounds'][number]) => !RUNNING.has(round.state)

const waiting = (work: GraphCaseWork, eventTypeIds: readonly string[]) =>
  work.inbox.some(
    (event) =>
      eventTypeIds.includes(event.eventTypeId) &&
      (event.state === 'pending' || event.state === 'claimed'),
  )

/** Whether a request has its turn only after the work that stopped: it is from before the last round began. Anything newer
 * takes the task on at once. */
const behindTheStop = (work: GraphCaseWork, request: keyof typeof REQUESTS) =>
  work.state === 'blocked' &&
  work.inbox.some(
    (event) =>
      event.eventTypeId === `graph-development.${request}-requested` &&
      event.state === 'pending' &&
      event.occurredAt <= (work.rounds[0]?.createdAt ?? 0),
  )

/** Newest first. */
const writingRoundsAfter = (work: GraphCaseWork, verification: GraphVerificationRecord) =>
  work.rounds.filter(
    (round) => WRITING.has(round.workItemRef) && round.createdAt > verification.createdAt,
  )

/** The writing rounds since the last one that finished. Newest first. */
function roundsNotFinished(work: GraphCaseWork) {
  const writing = work.rounds.filter((round) => WRITING.has(round.workItemRef))
  const last = writing.findIndex(finished)
  return last < 0 ? writing : writing.slice(0, last)
}

/** The workspace was rebuilt on another commit after the verification. */
const rebased = (verification: GraphVerificationRecord, head: GraphWorkspaceHead) =>
  verification.baselineSha !== undefined && verification.baselineSha !== head.baselineSha

/** Records of earlier versions do not name the step: it is the round that was running. */
function isConflictCandidate(verification: GraphVerificationRecord, work: GraphCaseWork) {
  const step =
    verification.startedBy ??
    work.rounds.find((round) => round.createdAt <= verification.createdAt)?.workItemRef
  return step === 'publish-conflict'
}

/** The approval of a basis; null when the last review of it said otherwise. */
function approvalOf(links: readonly GraphStoredLink[], basisDigest: string): string | null {
  const last = links
    .filter((link) => link.id.startsWith('review:'))
    .map((link) => (JSON.parse(link.payloadJson) as { receipt: GraphReviewReceipt }).receipt)
    .filter((receipt) => receipt.basisDigest === basisDigest)
    .sort((a, b) => b.decidedAt - a.decidedAt)[0]
  return last?.decision === 'approved' ? last.id : null
}

/** The repairs that have not led to a pass yet, newest first: whatever came before a pass was settled by it. */
function repairRounds(
  reports: readonly GraphImplementationReport[],
  verification: GraphVerificationRecord,
  verifications: readonly GraphVerificationRecord[],
) {
  const passed = verifications.find(
    (item) => item.basisDigest === verification.basisDigest && item.result?.passed,
  )
  return reports.filter((report) => report.repair && report.createdAt > (passed?.createdAt ?? 0))
}

/** Whether the implementation round behind a verification changed a file: its candidate against the one before that
 * round. Null when it left no candidate to compare. */
function changedFiles(
  verification: GraphVerificationRecord,
  /** Newest first. */
  verifications: readonly GraphVerificationRecord[],
): boolean | null {
  if (!verification.candidate) return null
  const before = verifications
    .slice(verifications.indexOf(verification) + 1)
    .find((item) => item.implementationRoundRef !== verification.implementationRoundRef)
  return before?.candidate?.treeOid !== verification.candidate.treeOid
}
