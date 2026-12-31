// RFC-751 — with the automatic commit switched on, everything that lies in the task's folder is committed whenever a node of
// the workflow itself is done. An open wrapper that has stood aside has left half of its work there. That half must not be
// committed before the wrapper is over: then one commit takes it all, with what was changed in front of it.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { patchTaskFixture } from './helpers/model'
import { ACTED, ASK, ask, ASKED, ASKED_TOO, NEVER, say, TURNS_LIMIT } from './helpers/questionTurns'
import {
  adds,
  IN_ROUND_TWO,
  LOOKS,
  LOOPED,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const COMMITS = { columns: { autoCommitPush: true } }
/** Another node reads the list as well, beside the loop: it is done while the loop is still open. */
const WITH_A_NEIGHBOUR: Plan = { ...LOOPED, agents: { ...LOOPED.agents, aside: { diff: 'box' } } }

describeEachProvider('RFC-751 what is committed around an open wrapper', (provider) => {
  const scene = wrapperScenes(provider)

  describe('half of its work is committed', () => {
    test(
      'neither while the node in front of it works nor when that one or a neighbour is done, but with the whole',
      async () => {
        const f = await scene(
          WITH_A_NEIGHBOUR,
          {
            ...IN_ROUND_TWO,
            coder: [adds('a'), { ...adds('c'), waitFile: ACTED }],
            aside: [adds('s'), say('nothing more')],
          },
          COMMITS,
        )
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        const atWork = await f.duringTurn(f.turns().length + 1, () => f.history())
        expect(atWork).toEqual({ commits: ['a', 's'], open: 'f' })
        await f.shows({ desk: ['done wrapper-init: ready'] })
        expect(await f.history()).toEqual({ commits: ['a', 's', 'c f g'], open: '' })
      },
      TURNS_LIMIT,
    )

    test(
      'nor after it has failed, nor while it starts anew',
      async () => {
        const f = await scene(
          WITH_A_NEIGHBOUR,
          {
            coder: [adds('a'), adds('c'), adds('d')],
            asker: [say('look again'), ASK, LOOKS],
            fixer: [adds('f', 'fixed'), { crash: true }, adds('g', 'ready')],
            aside: [adds('s'), say('nothing more')],
          },
          COMMITS,
        )
        await f.hand('coder')
        await f.shows({ task: 'failed', desk: ['failed wrapper-init'] })
        expect(await f.history()).toEqual({ commits: ['a', 's'], open: 'c f' })
        // The next drive looks for what the one before it has left uncommitted. This is not for it.
        await f.retry('coder', 'with what follows')
        await f.shows({ desk: ['failed wrapper-init', 'done wrapper-init: ready'] })
        expect(await f.history()).toEqual({ commits: ['a', 's', 'c d f g'], open: '' })
      },
      TURNS_LIMIT,
    )
  })

  describe('a commit of two repositories is on its way', () => {
    /** The agents work in the folder of `a`. This one writes into `b`. */
    const intoB = (name: string, says?: string) => writes({ [`../b/${name}.txt`]: '1\n' }, says)
    const IN_B = {
      coder: [writes({ 'a.txt': '1\n', '../b/b.txt': '1\n' }), intoB('c')],
      asker: IN_ROUND_TWO.asker,
      fixer: [intoB('f', 'fixed'), intoB('g', 'ready')],
    }
    const saved = say('saved')
    /**
     * Nothing has been committed so far, so the next drive begins with that. While the message for the first repository is
     * being written, the commit has yet to look what there is in the second.
     */
    const switchOn = async (f: Scene) =>
      await patchTaskFixture(f.db, { id: f.taskId }, { autoCommitPush: true })

    test.each([
      [
        'a node in front of it is to run again',
        async (f: Scene) => {
          await f.giveTo('coder')
          await f.answer('continue')
          await f.sendStaged()
        },
        'b, c f g',
      ],
      [
        'one has run again since it was opened, as version 0.20.1 let it',
        async (f: Scene) => {
          await f.storedAsBefore('desk')
          await f.hasReadAnEarlierRun('desk', 'box')
          await f.answer('continue')
        },
        'b, f g',
      ],
    ] as const)(
      '%s: the wrapper waits for the commit to end before it brings anything back',
      async (_, act, inB) => {
        const f = await scene(
          LOOPED,
          { ...IN_B, commit: [{ ...saved, waitFile: ACTED }] },
          { mounts: ['a', 'b'] },
        )
        await act(f)
        await switchOn(f)
        const begun = f.turns().length + 1
        await f.duringTurn(begun, async () => {
          // Time enough for a wrapper that does not wait, and for the coder behind it. One that waits is not in a hurry.
          for (let i = 0; i < 100 && f.turns().length === begun; i += 1) await Bun.sleep(20)
          expect(f.turns()).toHaveLength(begun)
          expect(await f.look('files')).toBe('a/a b/b')
        })
        await f.shows({ desk: ['done wrapper-init: ready'] })
        expect(await f.history('a')).toEqual({ commits: ['a'], open: '' })
        const { commits, open } = await f.history('b')
        expect([commits.join(', '), open]).toEqual([inB, ''])
      },
      TURNS_LIMIT,
    )

    test(
      'another node ends while the wrapper waits for it: nothing else is committed before the wrapper has ended',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: { ...LOOPED.agents, other: { req: 'in' } },
            asks: ['asker', 'other'],
          },
          {
            ...IN_B,
            other: [ask(ASKED_TOO), writes({ 'o.txt': '1\n', '../b/o.txt': '1\n' })],
            // The third message belongs to the next commit. If that has begun too early, it comes to the second repository
            // when the wrapper has brought back what it has.
            commit: [{ ...saved, waitFile: ACTED }, saved, { ...saved, waitFile: NEVER }, saved],
          },
          { mounts: ['a', 'b'] },
        )
        await f.giveTo('coder', ASKED)
        await f.answer('continue', ASKED)
        await f.answer('continue', ASKED_TOO)
        await f.sendStaged()
        await switchOn(f)
        const stands = async (nodeId: string, how: 'mergeState' | 'status', is: string) =>
          await eventually(
            async () => (await f.newest(nodeId))[how],
            (state) => state === is,
            { what: `${nodeId} is ${is}`, timeoutMs: 60_000 },
          )
        const { stoodAside } = await f.duringTurn(f.turns().length + 2, async () => {
          await stands('other', 'mergeState', 'merged')
          const nowOver = () => writeFileSync(join(f.root, 'st', NEVER), '')
          return { stoodAside: stands('desk', 'status', 'pending').then(nowOver) }
        })
        await stoodAside
        await f.shows({ desk: ['done wrapper-init: ready'] })
        expect(await f.history('a')).toEqual({ commits: ['a', 'o'], open: '' })
        expect(await f.history('b')).toEqual({ commits: ['b o', 'c f g'], open: '' })
      },
      TURNS_LIMIT,
    )
  })

  test(
    'a review sends the wrapper back after it has stood aside: the half that it left is committed with what its new run changes',
    async () => {
      const f = await scene(
        {
          agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, reader: { diff: 'box' } },
          git: { box: ['coder', 'inner'] },
          reviews: { inner: { shows: 'coder' }, check: { shows: 'reader', again: ['box'] } },
        },
        {
          planner: [say('plan 1'), adds('p', 'plan 2')],
          coder: [adds('a', 'doc 1'), adds('b', 'doc 2'), adds('c', 'doc 3'), adds('d', 'doc 4')],
          reader: [say('doc')],
        },
        COMMITS,
      )
      await f.decide('approved', 'inner')
      await f.retry('coder', 'alone')
      await f.retry('planner', 'alone')
      await f.shows({
        task: 'awaiting_review',
        coder: ['plan=plan 1', 'plan=plan 1', 'plan=plan 2'],
        box: ['done wrapper-init: a', 'awaiting_review wrapper-goes-on'],
        files: 'a b p',
      })
      await f.decide('iterated', 'check')
      expect(await f.history()).toEqual({ commits: ['a'], open: 'b p' })
      await f.decide('approved', 'inner')
      expect(await f.history()).toEqual({ commits: ['a', 'b d p'], open: '' })
    },
    TURNS_LIMIT,
  )

  test(
    'the branch of the wrapper is not taken any more: what it had brought back is committed with the next node',
    async () => {
      const f = await scene(
        {
          agents: { chooser: { req: 'in' }, first: { go: 'chooser' }, asker: { one: 'first' } },
          git: { desk: ['first', 'asker'] },
          takes: { desk: { go: 'chooser' } },
          asks: ['asker'],
        },
        {
          chooser: [
            adds('a'),
            { output: { 'out" active="false': 'not needed' }, writeFiles: { 'b.txt': '1\n' } },
          ],
          first: [adds('f')],
          asker: [ASK],
        },
        { ...COMMITS, agents: { chooser: { branchPorts: ['out'] } } },
      )
      await f.hand('chooser')
      await f.shows({ desk: ['skipped wrapper-init'], files: 'a b f' })
      expect(await f.history()).toEqual({ commits: ['a', 'b f'], open: '' })
    },
    TURNS_LIMIT,
  )
})
