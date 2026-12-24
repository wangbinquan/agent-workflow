import type {
  PortArtifactArchiveRequest,
  PortArtifactContentEffects,
  PortArtifactOperations,
  PortArtifactReadRequest,
} from '../application/ports/portArtifactContent'
import {
  archivePortArtifactPolicy,
  readPortArtifactPolicy,
  requirePortArtifactContentEffects,
  runPortArtifactPolicy,
} from '../application/portArtifacts'
import { createFilePortArtifactContent } from '../infrastructure/local/filePortArtifactContent'
/** RFC-526: the standalone selection's port artifact content — local archive files under an app home. */
export { createFilePortArtifactContent }

/** RFC-526: the caller's port artifact content (standalone: `createFilePortArtifactContent(appHome)`; no IO here). */
export function composePortArtifactOperations(
  content: PortArtifactContentEffects,
): PortArtifactOperations {
  requirePortArtifactContentEffects(content)
  return Object.freeze({
    async archive(request: PortArtifactArchiveRequest) {
      return await runPortArtifactPolicy(archivePortArtifactPolicy(content, request))
    },
    async read(request: PortArtifactReadRequest) {
      return await runPortArtifactPolicy(readPortArtifactPolicy(content, request))
    },
  })
}
