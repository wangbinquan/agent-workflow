// RFC-389 — side-effect-free entry paths; safe to import from the main thread.
import { workerEntry } from '@/platform/execution/workerEntry'

export const MAINTENANCE_WORKER_ENTRY = workerEntry({
  compiled: './bootstrap/maintenanceWorker.ts',
  source: new URL('./maintenanceWorker.ts', import.meta.url),
})
