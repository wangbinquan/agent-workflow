// RFC-665 (RFC-294 S17 batch 9) — system operations owns `maintenance_state` (development-automation → system-operations
// is not an offered edge). Development automation keeps its cutover phase and its migration report there through this
// port; bootstrap binds system operations' store on the root handle (`createMaintenanceStateStore`). The keys, the value
// encoding and what a missing or broken value means stay here.
export interface DevelopmentMaintenanceState {
  /** The value under `key`, or null when there is no row. */
  readState(key: string): Promise<string | null>
  /** Upsert `key`. */
  writeState(key: string, value: string, now: number): Promise<void>
}
