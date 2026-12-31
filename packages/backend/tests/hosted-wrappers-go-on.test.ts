// RFC-751 — a finished wrapper that goes on and an open one that stands aside, on the hosted deployment. There git runs in
// the container of the task, by a helper that knows a fixed set of actions. The one here is the real one, and it refuses
// what it does not know. An agent outlives the service that started it, so the next service finds the open wrapper standing
// aside for a node that is still at work.
//
// One case for all of it: the open wrapper is in another one, so what it brings back goes through two folders, and in the
// second place somebody else has changed the same file, so the merge agent has to work in the container as well.
import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateWorkflowDefinitionToLatest } from '@agent-workflow/shared'

import { describeEachProvider } from './helpers/eachProvider'
import { hostedDeployment } from './helpers/hostedRestartScene'
import { personOf } from './helpers/questionTurns'
import { withRestartScene, type RestartSceneSpec } from './helpers/restartScene'
import {
  definition,
  edge,
  outcomes,
  outputs,
  question,
  restart,
  write,
} from './helpers/restartWorkflows'

/** git{coder} → git{git{fixer → asker}}, and the asker may ask a person. */
const CODED_AND_FIXED: RestartSceneSpec = {
  agents: { writer: {} },
  definition: (agent) =>
    migrateWorkflowDefinitionToLatest(
      definition({
        nodes: [
          { id: 'coder', kind: 'agent-single', ...agent('writer') },
          { id: 'box', kind: 'wrapper-git', nodeIds: ['coder'] },
          {
            id: 'fixer',
            kind: 'agent-single',
            ...agent('writer'),
            promptTemplate: 'Fix {{diff}}',
          },
          {
            id: 'asker',
            kind: 'agent-single',
            ...agent('writer'),
            promptTemplate: 'Check {{fixed}}',
          },
          { id: 'gate', kind: 'clarify', title: 'Ask', clarifyMode: 'optional' },
          { id: 'desk', kind: 'wrapper-git', nodeIds: ['fixer', 'asker', 'gate'] },
          { id: 'big', kind: 'wrapper-git', nodeIds: ['desk'] },
        ],
        edges: [
          edge('box.git_diff', 'fixer.diff'),
          edge('fixer.summary', 'asker.fixed'),
          edge('asker.__clarify__', 'gate.questions'),
          edge('gate.answers', 'asker.__clarify_response__'),
        ],
      }),
    ),
}

describeEachProvider('RFC-751 wrappers that go on, hosted', (harness) => {
  test('the wrapper behind stands aside, the one in front goes on, and a new service takes over in between', async () => {
    await withRestartScene(harness, hostedDeployment, CODED_AND_FIXED, async (f) => {
      /** This agent finds these files, writes others and is done. */
      const works = async (
        index: number,
        finds: readonly string[],
        writes: Readonly<Record<string, string>>,
      ) => {
        const { directory } = await f.work.started(index)
        expect(finds.filter((file) => !existsSync(join(directory, file)))).toEqual([])
        await write(f, index, writes)
        f.work.finish(index, { summary: Object.keys(writes).join(' ') })
      }
      const first = await f.service()
      await first.start()
      await works(0, [], { 'a.txt': '1\n' })
      await works(1, ['a.txt'], { 'a.txt': 'fixed\n', 'f.txt': '1\n' })
      await f.work.started(2)
      f.work.ask(2, [question])
      expect(await f.settled()).toBe('awaiting_human')
      writeFileSync(join(f.root, 'worktrees', f.taskId, 'a.txt'), 'of somebody else\n')

      const { giveTo, answer, sendStaged } = personOf(f.db, f.taskId)
      await giveTo('coder')
      await answer('continue')
      await sendStaged()
      const driven = first.takeRequest()
      await f.work.started(3)
      await write(f, 3, { 'a.txt': 'both\n' })
      f.work.finish(3, { resolution: 'done' })
      expect((await f.work.started(4)).prompt).toContain(question.title)
      await Promise.all([driven, restart(f, first)])
      await works(4, ['a.txt', 'f.txt'], { 'c.txt': '1\n' })
      expect((await f.work.started(5)).prompt).toContain('c.txt')
      await works(5, ['a.txt', 'c.txt', 'f.txt'], { 'g.txt': '1\n' })
      expect((await f.work.started(6)).prompt).toContain(question.title)
      f.work.finish(6, { summary: 'fine' })

      expect(await f.settled()).toBe('done')
      expect([f.work.count(), f.deployed.cancelled]).toEqual([7, []])
      const { box, desk, big, coder } = await outcomes(f)
      expect({ box, desk, big, coder }).toEqual({
        box: ['done merged', 'done merged'],
        desk: ['done merged'],
        big: ['done merged'],
        coder: ['done merged', 'done merged'],
      })
      expect(await outputs(f, 'box')).toEqual({ git_diff: 'a.txt\nc.txt' })
      expect(await outputs(f, 'desk')).toEqual({ git_diff: 'a.txt\nf.txt\ng.txt' })
      expect(await outputs(f, 'big')).toEqual({ git_diff: 'a.txt\nf.txt\ng.txt' })
      expect(['a.txt', 'c.txt', 'f.txt', 'g.txt'].map(f.inTask)).toEqual([
        'both\n',
        ...Array(3).fill('1\n'),
      ])
    })
  }, 90_000)
})
