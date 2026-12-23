// RFC-633 D6, RFC-733 — the statistics read Worker's entry root. The Worker is run observability's; this root hands it
// the live schema its connection is bound to, which only bootstrap composes. An extra entry of the single binary
// (`statisticsReadWorkerPath.ts`); its import graph is locked by rfc633-statistics-read-worker-entry.test.ts. Nothing
// imports it: its top-level code runs the Worker.
import { runStatisticsReadWorker } from '@/modules/run-observability/composition/statisticsReadWorker'
import { persistenceSchemaBinding } from './persistenceSchema'

runStatisticsReadWorker(persistenceSchemaBinding)
