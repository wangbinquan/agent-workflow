// RFC-370 — a task that commits and pushes by itself publishes what its nodes wrote, also over a change of its service:
// once, under the node that wrote it, and nothing that is still in conflict.
//
// Until 2026-12:
//   - A node whose merge was finished by the next start, or by a person who resolved its conflict, never had its change
//     committed and pushed; the task ended `done`.
//   - Of a node that changes two repositories only the first was published when the service ended during that commit.
//   - A push that broke off half-way (the remote could not be reached any more) kept the branch: the commit of the next
//     node waited for it, and the task stayed at work for ever.
//
// Nothing here depends on where the agents run: the commits are made by the engine, so one deployment is enough. (The
// fake platform of the hosted scene has no publication service.)
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { patchNodeRunFixture } from './helpers/model'
import { runGit } from '@/platform/execution/local/gitProcess'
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

/** The way to the remote breaks off, the first time that it is used for this and once `ends` has ended. */
interface BrokenWay {
  /** The push itself, or the look at the remote after it. */
  readonly during?: 'push' | 'ls-remote'
  readonly ends?: Promise<void>
  /** What was pushed has arrived all the same. */
  readonly arrives?: boolean
  /** It is git that was ended, with this code. */
  readonly exitCode?: number
}

function brokenWay({
  during = 'push',
  ends = Promise.resolve(),
  arrives = false,
  exitCode,
}: BrokenWay) {
  let isBroken = false
  return {
    isBroken: () => isBroken,
    network: (async (directory, args, options) => {
      if (!args.includes(during) || isBroken) return runGit(directory, args, options)
      if (arrives) await runGit(directory, args, options)
      isBroken = true
      await ends
      if (exitCode !== undefined) return { exitCode, stdout: '', stderr: 'Terminated: 15\n' }
      throw new Error('the way to the remote is gone')
    }) satisfies typeof runGit,
  }
}

/** Such a way that breaks off when `tell` is called. */
function wayUntilTold(how: Omit<BrokenWay, 'ends'> = {}) {
  let tell!: () => void
  const { network, isBroken } = brokenWay({
    ends: new Promise<void>((resolve) => (tell = resolve)),
    ...how,
  })
  const isTaken = () =>
    eventually(async () => isBroken(), Boolean, {
      what: `the ${how.during ?? 'push'} is on its way`,
      timeoutMs: 20_000,
    })
  return { network, tell, isTaken }
}

