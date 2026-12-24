import { createGateCorpus, loadedFiles, BACKEND_PREFIX } from '../architecture/rfc294Gates'
import type { SourceUnit } from '../architecture/census'
export const EPOCH2_RUNTIME_ENTRIES = [
  BACKEND_PREFIX + 'bootstrap/daemonStart.ts',
  BACKEND_PREFIX + 'bootstrap/standalone.ts',
  BACKEND_PREFIX + 'bootstrap/crewstation.ts',
  BACKEND_PREFIX + 'bootstrap/maintenanceWorkerGraph.ts',
]
/** Erased type imports describe ports; every executable import shape is traversed. */
export function executableReachability(units: readonly SourceUnit[], entries: readonly string[]) {
  const corpus = createGateCorpus(units)
  return { corpus, reachable: loadedFiles(corpus, entries) }
}
