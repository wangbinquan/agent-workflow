// RFC-616 / RFC-630 — the stage keys of a workgroup unit: its leader, each member, and every human
// member folded into one for a viewer without per-person detail. RFC-633: kept in the domain so the
// statistics' SQL (read in a Worker on SQLite) names them without loading the in-memory engine.

import type { WorkgroupMode } from '@agent-workflow/shared'

export const LEADER_STAGE = 'leader'
/** Per-person detail hidden: every human member is folded into this row. */
export const HUMANS_STAGE = 'member-human'
export const memberStage = (memberId: string) => `member:${memberId}`

/** Only leader dispatch has a leader: the other modes store one at most, and never run it. */
export const isLed = (mode: WorkgroupMode | null | undefined): boolean => mode === 'leader_worker'
