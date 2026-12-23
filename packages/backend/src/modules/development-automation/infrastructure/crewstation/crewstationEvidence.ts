import { isAbsolute, join, posix } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { HostedObjectPublications } from '@/platform/content/hostedObjectPublications'
import type { CrewStationStreamObjectStorage } from '@/platform/crewstation/objectStorage'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import type { WorkspaceLocations } from '@/modules/source-control/public/participants'
import { workspaceRefFromStored } from '@/modules/source-control/public/types'
import { createDevelopmentObjectIndex } from './objectIndex'
import { createCrewStationEvidenceArtifacts, assertEvidenceRelativePath } from './evidenceArtifacts'
import { inspectEvidenceFile, scanEvidenceTree } from '../local/evidenceFileFacts'

export function composeCrewStationDevelopmentEvidence(input: {
  readonly db: PersistenceDb
  readonly objects: CrewStationStreamObjectStorage
  readonly publications: HostedObjectPublications
  readonly helper: WorkspaceHelper
  /** RFC-733: Source Control's interpretation of references (it replaced the `locate` / `reference` closures). */
  readonly locations: WorkspaceLocations
  readonly openFile: (ref: string) => Promise<ReadableStream<Uint8Array>>
  readonly writeFile: (
    ref: string,
    stream: ReadableStream<Uint8Array>,
    facts: { size: number; sha256: string },
  ) => Promise<void>
}) {
  // The evidence port carries references as strings; what one names is Source Control's to say: a file of a task volume,
  // or a path of this host (HTTP upload staging only; persistent application paths are opaque references).
  const locationOf = (reference: string) =>
    input.locations.resolve(workspaceRefFromStored(reference))
  const selected = createCrewStationEvidenceArtifacts({
    objects: input.objects,
    index: createDevelopmentObjectIndex(input),
    publications: input.publications,
    files: {
      async inspect(reference) {
        const source = locationOf(reference)
        if (source.kind === 'host') {
          if (!isAbsolute(source.path)) throw new Error('hosted-evidence-source-reference-required')
          return {
            ...(await inspectEvidenceFile(source.path)),
            open: () => Bun.file(source.path).stream(),
          }
        }
        const facts = await input.helper.call<{ size: number; sha256: string }>(
          source.owner,
          'evidence-files',
          { method: 'inspect', path: source.path },
        )
        return { ...facts, open: () => input.openFile(reference) }
      },
      async scan(root, budget) {
        const source = locationOf(root)
        if (source.kind === 'host') {
          if (!isAbsolute(source.path)) throw new Error('hosted-evidence-source-reference-required')
          return scanEvidenceTree(source.path, budget)
        }
        const files = await input.helper.call<
          { relativePath: string; reference: string; size: number }[]
        >(source.owner, 'evidence-files', {
          method: 'scan',
          path: source.path,
          budget,
        })
        return files.map((file) => ({
          ...file,
          reference: input.locations.reference(source.owner, file.reference),
        }))
      },
      write: input.writeFile,
      join(root, relativePath) {
        assertEvidenceRelativePath(relativePath)
        const target = locationOf(root)
        return target.kind === 'host'
          ? join(target.path, relativePath)
          : input.locations.reference(target.owner, posix.join(target.path, relativePath))
      },
    },
  })
  return {
    evidenceArtifacts: selected.artifacts,
    evidenceDocumentCommands: selected.documents,
  }
}
