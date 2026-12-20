// RFC-725 (RFC-294 W5 step two, upper half) — the hosted port-artifact and task-deletion adapters reach their workspace
// through Source Control's location participant (`createHostedWorkspaceLocations`) instead of the `locate` closure that
// bootstrap used to hand them.
//
// Why this file exists (design gate N4): nothing drove these two hosted adapters directly. For a fixed set of references —
// a volume root, a sub-path, a child's isolation volume, a native path and the unbound `''` — every helper and API request
// and every outcome (value or error name, code and message) must equal the transcript recorded on HEAD 8c08586e1 with the
// `locate` closure (`fixtures/rfc725-hosted-workspace-adapters.json`, the design gate's probe output).
import { expect, test } from 'bun:test'
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { createHostedPortArtifactContent } from '@/modules/task-execution/infrastructure/crewstation/portArtifactContent'
import { createHostedTaskDeletionContent } from '@/modules/task-execution/infrastructure/crewstation/taskDeletionContent'
import recorded from './fixtures/rfc725-hosted-workspace-adapters.json'

const REFS = [
  'cs-workspace:01JR725HOSTED000000000000/',
  'cs-workspace:01JR725HOSTED000000000000/sub/dir',
  'cs-workspace:01JR725PARENT000000000000/child-iso',
  '/abs/native/worktree',
  '',
]

test('hosted port artifacts and task deletion send the same requests and give the same outcomes as on HEAD', async () => {
  const calls: unknown[] = []
  const helper = {
    call: async (taskId: string, operation: string, value: unknown) => {
      calls.push(['helper.call', taskId, operation, value])
      if (operation === 'file-info') return { size: 7, linkTarget: null }
      if (operation === 'exists') return true
      return null
    },
  }
  const api = {
    readFile: async (businessTaskId: string, request: unknown) => {
      calls.push(['api.readFile', businessTaskId, request])
      return {
        contentBase64: Buffer.from('payload').toString('base64'),
        version: 'v1',
        nextOffset: null,
      }
    },
  }
  const workspace = {
    open: async (taskId: string) => {
      calls.push(['workspace.open', taskId])
      return { businessTaskId: `biz-${taskId}` }
    },
  }
  const workspaces = {
    find: async (taskId: string) => {
      calls.push(['workspaces.find', taskId])
      return { businessTaskId: `biz-${taskId}` }
    },
    close: async (taskId: string) => {
      calls.push(['workspaces.close', taskId])
      return true
    },
  }
  const locations = createHostedWorkspaceLocations()
  const content = createHostedPortArtifactContent({
    db: {} as never,
    fence: {} as never,
    api: api as never,
    objects: {} as never,
    publications: {} as never,
    helper: helper as never,
    workspace,
    locations,
  })
  const deletion = createHostedTaskDeletionContent({
    helper: helper as never,
    workspaces,
    locations,
  })
  const outcome = async (run: () => unknown) => {
    try {
      const value = await run()
      return {
        value: value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : (value ?? null),
      }
    } catch (error) {
      const failure = error as { name?: string; code?: string; message?: string }
      return { error: { name: failure.name, code: failure.code ?? null, message: failure.message } }
    }
  }
  const transcript: Record<string, unknown> = {}
  for (const workspaceRef of REFS) {
    const source = { workspaceRef, relativePath: 'out/file.txt' }
    for (const [name, run] of [
      ['size', () => content.size(source)],
      ['linkTarget', () => content.linkTarget(source)],
      ['existsWorkspace', () => content.existsWorkspace(source)],
      ['readWorkspace', () => content.readWorkspace(source)],
      ['readPrefix', () => content.readPrefix(source, 3)],
      [
        'deletion.directories',
        () => deletion.directories('task-x', storedWorkspaceRef(workspaceRef)),
      ],
      ['deletion.removeIfPresent', () => deletion.removeIfPresent(workspaceRef)],
    ] as const) {
      calls.length = 0
      const result = await outcome(run as () => unknown)
      transcript[`${JSON.stringify(workspaceRef)} ${name}`] = { result, calls: [...calls] }
    }
  }
  expect(Object.keys(transcript)).toHaveLength(35)
  expect(JSON.parse(JSON.stringify(transcript))).toEqual(recorded)
})
