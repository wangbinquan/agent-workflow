// RFC-633 §3 — the closed vocabularies of the statistics projection. One list per column that
// only takes these values; the table declarations, the projector and the queries all read them
// from here, so a new kind of fact is one edit.

/**
 * What a row of `observation_units` stands for:
 * - `placeholder`: marked for projection, not yet projected;
 * - `projected`: a unit (a task or a case) with its numbers — the only state any statistic reads;
 * - `non-unit`: a task that belongs to no unit (a retired kind, an action host). It is kept so
 *   actual spend can tell where its calls belong (design §8.8);
 * - `tombstone`: a deleted task, or a task id no task row answers for any more. Its calls are
 *   readable only by viewers who may read every task (`domain/process/actualSpend.ts:109-110`).
 */
export const PROJECTION_ROW_STATES = ['placeholder', 'projected', 'non-unit', 'tombstone'] as const
export type ProjectionRowState = (typeof PROJECTION_ROW_STATES)[number]

/** A task id or a digital employee's case id. */
export const PROJECTION_UNIT_KINDS = ['task', 'case'] as const
export type ProjectionUnitKind = (typeof PROJECTION_UNIT_KINDS)[number]

/**
 * Why a unit waits for projection, most urgent first (design §5.1). Only `transition` and `live`
 * count toward the "统计延迟" notice (design §5.5); the others are background work. `archive` is
 * the background work a reader is waiting for — a tree the archive wants to take (§7.3), a task
 * whose calls the actual spend cannot place while the history backfill runs (§6) — and is claimed
 * before the backfill's own marks.
 */
export const PROJECTION_MARK_REASONS = [
  'transition',
  'live',
  'sweep',
  'review',
  'backfill',
  'archive',
] as const
export type ProjectionMarkReason = (typeof PROJECTION_MARK_REASONS)[number]

/** Lower is more urgent. */
export const PROJECTION_MARK_PRIORITY: Readonly<Record<ProjectionMarkReason, number>> = {
  transition: 0,
  live: 1,
  sweep: 2,
  review: 3,
  backfill: 4,
  archive: 4,
}

/** Reasons whose backlog is the live lag the page reports. */
export const PROJECTION_LIVE_REASONS: readonly ProjectionMarkReason[] = ['transition', 'live']

/** Reasons the drain loop gives a guaranteed share of every slice (design §5.2). */
export const PROJECTION_BACKGROUND_REASONS: readonly ProjectionMarkReason[] = [
  'backfill',
  'archive',
]

/**
 * The reason a mark leaves behind. A clean row takes the new reason; a dirty one keeps the more
 * urgent of the two (design §5.1), so a background mark never hides a pending transition.
 */
export function nextMarkReason(
  current: ProjectionMarkReason | null,
  incoming: ProjectionMarkReason,
  clean: boolean,
): ProjectionMarkReason {
  if (clean || current === null) return incoming
  return PROJECTION_MARK_PRIORITY[incoming] < PROJECTION_MARK_PRIORITY[current] ? incoming : current
}

/** The kinds of fact rows (design §3.2). */
export const PROJECTION_FACT_KINDS = [
  'execution',
  'run',
  'failure-code',
  'call-slice',
  'model-slice',
  'call-place',
  'wrapper',
  'gate-round',
  'gate-person',
  'stage-wait',
  'unit-wait',
  'invoked',
  'host-ref',
  'operation',
  'attributed-call',
  'wg-round',
  'wg-member',
  'wg-roster',
  'de-round',
  'de-block',
  'de-approval',
  'mindmap-call',
  'alert',
] as const
export type ProjectionFactKind = (typeof PROJECTION_FACT_KINDS)[number]

/** Who may see a unit (design §3.3; the same rule the fact ports apply). */
export const PROJECTION_VIEWER_ROLES = ['owner', 'collaborator', 'observer', 'member'] as const
export type ProjectionViewerRole = (typeof PROJECTION_VIEWER_ROLES)[number]

/** Key spaces of `observation_definitions`. */
export const PROJECTION_DEFINITION_KINDS = ['workflow', 'employee-type'] as const
export type ProjectionDefinitionKind = (typeof PROJECTION_DEFINITION_KINDS)[number]

/** How a member key is stored for the two kinds of viewers (design §2.2 #7). */
export const PROJECTION_MEMBER_VARIANTS = ['raw', 'folded'] as const
export type ProjectionMemberVariant = (typeof PROJECTION_MEMBER_VARIANTS)[number]

/** States of a statistic job (design §9). */
export const STATISTIC_JOB_STATES = ['pending', 'running', 'done', 'failed', 'canceled'] as const
export type StatisticJobState = (typeof STATISTIC_JOB_STATES)[number]

/** A `host-ref` row's task: still there, archived (its rows are kept), or deleted (dropped). */
export const PROJECTION_HOST_STATES = ['present', 'archived', 'deleted'] as const
export type ProjectionHostState = (typeof PROJECTION_HOST_STATES)[number]

/** Unit statuses the projection stores (the five classes of RFC-630). */
export const PROJECTION_UNIT_STATUSES = [
  'succeeded',
  'failed',
  'canceled',
  'interrupted',
  'active',
] as const

/** The four unit types. */
export const PROJECTION_UNIT_TYPES = ['workflow', 'workgroup', 'agent', 'digital-employee'] as const