/** Writers that work one after the other. */
const chain = (...ids: string[]): RestartSceneSpec => ({
  agents: { writer: {} },
  definition: (agent) =>
    definition({
      nodes: ids.map((id) => ({
        id,
        kind: 'agent-single',
        ...agent('writer'),
        promptTemplate: `Do ${id} {{in}}`,
      })),
      edges: ids.slice(1).map((id, index) => edge(`${ids[index]}.summary`, `${id}.in`)),
    }),
})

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

  test('a push that breaks off holds nobody up: the next one takes its commit along', async () => {
    const { network } = brokenWay({})
    await scene(publishing({ ...chain('a', 'b'), network }), async (f) => {
      await (await f.service()).start()
      await write(f, 0, { 'notes.md': '# notes\n- a\n' })
      f.work.finish(0, { summary: 'a' })
      // The commit of `a` and `b` itself are at work side by side.
      await f.work.started(2)
      const message = (await f.work.started(1)).prompt.includes('commit_message') ? 1 : 2
      await commit(f, message, 'feat: a')
      const [first] = await eventually(
        () => commitRuns(f),
        ([run]) => run?.status === 'failed',
        { what: 'the push of a has broken off', timeoutMs: 20_000 },
      )
      expect(JSON.parse(first!.commitPush!)).toMatchObject({
        pushOutcome: 'commit-local-failed',
        pushError: 'the way to the remote is gone',
        commitSha: expect.any(String),
        filesChanged: 1,
      })
      const b = 3 - message
      await write(f, b, { 'second.txt': 'by b\n' })
      f.work.finish(b, { summary: 'b' })
      await commit(f, 3, 'feat: b')
      expect(await f.settled()).toBe('done')
      expect(await published(f)).toEqual({
        text: '# notes\n- a\n',
        subjects: ['feat: b', 'feat: a'],
      })
      expect((await commitRuns(f)).map((run) => [run.nodeId, run.status])).toEqual([
        ['__commit_push__:a', 'failed'],
        ['__commit_push__:b', 'done'],
      ])
    })
  }, 60_000)

  // Until 2026-12-31 the next start found nothing to commit, and left it at that: the task ended `done`, and the commit
  // never reached the remote.
  for (const [how, way, arrived] of [
    ['before it had arrived', {}, []],
    ['after it had arrived', { arrives: true }, ['feat: a']],
    // The whole group of its processes was ended: git says so by its exit code, and nothing breaks off.
    [
      'with the git that looked whether it had',
      { during: 'ls-remote', exitCode: 143 },
      ['feat: a'],
    ],
  ] as const)
    test(`a commit whose push was cut short with its service, ${how}`, async () => {
      const { network, tell, isTaken } = wayUntilTold(way)
      await scene(publishing({ ...chain('a'), network }), async (f) => {
        const first = await f.service()
        await first.start()
        await write(f, 0, { 'notes.md': '# notes\n- a\n' })
        f.work.finish(0, { summary: 'a' })
        await commit(f, 1, 'feat: a')
        await isTaken()
        await first.stop(tell)
        expect((await published(f)).subjects).toEqual([...arrived])
        // Nobody knows how far the push came: a person lets the task go on.
        const second = await f.service()
        await second.boots()
        await second.resumeByHand()
        expect(await f.settled()).toBe('done')
        expect(await published(f)).toEqual({ text: '# notes\n- a\n', subjects: ['feat: a'] })
        const [cutShort, again] = await commitRuns(f)
        expect(cutShort).toMatchObject({ status: 'interrupted', commitPush: null })
        expect(again).toMatchObject({ status: 'done', parentNodeRunId: cutShort!.parentNodeRunId })
        expect(JSON.parse(again!.commitPush!)).toMatchObject({
          pushOutcome: 'pushed',
          commitSha: expect.any(String),
          filesChanged: 1,
        })
        // The commit is there already: nobody is asked for its message again.
        expect(f.work.count()).toBe(2)
      })
    }, 60_000)

  test('a commit that a person has cut short by canceling the task, who then repeats the node', async () => {
    const { network, tell, isTaken } = wayUntilTold()
    await scene(publishing({ ...chain('a'), network }), async (f) => {
      const service = await f.service()
      await service.start()
      await write(f, 0, { 'notes.md': '# notes\n- a\n' })
      f.work.finish(0, { summary: 'a' })
      await commit(f, 1, 'feat: a')
      await isTaken()
      await service.cancel(tell)
      expect((await commitRuns(f)).map((run) => run.status)).toEqual(['canceled'])
      expect((await published(f)).subjects).toEqual([])
      await service.repeat((await f.runs('a')).at(-1)!.id)
      await f.work.started(2)
      f.work.finish(2, { summary: 'nothing left to do' })
      expect(await f.settled()).toBe('done')
      expect(await published(f)).toEqual({ text: '# notes\n- a\n', subjects: ['feat: a'] })
    })
  }, 60_000)

  test('a commit that the remote had refused, while an agent was asked for a better message', async () => {
    await scene(
      publishing({
        ...chain('a'),
        async repository(directory, git) {
          await withRemote(directory, git)
          const { stdout } = await runGit(directory, ['remote', 'get-url', 'origin'])
          const hook = join(stdout.trim(), 'hooks', 'pre-receive')
          writeFileSync(
            hook,
            `#!/bin/sh
while read old new ref; do
  case "$(git log -1 --format=%s "$new")" in OK:*) : ;; *) echo 'the subject must start with OK:' >&2; exit 1 ;; esac
done
`,
          )
          chmodSync(hook, 0o755)
        },
      }),
      async (f) => {
        const first = await f.service()
        await first.start()
        await write(f, 0, { 'notes.md': '# notes\n- a\n' })
        f.work.finish(0, { summary: 'a' })
        await commit(f, 1, 'feat: a')
        expect((await f.work.started(2)).prompt).toContain('must start with OK:')
        await first.stop()
        const second = await f.service()
        await second.boots()
        await second.resumeByHand()
        // The agent is asked again, about the same commit.
        expect((await f.work.started(3)).prompt).toContain('must start with OK:')
        f.work.finish(3, { commit_message: 'OK: a' })
        expect(await f.settled()).toBe('done')
        expect(await published(f)).toEqual({ text: '# notes\n- a\n', subjects: ['OK: a'] })
        expect((await commitRuns(f)).map((run) => run.status)).toEqual(['interrupted', 'done'])
      },
    )
  }, 60_000)

  // An attempt may be cut short before it has committed anything. The newest commit of the branch is somebody else's then.
  for (const [whose, ids, reached] of [
    ['of another node', ['a', 'b', 'c'], ['feat: a']],
    ['that a person had made before the task, and not sent', ['b', 'c'], []],
  ] as const)
    test(`a node without a change of its own does not send, or call its own, the commit ${whose}`, async () => {
      await scene(
        publishing({
          ...chain(...ids),
          async repository(directory, git) {
            await withRemote(directory, git)
            writeFileSync(
              join(directory, '..', '..', 'config.json'),
              JSON.stringify({ taskCommitExcludePatterns: ['dist/**'] }),
            )
            if (reached.length > 0) return
            writeFileSync(join(directory, 'mine.txt'), 'not sent yet\n')
            await git(['add', '.'])
            await git(['commit', '-q', '-m', 'wip: of a person'])
          },
        }),
        async (f) => {
          const first = await f.service()
          await first.start()
          let b = 0
          if (reached.length > 0) {
            await write(f, 0, { 'notes.md': '# notes\n- a\n' })
            f.work.finish(0, { summary: 'a' })
            // The commit of `a` and `b` itself are at work side by side.
            await f.work.started(2)
            const message = (await f.work.started(1)).prompt.includes('commit_message') ? 1 : 2
            await commit(f, message, 'feat: a')
            await isPublished(f, '- a')
            b = 3 - message
          }
          await write(f, b, { 'dist/built.js': 'left out\n' })
          f.work.finish(b, { summary: 'b' })
          const c = f.work.count()
          await f.work.started(c)
          const ofB = async () =>
            (await commitRuns(f)).filter((run) => run.nodeId === '__commit_push__:b')
          const [ended] = await eventually(ofB, ([run]) => run?.status === 'done', {
            what: 'there was nothing to commit',
            timeoutMs: 20_000,
          })
          await first.stop()
          // As if the service had ended during that.
          await patchNodeRunFixture(
            f.db,
            { id: ended!.id },
            { status: 'interrupted', commitPush: null },
          )
          await (await f.service()).start()
          await f.work.started(c + 1)
          f.work.finish(c + 1, { summary: 'c' })
          expect(await f.settled()).toBe('done')
          expect((await published(f)).subjects).toEqual([...reached])
          const [, again] = await ofB()
          expect(JSON.parse(again!.commitPush!)).toMatchObject({
            pushOutcome: 'skipped-excluded',
            commitSha: null,
            filesChanged: 0,
          })
        },
      )
    }, 60_000)
})
