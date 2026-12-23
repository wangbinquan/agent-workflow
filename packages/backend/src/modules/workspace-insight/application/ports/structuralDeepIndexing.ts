// RFC-453 — the deep (SCIP) indexing the structural-diff and code-intel use cases run on. The implementation
// probes and spawns external indexers, so it lives in `infrastructure/deep` and is bound by `composition`; the
// application layer only names these shapes.
//
// RFC-730 (RFC-294 W4-E5 step one): the application layer holds no host path — the content hands it an opaque indexer
// target (Source Control's `WorkspaceIndexTarget`, interpreted only by the indexer launch in `infrastructure/deep`) and a
// snapshot identity the index cache is keyed by (`WorkspaceContentSnapshotRef`). The probe / run injection seams of the
// tests are the infrastructure's (`DeepIndexerSeams`).

import type { StructuralDiff } from '@agent-workflow/shared'
import type {
  WorkspaceContentSnapshotRef,
  WorkspaceIndexTarget,
} from '@/modules/source-control/public/types'
import type { ResolvedDeepConfig } from '../../domain/deep/deepIndexing'
import type { IndexerId } from '../../domain/deep/indexers'
import type { ScipGraph } from '../../domain/deep/scip'

export type IndexAnswer = { ok: true; graph: ScipGraph } | { ok: false; reason: string }

/** The daemon-scoped SCIP index cache of the click path (`ScipIndexCache`): one graph per repo snapshot and indexer. */
export interface ScipIndexAnswers {
  get(q: {
    taskId: string
    repoKey: string
    snapshot: WorkspaceContentSnapshotRef
    indexerId: IndexerId
    indexTarget: WorkspaceIndexTarget
  }): Promise<IndexAnswer>
}

export interface DeepDeps {
  deepCfg?: ResolvedDeepConfig
  /** RFC-258 (impl-gate P1-2) — reuse the click path's index cache so a deep
   *  structural diff and code-intel clicks share ONE indexer run per snapshot.
   *  Callers that can name the cache scope pass it; tests with injected
   *  probe/run seams keep the direct path. */
  cacheScope?: { taskId: string; repoKey: string; cache?: ScipIndexAnswers }
  /** RFC-370 §10 V16 — the selected content's snapshot identity (the cache key; RFC-730: the branded identity). RFC-725:
   *  required with `cacheScope` (no local default); the direct path does not read it. */
  snapshot?: () => Promise<WorkspaceContentSnapshotRef>
}

export interface StructuralDeepIndexing {
  /** RFC-083 PR-E — upgrade a baseline's impact with SCIP-resolved callers; throws `DeepUnavailableError`. */
  computeDeepStructuralDiff(args: {
    baseline: StructuralDiff
    indexTarget: WorkspaceIndexTarget
    deps: DeepDeps
  }): Promise<StructuralDiff>
  /** The daemon-scoped index cache — read at each call, so a reset cache is the one served next. */
  indexCache(): ScipIndexAnswers
}
