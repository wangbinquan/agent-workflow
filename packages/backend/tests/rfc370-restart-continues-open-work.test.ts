// RFC-370 — what was open when the service of a task ended is gone on with by the next one: an agent or a script is done
// again on a standalone deployment, on a hosted one it goes on on the platform and is taken up, and a merge that had
// begun is finished.
//
// Until 2026-12 the engine took the stop of its service for a person's cancel, and several things were lost that a crash
// would have left alone:
//   - A merge agent stopped that way was a conflict nobody could resolve: the task waited for a person instead of asking
//     the agent again.
//   - A fan-out's aggregator was started a second time beside the first one.
// Others went wrong either way:
//   - A git wrapper whose merge was finished by the next start reported no changed files.
//   - A fan-out's child whose merge nobody could resolve after a restart passed for one that had done its part.
//   - Until 2026-12-31 a fan-out whose agents had been cut short failed when it went on: a child is done again in its own
//     row, and there its new agent was refused, because the row had the session of the one before. No case had shown it,
//     because no agent of these scenes said its session.
//   - In a hosted deployment the next service started a second merge agent in the directory of the first, which had only
//     been asked to end; what that one still wrote reached the task.
//
// The groups are in `rfc370-restart-continues-workgroups.test.ts`, commit and push in
// `rfc370-restart-publishes-changes.test.ts`, conflicts that wait for a person in
// `rfc370-conflict-resolved-by-person.test.ts`.
import { describe, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { goesOnByHand, hostedDeployment } from './helpers/hostedRestartScene'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartScene,
  type RestartSceneSpec,
} from './helpers/restartScene'
import {
  conflicting,
  conversations,
  fanOut,
  inTask,
  mergeAgent,
  mergeBoth,
  outcomes,
  outputs,
  restart,
  twoWriters,
  untilMergeAgent,
  workOf,
  write,
} from './helpers/restartWorkflows'

const deployments: readonly RestartDeployment[] = [standaloneDeployment, hostedDeployment]

