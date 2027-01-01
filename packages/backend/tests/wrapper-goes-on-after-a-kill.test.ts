// RFC-751 — the service is killed while an open wrapper stands aside, or while a finished one goes on. Each of their steps
// leaves something behind: a list that is written down while its files are not merged, files that are merged while nobody
// says so, a wrapper that has noted what it reads and has no folder. The next service has nothing but that. Whatever it
// finds, the task must come out as if nobody had killed anything: the same runs of the wrappers, the same rounds, the same
// lists and every file.
//
// The services of a case take the task one after the other, each in a process of its own (`helpers/taskServiceLife.ts`).
// All but the last are killed, each a step further than the one before it.
import { describe, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { readNodeRunFixtures } from './helpers/model'
import {
  ACTED,
  ASK,
  ask,
  ASKED_TOO,
  DONE,
  NEVER,
  newId,
  personOf,
  say,
  type Step,
} from './helpers/questionTurns'
import { openSharedDatabase, shareDatabase } from './helpers/sharedDatabase'
import {
  startTaskLife,
  type Death,
  type ServiceWrite,
  type TaskLife,
} from './helpers/taskServiceLife'
import {
  adds,
  CALLS_ANOTHER,
  IN_ROUND_TWO,
  LOOKS,
  LOOPED,
  seenIn,
  theOtherWorkflow,
  wrapperScenes,
  type Plan,
  type Scene,
  writes,
} from './helpers/wrapperScenes'

/** Six services one after the other, each of which starts a program and lets agents run. */
const LIVES_LIMIT = 300_000

const becomes = (state: string, ...run: string[]): ServiceWrite => ({
  table: 'node_runs',
  verb: 'update',
  values: [state, ...run],
})
const mergeBecomes = (state: string, run: string): ServiceWrite => ({
  table: 'node_run_runtime_states',
  verb: 'update',
  values: [state, run],
})
const progressOf = (kind: 'git' | 'loop'): ServiceWrite => ({
  table: 'node_run_runtime_states',
  verb: 'update',
  text: `"kind":"${kind}"`,
})
/** The new run of a finished wrapper is written, and that of one that starts anew. */
const GOES_ON: ServiceWrite = { table: 'node_runs', verb: 'insert', values: ['wrapper-goes-on'] }
const STARTS_ANEW: ServiceWrite = { table: 'node_runs', verb: 'insert', values: ['wrapper-init'] }

/** Hands the task over to services of their own. The person's act was the last that happened to it. */
async function withServices(
  provider: ProviderHarness,
  f: Scene,
  run: (task: Awaited<ReturnType<typeof handOver>>) => Promise<void>,
): Promise<void> {
  const cleanups: (() => Promise<void>)[] = []
  try {
    await run(await handOver(provider, f, cleanups))
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
}

async function handOver(
  provider: ProviderHarness,
  { taskId, root, worktree, content, turns, agentCommand }: Scene,
  cleanups: (() => Promise<void>)[],
) {
  const userId = newId()
  await insertOne(provider.db, tablesOf(provider.db).users, {
    id: userId,
    username: userId,
    displayName: userId,
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  const shared = await shareDatabase(provider, root)
  const { binding, close } = openSharedDatabase(shared)
  cleanups.push(close)
  const seen = seenIn({ db: binding.db, taskId, root, worktree, content, turns })

  const start = (how: Pick<TaskLife, 'death' | 'staysOn'> = {}) => {
    const life = startTaskLife({ shared, taskId, userId, root, agentCommand, ...how })
    cleanups.push(life.kill)
    return life
  }
  /** The state of a wrapper's newest run, and that of its merge. */
  const stands = async (nodeId: string) => {
    const { status, mergeState } = await seen.newest(nodeId)
    return mergeState === null ? status : `${status} ${mergeState}`
  }
  return {
    ...seen,
    ...personOf(binding.db, taskId),
    start,
    stands,
    /** Waits until an agent is at work in its n-th turn, in this task or in one that it has called. */
    atWork: async (agent: string, turn = 1) => {
      await eventually(
        async () => ({
          turns: turns().filter((name) => name === agent).length,
          process: (await readNodeRunFixtures(binding.db, { nodeId: agent }))
            .sort((a, b) => a.seq - b.seq)
            .at(-1)?.pid,
        }),
        ({ turns: begun, process }) => begun === turn && process != null,
        { what: `${agent} is at work`, timeoutMs: 60_000 },
      )
    },
    /** The next service dies there. `left`: the text files of the task by then, and how its wrappers stand. */
    dies: async (death: Death, left: Readonly<Record<string, string>>) => {
      expect(await start({ death }).ended()).toBe('killed')
      const found: Record<string, unknown> = {}
      for (const name of Object.keys(left))
        found[name] = name === 'files' ? await seen.look(name) : await stands(name)
      expect(found).toEqual(left)
    },
    /** The next service is left alone until the task has come to rest. */
    lives: async () => expect(await start().ended()).toBe('at rest'),
  }
}

/** git{coder} → git{loop{asker → fixer}}: when the question goes to the coder, the loop and the wrapper around it are open. */
const NESTED = {
  ...LOOPED,
  git: { box: ['coder'], big: ['desk'] },
} as const satisfies Plan
/** loop{coder → check} → git{maker → asker}: the wrapper with the question has a change of its own. */
const LOOP_IN_FRONT = {
  agents: {
    coder: { req: 'in' },
    check: { code: 'coder' },
    maker: { found: 'rounds' },
    asker: { made: 'maker' },
  },
  loop: { rounds: { nodes: ['coder', 'check'], max: 3, until: 'check' } },
  git: { desk: ['maker', 'asker'] },
  asks: ['asker'],
} as const satisfies Plan
const ASKS_AFTER_A_CHANGE: Step = { ...ASK, writeFiles: { 'early.txt': '1\n' } }

const AS_IF_NEVER_KILLED = {
  turns: 'coder asker fixer asker coder asker fixer',
  box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
  desk: ['done wrapper-init: ready'],
  big: ['done wrapper-init: f g'],
  coder: ['req=x', 'req=x | Which database?'],
  files: 'a c f g',
}

describeEachProvider('RFC-751 the service is killed', (provider) => {
  const scene = wrapperScenes(provider)
  /** A task whose question has been given to the coder, answered and sent; nobody has gone on with it yet. */
  const sent = async (plan: Plan, script: Parameters<typeof scene>[1]) => {
    const f = await scene(plan, script)
    await f.giveTo('coder')
    await f.answer('continue')
    await f.sendStaged()
    return f
  }

  describe('while two open wrappers, one in the other, stand aside', () => {
    test(
      'at each step until the finished one in front has gone on',
      async () => {
        await withServices(provider, await sent(NESTED, IN_ROUND_TWO), async (task) => {
          const big = (await task.newest('big')).id
          // The inner one is through. The list of the outer one is written down, and its files are still to be merged.
          await task.dies(
            { before: [mergeBecomes('pending-merge', big)] },
            { desk: 'pending merged', big: 'running isolating', files: 'a' },
          )
          await task.dies({ at: 'merge', run: big }, { big: 'running pending-merge', files: 'a' })
          // The files are there, and nothing says so yet.
          await task.dies(
            { before: [mergeBecomes('merged', big)] },
            { big: 'interrupted pending-merge', files: 'a f' },
          )
          await task.dies(
            { before: [GOES_ON, becomes('running')] },
            { big: 'interrupted merged', box: 'pending', files: 'a f' },
          )
          const box = (await task.newest('box')).id
          await task.dies(
            { before: [becomes('done', box)] },
            { box: 'running merged', files: 'a c f' },
          )
          await task.lives()
          await task.shows(AS_IF_NEVER_KILLED)
          expect(await task.said('coder')).toEqual(['a', 'a c f'])
          expect(await task.said('asker')).toEqual(['look again', 'a c f'])
        })
      },
      LIVES_LIMIT,
    )

    test(
      'at each step of their way back to work',
      async () => {
        const f = await sent(NESTED, IN_ROUND_TWO)
        await withServices(provider, f, async (task) => {
          const big = (await task.newest('big')).id
          const desk = (await task.newest('desk')).id
          /** Whether the outer one has a folder, whether that is noted, and whether its next stretch has begun there. */
          const folder = async () => {
            const { isoWorktreePath, wrapperProgressJson } = await task.newest('big')
            if (!existsSync(join(f.root, 'iso', f.taskId, big))) return 'none'
            if (isoWorktreePath === null) return 'made'
            return JSON.parse(wrapperProgressJson!).start === null ? 'noted' : 'begun'
          }
          for (const [death, stands, has] of [
            // It has noted what it reads now, before it has any of that.
            [{ before: [mergeBecomes('isolating', big)] }, 'running merged', 'none'],
            [{ at: 'create', run: big }, 'running isolating', 'none'],
            [{ before: [mergeBecomes('isolating', big)] }, 'running isolating', 'made'],
            [{ before: [progressOf('git')] }, 'running isolating', 'noted'],
            [{ before: [becomes('running', desk)] }, 'running isolating', 'begun'],
          ] as const satisfies readonly [Death, string, string][]) {
            await task.dies(death, { big: stands, files: 'a c f' })
            expect(await folder()).toBe(has)
          }
          await task.lives()
          await task.shows(AS_IF_NEVER_KILLED)
          expect(await task.said('asker')).toEqual(['look again', 'a c f'])
        })
      },
      LIVES_LIMIT,
    )

    test(
      'before they are marked as waiting, and while the node in front is at work',
      async () => {
        const f = await sent(NESTED, {
          ...IN_ROUND_TWO,
          coder: [adds('a'), { ...adds('c'), waitFile: NEVER }, adds('c')],
        })
        await withServices(provider, f, async (task) => {
          const big = (await task.newest('big')).id
          await task.dies(
            { before: [becomes('pending', big)] },
            { big: 'running merged', files: 'a f' },
          )
          const service = task.start()
          await task.atWork('coder', 2)
          await service.kill()
          expect(await task.stands('box')).toBe('running isolating')
          // The loop waits as before. The one around it was cut off just before it was marked, and nothing else marks it.
          await task.dies(
            { before: [becomes('running', (await task.newest('box')).id)] },
            { box: 'interrupted isolating', desk: 'pending merged', big: 'interrupted merged' },
          )
          await task.lives()
          await task.shows({
            ...AS_IF_NEVER_KILLED,
            turns: 'coder asker fixer asker coder coder asker fixer',
            coder: ['req=x', 'req=x | Which database?', 'req=x | Which database?'],
          })
        })
      },
      LIVES_LIMIT,
    )
  })

  test(
    'before a git wrapper has noted what it has found in its first folder: it still lists its own change only',
    async () => {
      const f = await scene(
        { agents: { coder: { req: 'in' }, maker: { made: 'coder' } }, git: { box: ['maker'] } },
        { coder: [adds('c')], maker: [adds('m')] },
        { unstarted: true },
      )
      await withServices(provider, f, async (task) => {
        await task.dies({ before: [progressOf('git')] }, { box: 'running isolating', files: 'c' })
        await task.lives()
        await task.shows({ turns: 'coder maker', box: ['done wrapper-init: m'], files: 'c m' })
      })
    },
    LIVES_LIMIT,
  )

  test(
    'before the last merge of a wrapper that has stood aside is noted, and before its end is: its list holds what was merged',
    async () => {
      const f = await sent(
        {
          agents: { coder: { req: 'in' }, maker: { made: 'coder' }, asker: { one: 'maker' } },
          git: { desk: ['maker', 'asker'] },
          asks: ['asker'],
        },
        {
          coder: [say('1'), say('2')],
          maker: [
            writes({ 'm.txt': '1\n', 'r.md': '# other\n' }, 'm 1'),
            writes({ 'k.txt': '1\n', 'r.md': '# r\n' }, 'm 2'),
          ],
          asker: [ASK, DONE],
        },
      )
      await withServices(provider, f, async (task) => {
        const desk = (await task.newest('desk')).id
        await task.dies(
          { before: [becomes('pending', desk), mergeBecomes('merged', desk)] },
          { desk: 'running pending-merge', files: 'k m' },
        )
        await task.dies(
          { before: [becomes('done', desk)] },
          { desk: 'running merged', files: 'k m' },
        )
        await task.lives()
        await task.shows({
          turns: 'coder maker asker coder maker asker',
          desk: ['done wrapper-init: k m'],
        })
      })
    },
    LIVES_LIMIT,
  )

  // Two kinds of question wait for the asker, and its run for the first is over. The next service sent the other one on in its
  // first step, before the wrapper brought in what that run had changed. The new run took its place, and the change was gone,
  // or the loop had failed for it (seen on 2026-12-30, older than RFC-751). Without a wrapper the merge comes first anyway.
  test.each([
    ['a git wrapper', { git: { box: ['asker'] } }],
    ['a loop', { loop: { box: { nodes: ['asker'], max: 3, until: 'asker', is: '*' } } }],
  ] as const)(
    'before the change of a node in %s is merged, for which a question was held back: that waits for the change',
    async (_, around) => {
      const own = 'Name it c.'
      const f = await scene(
        { agents: { first: { req: 'in' }, asker: { doc: 'first' } }, asks: ['asker'], ...around },
        { first: [say('doc')], asker: [ASK, adds('c', 'found 1'), LOOKS] },
      )
      await f.answerOnTheBoard('Which database?')
      const heldBack = await f.addQuestion('asker', own)
      await f.dispatch(...(await f.unsent()))
      await withServices(provider, f, async (task) => {
        const asker = (await task.newest('asker')).id
        for (const [death, merge] of [
          [{ before: [mergeBecomes('pending-merge', asker)] }, 'isolating'],
          [{ at: 'merge', run: asker }, 'pending-merge'],
        ] as const satisfies readonly [Death, string][]) {
          await task.dies(death, { asker: `done ${merge}`, files: '' })
          expect(await f.unsent()).toEqual([heldBack])
        }
        await task.lives()
        await task.shows({
          turns: 'first asker asker asker',
          asker: ['doc=doc', 'doc=doc | Which database?', `doc=doc | ${own}`],
          files: 'c',
        })
        expect(await task.said('asker')).toEqual(['found 1', 'c'])
      })
    },
    LIVES_LIMIT,
  )

  test(
    'while a wrapper that starts anew takes back a question, and before it has its new run: a person is asked once more, and only that counts',
    async () => {
      const own = 'Name it c.'
      const f = await scene(
        {
          agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, asker: { made: 'coder' } },
          git: { desk: ['coder', 'asker'] },
          asks: ['asker'],
        },
        {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a'), adds('b')],
          asker: [ASK, ask(ASKED_TOO)],
        },
      )
      await f.addQuestion('planner', own)
      await f.dispatch(...(await f.unsent(own)))
      await f.loseFolders()
      await withServices(provider, f, async (task) => {
        const gate = (await task.newest('gate-asker')).id
        // The question is off the board, and the run that waits for its answer is still there.
        await task.dies(
          { before: [becomes('canceled', gate)] },
          { desk: 'interrupted abandoned', 'gate-asker': 'awaiting_human', files: '' },
        )
        expect(Object.keys(await task.cards())).toEqual([own])
        await task.dies(
          { before: [STARTS_ANEW] },
          { desk: 'interrupted abandoned', 'gate-asker': 'canceled' },
        )
        await task.lives()
        await task.shows({
          task: 'awaiting_human',
          turns: 'planner coder asker planner coder asker',
          desk: ['interrupted wrapper-init', 'awaiting_human wrapper-init'],
        })
        expect(Object.keys(await task.cards()).sort()).toEqual([own, ASKED_TOO].sort())
      })
    },
    LIVES_LIMIT,
  )

  test(
    'before a finished loop has its new run, and before that one has written down its round: it goes on where the loop had stopped',
    async () => {
      const f = await sent(LOOP_IN_FRONT, {
        coder: [adds('a'), adds('b'), adds('c')],
        check: [say('again'), DONE, DONE],
        maker: [adds('d'), adds('e')],
        asker: [ASKS_AFTER_A_CHANGE, LOOKS],
      })
      await withServices(provider, f, async (task) => {
        await task.dies(
          { before: [GOES_ON] },
          { desk: 'pending merged', rounds: 'done merged', files: 'a b d' },
        )
        await task.dies(
          { before: [GOES_ON, progressOf('loop')] },
          { rounds: 'running isolating', files: 'a b d' },
        )
        await task.lives()
        await task.shows({
          turns: 'coder check coder check maker asker coder check maker asker',
          rounds: ['done wrapper-init: ready', 'done wrapper-goes-on: ready'],
          desk: ['done wrapper-init: d e'],
          files: 'a b c d e',
        })
        // In which rounds the check spoke, counted from 1.
        expect((await task.all('check')).map((run) => run.iteration + 1)).toEqual([1, 2, 2])
        // What it had written before it asked was never in the folder of the wrapper: it has not ended, and starts anew here.
        expect(await task.said('asker')).toEqual(['a b c d e'])
      })
    },
    LIVES_LIMIT,
  )

  test(
    'while a task that the open wrapper has called is at work: the wrapper stands aside, goes on, and takes that task back',
    async () => {
      const f = await scene(
        {
          agents: {
            coder: { req: 'in' },
            asker: { diff: 'box' },
            judge: { found: 'asker', made: 'call.report' },
          },
          git: { box: ['coder'], desk: ['asker', 'call', 'judge'] },
          asks: ['asker'],
          more: CALLS_ANOTHER,
        },
        {
          coder: [adds('a'), adds('c')],
          // The other task has begun by then: one that is waiting for an answer starts none.
          asker: [{ ...ASK, waitFile: ACTED }, LOOKS],
          worker: [
            { ...adds('w', 'report 1'), waitFile: NEVER },
            adds('v', 'report 2'),
            adds('u', 'report 3'),
          ],
          judge: [DONE],
        },
        { unstarted: true, columns: theOtherWorkflow(provider.db) },
      )
      await withServices(provider, f, async (task) => {
        const service = task.start({ staysOn: true })
        await task.atWork('worker')
        writeFileSync(join(f.root, 'st', ACTED), '')
        await eventually(
          async () => await task.look('task'),
          (status) => status === 'awaiting_human',
          { what: 'the question is asked', timeoutMs: 60_000 },
        )
        await task.giveTo('coder')
        await task.answer('continue')
        await task.sendStaged()
        await service.kill()
        await task.lives()
        await task.shows({
          // The task that was at work ends first, with what it had been told; then the workflow is called for the new code.
          ran: 'asker asker coder coder judge worker worker worker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: u v'],
          judge: ['found=a c made=report 3'],
          files: 'a c u v',
        })
      })
    },
    LIVES_LIMIT,
  )
})
