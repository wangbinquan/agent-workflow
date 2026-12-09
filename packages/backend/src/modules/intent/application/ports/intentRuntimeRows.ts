// RFC-666 (RFC-294 S17 batch 10) — the runtime registry rows intent resolves a turn's runtime from and lists as its
// runtime inventory. Runtime Management owns `runtimes` and implements this port (`createRuntimeProfileRows`); intent owns
// the port (a consumer-owned SPI) and binds it to its persistence's handle. Bootstrap hands the factory over; the built-in
// fallbacks, the config-dir defaults and the projection stay with intent.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { IntentResolvedRuntime } from './intentAuxiliaryQueries'

/** One runtime registry row (aliased columns; booleans and integers decoded). */
export interface IntentRuntimeRow {
  readonly id: string
  readonly name: string
  readonly probeFence: number
  readonly protocol: IntentResolvedRuntime['protocol']
  readonly binaryPath: string | null
  readonly enabled: boolean
  readonly model: string | null
  readonly variant: string | null
  readonly temperature: number | null
  readonly steps: number | null
  readonly maxSteps: number | null
  readonly isSandbox: boolean
  readonly configDirEnv: string | null
  readonly configDirName: string | null
  readonly extraArgsJson: string | null
}

export interface IntentRuntimeRows {
  /** The runtime with this name, or null. */
  byName(name: string): Promise<IntentRuntimeRow | null>
  /** Every runtime, ordered by name. */
  listByName(): Promise<readonly IntentRuntimeRow[]>
}

export type IntentRuntimeRowsFactory = (db: PersistenceDb) => IntentRuntimeRows