describeEachProvider('RFC-370 a restart goes on with the work that was open', (harness) => {
  const scene = (
    deployment: RestartDeployment,
    spec: RestartSceneSpec,
    run: (f: RestartScene) => Promise<void>,
  ) => withRestartScene(harness, deployment, spec, run)

  for (const deployment of deployments)
    describe(deployment.name, () => {
      /** How many more agents the next start puts to work for one that was at work. */
      const again = deployment.workOutlivesService ? 0 : 1

      // The engine is the same on both; one deployment is enough for the kinds of node that differ only there.
      for (const kind of Object.keys(conflicting))
        if (deployment === standaloneDeployment || kind === 'a git wrapper')
          test(`${kind}: a merge that asked an agent when the service stopped is finished by the next one`, async () => {
            await scene(deployment, twoWriters(kind), async (f) => {
              const first = await f.service()
              await first.start()
              const merger = await untilMergeAgent(f)
              await first.stop()
              const open = kind === 'a git wrapper' || kind === 'a loop' ? 'wrapper' : 'b'
              expect((await f.runs(open)).map((run) => run.mergeState)).toEqual(['pending-merge'])
              expect((await f.task()).status).toBe('interrupted')

              await (await f.service()).start()
              await f.work.started(merger + 1)
              await mergeBoth(f, merger + 1)
              expect(await f.settled()).toBe('done')
              expect(f.inTask('notes.md')).toBe('# notes\n- a\n- b\n')
              expect(f.inTask('second.txt')).toBe('by b\n')
              // Nothing was done twice but the merge.
              expect(f.work.count()).toBe(merger + 2)
              const ended = await outcomes(f)
              expect(ended).toEqual({
                a: ['done merged'],
                b: ['done merged'],
                ...(open === 'wrapper' ? { wrapper: ['done merged'] } : {}),
              })
              if (kind === 'a git wrapper')
                expect(await outputs(f, 'wrapper')).toEqual({ git_diff: 'notes.md\nsecond.txt' })
            })
          }, 60_000)

      test('a fan-out goes on with its aggregator, and with its shards as they were', async () => {
        await scene(deployment, fanOut(), async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(1)
          f.work.finish(0, { summary: 'one' })
          f.work.finish(1, { summary: 'two' })
          await f.work.started(2)
          await write(f, 2, { 'report.md': 'begun\n' })
          await restart(f, first)
          const aggregator = 2 + again
          await f.work.started(aggregator)
          await write(f, aggregator, { 'total.md': 'both\n' })
          f.work.finish(aggregator, { report: 'both' })
          expect(await f.settled()).toBe('done')
          expect(f.work.count()).toBe(aggregator + 1)
          expect(await outputs(f, 'fan')).toEqual({ report: 'both' })
          expect(f.inTask('total.md')).toBe('both\n')
          expect(f.inTask('report.md')).toBe(deployment.workOutlivesService ? 'begun\n' : null)
        })
      }, 60_000)

      // While the database is switched the service itself goes on, so what it waits for on the platform is ended there.
      for (const at of ['shards', 'aggregator'] as const)
        test(`a fan-out whose ${at} were at work when the database was switched goes on afterwards`, async () => {
          await scene(deployment, fanOut(), async (f) => {
            const first = await f.service()
            await first.start()
            await f.work.started(1)
            await write(f, 0, { 'lost.txt': 'before the switch\n' })
            let next = 2
            if (at === 'aggregator') {
              f.work.finish(0, { summary: 'one' })
              f.work.finish(1, { summary: 'two' })
              await f.work.started(next++)
            }
            await first.pause()
            const second = await f.service()
            // On the platform the agents were ended too: nothing is left there that the daemon would go on with.
            await (deployment.workOutlivesService ? goesOnByHand(second) : second.start())
            if (at === 'shards')
              for (const summary of ['one again', 'two again']) {
                await f.work.started(next)
                f.work.finish(next++, { summary })
              }
            const { prompt } = await f.work.started(next)
            expect(prompt).toContain(at === 'shards' ? 'two again' : 'two')
            f.work.finish(next++, { report: 'both' })
            expect(await f.settled()).toBe('done')
            expect(await outputs(f, 'fan')).toEqual({ report: 'both' })
            expect(f.work.count()).toBe(next)
            expect(f.inTask('lost.txt')).toBe(at === 'shards' ? null : 'before the switch\n')
            // The page tells what the agent that did the work has said, not the one before it. (Those of the hosted scene
            // say nothing but their session.)
            if (!deployment.workOutlivesService) {
              const told = [
                ...(await conversations(f, 'shard')),
                ...(await conversations(f, 'aggregate')),
              ]
              expect(told).toHaveLength(3)
              expect(told.map(({ shown }) => shown)).toEqual(told.map(({ session }) => session!))
            }
          })
        }, 60_000)
    })

  test('a merge agent at work when the database was switched is asked again, not a person', async () => {
    await scene(standaloneDeployment, twoWriters('an agent'), async (f) => {
      const first = await f.service()
      await first.start()
      const merger = await untilMergeAgent(f)
      await first.pause()
      expect((await f.runs('b')).map((run) => run.mergeState)).toEqual(['pending-merge'])
      await (await f.service()).start()
      await mergeBoth(f, await mergeAgent(f, merger + 1))
      expect(await f.settled()).toBe('done')
      expect(f.inTask('notes.md')).toBe('# notes\n- a\n- b\n')
    })
  }, 60_000)

  test('hosted: the next merge agent waits until the one before it has ended', async () => {
    await withRestartScene(harness, hostedDeployment, twoWriters('an agent'), async (f) => {
      f.deployed.holdEnds()
      const first = await f.service()
      await first.start()
      const old = await untilMergeAgent(f)
      const { directory } = await f.work.started(old)
      await first.stop()

      await (await f.service()).start()
      await eventually(
        async () => f.deployed.cancelled.length,
        (count) => count === 1,
        { what: 'the merge agent of the service before is asked to end', timeoutMs: 20_000 },
      )
      // It is still there, and still writes where it was put.
      await write(f, old, { 'notes.md': '# notes\n- half a merge\n' })
      await Bun.sleep(500)
      expect(f.work.count()).toBe(old + 1)

      f.deployed.end()
      const next = await f.work.started(old + 1)
      expect(next.directory).toBe(directory)
      await mergeBoth(f, old + 1)
      expect(await f.settled()).toBe('done')
      expect(f.inTask('notes.md')).toBe('# notes\n- a\n- b\n')
      expect(f.work.count()).toBe(old + 2)
    })
  }, 60_000)

  // From here on the engine alone decides, the same on both deployments.

  /** Two shards that change the same line; the merge of the one for `beta` asks an agent, work 2. */
  async function untilShardsMeet(f: RestartScene) {
    await f.work.started(1)
    const alpha = (await f.work.started(0)).prompt.includes('alpha') ? 0 : 1
    const beta = 1 - alpha
    await write(f, alpha, { 'notes.md': '# notes\n- one\n' })
    await write(f, beta, { 'notes.md': '# notes\n- two\n' })
    f.work.finish(alpha, { summary: 'one' })
    await inTask(f, 'notes.md', '- one')
    f.work.finish(beta, { summary: 'two' })
    await mergeAgent(f, 2)
  }

  for (const stops of [1, 2])
    test(`the merge of a finished shard is finished after ${stops === 1 ? 'a stop' : 'two stops'}; the shard is not repeated`, async () => {
      await scene(standaloneDeployment, fanOut(), async (f) => {
        let service = await f.service()
        await service.start()
        await untilShardsMeet(f)
        for (let stop = 1; stop <= stops; stop += 1) {
          service = await restart(f, service)
          await mergeAgent(f, 2 + stop)
        }
        const merger = 2 + stops
        await write(f, merger, { 'notes.md': '# notes\n- one\n- two\n' })
        f.work.finish(merger, { resolution: 'both' })
        const { prompt } = await f.work.started(merger + 1)
        expect(prompt).toContain('Sum up')
        expect(prompt).toContain('one')
        expect(prompt).toContain('two')
        f.work.finish(merger + 1, { report: 'both' })
        expect(await f.settled()).toBe('done')
        expect(f.inTask('notes.md')).toBe('# notes\n- one\n- two\n')
        expect(f.work.count()).toBe(merger + 2)
      })
    }, 60_000)

  test('a shard whose merge the next agent cannot resolve is asked again', async () => {
    await scene(standaloneDeployment, fanOut(), async (f) => {
      const first = await f.service()
      await first.start()
      await untilShardsMeet(f)
      await restart(f, first)
      await mergeAgent(f, 3)
      f.work.finish(3, { resolution: 'cannot' })
      const { prompt } = await f.work.started(4)
      expect(prompt).toContain('beta')
      expect(prompt).not.toContain('Sum up')
      // It starts from what the task holds by now.
      await write(f, 4, { 'notes.md': '# notes\n- one\n- two, once more\n' })
      f.work.finish(4, { summary: 'two, once more' })
      expect((await f.work.started(5)).prompt).toContain('two, once more')
      f.work.finish(5, { report: 'both' })
      expect(await f.settled()).toBe('done')
      expect(f.inTask('notes.md')).toBe('# notes\n- one\n- two, once more\n')
      expect(f.work.count()).toBe(6)
    })
  }, 60_000)

  test("the merge of a finished aggregator is finished by the next start; its answer is the fan-out's", async () => {
    await scene(standaloneDeployment, fanOut(['a']), async (f) => {
      const first = await f.service()
      await first.start()
      await f.work.started(2)
      const a = await workOf(f, 'a')
      for (const shard of [0, 1, 2].filter((index) => index !== a))
        f.work.finish(shard, { summary: 'part' })
      await f.work.started(3)
      await write(f, a, { 'notes.md': '# notes\n- a\n' })
      f.work.finish(a, { summary: 'a' })
      await inTask(f, 'notes.md', '- a')
      await write(f, 3, { 'notes.md': '# notes\n- sum\n' })
      f.work.finish(3, { report: 'the sum' })
      await mergeAgent(f, 4)
      await restart(f, first)
      await mergeAgent(f, 5)
      await write(f, 5, { 'notes.md': '# notes\n- a\n- sum\n' })
      f.work.finish(5, { resolution: 'both' })
      expect(await f.settled()).toBe('done')
      expect(f.inTask('notes.md')).toBe('# notes\n- a\n- sum\n')
      expect(await outputs(f, 'fan')).toEqual({ report: 'the sum' })
      expect(f.work.count()).toBe(6)
    })
  }, 60_000)
})
