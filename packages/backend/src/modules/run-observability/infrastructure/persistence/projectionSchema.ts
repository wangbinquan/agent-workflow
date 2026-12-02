// RFC-633 §3 — the statistics projection: what each unit's numbers are, stored once and kept up
// to date, so every page aggregates all of them in SQL instead of re-assembling the newest few
// thousand units in memory. Six tables, all run-observability's own, all operational: the
// projection is rebuilt from the facts while they exist; rows of archived units are the only
// record of those units' statistics (design §15 D1).
//
// No foreign key reaches another context: units are tasks and cases, which other contexts own.
// Times are epoch milliseconds.

import {
  column as c,
  defineContribution,
  index,
  retention,
} from '@/platform/persistence/schema/dsl'
import type { SchemaExpression } from '@/platform/persistence/schema/expressions'
import { materializeDrizzle } from '@/platform/persistence/schema/drizzle'
import {
  PROJECTION_DEFINITION_KINDS,
  PROJECTION_FACT_KINDS,
  PROJECTION_MARK_REASONS,
  PROJECTION_ROW_STATES,
  PROJECTION_UNIT_KINDS,
  PROJECTION_UNIT_STATUSES,
  PROJECTION_UNIT_TYPES,
  PROJECTION_VIEWER_ROLES,
  STATISTIC_JOB_STATES,
} from '../../domain/projection/vocabulary'

const owner = defineContribution('run-observability')

const col = (name: string): SchemaExpression => ({ kind: 'column', name })
const lit = (value: string | number | boolean | null): SchemaExpression => ({
  kind: 'literal',
  value,
})
const eq = (left: SchemaExpression, right: SchemaExpression): SchemaExpression => ({
  kind: 'binary',
  op: '=',
  left,
  right,
})
const and = (left: SchemaExpression, right: SchemaExpression): SchemaExpression => ({
  kind: 'binary',
  op: 'AND',
  left,
  right,
})
const isNull = (name: string): SchemaExpression => ({
  kind: 'unary',
  op: 'IS NULL',
  value: col(name),
})
const isNotNull = (name: string): SchemaExpression => ({
  kind: 'unary',
  op: 'IS NOT NULL',
  value: col(name),
})

const projected = eq(col('row_state'), lit('projected'))

// --- observation_units: one row per unit (and per task that belongs to no unit) --------------

