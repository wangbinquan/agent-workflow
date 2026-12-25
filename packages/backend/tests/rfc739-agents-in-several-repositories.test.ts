// RFC-066 / RFC-130 / RFC-739 — a task may hold several repositories, and whatever works in it works in all of them: its
// isolated worktrees are made for every repository, an agent is told every one and may enter it, and what was changed in
// any of them reaches the task.
//
// Until RFC-739 nothing ran an agent in a task with more than one repository. RFC-735 cut each list below the engine down to
// its first repository, one after the other, and every test on multi-repository tasks stayed green; the places were locked by
// their text (`source-text-rfc066-pr-b-guards`). The called workflow has its case in `rfc243-call-workflow`, the look at the
// baseline before a retry in `rfc359-w8-task-route-capability-parity`.
//
// Nothing here depends on where the agents run, so one deployment is enough.
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartScene,
  type RestartSceneSpec,
} from './helpers/restartScene'
import { definition, fanOut, workgroup } from './helpers/restartWorkflows'

const MOUNTS = ['svc-a', 'svc-b']

const TOLD = 'There are {{__repo_count__}}: {{__repo_names__}} at {{__repos__}}'

/** The agent at work is told both repositories, may enter both, and leaves a file named after it in each. */
async function worksInBoth(f: RestartScene, index: number, name: string, { told = true } = {}) {
  const { prompt, directory, config } = await f.work.started(index)
  const places = MOUNTS.map((mount) => join(dirname(directory), mount))
  expect(basename(directory)).toBe('svc-a')
  if (told) {
    expect(prompt).toContain('There are 2: ')
    expect(prompt).toContain(MOUNTS.join('\n'))
    expect(prompt).toContain(places.join('\n'))
  }
  for (const place of places) {
    // OpenCode asks its configuration about every directory but the one it was started in.
    expect(config).toContain(`${place}/*`)
    writeFileSync(join(place, `${name}.txt`), name)
  }
}

/** What each repository of the task holds under this name. */
const inBoth = (f: RestartScene, name: string) =>
  MOUNTS.map((mount) => f.inTask(`${mount}/${name}.txt`))

describeEachProvider('RFC-739 agents in a task with several repositories', (harness) => {
  const scene = (spec: RestartSceneSpec, run: (f: RestartScene) => Promise<void>) =>
    withRestartScene(harness, standaloneDeployment, { ...spec, mounts: MOUNTS }, async (f) => {
      await (await f.service()).start()
      await run(f)
    })

  for (const [name, around] of [
    ['an agent', []],
    ['an agent in a git wrapper', [{ id: 'wrapper', kind: 'wrapper-git', nodeIds: ['a'] }]],
  ] as const)
    test(
      name,
      async () => {
        const spec: RestartSceneSpec = {
          agents: { writer: {} },
          definition: (agent) =>
            definition({
              nodes: [
                { id: 'a', kind: 'agent-single', ...agent('writer'), promptTemplate: TOLD },
                ...around,
              ],
            }),
        }
        await scene(spec, async (f) => {
          await worksInBoth(f, 0, 'agent')
          f.work.finish(0, { summary: 'both' })
          expect(await f.settled()).toBe('done')
          expect(inBoth(f, 'agent')).toEqual(['agent', 'agent'])
        })
      },
      60_000,
    )

  test('the shards of a fan-out and their aggregator', async () => {
    const plain = fanOut()
    const spec: RestartSceneSpec = {
      ...plain,
      definition(agent, script) {
        const { nodes, ...rest } = plain.definition(agent, script)
        return {
          ...rest,
          nodes: nodes.map((node) =>
            node.kind === 'agent-single'
              ? { ...node, promptTemplate: `${String(node['promptTemplate'])} ${TOLD}` }
              : node,
          ),
        }
      },
    }
    await scene(spec, async (f) => {
      for (const shard of [0, 1]) await worksInBoth(f, shard, `shard-${shard}`)
      for (const shard of [0, 1]) f.work.finish(shard, { summary: `shard ${shard}` })
      await worksInBoth(f, 2, 'aggregator')
      f.work.finish(2, { report: 'both' })
      expect(await f.settled()).toBe('done')
      for (const name of ['shard-0', 'shard-1', 'aggregator'])
        expect(inBoth(f, name)).toEqual([name, name])
    })
  }, 60_000)

  test('a member of a workgroup', async () => {
    await scene(workgroup('free_collab', ['coder'], ['notes']), async (f) => {
      // Its prompt is the group's, which has no template of the workflow in it.
      await worksInBoth(f, 0, 'member', { told: false })
      f.work.finish(0, {
        wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
      })
      expect(await f.settled()).toBe('done')
      expect(inBoth(f, 'member')).toEqual(['member', 'member'])
    })
  }, 60_000)

  test('a script', async () => {
    const spec: RestartSceneSpec = {
      agents: {},
      definition: () =>
        definition({
          nodes: [
            {
              id: 's',
              kind: 'script',
              language: 'bash',
              readonly: false,
              script: `for place in . ../svc-b; do printf script > "$place/script.txt"; done
printf '%s' "$AW_REPOS_JSON" > repositories.json`,
            },
          ],
        }),
    }
    await scene(spec, async (f) => {
      expect(await f.settled()).toBe('done')
      expect(inBoth(f, 'script')).toEqual(['script', 'script'])
      const told = JSON.parse(f.inTask('svc-a/repositories.json')!) as { name: string }[]
      expect(told.map(({ name }) => name)).toEqual(MOUNTS)
    })
  }, 60_000)
})
