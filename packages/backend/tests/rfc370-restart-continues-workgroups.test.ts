// RFC-370 — a workgroup over a change of its service: every member and the leader go on where they were, and nothing
// that was said, decided or handed in between is lost.
//
// Until 2026-12 a service that stopped closed the card of the member at work and counted what a member was reading as
// read. The rest went wrong after a crash or a hand-over to a new release, some of it on both deployments:
//   - A turn that had ended while its change was still being merged was dropped. The leader never heard the member's
//     report, or was asked again and what it had decided was lost.
//   - A member whose change could not be merged after the restart passed for one that had done its work; nobody was told
//     that the change is missing.
//   - What a person wrote while a turn was under way counted as read by a turn that had never seen it.
//   - A turn cut short used up a round of the group: with one round allowed the group failed.
//   - A member interrupted while the group was planning never planned.
//   - The last allowed round of a leader, gone on with by the next service, passed for the closing one: what it handed
//     out was thrown away.
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  WORKGROUP_TURN_LEADER_NODE_ID as LEADER,
  WORKGROUP_TURN_MEMBER_NODE_ID as MEMBER,
} from '@agent-workflow/shared'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  goesOnByHand,
  hostedDeployment,
  type HostedRestartService,
} from './helpers/hostedRestartScene'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartScene,
  type RestartSceneSpec,
  type RestartService,
} from './helpers/restartScene'
import {
  allDone,
  cards,
  handsOut,
  inTask,
  mergeAgent,
  outcomes,
  outputs,
  question,
  removeWorkspace,
  reports,
  runIs,
  workgroup,
  write,
} from './helpers/restartWorkflows'

interface Change {
  readonly name: string
  readonly deployment: RestartDeployment
  /** How many more agents the next service puts to work for one that was at work. */
  readonly again: 0 | 1
  /** Nobody can say whether a merge that was under way has been applied: a person has to let the task go on. */
  readonly crash?: true
  end(service: RestartService): unknown
}

const changes: readonly Change[] = [
  {
    name: 'standalone, an orderly stop',
    deployment: standaloneDeployment,
    again: 1,
    end: (service) => service.stop(),
  },
  {
    name: 'hosted, an orderly stop',
    deployment: hostedDeployment,
    again: 0,
    end: (service) => service.stop(),
  },
  {
    name: 'hosted, a crash or a hand-over to a new release',
    deployment: hostedDeployment,
    again: 0,
    crash: true,
    end: (service) => (service as HostedRestartService).loseLease(),
  },
]

const ofLeader = (prompt: string) => prompt.includes('wg_decision')

const statuses = async (f: RestartScene) =>
  (await cards(f)).map((card) => card.replace(/^.*: /, '')).sort()

/** A person writes into the room. */
const says = (f: RestartScene, bodyMd: string, ...members: readonly string[]) =>
  insertOne(f.db, tablesOf(f.db).workgroupMessages, {
    id: ulid(),
    taskId: f.taskId,
    round: 1,
    authorKind: 'human',
    authorMemberId: null,
    kind: 'chat',
    bodyMd,
    mentionsJson: JSON.stringify(members.map((name) => `m-${name}`)),
    createdAt: Date.now(),
  })

const talking = { switches: { shareOutputs: true, directMessages: true, blackboard: true } }