const observationUnitsDefinition = owner.table({
  id: 'observation_units',
  schemaSymbol: 'observationUnits',
  columns: {
    unitId: c.id('unit_id', { primary: true }),
    rowState: c.enum('row_state', PROJECTION_ROW_STATES),
    unitKind: c.enum('unit_kind', PROJECTION_UNIT_KINDS),
    type: c.enum('type', PROJECTION_UNIT_TYPES, { nullable: true }),
    subjectId: c.text('subject_id', { nullable: true }),
    subjectRevision: c.int('subject_revision', { nullable: true }),
    /** A workgroup's or an agent's name frozen on the task; workflows and employees read theirs live. */
    subjectNameFrozen: c.text('subject_name_frozen', { nullable: true }),
    /** `capabilityKeyOf`: the source id, `~` + the frozen agent name, or `-`. */
    capability: c.text('capability', { nullable: true }),
    name: c.text('name', { nullable: true }),
    /** `toLocaleLowerCase` of the name, the search of the unit list (`unitList.ts:159-170`). */
    nameFolded: c.text('name_folded', { nullable: true }),
    origin: c.text('origin', { nullable: true }),
    ownerUserId: c.id('owner_user_id', { nullable: true }),
    status: c.enum('status', PROJECTION_UNIT_STATUSES, { nullable: true }),
    outcome: c.text('outcome', { nullable: true }),
    /** task-execution's terminal moment (interrupted included); the case's end. Archive and retention read it. */
    terminalAt: c.epochMs('terminal_at', { nullable: true }),
    startedAt: c.epochMs('started_at', { nullable: true }),
    endedAt: c.epochMs('ended_at', { nullable: true }),
    limitCanceled: c.bool('limit_canceled', { default: false }),
    waiting: c.bool('waiting', { default: false }),
    /** The time split of an ended unit (`splitUnitTime`); a running unit's is computed when read. */
    leadMs: c.int('lead_ms', { nullable: true }),
    autoMs: c.int('auto_ms', { nullable: true }),
    waitMs: c.int('wait_ms', { nullable: true }),
    otherMs: c.int('other_ms', { nullable: true }),
    /** The unit's own running time record, unclipped (`ProcessUnit.autoMs`). */
    autoRecordMs: c.int('auto_record_ms', { nullable: true }),
    hasUsageRecord: c.bool('has_usage_record', { default: false }),
    tokenSample: c.bool('token_sample', { default: false }),
    // The unit's own projected calls. Running calls are added from `observation_calls` when read.
    calls: c.int('calls', { default: 0 }),
    callsEnded: c.int('calls_ended', { default: 0 }),
    callsFailed: c.int('calls_failed', { default: 0 }),
    callsIncomplete: c.int('calls_incomplete', { default: 0 }),
    callsUnpriced: c.int('calls_unpriced', { default: 0 }),
    tokInput: c.int('tok_input', { default: 0 }),
    tokCacheRead: c.int('tok_cache_read', { default: 0 }),
    tokCacheWrite: c.int('tok_cache_write', { default: 0 }),
    tokOutput: c.int('tok_output', { default: 0 }),
    costNano: c.int('cost_nano', { default: 0 }),
    // Executions of the unit (`unitNumbers`).
    runs: c.int('runs', { default: 0 }),
    endedRuns: c.int('ended_runs', { default: 0 }),
    failedRuns: c.int('failed_runs', { default: 0 }),
    interruptedRuns: c.int('interrupted_runs', { default: 0 }),
    retryRuns: c.int('retry_runs', { default: 0 }),
    activeMs: c.int('active_ms', { default: 0 }),
    manualRetries: c.int('manual_retries', { default: 0 }),
    failedWrappers: c.int('failed_wrappers', { default: 0 }),
    runsWithoutCause: c.int('runs_without_cause', { default: 0 }),
    recoveries: c.int('recoveries', { default: 0 }),
    /** Operations among `INTERVENTION_ACTIONS`. */
    interventionOps: c.int('intervention_ops', { default: 0 }),
    /** Operations among `RECOVERY_ACTIONS`. */
    repairOps: c.int('repair_ops', { default: 0 }),
    /** Own closed, non-void gate rounds. */
    ownGateRounds: c.int('own_gate_rounds', { default: 0 }),
    interventions: c.int('interventions', { default: 0 }),
    firstPass: c.bool('first_pass', { nullable: true }),
    workgroupMode: c.text('workgroup_mode', { nullable: true }),
    /** The kind's own unit numbers (workgroup and digital-employee extras). */
    typeJson: c.jsonText('type_json', { nullable: true }),
    // Waiting for projection (design §5.1).
    dirtySeq: c.int('dirty_seq', { default: 0 }),
    projectedSeq: c.int('projected_seq', { default: 0 }),
    dirtyFirstAt: c.epochMs('dirty_first_at', { nullable: true }),
    dirtyReason: c.enum('dirty_reason', PROJECTION_MARK_REASONS, { nullable: true }),
    claimedBy: c.text('claimed_by', { nullable: true }),
    claimedUntil: c.epochMs('claimed_until', { nullable: true }),
    // Projection state.
    lastProjectedAt: c.epochMs('last_projected_at', { nullable: true }),
    fingerprint: c.text('fingerprint', { nullable: true }),
    finalAt: c.epochMs('final_at', { nullable: true }),
    archivedAt: c.epochMs('archived_at', { nullable: true }),
    hasArchivedHosts: c.bool('has_archived_hosts', { default: false }),
    deletedAt: c.epochMs('deleted_at', { nullable: true }),
    failures: c.int('failures', { default: 0 }),
    failureState: c.enum('failure_state', ['failed'], { nullable: true }),
    failedAt: c.epochMs('failed_at', { nullable: true }),
    updatedAt: c.epochMs('updated_at'),
  },
  indexes: [
    index('observation_units_started_idx', ['started_at', 'unit_id'], { where: projected }),
    index('observation_units_type_idx', ['type', 'started_at'], { where: projected }),
    index('observation_units_capability_idx', ['type', 'capability', 'started_at'], {
      where: projected,
    }),
    index('observation_units_revision_idx', ['type', 'capability', 'subject_revision'], {
      where: projected,
    }),
    index('observation_units_owner_idx', ['owner_user_id', 'started_at'], { where: projected }),
    index('observation_units_open_idx', ['status', 'started_at'], {
      where: and(and(projected, isNull('ended_at')), isNull('archived_at')),
    }),
    index('observation_units_dirty_idx', ['dirty_reason', 'dirty_first_at'], {
      where: { kind: 'binary', op: '>', left: col('dirty_seq'), right: col('projected_seq') },
    }),
    index('observation_units_terminal_idx', ['terminal_at']),
    index('observation_units_unfinal_idx', ['unit_id'], { where: isNull('final_at') }),
    index('observation_units_name_idx', ['name_folded'], { where: projected }),
    index('observation_units_deleted_idx', ['deleted_at'], { where: isNotNull('deleted_at') }),
  ],
  retention: retention.operational,
})

