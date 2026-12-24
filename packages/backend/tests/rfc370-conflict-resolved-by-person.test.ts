// RFC-370 — a merge conflict the merge agent could not resolve waits for a person; once that one has resolved it, the
// task goes on to its end.
//
// Until 2026-12 that was true only for the nodes of the task itself. A git wrapper or a loop whose own merge a person
// had resolved was merged and never ended: the task waited for that person again, whatever was done. A conflict of a node
// inside a wrapper was merged past the wrapper into the task, and the wrapper waited just the same.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import { hostedDeployment, type HostedRestartService } from './helpers/hostedRestartScene'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartScene,
  type RestartSceneSpec,
} from './helpers/restartScene'
import {
  definition,
  edge,
  loopOver,
  outcomes,
  outputs,
  resolveByHand,
  twoWriters,
  untilMergeAgent,
} from './helpers/restartWorkflows'

const gitWrapper = (nodeIds: readonly string[]) => ({ id: 'wrapper', kind: 'wrapper-git', nodeIds })

/** `a` and `b` meet inside the wrapper, and `c` goes on with what both have written. */
const inside = (wrapper: ReturnType<typeof gitWrapper | typeof loopOver>): RestartSceneSpec => ({
  agents: { writer: {} },
  definition: (agent) =>
    definition({
      nodes: [
        ...['a', 'b'].map((id) => ({ id, kind: 'agent-single', ...agent('writer') })),
        { id: 'c', kind: 'agent-single', ...agent('writer'), promptTemplate: 'Do c {{a}} {{b}}' },
        wrapper,
      ],
      edges: [edge('a.summary', 'c.a'), edge('b.summary', 'c.b')],
    }),
})

describeEachProvider('RFC-370 a conflict that a person resolves', (harness) => {
  // One goes on in the same service, on the other the person comes back after a restart.
  for (const { deployment, restarted } of [
    { deployment: standaloneDeployment, restarted: false },
    { deployment: hostedDeployment, restarted: true },
  ] as const satisfies readonly { deployment: RestartDeployment; restarted: boolean }[])
    describe(`${deployment.name}, ${restarted ? 'after a restart' : 'in the same service'}`, () => {
      const scene = (spec: RestartSceneSpec, run: (f: RestartScene) => Promise<void>) =>
        withRestartScene(harness, deployment as RestartDeployment, spec, run)

      /** The merge agent gives up; the person looks, resolves nothing at first, then does. */
      async function resolved(f: RestartScene, text: string): Promise<void> {
        const first = await f.service()
        await first.start()
        const merger = await untilMergeAgent(f)
        f.work.finish(merger, { resolution: 'cannot' })
        expect(await f.settled()).toBe('awaiting_human')
        let service = first
        if (restarted) {
          await first.stop()
          service = await f.service()
          expect(await (service as HostedRestartService).recover()).toEqual([])
        }
        await service.resumeByHand()
        expect(await f.settled()).toBe('awaiting_human')
        expect(f.work.count()).toBe(merger + 1)
        await resolveByHand(f, text)
        await service.resumeByHand()
      }

      for (const kind of ['an agent', 'a git wrapper', 'a loop'])
        test(`${kind} whose own change is in conflict ends`, async () => {
          await scene(twoWriters(kind), async (f) => {
            await resolved(f, '# notes\n- a\n- b\n')
            expect(await f.settled()).toBe('done')
            expect(f.inTask('notes.md')).toBe('# notes\n- a\n- b\n')
            expect(f.inTask('second.txt')).toBe('by b\n')
            expect(await outcomes(f)).toEqual({
              a: ['done merged'],
              b: ['done merged'],
              ...(kind === 'an agent' ? {} : { wrapper: ['done merged'] }),
            })
            if (kind === 'a git wrapper')
              expect(await outputs(f, 'wrapper')).toEqual({ git_diff: 'notes.md\nsecond.txt' })
            // The two writers and the merge agent; nobody was asked twice.
            expect(f.work.count()).toBe(3)
          })
        }, 60_000)

      for (const [kind, wrapper] of [
        ['a git wrapper', gitWrapper(['a', 'b', 'c'])],
        ['a loop', loopOver('c', ['a', 'b', 'c'])],
      ] as const)
        test(`${kind} with a conflict inside goes on where it was`, async () => {
          await scene(inside(wrapper), async (f) => {
            await resolved(f, '# notes\n- a\n- b\n')
            const { prompt, directory } = await f.work.started(3)
            expect(prompt).toContain('Do c')
            for (const [file, text] of [
              ['notes.md', '# notes\n- a\n- b\n'],
              ['second.txt', 'by b\n'],
            ] as const)
              expect(readFileSync(join(directory, file), 'utf8')).toBe(text)
            // Not in the task before the wrapper has ended.
            expect(f.inTask('notes.md')).toBe('# notes\n')
            f.work.finish(3, { summary: 'STOP' })
            expect(await f.settled()).toBe('done')
            expect(f.inTask('notes.md')).toBe('# notes\n- a\n- b\n')
            expect(await outcomes(f)).toEqual({
              a: ['done merged'],
              b: ['done merged'],
              c: ['done merged'],
              wrapper: ['done merged'],
            })
            if (kind === 'a git wrapper')
              expect(await outputs(f, 'wrapper')).toEqual({ git_diff: 'notes.md\nsecond.txt' })
            expect(f.work.count()).toBe(4)
          })
        }, 60_000)
    })
})
