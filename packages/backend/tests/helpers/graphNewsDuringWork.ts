// News of a merge request that comes in while a second piece of work is under way (RFC-748): what the news is, where the
// work can stand then, and what there is to see afterwards.
import { expect } from 'bun:test'
import {
  git,
  RIGHT_RULE,
  turns,
  wholeReport,
  WRONG_RULE,
  type GraphJourney,
  type Tool,
} from './graphEmployeeJourney'
import {
  colleaguesFile,
  commit,
  firstWork,
  type MergeRequestJourney,
  type MergeRequestOptions,
} from './graphMergeRequestJourney'

export type News = (w: MergeRequestJourney) => Promise<void>
/** The merge request itself stays as it is. */
export const mainMoved: News = async (w) => {
  await w.colleague('main', commit('README.md', `${crypto.randomUUID()}\n`, 'something else'))
  await w.tell('lifecycle')
}
/** The workspace is rebuilt from this commit. */
export const branchMoved: News = async (w) => {
  await w.colleague(await w.branch(), colleaguesFile)
  await w.tell('lifecycle')
}
/** Somebody takes the pushes after this commit back. */
export const branchPutBack =
  (sha: string): News =>
  async (w) => {
    const on = await w.branch()
    await w.colleague(on, (folder) => {
      git(folder, 'reset', '-q', '--hard', sha)
      git(folder, 'push', '-q', '--force', 'origin', `HEAD:refs/heads/${on}`)
    })
    await w.tell('lifecycle')
  }
export const conflictWithMain: News = async (w) => {
  await w.colleague(
    'main',
    commit('src/booking.js', 'export const reserve = () => undefined\n', 'main moves on'),
  )
  await w.tell('conflict')
}
export const bothSides: Tool = (call) => {
  call.write('src/booking.js', `// main moved on\n${RIGHT_RULE}`)
  return { report: { outcome: 'completed', commitMessage: 'fix: 合并 main' } }
}
export const LOST =
  '合并请求的分支有了新的提交，工作区已经换成那里的代码；上一轮做完、还没有提交到合并请求的修改不在工作区里了。请先看合并请求里的代码：还需要这些修改的话，打开已批准的实现依据，点“按此依据发起实现”重新做一次；不需要的话，点“已处理，继续工作”。'

export const secondWork: Tool = (call) => {
  call.write('src/booking.js', RIGHT_RULE)
  call.write('src/second.js', 'export const second = true\n')
  return { report: wholeReport('第二轮') }
}
export const wrongWork: Tool = (call) => {
  call.write('src/booking.js', WRONG_RULE)
  return { report: wholeReport('错的一轮') }
}

/** Where the second piece of work stands when the news comes. */
export interface Point {
  readonly when: string
  /** What the implementing tool does after the first round. The last one makes the change that has to arrive. */
  tools(news: () => Promise<void>): Tool[]
  /** Brings the task there; the news comes in on the way, or at the end. */
  reach(w: MergeRequestJourney, news: () => Promise<void>): Promise<void>
}
export const between = (when: string, step: string): Point => ({
  when,
  tools: () => [secondWork],
  async reach({ j }, news) {
    await j.request()
    await j.drive(j.next(step))
    await news()
  },
})
export const whileItWorks: Point = {
  when: 'while the tool works',
  tools: (news) => [
    async (call) => {
      await news()
      return await secondWork(call)
    },
  ],
  reach: async ({ j }) => void (await j.request()),
}
export const CHECKS_DOWN = { verification: new Error('the checks cannot start') }
export const DISK_FULL = { candidate: 'fatal: write error: No space left on device' }
/** The verification that is due after `reach` stops because of `fault`, which has gone when the task goes on. */
export const verificationStopped = (
  when: string,
  fault: Partial<GraphJourney['faults']>,
  reach: (j: GraphJourney) => Promise<unknown>,
): Point => ({
  when,
  tools: () => [secondWork],
  async reach({ j }, news) {
    await j.request()
    await reach(j)
    Object.assign(j.faults, fault)
    expect(await j.drive()).toMatchObject({ state: 'blocked', currentWorkItemRef: 'verify-change' })
    Object.assign(j.faults, { verification: null, candidate: null })
    await news()
    await j.resume()
  },
})
export const checksDown = verificationStopped(
  'after the verification could not run',
  CHECKS_DOWN,
  (j) => j.drive(j.next('verify-change')),
)

export type OnCodeHost = (
  implement: Tool,
  care?: Readonly<Record<string, Tool>>,
  options?: MergeRequestOptions,
) => Promise<MergeRequestJourney>

export const steps = async ({ j }: MergeRequestJourney) =>
  (await j.roundRows()).map((round) => round.workItemRef)
/** The steps from the last implementation on. */
export async function since(w: MergeRequestJourney) {
  const all = await steps(w)
  return all.slice(all.lastIndexOf('implement-change'))
}
/** Every round with the step it kept. */
export const remembered = async ({ j }: MergeRequestJourney) =>
  (await j.roundRows()).map(
    ({ workItemRef, planJson }) =>
      [
        workItemRef,
        (JSON.parse(planJson) as { interruptedWorkItemRef?: string }).interruptedWorkItemRef,
      ] as const,
  )
/** The change of `secondWork` is in the merge request, on top of `before`. */
export async function published(w: MergeRequestJourney, ...before: string[]) {
  expect(await w.j.repair()).toBeNull()
  expect(await w.commits()).toEqual(['aw: feat: 第二轮', ...before, 'aw: feat: 第一轮'])
  expect(await w.file('src/second.js')).toBe('export const second = true')
}
/** The task stops and says it, and has nothing to come back to afterwards, now or with the next news. */
export async function saysItIsLost(w: MergeRequestJourney, ...commits: string[]) {
  const { j } = w
  const left = ['a colleague helps', ...commits, 'aw: feat: 第一轮']
  expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
  expect(await w.commits()).toEqual(left)
  // The page of the task does not show it as a candidate that waits to be pushed.
  const candidate = await j.contextState<{ status: string }>('development.change-candidate')
  expect(['published', 'obsolete']).toContain(candidate!.status)
  const before = (await steps(w)).length
  const verified = await j.verifications()
  await j.resume()
  expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
  expect(await j.repair()).toBeNull()
  await mainMoved(w)
  expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
  await w.colleague(await w.branch(), commit('NOTES.md', 'notes\n', 'a colleague goes on'))
  await w.tell('lifecycle')
  expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
  expect(new Set((await steps(w)).slice(before))).toEqual(new Set(['observe-mr', 'evaluate-ready']))
  expect(await j.verifications()).toEqual(verified)
  expect(await w.commits()).toEqual(['a colleague goes on', ...left])
}

/** The first piece of work is published, and the second one has come to `point` when the news is told. */
export async function interrupted(
  onCodeHost: OnCodeHost,
  point: Point,
  news: News,
  care: Readonly<Record<string, Tool>> = {},
  ...more: Tool[]
): Promise<MergeRequestJourney> {
  const tell = async () => await news(w)
  const w = await onCodeHost(turns(firstWork, ...point.tools(tell), ...more), care)
  await w.publish()
  await point.reach(w, tell)
  return w
}
