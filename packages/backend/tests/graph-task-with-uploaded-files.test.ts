// A graph task that starts with uploaded files. Its launch failed after the task had been stored, and every later read of
// the task as well: the page got the digest of each file, and its data refuse a key they do not know. Nobody can have gone
// further since, so this goes the whole way of such a file: the page, the tools of the design, of the implementation and of
// the merge request care, the merge request, and the workspace after the push of a colleague. It also catches a temporary
// file that does not lie where the request tells the tools to look for it.
import { expect, test } from 'bun:test'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stableIdentityComponent } from '@/platform/contracts/gitRef'
import { describeEachProvider } from './helpers/eachProvider'
import {
  designAsItIs,
  turns,
  wholeReport,
  type Tool,
  type ToolCall,
} from './helpers/graphEmployeeJourney'
import {
  answering,
  BOTH_NAMES,
  colleaguesFile,
  COMMENT,
  firstWork,
  JOURNEY_MS,
  mergeRequestJourneys,
} from './helpers/graphMergeRequestJourney'

const journeyOnCodeHost = mergeRequestJourneys()
const SPEC = '# 预约规则\n'
const REVISED = `${SPEC}同一时段最多一笔。\n`
const NOTE = '只给工具看的说明\n'

/** Where the tool of a round is told to look for the files, in the order of the request. */
function toldPlaces({ plan }: ToolCall): string[] {
  const { contextsJson } = JSON.parse(plan.inputEnvelopeJson) as { contextsJson: string }
  type Request = { readonly uploads: { readonly targetPath: string }[] }
  return (JSON.parse(contextsJson) as { stateJson: string }[])
    .map(({ stateJson }) => (JSON.parse(stateJson) as { request?: Request }).request)
    .find((request) => request !== undefined)!
    .uploads.map(({ targetPath }) => targetPath)
}

describeEachProvider('a graph task with uploaded files', (harness) => {
  test(
    'it starts, its page can be read, and every tool finds the files where the request says, before the merge request and after it',
    async () => {
      const found: unknown[] = []
      const watching =
        (tool: Tool): Tool =>
        async (call) => {
          const [spec, note] = toldPlaces(call)
          found.push({
            step: call.plan.workItemRef,
            spec: call.read(spec!),
            note: call.read(note!),
            // What a tool in a copy of the workspace gets besides the files of the repository.
            noteIsGiven: call.inputFolders.some((folder) => note!.startsWith(`${folder}/`)),
          })
          return await tool(call)
        }
      const w = await journeyOnCodeHost(
        harness.db,
        turns(
          watching(firstWork),
          watching((call) => {
            call.write('docs/spec.md', REVISED)
            return { report: wholeReport('第二轮') }
          }),
        ),
        {
          'design-and-clarify': watching(designAsItIs),
          'repair-feedback': watching(answering('src/labels.js', BOTH_NAMES)),
        },
        {
          uploads: [
            { originalName: 'spec.md', content: SPEC, targetPath: 'docs/spec.md' },
            { originalName: '说明.txt', content: NOTE, targetPath: null },
          ],
        },
      )
      const { j } = w
      const page = JSON.parse((await j.runtime.queries.getCase(j.caseId)).projectionJson)
      expect(page.detail.input).toMatchObject({ kind: 'body-and-files' })
      expect(page.detail.input.uploads).toEqual([
        {
          artifactRef: expect.stringMatching(/^employee-input:/),
          originalName: 'spec.md',
          placement: 'repository',
          targetPath: 'docs/spec.md',
        },
        {
          artifactRef: expect.stringMatching(/^employee-input:/),
          originalName: '说明.txt',
          placement: 'temporary',
          targetPath: expect.stringMatching(/^\.agent-workflow\/inputs\/requirements\//),
        },
      ])

      await w.publish()
      expect(await w.file('docs/spec.md')).toBe(SPEC.trim())
      expect((await w.names()).filter((path) => path.startsWith('.agent-workflow'))).toEqual([])

      await w.colleague(await w.branch(), colleaguesFile)
      await w.tell('lifecycle')
      await w.comment('title', COMMENT)
      await w.tell('review')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await j.request()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual([
        'aw: feat: 第二轮',
        'aw: fix: 按检视意见改标题',
        'a colleague helps',
        'aw: feat: 第一轮',
      ])
      expect(await w.file('docs/spec.md')).toBe(REVISED.trim())
      expect(found).toEqual(
        ['design-and-clarify', 'implement-change', 'repair-feedback', 'implement-change'].map(
          (step) => ({ step, spec: SPEC, note: NOTE, noteIsGiven: true }),
        ),
      )
    },
    JOURNEY_MS,
  )

  test(
    'in a task that an earlier version began the temporary file lies with the material of the graph: its rounds start all the same, and after the hand-over the file is where the request says',
    async () => {
      const given: (readonly string[])[] = []
      const read: string[] = []
      const w = await journeyOnCodeHost(
        harness.db,
        (call) => {
          given.push(call.inputFolders)
          return firstWork(call)
        },
        {
          'repair-feedback': (call) => {
            read.push(call.read(toldPlaces(call)[0]!))
            return answering('src/labels.js', BOTH_NAMES)(call)
          },
        },
        { uploads: [{ originalName: '说明.txt', content: NOTE, targetPath: null }] },
      )
      const [design] = w.j.callsOf('design-and-clarify')
      const at = (path: string) => join(design!.workspacePath, path)
      const material = '.agent-workflow/inputs/graph'
      const told = toldPlaces(design!)[0]!
      mkdirSync(at(`${material}/uploads`))
      renameSync(at(told), at(`${material}/uploads/0-${stableIdentityComponent('说明.txt')}`))
      rmSync(at(dirname(told)), { recursive: true })

      await w.publish()
      await w.comment('title', COMMENT)
      await w.tell('review')
      expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(given).toEqual([[material]])
      expect(read).toEqual([NOTE])
    },
    JOURNEY_MS,
  )
})
