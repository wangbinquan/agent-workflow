// RFC-751 — an open wrapper stands aside and goes on. Two things that can be in one work in a folder of their own as well,
// so each gets a case: a node that calls another workflow, whose task works in the folder of that node, and a repository
// that has another one in it as a submodule.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runGit } from '@/platform/execution/local/gitProcess'

import { describeEachProvider } from './helpers/eachProvider'
import { ASK, DONE, TURNS_LIMIT } from './helpers/questionTurns'
import { useScopedEnv } from './helpers/scopedEnv'
import { installTaskLifecycleAfterCommitTestPump } from './helpers/taskLifecycleCommittedEvents'
import { testTaskTerminalWatch } from './helpers/taskTerminalWatch'
import { adds, CALLS_ANOTHER, theOtherWorkflow, wrapperScenes } from './helpers/wrapperScenes'

/** Git refuses to fetch a submodule from a folder unless somebody has allowed it. */
const ALLOWS_FOLDERS =
  '[protocol "file"]\n\tallow = always\n[user]\n\tname = t\n\temail = t@t.test\n'
/** Puts another repository into this one as `lib`. */
async function withALibrary(directory: string): Promise<void> {
  const library = join(directory, '..', 'library')
  if (!existsSync(library)) {
    mkdirSync(library)
    await runGit(library, ['init', '-b', 'main'])
    writeFileSync(join(library, 'lib.md'), '# lib\n')
    await runGit(library, ['add', '.'])
    await runGit(library, ['commit', '-m', 'init'])
  }
  await runGit(directory, ['submodule', 'add', '-q', library, 'lib'])
  await runGit(directory, ['commit', '-m', 'with a library'])
}

const scopedEnv = useScopedEnv()

describeEachProvider('RFC-751 what an open wrapper that stands aside may hold', (provider) => {
  const scene = wrapperScenes(provider)

  test(
    'a node that calls another workflow: it is called again for the new code, and its files come out both times',
    async () => {
      // Without it the call would notice by looking every twenty seconds that the other task is over. The complete
      // application of the other engine tells it by itself, or it looks.
      const uninstall =
        provider.applicationBinding.provider === 'sqlite'
          ? installTaskLifecycleAfterCommitTestPump(provider.db, {
              onExecutionWatch: (db, taskId, status) =>
                testTaskTerminalWatch(db).notify(taskId, status),
            })
          : () => {}
      try {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, asker: { found: 'call.report' } },
            git: { box: ['coder'], desk: ['call', 'asker'] },
            asks: ['asker'],
            more: CALLS_ANOTHER,
          },
          {
            coder: [adds('a'), adds('c')],
            worker: [adds('w', 'report 1'), adds('v', 'report 2')],
            asker: [ASK, DONE],
          },
          { columns: theOtherWorkflow(provider.db) },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder worker asker coder worker asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: v w'],
          asker: ['found=report 1', 'found=report 2 | Which database?'],
          files: 'a c v w',
        })
        expect(await f.said('coder')).toEqual(['a', 'a c w'])
      } finally {
        uninstall()
      }
    },
    TURNS_LIMIT,
  )

  describe('a repository with a submodule', () => {
    const folder = mkdtempSync(join(tmpdir(), 'aw-rfc751-gitconfig-'))
    const config = join(folder, 'gitconfig')
    beforeAll(() => writeFileSync(config, ALLOWS_FOLDERS))
    beforeEach(() => scopedEnv.set('GIT_CONFIG_GLOBAL', config))
    afterAll(() => rmSync(folder, { recursive: true, force: true }))

    test(
      'what was changed in the submodule comes out, goes in again, and is listed by its path',
      async () => {
        const f = await scene(
          {
            agents: {
              coder: { req: 'in' },
              first: { req: 'in' },
              asker: { one: 'first', diff: 'box' },
            },
            git: { box: ['coder'], desk: ['first', 'asker'] },
            asks: ['asker'],
          },
          {
            coder: [adds('lib/a'), adds('lib/c')],
            first: [adds('lib/f')],
            asker: [ASK, adds('lib/g')],
          },
          { repository: withALibrary },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder first asker coder asker',
          box: ['done wrapper-init: lib/a', 'done wrapper-goes-on: lib/a lib/c'],
          desk: ['done wrapper-init: lib/f lib/g'],
          files: 'lib/a lib/c lib/f lib/g',
        })
        expect(await f.said('coder')).toEqual(['lib/a', 'lib/a lib/c lib/f'])
      },
      TURNS_LIMIT,
    )
  })
})
