// RFC-175 (§2e) — in-process agent-launch identity reservation.
//
// A single-agent launch resolves an agent id, then materializes a worktree and
// INSERTs the task in separate steps. Without a guard, the agent can be
// deleted+recreated (new id, same name) or renamed in that window — the runtime
// resolves the agent by NAME from the frozen snapshot, so it would run the
// REPLACEMENT while the task recorded the original id (an ABA).
//
// The daemon is a single flock-guarded process (see cli/start.ts), so an
// in-process reservation is sufficient — no durable store, no crash cleanup (a
// crash restarts the process, clearing the map, and the half-materialized
// worktree falls to the existing interrupted/GC handling, not a new surface).
//
// REFERENCE-COUNTED (not a naive set): the id is SHARED by concurrent launches
// of the same agent (unlike `materializingSpaces`, keyed by a unique task id).
// If one launch released the key while another was still materializing, the
// window would reopen — so the key is removed only when the LAST holder
// releases. Agent delete refuses (`agent-launching` 409, `agentPersistenceSemantics.ts`)
// while any launch holds the agent's id.
//
// RFC-706 (RFC-294 S20): the table is one application's, not the module's. The application's resource-catalog bundle
// builds one with `createAgentLaunchReservation()` and hands the same instance to the agent delete check and to
// TaskExecution's single-agent launch arm (a launch and a delete only meet on the same application's database).

/** The in-flight single-agent launches of one application, keyed by agent id. */
export interface AgentLaunchReservation {
  /** Register one in-flight launch of `agentId`. Pair with `release` in a `finally`. */
  acquire(agentId: string): void
  /** Release one in-flight launch of `agentId`; the id is dropped when the count hits 0. */
  release(agentId: string): void
  /** True while at least one launch holds `agentId` (delete must refuse). */
  isLaunching(agentId: string): boolean
}

export function createAgentLaunchReservation(): AgentLaunchReservation {
  /** agent id → number of in-flight launches currently holding it. */
  const launchingAgentIds = new Map<string, number>()
  return {
    acquire(agentId: string): void {
      launchingAgentIds.set(agentId, (launchingAgentIds.get(agentId) ?? 0) + 1)
    },
    release(agentId: string): void {
      const n = launchingAgentIds.get(agentId)
      if (n === undefined) return
      if (n <= 1) launchingAgentIds.delete(agentId)
      else launchingAgentIds.set(agentId, n - 1)
    },
    isLaunching(agentId: string): boolean {
      return (launchingAgentIds.get(agentId) ?? 0) > 0
    },
  }
}
