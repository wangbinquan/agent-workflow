// RFC-111 PR-A — runtime driver registry + resolution.
//
// `getRuntimeDriver` is the factory (multica's Backend-factory pattern) that
// maps a frozen `node_runs.runtime` kind to its driver. Which kinds exist is the
// domain's fact (`domain/runtimeProfile.ts`); the DRIVERS table is keyed by it, so
// a kind without a driver, or a driver without a kind, does not compile.
//
// (RFC-143 deleted the old `resolveRuntime` pure fn — a hardcoded three-way with
// zero production callers; fresh-dispatch runtime selection flows through
// runtimeRegistry.resolveAgentRuntime, and resume/retry read the frozen
// node_runs.runtime.)

import { isKnownRuntimeKind, type RuntimeKind } from '../../domain/runtimeProfile'
import type { RuntimeDriver } from './types'
import { opencodeDriver } from './opencode/driver'
import { claudeCodeDriver } from './claudeCode/driver'

const DRIVERS: Record<RuntimeKind, RuntimeDriver> = {
  opencode: opencodeDriver,
  'claude-code': claudeCodeDriver,
}

/**
 * Look up the driver for a (frozen) runtime kind — EXECUTION paths
 * (spawn / probe / capture). RFC-282 C2（决策 13）: an unknown kind throws
 * loudly instead of silently running as opencode (a corrupt or future
 * runtime value used to be executed by the wrong driver with zero signal).
 * Read/display paths that must survive a dirty row use `tryGetRuntimeDriver`.
 */
export function getRuntimeDriver(kind: RuntimeKind): RuntimeDriver {
  // Ask the closed set, not the table: DRIVERS is an object, so names like `__proto__` are present on it.
  if (!isKnownRuntimeKind(kind)) {
    throw new Error(
      `unknown runtime kind '${String(kind)}' — no registered driver (RFC-282 决策 13)`,
    )
  }
  return DRIVERS[kind]
}

/** Read/display-path lookup: null for an unknown kind so one dirty DB row
 *  degrades that row instead of 500-ing the whole page (设计门 P2-1). */
export function tryGetRuntimeDriver(kind: string | null | undefined): RuntimeDriver | null {
  return kind != null && isKnownRuntimeKind(kind) ? DRIVERS[kind] : null
}

// ---------------------------------------------------------------------------
// RFC-282 C3 — the named external surface of the relocated opencode modules.
// Per design §4.2 this is deliberately NOT a barrel: each name is re-exported
// individually with its cycle argument. External code imports from HERE; deep
// imports are fenced by the A1 ESLint rule.
// ---------------------------------------------------------------------------

// Platform-owned claude flags (registry extraArgs validation).
export { CLAUDE_PLATFORM_OWNED_FLAGS } from './claudeCode/spawn'
// Startup-inventory run-root projection (the provider-neutral task read model
// supplies stored rows; only the in-flight file fallback remains here).
export { readSnapshotFromRunDir, runRootFor } from './opencode/inventory'
// Distiller session sweep failure marker (memory distill session view).
// RFC-367: the constant outlived its old home (the retired post-run distill
// SQLite walk). Its neutral definition lives in runtime-management's public
// types; this re-export keeps existing importers working.
// Frozen plugin runtime specifier projection used by startup inventory.
export { pluginFileSpec } from './opencode/pluginSpec'
