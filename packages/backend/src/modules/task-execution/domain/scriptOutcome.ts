import type { ScriptFailureCode } from '@agent-workflow/shared'

/** How the process of a script ended, wherever it ran. */
export type ScriptProcessOutcome =
  | 'exited'
  | 'spawn-failed'
  | 'timeout'
  | 'aborted'
  /** The process goes on without this service; the next one adopts it. */
  | 'detached'
  | 'child-unkillable'
  | 'unreaped'

/** Map a process outcome onto the script failure vocabulary. */
export function classifyScriptOutcome(result: {
  readonly outcome: ScriptProcessOutcome
  readonly exitCode: number | null
}): ScriptFailureCode | null {
  switch (result.outcome) {
    case 'timeout':
      return 'script-timeout'
    case 'spawn-failed':
      return 'script-spawn-failed'
    case 'aborted':
    case 'detached':
      // A cancel is not a failure of the script; the caller writes `canceled`.
      return null
    case 'child-unkillable':
    case 'unreaped':
      // impl-gate (Codex 6): a surviving descendant holding the pipes open is
      // never a success, even when the parent exited 0 — output may be
      // truncated and something is still running in the worktree.
      return 'script-process-left-running'
    case 'exited':
      return result.exitCode === 0 ? null : 'script-nonzero-exit'
  }
}
