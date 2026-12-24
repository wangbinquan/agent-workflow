// RFC-370 — a task that commits and pushes by itself publishes what its nodes wrote, also over a change of its service:
// once, under the node that wrote it, and nothing that is still in conflict.
//
// Until 2026-12:
//   - A node whose merge was finished by the next start, or by a person who resolved its conflict, never had its change
//     committed and pushed; the task ended `done`.
//   - Of a node that changes two repositories only the first was published when the service ended during that commit.
//
// Nothing here depends on where the agents run: the commits are made by the engine, so one deployment is enough. (The
// fake platform of the hosted scene has no publication service.)
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartScene,
  type RestartSceneSpec,
} from './helpers/restartScene'
import {
  definition,
  edge,
  isMerged,
  mergeAgent,
  published,
  resolveByHand,
  restart,
  twoWriters,
  withRemote,
  workOf,
  write,
} from './helpers/restartWorkflows'

/** The task commits and pushes what its nodes write; by default it does not. */
const publishing = (spec: RestartSceneSpec): RestartSceneSpec => ({
  repository: withRemote,
  ...spec,
  task: () => ({ autoCommitPush: true }),
})

/** Work `index` is asked for the message of a commit; it answers this one. */
async function commit(f: RestartScene, index: number, message: string) {
  expect((await f.work.started(index)).prompt).toContain('commit_message')
  f.work.finish(index, { commit_message: message })
}

const commitRuns = async (f: RestartScene) =>
  (await f.runs()).filter((run) => run.rerunCause === 'commit-push')

/** Waits until the change is on the remote and its commit has ended. */
const isPublished = (f: RestartScene, text: string) =>
  eventually(
    async () => [
      (await published(f)).text?.includes(text) === true,
      (await commitRuns(f)).every((run) => run.status === 'done'),
    ],
    (both) => both.every(Boolean),
    { what: `'${text}' is published`, timeoutMs: 20_000 },
  )

