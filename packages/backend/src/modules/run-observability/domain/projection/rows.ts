// RFC-633 §3–§4 — the rows one unit projects to. These types mirror the columns of
// `infrastructure/persistence/projectionSchema.ts` (property names match the Drizzle symbols), so
// the projector writes them as they are. Pure data: nothing here knows a database.

import type {
  ProjectionFactKind,
  ProjectionRowState,
  ProjectionUnitKind,
  ProjectionViewerRole,
} from './vocabulary'

export type ProjectedUnitType = 'workflow' | 'workgroup' | 'agent' | 'digital-employee'
export type ProjectedUnitStatus = 'succeeded' | 'failed' | 'canceled' | 'interrupted' | 'active'

/** The unit's own numbers: one row of `observation_units` without its mark and projection state. */
export interface ProjectedUnitRow {
  readonly unitId: string
  readonly rowState: ProjectionRowState
  readonly unitKind: ProjectionUnitKind
  readonly type: ProjectedUnitType | null
  readonly subjectId: string | null
  readonly subjectRevision: number | null
  readonly subjectNameFrozen: string | null
  readonly capability: string | null
  readonly name: string | null
  readonly nameFolded: string | null
  readonly origin: string | null
  readonly ownerUserId: string | null
  readonly status: ProjectedUnitStatus | null
  readonly outcome: string | null
  readonly terminalAt: number | null
  readonly startedAt: number | null
  readonly endedAt: number | null
  readonly limitCanceled: boolean
  readonly waiting: boolean
  readonly leadMs: number | null
  readonly autoMs: number | null
  readonly waitMs: number | null
  readonly otherMs: number | null
  readonly autoRecordMs: number | null
  readonly hasUsageRecord: boolean
  readonly tokenSample: boolean
  readonly calls: number
  readonly callsEnded: number
  readonly callsFailed: number
  readonly callsIncomplete: number
  readonly callsUnpriced: number
  readonly tokInput: number
  readonly tokCacheRead: number
  readonly tokCacheWrite: number
  readonly tokOutput: number
  readonly costNano: number
  readonly runs: number
  readonly endedRuns: number
  readonly failedRuns: number
  readonly interruptedRuns: number
  readonly retryRuns: number
  readonly activeMs: number
  readonly manualRetries: number
  readonly failedWrappers: number
  readonly runsWithoutCause: number
  readonly recoveries: number
  readonly interventionOps: number
  readonly repairOps: number
  readonly ownGateRounds: number
  readonly interventions: number
  readonly firstPass: boolean | null
  readonly workgroupMode: string | null
  readonly typeJson: unknown
}

