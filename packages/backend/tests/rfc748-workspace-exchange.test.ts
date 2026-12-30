// RFC-748: a workspace is replaced by moving the old one aside, moving the new one in and removing the old one. A service
// that ends between the two moves leaves the old one beside its place. These cases catch a step that starts without a
// workspace, or stops the task for good because there is none, although the whole workspace lies next to it.
// The exchange itself, with a stop at each of its steps, is in rfc370-employee-case-workspace-effects.test.ts.
import { describe, expect, test } from 'bun:test'
import { existsSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { Glob } from 'bun'
import { describeEachProvider } from './helpers/eachProvider'
import { crash, turns, wholeReport, type Tool } from './helpers/graphEmployeeJourney'
import {
  answering,
  BOTH_NAMES,
  COMMENT,
  firstWork,
  JOURNEY_MS,
  mergeRequestJourneys,
  pipelineTools,
  type MergeRequestJourney,
} from './helpers/graphMergeRequestJourney'

const journeyOnCodeHost = mergeRequestJourneys()

/** Leaves the workspace of the design, or that of the merge request, as a service does that ended between the two moves. */
function setAside({ root }: MergeRequestJourney, of: 'design' | 'merge request') {
  const [found, ...others] = new Glob(
    of === 'design'
      ? 'home/graph-development/*/workspace'
      : 'home/workspaces/employee-cases/*/scene/workspace',
  ).scanSync({ cwd: root, onlyFiles: false, absolute: true })
  expect([typeof found, others]).toEqual(['string', []])
  const scene = dirname(found!)
  renameSync(scene, `${scene}.replaced`)
  return { back: () => existsSync(scene) && !existsSync(`${scene}.replaced`) }
}
/** Drives the task until `step` is the next one. */
const until = async ({ j }: MergeRequestJourney, step: string) =>
  expect(await j.drive(j.next(step))).toMatchObject({ state: 'active', currentWorkItemRef: step })
const WHOLE = 'export const whole = true'
const halfWork: Tool = (call) => {
  call.write('src/half.js', 'export const half = true\n')
  return crash()
}
/** The change of the first round, whole, or of a later one. */
const wholeWork: Tool = (call) => {
  call.write('src/whole.js', `${WHOLE}\n`)
  if (call.files().includes('src/legacy.js')) return firstWork(call)
  return { report: wholeReport('第二轮') }
}
/** Its change arrives only when the workspace still holds what the crashed round had written. */
const restOfIt: Tool = (call) => {
  expect(call.files()).toContain('src/half.js')
  return wholeWork(call)
}

describeEachProvider('RFC-748 a workspace that lies beside its place', (harness) => {
  describe('in the workspace of the design', () => {
    test(
      'a round that goes on after a crash finds the work of that round',
      async () => {
        const w = await journeyOnCodeHost(harness.db, turns(halfWork, restOfIt), {})
        const { j } = w
        await j.request()
        expect(await j.drive()).toMatchObject({ state: 'blocked' })
        const aside = setAside(w, 'design')
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(aside.back()).toBe(true)
        expect(await w.file('src/whole.js')).toBe(WHOLE)
      },
      JOURNEY_MS,
    )

    for (const step of ['verify-change', 'deliver-result'])
      test(
        `${step} finds the finished work`,
        async () => {
          const w = await journeyOnCodeHost(harness.db, turns(wholeWork), {})
          const { j } = w
          await j.request()
          await until(w, step)
          setAside(w, 'design')
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.file('src/whole.js')).toBe(WHOLE)
        },
        JOURNEY_MS,
      )
  })

  describe('in the workspace of the merge request', () => {
    test(
      'a round of the design that goes on after a crash finds the work of that round',
      async () => {
        const w = await journeyOnCodeHost(harness.db, turns(firstWork, halfWork, restOfIt), {})
        const { j } = w
        await w.publish()
        await j.request()
        expect(await j.drive()).toMatchObject({ state: 'blocked' })
        setAside(w, 'merge request')
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await w.file('src/whole.js')).toBe(WHOLE)
      },
      JOURNEY_MS,
    )

    for (const step of ['verify-change', 'deliver-result', 'publish-mr'])
      test(
        `${step} finds the finished work of the design`,
        async () => {
          const w = await journeyOnCodeHost(harness.db, turns(firstWork, wholeWork), {})
          const { j } = w
          await w.publish()
          await j.request()
          await until(w, step)
          setAside(w, 'merge request')
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.file('src/whole.js')).toBe(WHOLE)
        },
        JOURNEY_MS,
      )

    test(
      'a care round that goes on after a crash finds the work of that round',
      async () => {
        const answer = answering('src/labels.js', BOTH_NAMES)
        const w = await journeyOnCodeHost(harness.db, turns(firstWork), {
          'repair-feedback': turns(
            (call) => {
              call.write('src/half.js', 'export const half = true\n')
              return crash()
            },
            (call) => {
              if (call.files().includes('src/half.js')) call.write('src/whole.js', `${WHOLE}\n`)
              return answer(call)
            },
          ),
        })
        const { j } = w
        await w.publish()
        w.comment('thread-1', COMMENT)
        await w.tell('review')
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'repair-feedback',
        })
        setAside(w, 'merge request')
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await w.file('src/whole.js')).toBe(WHOLE)
      },
      JOURNEY_MS,
    )

    for (const step of ['prepare-change', 'publish-mr'])
      test(
        `${step} finds the finished work of a care round`,
        async () => {
          const w = await journeyOnCodeHost(harness.db, turns(firstWork), {
            'repair-feedback': answering('src/labels.js', BOTH_NAMES),
          })
          const { j } = w
          await w.publish()
          w.comment('thread-1', COMMENT)
          await w.tell('review')
          await until(w, step)
          setAside(w, 'merge request')
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
        },
        JOURNEY_MS,
      )

    test(
      'collect-pipeline writes into the workspace that the repair then reads',
      async () => {
        const w = await journeyOnCodeHost(
          harness.db,
          turns(firstWork),
          pipelineTools((call) => {
            call.write('src/labels.js', BOTH_NAMES)
            return { report: { outcome: 'completed', commitMessage: 'fix: 流水线' } }
          }),
          { pipeline: () => 'fail' },
        )
        const { j } = w
        await w.publish()
        const aside = setAside(w, 'merge request')
        await w.tell('pipeline')
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(aside.back()).toBe(true)
        expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
      },
      JOURNEY_MS,
    )
  })
})
