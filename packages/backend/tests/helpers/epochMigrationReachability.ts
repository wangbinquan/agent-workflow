import {
  BACKEND_PREFIX,
  createGateCorpus,
  loadedFiles,
  unique,
  type GateCorpus,
} from '../architecture/rfc294Gates'
import type { SourceUnit } from '../architecture/census'
export const EPOCH2_RUNTIME_ENTRIES = [
  BACKEND_PREFIX + 'bootstrap/daemonStart.ts',
  BACKEND_PREFIX + 'bootstrap/standalone.ts',
  BACKEND_PREFIX + 'bootstrap/crewstation.ts',
  BACKEND_PREFIX + 'bootstrap/maintenanceWorkerGraph.ts',
]
/** RFC-739: the command line and the deployment it selects. They may load the converter, but only when a command needs it. */
export const EPOCH2_COMMAND_ENTRIES = [
  BACKEND_PREFIX + 'main.ts',
  BACKEND_PREFIX + 'bootstrap/deployment.ts',
]
/** Erased type imports describe ports; every executable import shape is traversed. */
export function executableReachability(units: readonly SourceUnit[], entries: readonly string[]) {
  const corpus = createGateCorpus(units)
  return { corpus, reachable: loadedFiles(corpus, entries) }
}
/** What is loaded together with the entries: every import that runs with its module, not an `import()` made later on. */
export function startReachability(units: readonly SourceUnit[], entries: readonly string[]) {
  const corpus = createGateCorpus(units)
  const reachable = new Set(entries)
  for (const path of reachable)
    for (const edge of corpus.imports.get(path) ?? [])
      if (
        edge.kind === 'value' &&
        edge.syntax !== 'dynamic-import' &&
        corpus.byPath.has(edge.target)
      )
        reachable.add(edge.target)
  return { corpus, reachable }
}
/** Where a file outside a part of the tree loads a file of that part with `import()`, as `from -> target` below `src/`. */
export function laterLoads(corpus: GateCorpus, isPart: (path: string) => boolean): string[] {
  const short = (path: string) => path.slice(BACKEND_PREFIX.length)
  return unique(
    corpus.edges
      .filter(
        (edge) =>
          edge.syntax === 'dynamic-import' && isPart(edge.target) && !isPart(edge.from.path),
      )
      .map((edge) => `${short(edge.from.path)} -> ${short(edge.target)}`),
  )
}