describeEachProvider('RFC-370 a workgroup goes on after a restart', (harness) => {
  const scene = (
    deployment: RestartDeployment,
    spec: RestartSceneSpec,
    run: (f: RestartScene) => Promise<void>,
  ) => withRestartScene(harness, deployment, spec, run)

  for (const { name, deployment, again, crash, end } of changes)
    describe(name, () => {
      const change = async (f: RestartScene, service: RestartService, { merging = false } = {}) => {
        await end(service)
        const next = await f.service()
        await (merging && crash ? goesOnByHand(next) : next.start())
      }

      /** The group has come to its end, and no answer is left that the next service would take for a new one. */
      const ends = async (f: RestartScene) => {
        expect(await f.settled()).toBe('done')
        expect([await outputs(f, LEADER), await outputs(f, MEMBER)]).toEqual([{}, {}])
      }

      test('a member of a free group goes on with its card', async () => {
        await scene(deployment, workgroup('free_collab', ['coder'], ['notes']), async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          await end(first)
          expect(await cards(f)).toEqual(['notes: running'])
          await (await f.service()).start()
          await f.work.started(again)
          await write(f, again, { 'by-member.txt': 'done\n' })
          f.work.finish(again, {
            wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
          })
          await ends(f)
          expect(await cards(f)).toEqual(['notes: done'])
          expect(f.inTask('by-member.txt')).toBe('done\n')
          expect(f.work.count()).toBe(again + 1)
        })
      }, 60_000)

      test('a leader hears what its member did over the restart', async () => {
        await scene(deployment, workgroup('leader_worker', ['lead', 'coder']), async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          f.work.finish(0, handsOut('coder notes'))
          await f.work.started(1)
          await end(first)
          expect(await cards(f)).toEqual(['notes: running'])
          await (await f.service()).start()
          await f.work.started(1 + again)
          f.work.finish(1 + again, reports('the notes are there'))
          const { prompt } = await f.work.started(2 + again)
          expect(prompt).toContain('the notes are there')
          expect(await cards(f)).toEqual(['notes: done'])
          f.work.finish(2 + again, allDone)
          await ends(f)
        })
      }, 60_000)

      test('what a member reported while its change was being merged reaches the leader', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder', 'tester'])
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await untilMembersMeet(f)
          await change(f, first, { merging: true })
          await mergeAgent(f, 4)
          expect(await statuses(f)).toEqual(['done', 'running'])
          await write(f, 4, { 'notes.md': '# notes\n- one\n- two\n' })
          f.work.finish(4, { resolution: 'both' })
          const { prompt } = await f.work.started(5)
          expect(prompt).toContain('the first report')
          expect(prompt).toContain('the second report')
          expect(f.inTask('notes.md')).toBe('# notes\n- one\n- two\n')
          f.work.finish(5, allDone)
          await ends(f)
          expect(await statuses(f)).toEqual(['done', 'done'])
          expect(f.work.count()).toBe(6)
        })
      }, 60_000)

      test('the leader hears that the change of a member could not be merged after the restart', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder', 'tester'])
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await untilMembersMeet(f)
          await change(f, first, { merging: true })
          await mergeAgent(f, 4)
          f.work.finish(4, { resolution: 'cannot' })
          const { prompt } = await f.work.started(5)
          expect(prompt).toContain('merge-back-conflict (merge agent could not resolve)')
          expect(prompt).toContain('notes.md')
          expect(prompt).not.toContain('the second report')
          expect(await statuses(f)).toEqual(['done', 'failed'])
          expect(f.inTask('notes.md')).toBe('# notes\n- one\n')
          f.work.finish(5, allDone)
          await ends(f)
        })
      }, 60_000)

      test('what the leader decided while its change was being merged is carried out', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder', 'tester'], [], talking)
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          f.work.finish(0, {
            ...handsOut('coder notes'),
            wg_messages: JSON.stringify([{ to: 'tester', body: 'look at the tests' }]),
          })
          // The tester only answers a message, so the leader does not wait for it.
          await f.work.started(2)
          const tester = (await f.work.started(1)).prompt.includes('## Message turn') ? 1 : 2
          f.work.finish(3 - tester, reports('the notes are there'))
          expect(ofLeader((await f.work.started(3)).prompt)).toBe(true)
          await write(f, tester, { 'notes.md': '# notes\n- tests\n' })
          f.work.finish(tester, { wg_messages: '[]' })
          await inTask(f, 'notes.md', '- tests')
          await write(f, 3, { 'notes.md': '# notes\n- plan\n' })
          f.work.finish(3, handsOut('coder more'))
          await mergeAgent(f, 4)

          await change(f, first, { merging: true })
          await mergeAgent(f, 5)
          await write(f, 5, { 'notes.md': '# notes\n- tests\n- plan\n' })
          f.work.finish(5, { resolution: 'both' })
          const { prompt } = await f.work.started(6)
          expect(ofLeader(prompt)).toBe(false)
          expect(prompt).toContain('Title: more')
          expect(await cards(f)).toEqual(['more: running', 'notes: done'])
          expect(f.inTask('notes.md')).toBe('# notes\n- tests\n- plan\n')
        })
      }, 60_000)

      test('what a person writes while the leader is at work is read by the leader', async () => {
        await scene(deployment, workgroup('leader_worker', ['lead', 'coder']), async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          await says(f, 'please keep the old API')
          await change(f, first)
          const { prompt } = await f.work.started(again)
          expect(prompt.includes('please keep the old API')).toBe(again === 1)
          f.work.finish(again, handsOut('coder notes'))
          await f.work.started(again + 1)
          f.work.finish(again + 1, reports('the notes are there'))
          const next = await f.work.started(again + 2)
          expect(next.prompt).toContain('the notes are there')
          // Once is enough: the leader that was asked again knew it already.
          expect(next.prompt.includes('please keep the old API')).toBe(again === 0)
          f.work.finish(again + 2, allDone)
          await ends(f)
        })
      }, 60_000)

      test('what a person writes to a member at work is read by that member', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder'], [], talking)
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          f.work.finish(0, handsOut('coder notes'))
          await f.work.started(1)
          await says(f, 'please keep the old API', 'coder')
          await change(f, first)
          const coder = 1 + again
          expect((await f.work.started(coder)).prompt.includes('please keep the old API')).toBe(
            again === 1,
          )
          f.work.finish(coder, reports('the notes are there'))
          const knowing: string[] = []
          for (let index = coder + 1; index < coder + (again === 1 ? 2 : 3); index += 1) {
            const { prompt } = await f.work.started(index)
            if (prompt.includes('please keep the old API'))
              knowing.push(ofLeader(prompt) ? 'lead' : 'coder')
            f.work.finish(index, ofLeader(prompt) ? allDone : { wg_messages: '[]' })
          }
          expect(knowing.sort()).toEqual(again === 1 ? ['lead'] : ['coder', 'lead'])
          await ends(f)
        })
      }, 60_000)

      test('a member goes on reading the message that woke it', async () => {
        const spec = workgroup('leader_worker', ['lead', 'tester'], [], talking)
        await scene(deployment, spec, async (f) => {
          const { first, tester } = await untilTesterReads(f)
          f.work.finish(1 - tester, allDone)
          await runIs(f, LEADER, 'done')
          // The turn is not over yet: the service merges what the leader changed and removes its workspace, and a crash in
          // there may be for a person (the cases after this one). It is over when the room has the answer.
          await eventually(
            () => outputs(f, LEADER),
            (left) => Object.keys(left).length === 0,
            { what: 'the room has the answer of the leader', timeoutMs: 20_000 },
          )
          await change(f, first)
          await answersTheMessage(f, again === 1 ? 2 : tester)
        })
      }, 60_000)

      // The same with a hand-over in the middle of the leader's turn. Nobody can say whether a merge that was under way
      // has been applied, so the task waits for a person, and the tester works on. The removal of the workspace is written
      // down on SQLite only (`rfc370-isolation-cleanup-context.test.ts`): without a record nothing is in doubt. Nor is it
      // while the service still takes the snapshot of what the leader left: the task's files are as they were, and the next
      // service takes the snapshot again and merges it by itself.
      if (crash)
        for (const at of ['snapshot', 'merge', 'discard'])
          test(`a member goes on reading after a service that ended at the ${at} of the leader's turn`, async () => {
            const spec = workgroup('leader_worker', ['lead', 'tester'], [], talking)
            await withRestartScene(harness, hostedDeployment, spec, async (f) => {
              const { first, tester } = await untilTesterReads(f)
              const held = f.deployed.holdCommand(new RegExp(`^${at}`))
              if (at === 'snapshot') await write(f, 1 - tester, { 'plan.md': 'the plan\n' })
              f.work.finish(1 - tester, allDone)
              await held.reached
              // The snapshot that ends the turn, not one before it: the leader has answered, and nothing is merged yet.
              if (at === 'snapshot')
                expect(
                  (await f.runs(LEADER)).map(({ status, mergeState }) => [status, mergeState]),
                ).toEqual([['done', 'isolating']])
              await end(first)
              const inDoubt =
                at === 'merge' ||
                (at === 'discard' && harness.capabilities.isolation === 'exclusive')
              const next = await f.service()
              await (inDoubt ? goesOnByHand(next) : next.start())
              // The replaced service gets its snapshot when the case is over: both write the same git ref, and one of
              // two at the same moment may be refused.
              if (at !== 'snapshot') held.release()
              await answersTheMessage(f, tester)
              await ends(f)
              // Neither of them was asked again.
              expect(f.work.count()).toBe(2)
              expect(await answers(f)).toHaveLength(1)
              // What the leader wrote is in the task: the next service merged the leader's files, not the old ones.
              if (at === 'snapshot') expect(f.inTask('plan.md')).toBe('the plan\n')
            })
          }, 60_000)

      test('a turn cut short does not use up a round, and what the last round hands out is done', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder'], [], { maxRounds: 1 })
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          await change(f, first)
          const { prompt } = await f.work.started(again)
          expect(ofLeader(prompt)).toBe(true)
          expect(prompt).not.toContain('FINAL round')
          f.work.finish(again, handsOut('coder notes'))
          expect((await f.work.started(again + 1)).prompt).toContain('Title: notes')
          f.work.finish(again + 1, reports('the notes are there'))
          const closing = await f.work.started(again + 2)
          expect(closing.prompt).toContain('FINAL round')
          expect(closing.prompt).toContain('the notes are there')
          f.work.finish(again + 2, allDone)
          await ends(f)
        })
      }, 60_000)

      test('a member that was still planning plans on, before anyone claims a card', async () => {
        await scene(deployment, workgroup('free_collab', ['coder', 'tester']), async (f) => {
          const plan = (title: string) => ({
            ...reports('one task'),
            wg_tasks_add: JSON.stringify([{ title, brief: `do ${title}` }]),
          })
          const first = await f.service()
          await first.start()
          await f.work.started(1)
          f.work.finish(0, plan('notes'))
          await eventually(
            () => cards(f),
            (all) => all.length === 1,
            { what: 'the first plan is there', timeoutMs: 20_000 },
          )
          await change(f, first)
          const planner = again === 1 ? 2 : 1
          expect((await f.work.started(planner)).prompt).toContain('## Initial planning turn')
          if (again === 1)
            expect((await f.work.started(planner)).prompt).toContain(
              'Teammates have already added tasks',
            )
          expect(await cards(f)).toEqual(['notes: open'])
          expect(f.work.count()).toBe(planner + 1)
          f.work.finish(planner, plan('tests'))
          await f.work.started(planner + 2)
          expect(await cards(f)).toEqual(['notes: running', 'tests: running'])
        })
      }, 60_000)

      test('a member that asked a person waits for the answer, also when its card did not say so yet', async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder'], [], { people: ['alice'] })
        await scene(deployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          f.work.finish(0, handsOut('coder notes'))
          await f.work.started(1)
          f.work.ask(1, [question])
          expect(await f.settled()).toBe('awaiting_human')
          await eventually(
            () => cards(f),
            ([card]) => card === 'notes: awaiting_human',
            { what: 'the card waits for the answer', timeoutMs: 20_000 },
          )
          await first.stop()
          // The service had ended between the question and the card.
          const { workgroupAssignments } = tablesOf(f.db)
          await f.db.update(workgroupAssignments).set({ status: 'running' })
          const next = await f.service()
          await next.resumeByHand()
          expect(await f.settled()).toBe('awaiting_human')
          expect(await cards(f)).toEqual(['notes: awaiting_human'])
          // Until 2026-12-31 the service took the turn for one whose merge was cut short, looked for its folder in vain and
          // wrote down that the merge had failed.
          expect((await outcomes(f))[MEMBER]).toEqual(['done isolating'])
          expect(f.work.count()).toBe(2)
        })
      }, 60_000)
    })

  /** Two members change the same line; both have reported, and the change of the second asks an agent, work 3. */
  async function untilMembersMeet(f: RestartScene) {
    await f.work.started(0)
    f.work.finish(0, handsOut('coder code', 'tester test'))
    await f.work.started(2)
    await write(f, 1, { 'notes.md': '# notes\n- one\n' })
    await write(f, 2, { 'notes.md': '# notes\n- two\n' })
    f.work.finish(1, reports('the first report'))
    await inTask(f, 'notes.md', '- one')
    // Its change is merged, but the service still removes its workspace: the turn is over when the card says so.
    await eventually(
      () => statuses(f),
      (all) => all.includes('done'),
      { what: 'the first report is in the room', timeoutMs: 20_000 },
    )
    f.work.finish(2, reports('the second report'))
    await mergeAgent(f, 3)
  }

  /** A message has woken the tester, and the leader is at work beside it: one is work 0, the other work 1. */
  async function untilTesterReads(f: RestartScene) {
    await says(f, 'look at the tests', 'tester')
    const first = await f.service()
    await first.start()
    await f.work.started(1)
    const tester = ofLeader((await f.work.started(0)).prompt) ? 1 : 0
    return { first, tester }
  }

  /** What the room says of the tester's answer. */
  const answers = async (f: RestartScene) =>
    (await f.db.select().from(tablesOf(f.db).workgroupMessages))
      .map((m) => m.bodyMd)
      .filter((text) => text.includes('they are red'))

  /** This work reads the message that woke the tester, and its answer reaches the room once. */
  async function answersTheMessage(f: RestartScene, reader: number) {
    const { prompt } = await f.work.started(reader)
    expect(prompt).toContain('## Message turn')
    expect(prompt).toContain('look at the tests')
    f.work.finish(reader, {
      wg_messages: JSON.stringify([{ to: 'lead', body: 'they are red' }]),
    })
    const said = await eventually(
      () => answers(f),
      (all) => all.length > 0,
      { what: 'the answer is in the room', timeoutMs: 20_000 },
    )
    expect(said).toHaveLength(1)
  }

  // The moment between the end of a turn and the room's word for it can only be held where the merge is a command.
  for (const at of ['merge', 'discard'])
    for (const { name, end } of changes.filter(({ again }) => again === 0))
      test(`${name}: a service that ends at the ${at} of a turn leaves its answer to the next one`, async () => {
        const spec = workgroup('leader_worker', ['lead', 'coder'])
        await withRestartScene(harness, hostedDeployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(0)
          await write(f, 0, { 'plan.md': 'the plan\n' })
          const held = f.deployed.holdCommand(new RegExp(`^${at}`))
          f.work.finish(0, handsOut('coder notes'))
          await held.reached
          const ended = end(first)
          const orderly = ended instanceof Promise
          if (orderly) held.release()
          await ended

          // No agent is at work, so on this deployment a person lets the task go on.
          await goesOnByHand(await f.service())
          // What the replaced service still does to the files, nobody waits for.
          if (!orderly) held.release()
          const { prompt } = await f.work.started(1)
          expect(prompt).toContain('Title: notes')
          expect(f.inTask('plan.md')).toBe('the plan\n')
          expect(await outputs(f, LEADER)).toEqual({})
          f.work.finish(1, reports('the notes are there'))
          expect((await f.work.started(2)).prompt).toContain('the notes are there')
          f.work.finish(2, allDone)
          expect(await f.settled()).toBe('done')
          expect(f.work.count()).toBe(3)
        })
      }, 60_000)

  // The last stop of a release before 2026-12 closes the cards of the members at work, and a person may do the same
  // while no service is there. Nobody waits for such a turn any more.
  test('hosted: a member whose card was closed meanwhile is ended, and the leader goes on', async () => {
    const spec = workgroup('leader_worker', ['lead', 'coder'])
    await withRestartScene(harness, hostedDeployment, spec, async (f) => {
      const first = await f.service()
      await first.start()
      await f.work.started(0)
      f.work.finish(0, handsOut('coder notes'))
      await f.work.started(1)
      await first.stop()
      await f.db.update(tablesOf(f.db).workgroupAssignments).set({ status: 'canceled' })
      await says(f, 'I took the notes over')
      await (await f.service()).start()
      const { prompt } = await f.work.started(2)
      expect(prompt).toContain('I took the notes over')
      expect((await f.runs(MEMBER)).map((run) => run.status)).toEqual(['failed'])
      f.work.finish(2, allDone)
      expect(await f.settled()).toBe('done')
      expect(await cards(f)).toEqual(['notes: canceled'])
      // The settlement ends the agent the next time it looks, here at the beginning of a further service.
      await (await f.service()).recover()
      await eventually(
        async () => [...f.deployed.cancelled],
        (ended) => ended.includes('subtask-1'),
        { what: 'the member is ended on the platform', timeoutMs: 20_000 },
      )
    })
  }, 90_000)

  test('hosted: a free group whose cards were closed meanwhile comes to its end', async () => {
    const spec = workgroup('free_collab', ['coder'], ['notes', 'tests'])
    await withRestartScene(harness, hostedDeployment, spec, async (f) => {
      const first = await f.service()
      await first.start()
      await f.work.started(0)
      await first.stop()
      await f.db.update(tablesOf(f.db).workgroupAssignments).set({ status: 'canceled' })
      await (await f.service()).start()
      expect(await f.settled()).toBe('done')
      expect((await f.runs(MEMBER)).map((run) => run.status)).toEqual(['failed'])
      expect(await cards(f)).toEqual(['notes: canceled', 'tests: canceled'])
      expect(f.work.count()).toBe(1)
    })
  }, 60_000)

  // The first start of this release after one that took the workspace away and left the process at work.
  test('hosted: a stop while a member waits for its workspace leaves the card to the next service', async () => {
    const spec = workgroup('free_collab', ['coder'], ['notes'])
    await withRestartScene(harness, hostedDeployment, spec, async (f) => {
      f.deployed.holdEnds()
      const first = await f.service()
      await first.start()
      const { directory } = await f.work.started(0)
      await first.stop()
      await removeWorkspace(f, directory)

      const second = await f.service()
      await second.start()
      await eventually(
        async () => f.deployed.cancelled.length,
        (count) => count > 0,
        { what: 'the process is asked to end', timeoutMs: 20_000 },
      )
      await second.stop()
      expect(await cards(f)).toEqual(['notes: running'])

      f.deployed.end()
      await (await f.service()).start()
      await f.work.started(1)
      f.work.finish(1, {
        wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
      })
      expect(await f.settled()).toBe('done')
      expect(await cards(f)).toEqual(['notes: done'])
      expect(f.work.count()).toBe(2)
    })
  }, 60_000)

  test('hosted: a member that has lost its agent does not hold the group up', async () => {
    const spec = workgroup('leader_worker', ['lead', 'tester'], [], talking)
    await withRestartScene(harness, hostedDeployment, spec, async (f) => {
      await says(f, 'look at the tests', 'tester')
      const first = await f.service()
      await first.start()
      await f.work.started(1)
      const tester = ofLeader((await f.work.started(0)).prompt) ? 1 : 0
      f.work.finish(1 - tester, handsOut())
      await runIs(f, LEADER, 'done')
      await first.stop()
      const { agents } = tablesOf(f.db)
      await f.db.delete(agents).where(eq(agents.name, 'tester'))
      await (await f.service()).start()
      const { prompt } = await f.work.started(2)
      expect(ofLeader(prompt)).toBe(true)
      expect(prompt).toContain('agent unresolvable')
      expect((await f.runs(MEMBER)).map((run) => run.status)).toEqual(['failed'])
      f.work.finish(2, allDone)
      expect(await f.settled()).toBe('done')
    })
  }, 60_000)
})