export const observationUnits = materializeDrizzle(observationUnitsDefinition).table

// --- observation_unit_facts: each fact set of a unit, one row per member ---------------------

/** RFC-616's gate measures (`ProcessGateMeasure`), one column each so SQL can add them up. */
const gateMeasureColumns = {
  mComments: c.int('m_comments', { nullable: true }),
  mCommenters: c.int('m_commenters', { nullable: true }),
  mDocuments: c.int('m_documents', { nullable: true }),
  mDocumentsAccepted: c.int('m_documents_accepted', { nullable: true }),
  mQuestions: c.int('m_questions', { nullable: true }),
  mQuestionsWithRecommendation: c.int('m_questions_with_recommendation', { nullable: true }),
  mAnswersRecommended: c.int('m_answers_recommended', { nullable: true }),
  mAnswersOther: c.int('m_answers_other', { nullable: true }),
  mAnswersCustom: c.int('m_answers_custom', { nullable: true }),
  mAnswersSkipped: c.int('m_answers_skipped', { nullable: true }),
  mDepthSum: c.int('m_depth_sum', { nullable: true }),
  mDepthMax: c.int('m_depth_max', { nullable: true }),
  mFollowupRequests: c.int('m_followup_requests', { nullable: true }),
  mQuestionsInitial: c.int('m_questions_initial', { nullable: true }),
  mQuestionsFollowup: c.int('m_questions_followup', { nullable: true }),
  mMaturityDecided: c.int('m_maturity_decided', { nullable: true }),
  mMaturityProvisional: c.int('m_maturity_provisional', { nullable: true }),
  mMaturityUnmarked: c.int('m_maturity_unmarked', { nullable: true }),
} as const