describeEachProvider('RFC-370 a restart publishes what its task has changed', (harness) => {
  const scene = (spec: RestartSceneSpec, run: (f: RestartScene) => Promise<void>) =>
    withRestartScene(harness, standaloneDeployment, spec, run)

  /** `a` has published its change of the line that `b` has changed too; `b`'s merge asks an agent, work 3. */
  async function untilTheyMeet(f: RestartScene) {
    await f.work.started(1)
    const [a, b] = [await workOf(f, 'a'), await workOf(f, 'b')]
    await write(f, a, { 'notes.md': '# notes\n- a\n' })
    await write(f, b, { 'notes.md': '# notes\n- b\n', 'second.txt': 'by b\n' })
    f.work.finish(a, { summary: 'a' })
    await commit(f, 2, 'feat: a')
    await isPublished(f, '- a')
    f.work.finish(b, { summary: 'b' })
    await mergeAgent(f, 3)
  }

  test('a change whose merge the next start finished', async () => {
    await scene(publishing(twoWriters('an agent')), async (f) => {
      const first = await f.service()
      await first.start()
      await untilTheyMeet(f)
      await restart(f, first)
      await mergeAgent(f, 4)
      await write(f, 4, { 'notes.md': '# notes\n- a\n- b\n' })
      f.work.finish(4, { resolution: 'both' })
      await commit(f, 5, 'feat: b')
      expect(await f.settled()).toBe('done')
      expect(await published(f)).toEqual({
        text: '# notes\n- a\n- b\n',
        subjects: ['feat: b', 'feat: a'],
      })
      expect((await commitRuns(f)).map((run) => run.nodeId)).toEqual([
        '__commit_push__:a',
        '__commit_push__:b',
      ])
      expect(f.work.count()).toBe(6)
    })
  }, 60_000)

  test('a change in conflict waits for the person, and is published once that one has resolved it', async () => {
    const spec = twoWriters('an agent')
    const withOneBefore: RestartSceneSpec = {
      ...spec,
      // One that ran before and changed nothing: it must not pass for the one whose files lie there.
      definition: (agent) =>
        definition({
          nodes: ['x', 'a', 'b'].map((id) => ({
            id,
            kind: 'agent-single',
            ...agent('writer'),
            promptTemplate: `Do ${id} {{summary}}`,
          })),
          edges: [edge('x.summary', 'a.summary'), edge('x.summary', 'b.summary')],
        }),
    }
    await scene(publishing(withOneBefore), async (f) => {
      const first = await f.service()
      await first.start()
      await f.work.started(0)
      f.work.finish(0, { summary: 'x looked' })
      await f.work.started(2)
      const [a, b] = [await workOf(f, 'a'), await workOf(f, 'b')]
      await write(f, a, { 'notes.md': '# notes\n- a\n' })
      await write(f, b, { 'notes.md': '# notes\n- b\n', 'second.txt': 'by b\n' })
      f.work.finish(a, { summary: 'a' })
      await commit(f, 3, 'feat: a')
      await isPublished(f, '- a')
      f.work.finish(b, { summary: 'b' })
      f.work.finish(await mergeAgent(f, 4), { resolution: 'cannot' })
      expect(await f.settled()).toBe('awaiting_human')
      // The file nobody else has touched is there already.
      expect(f.inTask('second.txt')).toBe('by b\n')

      await first.stop()
      const second = await f.service()
      await second.resumeByHand()
      expect(await f.settled()).toBe('awaiting_human')
      expect(f.work.count()).toBe(5)
      expect((await published(f)).subjects).toEqual(['feat: a'])

      await resolveByHand(f, '# notes\n- a\n- b\n')
      await second.resumeByHand()
      await commit(f, 5, 'feat: b')
      expect(await f.settled()).toBe('done')
      expect(await published(f)).toEqual({
        text: '# notes\n- a\n- b\n',
        subjects: ['feat: b', 'feat: a'],
      })
      expect((await commitRuns(f)).map((run) => run.nodeId)).toEqual([
        '__commit_push__:a',
        '__commit_push__:b',
      ])
      expect(f.work.count()).toBe(6)
    })
  }, 60_000)

  test('of a node in conflict that the person has repeated instead, only what the repetition has made', async () => {
    const withOneBeside: RestartSceneSpec = {
      ...twoWriters('an agent'),
      // One that changed nothing: what lies there must not be published in its name.
      definition: (agent) =>
        definition({
          nodes: ['a', 'b', 'x'].map((id) => ({ id, kind: 'agent-single', ...agent('writer') })),
        }),
    }
    await scene(publishing(withOneBeside), async (f) => {
      const service = await f.service()
      await service.start()
      await f.work.started(2)
      const [a, b, x] = [await workOf(f, 'a'), await workOf(f, 'b'), await workOf(f, 'x')]
      // The commits of a task follow one another: once `a` is published, this one's has found nothing.
      f.work.finish(x, { summary: 'x looked' })
      await isMerged(f, 'x')
      await write(f, a, { 'notes.md': '# notes\n- a\n' })
      await write(f, b, { 'notes.md': '# notes\n- b\n', 'second.txt': 'by b\n' })
      f.work.finish(a, { summary: 'a' })
      await commit(f, 3, 'feat: a')
      await isPublished(f, '- a')
      f.work.finish(b, { summary: 'b' })
      f.work.finish(await mergeAgent(f, 4), { resolution: 'cannot' })
      expect(await f.settled()).toBe('awaiting_human')
      // The file nobody else has touched is there already.
      expect(f.inTask('second.txt')).toBe('by b\n')

      await service.repeat((await f.runs('b')).at(-1)!.id)
      expect((await f.work.started(5)).prompt).not.toContain('commit_message')
      await write(f, 5, { 'notes.md': '# notes\n- a\n- b again\n', 'second.txt': 'by b again\n' })
      expect((await published(f)).subjects).toEqual(['feat: a'])
      f.work.finish(5, { summary: 'b' })
      await commit(f, 6, 'feat: b')
      expect(await f.settled()).toBe('done')
      expect(await published(f)).toEqual({
        text: '# notes\n- a\n- b again\n',
        subjects: ['feat: b', 'feat: a'],
      })
      expect((await published(f, 'second.txt')).text).toBe('by b again\n')
      expect((await commitRuns(f)).map((run) => run.nodeId)).toEqual([
        '__commit_push__:a',
        '__commit_push__:b',
      ])
      expect(f.work.count()).toBe(7)
    })
  }, 60_000)

  test('the second repository of a node whose first was being committed', async () => {
    const both: RestartSceneSpec = {
      agents: { writer: {} },
      mounts: ['svc-a', 'svc-b'],
      definition: (agent) =>
        definition({ nodes: [{ id: 'a', kind: 'agent-single', ...agent('writer') }] }),
    }
    await scene(publishing(both), async (f) => {
      const first = await f.service()
      await first.start()
      const { directory } = await f.work.started(0)
      // The agent works in the first repository, the others are beside it.
      for (const name of ['svc-a', 'svc-b'])
        writeFileSync(join(directory, '..', name, 'notes.md'), `# notes\n- in ${name}\n`)
      f.work.finish(0, { summary: 'both' })
      expect((await f.work.started(1)).prompt).toContain('commit_message')
      await restart(f, first)
      await commit(f, 2, 'feat: b')
      expect(await f.settled()).toBe('done')
      expect((await published(f, 'notes.md', 'svc-a')).text).toBe('# notes\n- in svc-a\n')
      expect(await published(f, 'notes.md', 'svc-b')).toEqual({
        text: '# notes\n- in svc-b\n',
        subjects: ['feat: b'],
      })
      expect((await commitRuns(f)).map((run) => [run.nodeId, run.status])).toEqual([
        ['__commit_push__:a:svc-a', 'done'],
        ['__commit_push__:a:svc-b', 'done'],
      ])
    })
  }, 60_000)

  test('but not a commit that was refused: that is not repeated behind the back of the person', async () => {
    const refused: RestartSceneSpec = {
      agents: { writer: {} },
      async repository(directory, git) {
        await withRemote(directory, git)
        const hooks = join(directory, '.git', 'hooks')
        mkdirSync(hooks, { recursive: true })
        writeFileSync(
          join(hooks, 'pre-commit'),
          '#!/bin/sh\necho refused by the hook >&2\nexit 1\n',
        )
        chmodSync(join(hooks, 'pre-commit'), 0o755)
      },
      definition: (agent) =>
        definition({
          nodes: ['x', 'y', 'z'].map((id) => ({
            id,
            kind: 'agent-single',
            ...agent('writer'),
            promptTemplate: `Do ${id} {{in}}`,
          })),
          edges: [edge('x.summary', 'y.in'), edge('y.summary', 'z.in')],
        }),
    }
    await scene(publishing(refused), async (f) => {
      const first = await f.service()
      await first.start()
      await f.work.started(0)
      f.work.finish(0, { summary: 'x looked' })
      await write(f, 1, { 'notes.md': '# notes\n- y\n' })
      f.work.finish(1, { summary: 'y wrote' })
      await f.work.started(3)
      const message = (await f.work.started(2)).prompt.includes('commit_message') ? 2 : 3
      await commit(f, message, 'feat: y')
      await eventually(
        async () => (await commitRuns(f)).map((run) => run.status),
        ([status]) => status === 'failed',
        { what: 'the commit is refused', timeoutMs: 20_000 },
      )
      await restart(f, first)
      // `z` starts again, and nothing beside it.
      expect((await f.work.started(4)).prompt).toContain('Do z')
      expect(f.work.count()).toBe(5)
      // The commit of the next node takes the change along, with or without a restart.
      f.work.finish(4, { summary: 'z looked' })
      await commit(f, 5, 'feat: z')
      expect(await f.settled()).toBe('done')
      expect(f.work.count()).toBe(6)
      expect((await commitRuns(f)).map((run) => [run.nodeId, run.status])).toEqual([
        ['__commit_push__:y', 'failed'],
        ['__commit_push__:z', 'failed'],
      ])
    })
  }, 60_000)
})
