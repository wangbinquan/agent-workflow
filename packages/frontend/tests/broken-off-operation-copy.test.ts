// What the page says when an operation of a task has broken off, and nobody knows whether it was carried out (RFC-328 §7.3).
// The task fails with the token `execution-effect-outcome-unknown`; whoever answers or decides something in it before it has
// gone on is refused with `task-stopped`, and in a task that has called it with `task-execution-outcome-unknown`.
//
// Until 2026-12-31 such a task did not fail but went on waiting, and the refusal was one English sentence.
//
// What the hint says depends on how the task goes on. A task that another one has called goes on through that one. A group
// whose members take turns does not go on at all, and the page says so in a notice of its own. Every other task has a button.
// If it was the merge of a node that broke off, the task then fails at that node again: only the node itself, run once more,
// makes up for it, and the page has no button for that. The hint says so whatever broke off, for the page must not read the
// message (RFC-145). A merge that fails while nobody is waited for, and that second failure, have a token of their own,
// `merge failed`. The first was a task that failed without a word of why, the second a stalled scheduler, with the advice to
// look at the diagnosis or to restart the daemon.
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { ApiError } from '../src/api/client'
import i18n, { setLanguage } from '../src/i18n'
import { resolveApiError } from '../src/i18n/errors'
import { describeTaskFailure, type TaskFailureInput } from '../src/lib/task-failure'
import { canOfferResume, howTaskGoesOn } from '../src/routes/tasks.detail'

const LANGUAGES = [
  ['zh-CN', '做没做成不知道', '继续任务'],
  ['en-US', 'whether it took effect is not known', 'Resume the task'],
] as const

/** Every refusal that a person meets here: what it says, and what it says to do first. */
const REFUSALS = [
  ['zh-CN', 'task-stopped', '失败或中断', '先到任务页让它继续'],
  ['en-US', 'task-stopped', 'has failed or was interrupted', 'Have the task go on'],
  ['zh-CN', 'illegal-task-transition', '现在的状态', '等节点做完再试'],
  ['en-US', 'illegal-task-transition', 'the state the task is in', 'once its nodes have finished'],
  ['zh-CN', 'task-execution-outcome-unknown', '做没做成不知道', '重试失败的节点'],
  ['en-US', 'task-execution-outcome-unknown', 'nobody knows', 'Retry the node that failed'],
  // A called task that was interrupted is taken up again when the one that has called it goes on; a retry there calls anew.
  ['zh-CN', 'call-row-finalized', '由上层任务调用', '到上层任务里点「继续任务」'],
  [
    'en-US',
    'call-row-finalized',
    'Another task has called this one',
    'Resume the task that has called',
  ],
] as const

describe('an operation of a task that has broken off', () => {
  beforeEach(async () => {
    if (!i18n.isInitialized)
      await new Promise<void>((resolve) => i18n.on('initialized', () => resolve()))
  })
  afterEach(() => setLanguage('zh-CN'))

  const failedBecause = (goesOn?: TaskFailureInput['goesOn']) =>
    describeTaskFailure({
      errorSummary: 'execution-effect-outcome-unknown',
      errorMessage: 'isolation-merge broke off: index.lock: File exists.',
      goesOn,
    })
  const notMerged = (goesOn?: TaskFailureInput['goesOn']) =>
    describeTaskFailure({ errorSummary: 'merge failed: one — before the task went on', goesOn })

  test.each(LANGUAGES)(
    '%s: why the task has failed, how it goes on, and what to do if it stops there again',
    (language, title, hint) => {
      setLanguage(language)
      const copy = failedBecause('here')
      expect(copy.matched).toBe('summary-token')
      expect(copy.title).toContain(title)
      expect(copy.hint).toContain(hint)
      expect(copy.hint).toContain('retry_node')
      // The list of tasks does not say which kind of task it is, and shows the title alone.
      expect(failedBecause()).toEqual({ ...copy, hint: undefined })
    },
  )

  test.each(LANGUAGES)(
    '%s: nobody is told to press a button that is not there, or does nothing',
    (language, title, button) => {
      setLanguage(language)
      const called = failedBecause('through-its-caller')
      expect(called.title).toContain(title)
      expect(called.hint).toContain(language === 'zh-CN' ? '到那里重试' : 'retry the node')
      expect(called.hint).not.toContain(button)
      const ended = failedBecause('not')
      expect(ended.title).toContain(title)
      expect(ended.hint).toBeUndefined()
    },
  )

  test.each([
    ['zh-CN', '没有合并进来', '重做这个节点', '继续任务'],
    ['en-US', 'was not merged', 'Run the node once more', 'Resume'],
  ] as const)(
    '%s: a merge that has failed: only the node itself makes up for it',
    (language, title, hint, button) => {
      setLanguage(language)
      const copy = notMerged('here')
      expect(copy.matched).toBe('summary-token')
      expect(copy.title).toContain(title)
      expect(copy.hint).toContain(hint)
      expect(copy.hint).toContain('retry_node')
      // The title stands alone in the drawer of the node that has called the task, and there the button does help.
      expect(copy.hint).toContain(button)
      expect(copy.title).not.toContain(button)
      // A node of a called task cannot be retried in it either.
      const called = notMerged('through-its-caller')
      expect(called.title).toBe(copy.title)
      expect(called.hint).toBe(failedBecause('through-its-caller').hint)
    },
  )

  test('which of them it is, is seen from the caller of the task, from its button and from its nodes', () => {
    const failed = { status: 'failed', worktreePath: '/w' } as const
    const goesOn = (more: Partial<Parameters<typeof howTaskGoesOn>[0]> = {}, hasNode = true) => {
      const task = { ...failed, ...more }
      const way = howTaskGoesOn(task, hasNode)
      if (way === 'here') expect(canOfferResume(task)).toBe(true)
      return way
    }
    // The server refuses these: a group whose members take turns, for one.
    const refused = { canRunAgain: false } as const
    expect([
      goesOn(),
      goesOn({ parentTaskId: null }),
      goesOn({ parentTaskId: '' }),
      goesOn({}, false),
    ]).toEqual(Array(4).fill('here'))
    expect(goesOn(refused)).toBe('not')
    expect([
      goesOn({ parentTaskId: 'caller' }),
      goesOn({ parentTaskId: 'caller', ...refused }),
    ]).toEqual(Array(2).fill('through-its-caller'))
    // A canceled task has no button, but its canceled node can be retried, if there is one and something to retry it in.
    const canceled = { status: 'canceled' } as const
    expect(goesOn(canceled)).toBe('by-its-node')
    expect(goesOn(canceled, false)).toBe('not')
    expect(goesOn({ ...canceled, ...refused })).toBe('not')
    expect(goesOn({ ...canceled, worktreePath: '' })).toBe('not')
    expect(goesOn({ ...canceled, workspaceState: 'pruned' })).toBe('not')
  })

  test.each(REFUSALS)(
    '%s: why an answer or a click is not taken, and what goes before it (%s)',
    (language, code, title, hint) => {
      setLanguage(language)
      const copy = resolveApiError(new ApiError(409, code, 'raw'))
      expect(copy.matched).toBe('exact')
      expect(copy.title).toContain(title)
      expect(copy.hint).toContain(hint)
    },
  )
})
