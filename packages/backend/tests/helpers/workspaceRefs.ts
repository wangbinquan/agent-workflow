// RFC-726: tests stand where Source Control or a row mapper would — they mint workspace and repository references from
// literal paths through the module's codec (the brand is type-only; the value is the path as given).
import { join } from 'node:path'

import type { WorkspaceLocations } from '@/modules/source-control/public/participants'
import { boundWorkspaceRef, type RepositoryRef } from '@/modules/source-control/public/types'
import type { NativeIsoHandle } from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'
import type { IsoHandle } from '@/modules/task-execution/application/ports/isolationHandle'

export const wsRef = boundWorkspaceRef
/** RFC-727: production carries a repository reference in its stored spelling, so the codec has no bound repository
 * decoder; a test that stands where a row mapper would mints a bound one from its literal path here. */
export const repoRef = (value: string): RepositoryRef => value as RepositoryRef

/**
 * RFC-727: a handle built straight from Source Control's native isolation (`createNodeIso`, `rebuildIsoHandle`) seen as
 * the engine's — the same object: the engine's handle carries the same paths as branded references, as Source
 * Control's local adapter hands them out at its port.
 */
export const engineIsoHandle = (handle: NativeIsoHandle): IsoHandle => handle as IsoHandle

/**
 * RFC-733: a location participant for a test that runs the task-image handlers on a directory of this host: every
 * reference names a file of the one volume `owner`, under the host path it already spells.
 */
export const hostDirectoryVolume = (owner: string): WorkspaceLocations => ({
  resolve: (reference, relative) => ({
    kind: 'volume',
    owner,
    path: relative === undefined ? (reference ?? '') : join(reference ?? '', relative),
    relative: relative ?? '',
  }),
  reference: (_owner, path) => wsRef(path),
})
