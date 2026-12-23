// RFC-370: importing pure isolation addresses must not re-enter the SC query selector.
import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as leaf from '@/modules/source-control/infrastructure/local/isolationReferences'
import * as native from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { selectRepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import { createFileRepositoryWorkspaceReadQueries } from '@/modules/source-control/composition'
import type { WorkspaceRef } from '@/modules/source-control/public/types'

test('native isolation addresses retain one shared leaf function identity', () => {
  expect(native.isoKeyOf).toBe(leaf.isoKeyOf)
  // RFC-735: nobody takes the path from the native file any more, so it holds neither a copy nor a second name of it.
  expect(typeof leaf.isoWorktreePathFor).toBe('function')
  expect('isoWorktreePathFor' in native).toBe(false)
})

test('the real selected native reader preserves persisted generation and pre-column fallback references', async () => {
  const storageRootRef = join(tmpdir(), 'aw-rfc370-reference-only')
  // RFC-725: the storage root is the selection's, given at construction.
  const queries = selectRepositoryWorkspaceReadQueries(
    createFileRepositoryWorkspaceReadQueries({ appHome: storageRootRef }),
  )
  const taskId = 'task-中文'
  for (const entry of [
    {
      persistedWorkspaceRef: join(storageRootRef, 'iso', taskId, 'old-key-3'),
      nodeRunId: 'retry-row',
      expectedKey: 'old-key-3',
    },
    { persistedWorkspaceRef: null, nodeRunId: 'original-row', expectedKey: 'original-row' },
    // RFC-727: a stored empty root decodes to `null` before it reaches the port (`workspaceRefFromStored`); the reader
    // still answers the raw empty reference as it always did.
    { persistedWorkspaceRef: '', nodeRunId: 'legacy-row', expectedKey: 'legacy-row' },
  ]) {
    expect<unknown>(
      await queries.isolationRoot({
        taskId,
        nodeRunId: entry.nodeRunId,
        persistedWorkspaceRef: entry.persistedWorkspaceRef as WorkspaceRef | null,
      }),
    ).toBe(join(storageRootRef, 'iso', taskId, entry.expectedKey))
  }
})
