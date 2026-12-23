// The six epoch-1 tables without a live feature (RFC-349 D9): a conversion reads them into the archive and the target
// database has no table for them. They are spelled out here, not derived from the contract, so that a seventh table
// cannot leave unnoticed.
export const ARCHIVE_ONLY_TABLES = [
  'code_artifacts',
  'code_fix_attempts',
  'code_mr_leases',
  'code_produced_mrs',
  'code_publish_intents',
  'code_work_observations',
] as const