const observationUnitFactsDefinition = owner.table({
  id: 'observation_unit_facts',
  schemaSymbol: 'observationUnitFacts',
  columns: {
    unitId: c.id('unit_id'),
    kind: c.enum('kind', PROJECTION_FACT_KINDS),
    /** The natural key of the row inside its unit and kind (design appendix B). */
    rowKey: c.text('row_key'),
    /** Assembly order: the "first seen" rules read it (design §2.2 #12, #13). */
    seq: c.int('seq', { default: 0 }),
    // The unit's own filter columns, copied so most queries need no join.
    startedAt: c.epochMs('started_at'),
    type: c.enum('type', PROJECTION_UNIT_TYPES),
    capability: c.text('capability'),
    unitStatus: c.enum('unit_status', PROJECTION_UNIT_STATUSES),
    // Keys.
    kStage: c.text('k_stage', { nullable: true }),
    kRelated: c.text('k_related', { nullable: true }),
    kNode: c.text('k_node', { nullable: true }),
    kCause: c.text('k_cause', { nullable: true }),
    kSystem: c.text('k_system', { nullable: true }),
    kAgent: c.text('k_agent', { nullable: true }),
    kAgentName: c.text('k_agent_name', { nullable: true }),
    kRuntime: c.text('k_runtime', { nullable: true }),
    kRuntimeName: c.text('k_runtime_name', { nullable: true }),
    kProtocol: c.text('k_protocol', { nullable: true }),
    kModel: c.text('k_model', { nullable: true }),
    kRound: c.int('k_round', { nullable: true }),
    kMember: c.text('k_member', { nullable: true }),
    kMemberType: c.text('k_member_type', { nullable: true }),
    kAccount: c.id('k_account', { nullable: true }),
    kItem: c.text('k_item', { nullable: true }),
    kCode: c.text('k_code', { nullable: true }),
    kRun: c.text('k_run', { nullable: true }),
    kNodeRun: c.text('k_node_run', { nullable: true }),
    /** A task or call the row points at: an invoked task, a host task, a call. */
    kRef: c.text('k_ref', { nullable: true }),
    /**
     * Design §2.2 #7: '' for a row every viewer reads; 'raw' / 'folded' for a workgroup row that
     * differs when human members are folded into one (a viewer without `tasks:read:all`).
     */
    kVariant: c.text('k_variant', { default: '' }),
    /** For a case: which of its host or tool tasks the row came from (design §7.3). */
    kSourceTask: c.id('k_source_task', { nullable: true }),
    kGateKind: c.text('k_gate_kind', { nullable: true }),
    kInstance: c.text('k_instance', { nullable: true }),
    kOutcome: c.text('k_outcome', { nullable: true }),
    kStatus: c.text('k_status', { nullable: true }),
    kUser: c.id('k_user', { nullable: true }),
    // Numbers.
    nCalls: c.int('n_calls', { nullable: true }),
    nEnded: c.int('n_ended', { nullable: true }),
    nFailed: c.int('n_failed', { nullable: true }),
    nIncomplete: c.int('n_incomplete', { nullable: true }),
    nUnpriced: c.int('n_unpriced', { nullable: true }),
    nDurationMs: c.int('n_duration_ms', { nullable: true }),
    nTokInput: c.int('n_tok_input', { nullable: true }),
    nTokCacheRead: c.int('n_tok_cache_read', { nullable: true }),
    nTokCacheWrite: c.int('n_tok_cache_write', { nullable: true }),
    nTokOutput: c.int('n_tok_output', { nullable: true }),
    nTokens: c.int('n_tokens', { nullable: true }),
    nCostNano: c.int('n_cost_nano', { nullable: true }),
    nRuns: c.int('n_runs', { nullable: true }),
    nEndedRuns: c.int('n_ended_runs', { nullable: true }),
    nFailedRuns: c.int('n_failed_runs', { nullable: true }),
    nInterruptedRuns: c.int('n_interrupted_runs', { nullable: true }),
    nActiveMs: c.int('n_active_ms', { nullable: true }),
    nRounds: c.int('n_rounds', { nullable: true }),
    nShards: c.int('n_shards', { nullable: true }),
    nOrdinal: c.int('n_ordinal', { nullable: true }),
    nValue: c.int('n_value', { nullable: true }),
    nValue2: c.int('n_value2', { nullable: true }),
    nValue3: c.int('n_value3', { nullable: true }),
    nWaitMs: c.int('n_wait_ms', { nullable: true }),
    nResponseMs: c.int('n_response_ms', { nullable: true }),
    nHandlingMs: c.int('n_handling_ms', { nullable: true }),
    nReworkMs: c.int('n_rework_ms', { nullable: true }),
    nExtraRounds: c.int('n_extra_rounds', { nullable: true }),
    bVoid: c.bool('b_void', { nullable: true }),
    bInherited: c.bool('b_inherited', { nullable: true }),
    bMindmap: c.bool('b_mindmap', { nullable: true }),
    bClosed: c.bool('b_closed', { nullable: true }),
    bFailed: c.bool('b_failed', { nullable: true }),
    bInterrupted: c.bool('b_interrupted', { nullable: true }),
    bUnpriced: c.bool('b_unpriced', { nullable: true }),
    bFirstReview: c.bool('b_first_review', { nullable: true }),
    bFirstApproved: c.bool('b_first_approved', { nullable: true }),
    bDecided: c.bool('b_decided', { nullable: true }),
    bRejected: c.bool('b_rejected', { nullable: true }),
    ...gateMeasureColumns,
    tStart: c.epochMs('t_start', { nullable: true }),
    tEnd: c.epochMs('t_end', { nullable: true }),
    tFirstOpen: c.epochMs('t_first_open', { nullable: true }),
    /** What only a display reads (labels, category lists). */
    jExtra: c.jsonText('j_extra', { nullable: true }),
  },
  primaryKey: ['unit_id', 'kind', 'row_key', 'k_variant'],
  indexes: [
    index('observation_unit_facts_kind_started_idx', ['kind', 'started_at']),
    index('observation_unit_facts_capability_idx', ['kind', 'type', 'capability', 'started_at']),
    index('observation_unit_facts_stage_idx', ['kind', 'k_stage', 'started_at'], {
      where: isNotNull('k_stage'),
    }),
    index('observation_unit_facts_agent_idx', ['kind', 'k_agent', 'started_at'], {
      where: isNotNull('k_agent'),
    }),
    index('observation_unit_facts_model_idx', ['kind', 'k_model', 'started_at'], {
      where: isNotNull('k_model'),
    }),
    index('observation_unit_facts_ref_idx', ['kind', 'k_ref'], { where: isNotNull('k_ref') }),
    index('observation_unit_facts_source_idx', ['k_source_task'], {
      where: isNotNull('k_source_task'),
    }),
  ],
  retention: retention.operational,
})

