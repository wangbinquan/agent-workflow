import type { ScriptLanguage } from '@agent-workflow/shared'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { ScriptEnvironmentLimits } from '../../domain/scriptEnvironments'

/** What the installer writes beside an environment and every run that uses it renews. */
export interface ScriptEnvironmentRecord {
  readonly specs: readonly string[]
  readonly lastUsedAt: number
}

/** One directory of `<home>/script-envs/<language>/`, under the name it has now. */
export interface ScriptEnvironmentDirectory {
  readonly language: ScriptLanguage
  readonly name: string
  /** Where it lies, for an administrator who has to look. */
  readonly path: string
  /** Null without a readable record. */
  record(): Promise<ScriptEnvironmentRecord | null>
  /** When the directory or its record last changed; null when it is gone. */
  lastChangedAt(): Promise<number | null>
  /** The same directory under another name; null when it is gone or the name is taken. */
  rename(name: string): Promise<ScriptEnvironmentDirectory | null>
  remove(): Promise<void>
}

/** The machine's dependency environments of script nodes. A deployment that keeps none on its machine lists none. */
export interface ScriptEnvironmentFiles {
  list(): Promise<readonly ScriptEnvironmentDirectory[]>
}

export interface ScriptEnvironmentUse {
  /** The environments that runs which have not ended were started with. */
  hashesInUse(): Promise<ReadonlySet<string>>
}

export interface ScriptEnvironmentGcReceipt {
  readonly removed: number
  /** RFC-747: the first directory that had to go and could not be deleted. */
  readonly failure?: MaintenancePieceFailure
}

/** The last step of the `worktreeGc` job. */
export interface ScriptEnvironmentGcCommand {
  /** Deletes at most ten directories; as long as it deletes any there may be more. */
  runSlice(limits: ScriptEnvironmentLimits): Promise<ScriptEnvironmentGcReceipt>
}
