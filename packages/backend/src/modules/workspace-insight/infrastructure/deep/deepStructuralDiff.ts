// RFC-083 PR-E — deep-mode orchestrator: probe → run indexer → parse SCIP →
// precise reverse-reference impact, AUGMENTING the already-computed baseline
// (keeps its files/dependencyChanges/summary; replaces impact with 'extracted').
//
// On ANY failure it throws DeepUnavailableError(reason); the service-layer catch
// stamps engine='baseline' + degradedReason so the view degrades cleanly to the
// heuristic baseline. v1 runs ONE indexer (the first available for the changed
// languages) — sufficient for the common single-language diff; multi-language
// merging is a follow-up.

import type { StructuralDiff } from '@agent-workflow/shared'
import type { WorkspaceIndexTarget } from '@/modules/source-control/public/types'
import type { DeepDeps, ScipIndexAnswers } from '../../application/ports/structuralDeepIndexing'
import { preciseImpactFromBaseline } from '../../domain/deep/deepImpact'
import {
  DeepUnavailableError,
  type DeepDegradedReason,
  type IndexerRunResult,
} from '../../domain/deep/deepIndexing'
import {
  INDEXER_SPECS,
  indexersForFiles,
  type DeepIndexerOverrides,
  type IndexerProbe,
  type IndexerSpec,
} from '../../domain/deep/indexers'
import { mergeScipGraphs, parseScip, ScipParseError, type ScipGraph } from '../../domain/deep/scip'
import { probeIndexer as defaultProbe } from './indexerProbe'
import { runIndexer as defaultRun } from './indexerRunner'

/** Injection seams for tests (stub probe / run, no real indexer); production passes none. RFC-730: they moved here from
 *  the application port with the host path the run is handed (the opaque target, interpreted by the launch). */
export interface DeepIndexerSeams {
  probeIndexer?: (spec: IndexerSpec, overrides?: DeepIndexerOverrides) => Promise<IndexerProbe>
  runIndexer?: (opts: {
    spec: IndexerSpec
    bin: string
    worktreePath: string
    timeoutMs: number
  }) => Promise<IndexerRunResult>
}

/** RFC-547: `daemonCache` is the composed module's index cache (shared with code intel); a caller's own cache wins. */
export async function computeDeepStructuralDiff(
  args: {
    baseline: StructuralDiff
    indexTarget: WorkspaceIndexTarget
    deps: DeepDeps & DeepIndexerSeams
  },
  daemonCache: ScipIndexAnswers,
): Promise<StructuralDiff> {
  const { baseline, indexTarget, deps } = args
  // The one place the opaque target is interpreted: the indexer process runs in it.
  const worktreePath: string = indexTarget
  const probe = deps.probeIndexer ?? defaultProbe
  const run = deps.runIndexer ?? defaultRun
  const cfg = deps.deepCfg

  const needed = indexersForFiles(baseline.files.map((f) => f.filePath))
  if (needed.length === 0) {
    throw new DeepUnavailableError('indexer-missing', 'no indexer covers the changed languages')
  }

  // RFC-258 (P1-2) — cache-backed path: one graph per (snapshot, indexer),
  // shared with code-intel. Only taken when the caller identifies the scope
  // AND no test seams are injected (the seams exercise the direct path).
  if (
    deps.cacheScope !== undefined &&
    deps.probeIndexer === undefined &&
    deps.runIndexer === undefined
  ) {
    const cache = deps.cacheScope.cache ?? daemonCache
    // RFC-725: the cache key is the selected content's snapshot identity; no local default (every caller that names a
    // cache scope passes it with the content it read).
    if (deps.snapshot === undefined)
      throw new DeepUnavailableError(
        'build-failed',
        'the cache scope needs the content snapshot digest',
      )
    const snapshot = await deps.snapshot()
    const graphs: ScipGraph[] = []
    let lastReason: DeepDegradedReason = 'indexer-missing'
    let anyAvailable = false
    for (const id of needed) {
      const answer = await cache.get({
        taskId: deps.cacheScope.taskId,
        repoKey: deps.cacheScope.repoKey,
        snapshot,
        indexerId: id,
        indexTarget,
      })
      if (answer.ok) {
        anyAvailable = true
        graphs.push(answer.graph)
      } else if (answer.reason !== 'indexer-missing' && answer.reason !== 'indexer-cooldown') {
        anyAvailable = true
        lastReason = answer.reason as DeepDegradedReason
      }
    }
    if (graphs.length === 0) {
      throw new DeepUnavailableError(
        anyAvailable ? lastReason : 'indexer-missing',
        anyAvailable ? 'all available indexers failed' : 'no SCIP indexer installed',
      )
    }
    const impact = preciseImpactFromBaseline(mergeScipGraphs(graphs), baseline.files)
    return { ...baseline, engine: 'deep', impact, degradedReason: undefined }
  }

  // Run EVERY available indexer the changed languages need (a diff can span
  // multiple languages) and merge their SCIP graphs. Usable if at least one
  // available indexer produced a parseable index.
  const graphs: ScipGraph[] = []
  let anyAvailable = false
  let lastReason: DeepDegradedReason = 'indexer-missing'
  for (const id of needed) {
    const spec = INDEXER_SPECS[id]
    const p = await probe(spec, cfg?.overrides)
    if (!p.available) continue
    anyAvailable = true
    const result = await run({
      spec,
      bin: p.bin,
      worktreePath,
      timeoutMs: cfg?.timeoutMs ?? spec.timeoutMs,
    })
    if (!result.ok || result.scipBytes === undefined) {
      lastReason = result.reason ?? 'build-failed'
      continue
    }
    try {
      graphs.push(parseScip(result.scipBytes))
    } catch (e) {
      lastReason = e instanceof ScipParseError ? 'scip-parse-error' : 'build-failed'
    }
  }
  if (!anyAvailable) {
    throw new DeepUnavailableError(
      'indexer-missing',
      'no SCIP indexer installed for these languages',
    )
  }
  if (graphs.length === 0) {
    // Indexer(s) present but none produced a usable index (build/parse failed).
    throw new DeepUnavailableError(lastReason, 'all available indexers failed')
  }

  const impact = preciseImpactFromBaseline(mergeScipGraphs(graphs), baseline.files)
  return { ...baseline, engine: 'deep', impact, degradedReason: undefined }
}