export const observationUnitFacts = materializeDrizzle(observationUnitFactsDefinition).table

// --- observation_unit_viewers: who may see each unit ------------------------------------------

const observationUnitViewersDefinition = owner.table({
  id: 'observation_unit_viewers',
  schemaSymbol: 'observationUnitViewers',
  columns: {
    unitId: c.id('unit_id'),
    userId: c.id('user_id'),
    role: c.enum('role', PROJECTION_VIEWER_ROLES),
  },
  primaryKey: ['unit_id', 'user_id', 'role'],
  indexes: [index('observation_unit_viewers_user_idx', ['user_id', 'unit_id'])],
  retention: retention.operational,
})

export const observationUnitViewers = materializeDrizzle(observationUnitViewersDefinition).table

// --- observation_definitions: frozen catalogues, readable after their units are archived -------

const observationDefinitionsDefinition = owner.table({
  id: 'observation_definitions',
  schemaSymbol: 'observationDefinitions',
  columns: {
    subjectKind: c.enum('subject_kind', PROJECTION_DEFINITION_KINDS),
    subjectId: c.text('subject_id'),
    /** 0 stands for "no revision", so the key never holds a NULL. */
    revision: c.int('revision'),
    catalogJson: c.jsonText('catalog_json'),
    updatedAt: c.epochMs('updated_at'),
  },
  primaryKey: ['subject_kind', 'subject_id', 'revision'],
  retention: retention.operational,
})

export const observationDefinitions = materializeDrizzle(observationDefinitionsDefinition).table

// --- observation_statistic_jobs: summaries of custom periods, computed in the background --------

const observationStatisticJobsDefinition = owner.table({
  id: 'observation_statistic_jobs',
  schemaSymbol: 'observationStatisticJobs',
  columns: {
    jobId: c.id('job_id', { primary: true }),
    /** The request and the viewer without the aspect: one job serves every aspect (design §9). */
    shareKey: c.text('share_key'),
    viewerKey: c.text('viewer_key'),
    requestJson: c.jsonText('request_json'),
    state: c.enum('state', STATISTIC_JOB_STATES),
    claimedBy: c.text('claimed_by', { nullable: true }),
    claimedUntil: c.epochMs('claimed_until', { nullable: true }),
    progressDone: c.int('progress_done', { default: 0 }),
    progressTotal: c.int('progress_total', { default: 0 }),
    progressLabel: c.text('progress_label', { nullable: true }),
    resultJson: c.jsonText('result_json', { nullable: true }),
    watchersJson: c.jsonText('watchers_json'),
    createdBy: c.id('created_by'),
    createdAt: c.epochMs('created_at'),
    startedAt: c.epochMs('started_at', { nullable: true }),
    finishedAt: c.epochMs('finished_at', { nullable: true }),
    expiresAt: c.epochMs('expires_at', { nullable: true }),
    error: c.text('error', { nullable: true }),
  },
  indexes: [
    index('observation_statistic_jobs_share_idx', ['share_key', 'state']),
    index('observation_statistic_jobs_state_idx', ['state', 'created_at']),
    index('observation_statistic_jobs_expiry_idx', ['expires_at'], {
      where: isNotNull('expires_at'),
    }),
  ],
  retention: retention.operational,
})

export const observationStatisticJobs = materializeDrizzle(observationStatisticJobsDefinition).table

// --- observation_projection_state: cursors, coverage, versions, lag ---------------------------

const observationProjectionStateDefinition = owner.table({
  id: 'observation_projection_state',
  schemaSymbol: 'observationProjectionState',
  columns: {
    key: c.text('key', { primary: true }),
    valueJson: c.jsonText('value_json'),
    updatedAt: c.epochMs('updated_at'),
  },
  retention: retention.operational,
})

export const observationProjectionState = materializeDrizzle(
  observationProjectionStateDefinition,
).table

/** The projection's six tables, in the order the schema history adds them (0015–0020). */
export const projectionTableDefinitions = [
  observationUnitsDefinition,
  observationUnitFactsDefinition,
  observationUnitViewersDefinition,
  observationDefinitionsDefinition,
  observationStatisticJobsDefinition,
  observationProjectionStateDefinition,
] as const
