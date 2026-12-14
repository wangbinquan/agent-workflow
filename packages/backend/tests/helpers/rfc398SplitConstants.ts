// Pure string constants shared between the RFC-398 split-test coverage guard and the PG/SQLite
// resume & bridge helpers, avoiding transitive PostgreSQL runtime imports in pure-SQLite unit guards.
import { releasedPostgresqlSources } from '@/platform/persistence/migration/epoch1/releasedPostgresql'

export const RESUME_ORDINARY_POINTS = [
  'intent',
  'discovered',
  'plan',
  'refused',
  'phase-frozen',
  'conversion-finished',
  'phase-validated',
  'awaiting-approval',
  'phase-activated',
  'phase-verified',
  'failure-source-changed',
] as const

export const RESUME_COMMITTED_POINTS: readonly string[] = [
  'acceptance-published',
  'acceptance-referenced',
  'acceptance-journal-failed',
  'verify-failed',
  'rollback-retired',
  'rollback-pointer-restored',
]

export const RESUME_POINTS: readonly string[] = [
  ...RESUME_ORDINARY_POINTS,
  'acceptance-unpublished',
  ...RESUME_COMMITTED_POINTS,
]

export const POSTGRESQL_RESUME_POINTS: readonly string[] = [
  'phase-frozen',
  'run-returned',
  'acceptance-published',
]

export const BRIDGE_RELEASE_TAGS: readonly string[] = releasedPostgresqlSources.map((r) => r.tag)
