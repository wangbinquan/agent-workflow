// RFC-730 (RFC-294 W4-E5 step one) — the change narrative's model run, offered to workspace-insight: one prompt in, the
// run's text (or why it did not finish) out. Workspace-insight no longer holds the system agent run family (its process
// and model handles, retained contents and workspace scopes): task execution runs the system agent of the narrative's
// purpose, re-binds the frozen runtime's binary, and retires what the run retained. The participant is offered by task
// execution (workspace-insight → task-execution is an offered edge), in the place of the family it consumed.

import type { FrozenSystemRuntime } from '@/modules/runtime-management/public/participants'
import type { Logger } from '@/platform/logging/logger'

export interface ChangeNarrativeRunRequest {
  readonly taskId: string
  /** The accepted generation's own attempt: a hosted execution is durable per attempt identity (RFC-370 F8). */
  readonly attempt: string
  readonly systemPrompt: string
  readonly prompt: string
  /** The runtime frozen through runtime-management's system runtime snapshot participant. */
  readonly runtime: FrozenSystemRuntime
  /** RFC-713: aborted when the application work admission closes (a provider switch's freeze, the daemon's shutdown). */
  readonly signal: AbortSignal
  /** The narrative's logger, also the run's (absent: the run family's own default). */
  readonly log?: Logger
}

export type ChangeNarrativeRunResult =
  | { readonly ok: true; readonly text: string }
  /** The run finished without `ok`: its status and the runtime's terminal error text — without one, the end of the
   *  process's error output (RFC-731); absent when there is neither. */
  | { readonly ok: false; readonly status: string; readonly resultError?: string }

export interface ChangeNarrativeRunParticipant {
  run(request: ChangeNarrativeRunRequest): Promise<ChangeNarrativeRunResult>
}
