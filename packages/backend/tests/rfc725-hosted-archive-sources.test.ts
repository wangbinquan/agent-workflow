// RFC-725 (RFC-294 W5 step two, upper half) — the hosted task archive sources route each task's run and log files to the
// owner of its workspace volume and build the file references through Source Control's location participant
// (`createHostedWorkspaceLocations`) instead of the `locate` / `reference` closures the hosted root used to hand them.
//
// Why this file exists (implementation gate S2): no test drove the archive sources' owner routing or file references, so
// a wrong owner or a wrong reference survived every suite. For a fixed set of task workspaces — a child inheriting its
// parent's volume, an own volume, a volume root, the unbound `''`, a native path, a malformed reference, a vanished
// owner and a missing task — every helper / workspace / file request and every outcome must equal the transcript recorded
// on HEAD eaf818008 with the closures (`fixtures/rfc725-hosted-archive-sources.json`, per engine).
import { expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { patchTaskFixture } from './helpers/model'
import { seedTask } from './helpers/questionDispatchFixture'
import { createHostedTaskArchiveSources } from '@/modules/task-execution/infrastructure/crewstation/taskArchiveSources'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import recorded from './fixtures/rfc725-hosted-archive-sources.json'

const TASKS: Array<[string, string | null]> = [
  ['arch-inherit', 'cs-workspace:01JR725PARENT0000000000000/worktrees/child'],
  ['arch-own', 'cs-workspace:arch-own/worktrees/arch-own'],
  ['arch-root', 'cs-workspace:arch-root/'],
  ['arch-unbound', ''],
  ['arch-native', '/abs/native/worktree'],
  ['arch-malformed', 'cs-workspace:/bad'],
  ['arch-gone', 'cs-workspace:gone-owner/worktrees/x'],
  ['arch-missing', null],
]

describeEachProvider('RFC-725 hosted archive sources', (h) => {
  test('owner routing and file references equal HEAD for every kind of task workspace', async () => {
    for (const [id, worktreePath] of TASKS) {
      if (worktreePath === null) continue
      await seedTask(h.db, id)
      await patchTaskFixture(h.db, { id }, { worktreePath })
    }
    const calls: unknown[] = []
    const sources = createHostedTaskArchiveSources({
      db: h.db,
      objects: {
        open: () => {
          throw new Error('no objects')
        },
      } as never,
      helper: {
        call: async (owner: string, operation: string, value: unknown) => {
          calls.push(['helper.call', owner, operation, value])
          return { exists: true, files: [{ path: 'node/prompt.md', size: 3, sha256: 'abc' }] }
        },
      } as never,
      workspaces: {
        find: async (owner: string) => {
          calls.push(['find', owner])
          return owner === 'gone-owner' ? null : { owner }
        },
      },
      openFile: async (reference: string) => {
        calls.push(['openFile', reference])
        return new Blob(['abc']).stream()
      },
      reviewFiles: async () => [],
      eventFiles: async () => [],
      locations: createHostedWorkspaceLocations(),
    })
    const out: Record<string, unknown> = {}
    for (const [id] of TASKS)
      for (const kind of ['runs', 'logs'] as const) {
        calls.length = 0
        try {
          const files = await sources.snapshot(kind, id)
          for (const file of files) await file.open()
          out[`${id} ${kind}`] = {
            files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
            calls: [...calls],
          }
        } catch (error) {
          out[`${id} ${kind}`] = { error: (error as Error).message, calls: [...calls] }
        }
      }
    expect(Object.keys(out)).toHaveLength(16)
    const expected = (recorded as Record<string, unknown>)[h.capabilities.provider]
    expect(expected).toBeDefined()
    expect(JSON.parse(JSON.stringify(out))).toEqual(expected)
  })
})