/** Every value column a fact row may carry; each kind uses some of them (`factRows.ts`). */
export interface FactValues {
  readonly kStage?: string | null
  readonly kRelated?: string | null
  readonly kNode?: string | null
  readonly kCause?: string | null
  readonly kSystem?: string | null
  readonly kAgent?: string | null
  readonly kAgentName?: string | null
  readonly kRuntime?: string | null
  readonly kRuntimeName?: string | null
  readonly kProtocol?: string | null
  readonly kModel?: string | null
  readonly kRound?: number | null
  readonly kMember?: string | null
  readonly kMemberType?: string | null
  readonly kAccount?: string | null
  readonly kItem?: string | null
  readonly kCode?: string | null
  readonly kRun?: string | null
  readonly kNodeRun?: string | null
  readonly kRef?: string | null
  readonly kVariant?: string | null
  readonly kSourceTask?: string | null
  readonly kGateKind?: string | null
  readonly kInstance?: string | null
  readonly kOutcome?: string | null
  readonly kStatus?: string | null
  readonly kUser?: string | null
  readonly nCalls?: number | null
  readonly nEnded?: number | null
  readonly nFailed?: number | null
  readonly nIncomplete?: number | null
  readonly nUnpriced?: number | null
  readonly nDurationMs?: number | null
  readonly nTokInput?: number | null
  readonly nTokCacheRead?: number | null
  readonly nTokCacheWrite?: number | null
  readonly nTokOutput?: number | null
  readonly nTokens?: number | null
  readonly nCostNano?: number | null
  readonly nRuns?: number | null
  readonly nEndedRuns?: number | null
  readonly nFailedRuns?: number | null
  readonly nInterruptedRuns?: number | null
  readonly nActiveMs?: number | null
  readonly nRounds?: number | null
  readonly nShards?: number | null
  readonly nOrdinal?: number | null
  readonly nValue?: number | null
  readonly nValue2?: number | null
  readonly nValue3?: number | null
  readonly nWaitMs?: number | null
  readonly nResponseMs?: number | null
  readonly nHandlingMs?: number | null
  readonly nReworkMs?: number | null
  readonly nExtraRounds?: number | null
  readonly bVoid?: boolean | null
  readonly bInherited?: boolean | null
  readonly bMindmap?: boolean | null
  readonly bClosed?: boolean | null
  readonly bFailed?: boolean | null
  readonly bInterrupted?: boolean | null
  readonly bUnpriced?: boolean | null
  readonly bFirstReview?: boolean | null
  readonly bFirstApproved?: boolean | null
  readonly bDecided?: boolean | null
  readonly bRejected?: boolean | null
  readonly mComments?: number | null
  readonly mCommenters?: number | null
  readonly mDocuments?: number | null
  readonly mDocumentsAccepted?: number | null
  readonly mQuestions?: number | null
  readonly mQuestionsWithRecommendation?: number | null
  readonly mAnswersRecommended?: number | null
  readonly mAnswersOther?: number | null
  readonly mAnswersCustom?: number | null
  readonly mAnswersSkipped?: number | null
  readonly mDepthSum?: number | null
  readonly mDepthMax?: number | null
  readonly mFollowupRequests?: number | null
  readonly mQuestionsInitial?: number | null
  readonly mQuestionsFollowup?: number | null
  readonly mMaturityDecided?: number | null
  readonly mMaturityProvisional?: number | null
  readonly mMaturityUnmarked?: number | null
  readonly tStart?: number | null
  readonly tEnd?: number | null
  readonly tFirstOpen?: number | null
  readonly jExtra?: unknown
}

/** One row of `observation_unit_facts`, its filter columns included. */
export interface ProjectedFactRow extends FactValues {
  readonly unitId: string
  readonly kind: ProjectionFactKind
  readonly rowKey: string
  readonly seq: number
  readonly startedAt: number
  readonly type: ProjectedUnitType
  readonly capability: string
  readonly unitStatus: ProjectedUnitStatus
}

export interface ProjectedViewerRow {
  readonly unitId: string
  readonly userId: string
  readonly role: ProjectionViewerRole
}

export interface ProjectedDefinitionRow {
  readonly subjectKind: 'workflow' | 'employee-type'
  readonly subjectId: string
  /** 0 when the subject has no revision. */
  readonly revision: number
  readonly catalog: unknown
}

/** Everything one projection of one unit writes. */
export interface ProjectedUnit {
  readonly unit: ProjectedUnitRow
  readonly facts: readonly ProjectedFactRow[]
  readonly viewers: readonly ProjectedViewerRow[]
  readonly definitions: readonly ProjectedDefinitionRow[]
}

/** The variant of a row every viewer reads (design §2.2 #7). */
export const SHARED_VARIANT = ''

/** The identity of a fact row inside its unit: kind, row key and variant. */
export const factIdentity = (row: Pick<ProjectedFactRow, 'kind' | 'rowKey' | 'kVariant'>): string =>
  `${row.kind}\u0000${row.rowKey}\u0000${row.kVariant ?? SHARED_VARIANT}`

/** Separator of the parts of a row key: cannot occur in ids, keys or names. */
export const ROW_KEY_SEPARATOR = '\u001f'

export function rowKeyOf(parts: readonly (string | number | null | undefined)[]): string {
  return parts
    .map((part) => (part === null || part === undefined ? '' : String(part)))
    .join(ROW_KEY_SEPARATOR)
}
