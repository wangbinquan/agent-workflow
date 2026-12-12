// End-to-end workflow catalog — Part 2 (wrapper-fanout and nested-wrapper compositions).
// Split from `e2e/workflow-matrix.spec.ts` (RFC-696 T3c) so fanout + nested-wrapper scenarios
// execute in parallel with core input/output/linear/git/loop scenarios across Playwright shards
// with zero assertion or coverage reduction.

import { expect, test } from '@playwright/test'

import {
  createWorkflowMatrixHarness,
  frameKey,
  onlyRun,
  outputValue,
  runWithConcurrency,
  runsFor,
  sorted,
  type CatalogFile,
  type NodeRunsResponse,
  type TaskRow,
  type ValidationIssue,
} from './helpers/workflowMatrix'

const PART2_CATALOG_FILES: readonly CatalogFile[] = [
  'wrapper-fanout-aggregate.yaml',
  'wrapper-fanout-unsupported-inner.yaml',
  'wrapper-git-around-fanout.yaml',
  'wrapper-loop-around-fanout.yaml',
  'wrapper-loop-around-git.yaml',
  'wrapper-git-around-loop.yaml',
  'wrapper-git-around-git.yaml',
]

const matrix = createWorkflowMatrixHarness(PART2_CATALOG_FILES)

interface PrefetchedRun {
  readonly final: TaskRow
  readonly data: NodeRunsResponse
}

type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

const prefetched = new Map<string, Settled<PrefetchedRun>>()

function getPrefetched(key: string): PrefetchedRun {
  const entry = prefetched.get(key)
  if (!entry) throw new Error(`missing prefetched workflow-matrix-part2 result: ${key}`)
  if (!entry.ok) throw entry.error
  return entry.value
}

async function runAndFetch(launch: () => Promise<TaskRow>): Promise<PrefetchedRun> {
  const task = await launch()
  const final = await matrix.waitForTerminal(task.id)
  const data = await matrix.nodeRuns(task.id)
  return { final, data }
}

const MATRIX_CONCURRENCY = process.platform === 'win32' ? 4 : 6

test.setTimeout(180_000)

test.beforeAll(async () => {
  test.setTimeout(300_000)
  await matrix.setup()
  const jobs: Array<readonly [string, () => Promise<PrefetchedRun>]> = [
    [
      'wrapper-loop-around-fanout',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-loop-around-fanout.yaml', {
            docs: 'docs/a.md\ndocs/b.md',
            goal: 'converge every document',
          }),
        ),
    ],
    [
      'wrapper-fanout-aggregate',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-fanout-aggregate.yaml', {
            docs: 'docs/a.md\ndocs/b.md\ndocs/c.md',
            context: 'shared-policy',
          }),
        ),
    ],
    [
      'wrapper-fanout-empty',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-fanout-aggregate.yaml', {
            docs: '',
            context: 'empty-case',
          }),
        ),
    ],
    [
      'wrapper-fanout-fail',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-fanout-aggregate.yaml', {
            docs: 'docs/a.md\ndocs/fail.md\ndocs/c.md',
            context: 'failure-case',
          }),
        ),
    ],
    [
      'wrapper-fanout-duplicate',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-fanout-aggregate.yaml', {
            docs: 'docs/a.md\ndocs/a.md',
            context: 'duplicate-case',
          }),
        ),
    ],
    [
      'wrapper-git-around-fanout',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-git-around-fanout.yaml', {
            docs: 'docs/a.md\ndocs/b.md',
          }),
        ),
    ],
    [
      'wrapper-loop-around-git',
      () => runAndFetch(() => matrix.launchOk('wrapper-loop-around-git.yaml')),
    ],
    [
      'wrapper-git-around-loop',
      () => runAndFetch(() => matrix.launchOk('wrapper-git-around-loop.yaml')),
    ],
    [
      'wrapper-git-around-git',
      () => runAndFetch(() => matrix.launchOk('wrapper-git-around-git.yaml')),
    ],
  ]

  await runWithConcurrency(
    MATRIX_CONCURRENCY,
    jobs.map(([key, fn]) => async () => {
      try {
        prefetched.set(key, { ok: true, value: await fn() })
      } catch (error) {
        prefetched.set(key, { ok: false, error })
      }
    }),
  )
})

test.afterAll(() => matrix.teardown())

test('wrapper-fanout: shards paths, broadcasts context, joins, aggregates, and renames output', async () => {
  const { final, data } = getPrefetched('wrapper-fanout-aggregate')
  expect(final.status).toBe('done')

  const wrapper = onlyRun(data, 'fan_wrap')
  const workers = runsFor(data, 'fan_worker')
  expect(workers).toHaveLength(3)
  expect(workers.every((run) => run.parentNodeRunId === wrapper.id)).toBe(true)
  expect(workers.map((run) => run.shardKey).sort()).toEqual(['docs/a.md', 'docs/b.md', 'docs/c.md'])
  expect(
    workers.every((run) => run.promptText?.includes('shared-policy') === true),
    `worker prompts: ${JSON.stringify(workers.map((run) => run.promptText))}`,
  ).toBe(true)

  const aggregator = onlyRun(data, 'fan_aggregator')
  expect(aggregator.parentNodeRunId).toBe(wrapper.id)
  expect(aggregator.shardKey).toBeNull()
  expect(aggregator.promptText).toContain('finding:docs/a.md')
  expect(aggregator.promptText).toContain('finding:docs/b.md')
  expect(aggregator.promptText).toContain('finding:docs/c.md')
  expect(outputValue(data, wrapper.id, 'final_report')).toBe('aggregated-fanout-report')
})

test('wrapper-fanout: empty shard source completes without minting inner rows', async () => {
  const { final, data } = getPrefetched('wrapper-fanout-empty')
  expect(final.status).toBe('done')

  const wrapper = onlyRun(data, 'fan_wrap')
  expect(wrapper.status).toBe('done')
  expect(runsFor(data, 'fan_worker')).toEqual([])
  expect(runsFor(data, 'fan_aggregator')).toEqual([])
  expect(outputValue(data, wrapper.id, 'final_report')).toBe('')
})

test('wrapper-fanout: one failed shard waits for the join and fails the wrapper without aggregation', async () => {
  const { final, data } = getPrefetched('wrapper-fanout-fail')
  expect(final.status).toBe('failed')

  const wrapper = onlyRun(data, 'fan_wrap')
  expect(wrapper.status).toBe('failed')
  expect(wrapper.errorMessage).toContain('inner-shard-failed')
  const workers = runsFor(data, 'fan_worker')
  expect(new Set(workers.map((run) => run.shardKey))).toEqual(
    new Set(['docs/a.md', 'docs/fail.md', 'docs/c.md']),
  )
  expect(workers.some((run) => run.status === 'failed')).toBe(true)
  expect(workers.filter((run) => run.status === 'done')).toHaveLength(2)
  expect(runsFor(data, 'fan_aggregator')).toEqual([])
})

test('wrapper-fanout: duplicate source values receive distinct stable shard keys and both reach aggregation', async () => {
  const { final, data } = getPrefetched('wrapper-fanout-duplicate')
  expect(final.status).toBe('done')

  const workers = runsFor(data, 'fan_worker')
  expect(workers).toHaveLength(2)
  expect(workers.map((run) => run.shardKey).sort()).toEqual(['docs/a.md', 'docs/a.md#1'])
  const aggregator = onlyRun(data, 'fan_aggregator')
  expect(aggregator.promptText).toContain('### docs/a.md')
  expect(aggregator.promptText).toContain('### docs/a.md#1')
})

test('a wrapper inside a fan-out never starts: the launch gate rejects it with the exact issue', async () => {
  const result = await matrix.launch('wrapper-fanout-unsupported-inner.yaml', { docs: 'docs/a.md' })
  expect(result.response.status).toBe(422)
  const body = (await result.response.json()) as {
    code: string
    details?: { issues?: ValidationIssue[] }
  }
  expect(body.code).toBe('workflow-invalid')
  expect(body.details?.issues?.map((issue) => issue.code)).toContain(
    'wrapper-fanout-unsupported-inner-kind',
  )
  expect(result.task).toBeUndefined()
})

test('nested wrappers: git around fanout merges every shard change before computing one outer diff', async () => {
  const { final, data } = getPrefetched('wrapper-git-around-fanout')
  expect(final.status).toBe('done')

  const git = onlyRun(data, 'git_wrap')
  const fanout = onlyRun(data, 'fan_wrap')
  expect(fanout.parentNodeRunId).toBeNull()
  const workers = runsFor(data, 'fan_mutator')
  expect(workers).toHaveLength(2)
  expect(workers.every((run) => run.parentNodeRunId === fanout.id)).toBe(true)
  const changed = outputValue(data, git.id, 'git_diff')
  expect(changed).toContain('matrix-generated/fanout/a.txt')
  expect(changed).toContain('matrix-generated/fanout/b.txt')

  expect(git.containerRunId).toBeNull()
  expect(git.scopePath).toBe('')
  expect(fanout.containerRunId).toBe(git.id)
  expect(fanout.scopePath).toBe('git_wrap:0')
  const aggregator = onlyRun(data, 'fan_aggregator')
  for (const run of [...workers, aggregator]) {
    expect(run.containerRunId).toBe(fanout.id)
    expect(run.scopePath).toBe('git_wrap:0/fan_wrap:0')
  }
  expect(new Set(workers.map(frameKey)).size).toBe(1)
})

test('nested wrappers: loop around fanout uses only the current generation for exit and output promotion', async () => {
  const { final, data } = getPrefetched('wrapper-loop-around-fanout')
  expect(final.status).toBe('done')

  const loop = onlyRun(data, 'loop_wrap')
  expect(runsFor(data, 'fan_wrap').map((run) => run.iteration)).toEqual([0, 1])
  expect(runsFor(data, 'fan_worker')).toHaveLength(4)
  expect(runsFor(data, 'fan_aggregator').map((run) => run.iteration)).toEqual([0, 1])
  expect(outputValue(data, loop.id, 'final_status')).toBe('done')
  expect(outputValue(data, loop.id, 'final_report')).toBe('fanout-generation-1')

  const fanoutGenerations = runsFor(data, 'fan_wrap')
  expect(fanoutGenerations.every((run) => run.containerRunId === loop.id)).toBe(true)
  expect(sorted(fanoutGenerations.map((run) => run.scopePath))).toEqual([
    'loop_wrap:0',
    'loop_wrap:1',
  ])
  const shards = runsFor(data, 'fan_worker')
  for (const generation of fanoutGenerations) {
    const inGeneration = shards.filter((run) => run.containerRunId === generation.id)
    expect(sorted(inGeneration.map((run) => run.shardKey))).toEqual(['docs/a.md', 'docs/b.md'])
    expect(
      inGeneration.every(
        (run) =>
          run.scopePath === `loop_wrap:${generation.iteration}/fan_wrap:${generation.iteration}`,
      ),
    ).toBe(true)
  }
  expect(new Set(shards.map(frameKey)).size).toBe(2)
})

test('nested wrappers: git inside loop exposes only the last iteration diff', async () => {
  const { final, data } = getPrefetched('wrapper-loop-around-git')
  expect(final.status).toBe('done')

  const loop = onlyRun(data, 'loop_wrap')
  expect(runsFor(data, 'git_wrap').map((run) => run.iteration)).toEqual([0, 1])
  expect(runsFor(data, 'mutator').map((run) => run.iteration)).toEqual([0, 1])
  const lastChanged = outputValue(data, loop.id, 'last_changed')
  expect(lastChanged).toContain('matrix-generated/nested/iter-1.txt')
  expect(lastChanged).not.toContain('matrix-generated/nested/iter-0.txt')
  expect(outputValue(data, loop.id, 'final_status')).toBe('done')

  const gitGenerations = runsFor(data, 'git_wrap')
  expect(gitGenerations.every((run) => run.containerRunId === loop.id)).toBe(true)
  expect(sorted(gitGenerations.map((run) => run.scopePath))).toEqual(['loop_wrap:0', 'loop_wrap:1'])
  const mutators = runsFor(data, 'mutator')
  expect(sorted(mutators.map((run) => run.containerRunId))).toEqual(
    sorted(gitGenerations.map((run) => run.id)),
  )
  expect(sorted(mutators.map((run) => run.scopePath))).toEqual([
    'loop_wrap:0/git_wrap:0',
    'loop_wrap:1/git_wrap:1',
  ])
  expect(runsFor(data, 'checker').every((run) => run.containerRunId === loop.id)).toBe(true)
})

test('nested wrappers: loop inside git produces one cumulative full-loop diff', async () => {
  const { final, data } = getPrefetched('wrapper-git-around-loop')
  expect(final.status).toBe('done')

  const git = onlyRun(data, 'git_wrap')
  expect(runsFor(data, 'loop_wrap')).toHaveLength(1)
  expect(runsFor(data, 'mutator').map((run) => run.iteration)).toEqual([0, 1])
  const allChanged = outputValue(data, git.id, 'git_diff')
  expect(allChanged).toContain('matrix-generated/nested/iter-0.txt')
  expect(allChanged).toContain('matrix-generated/nested/iter-1.txt')

  const loop = onlyRun(data, 'loop_wrap')
  expect(git.containerRunId).toBeNull()
  expect(loop.containerRunId).toBe(git.id)
  expect(loop.scopePath).toBe('git_wrap:0')
  const bodyRuns = [...runsFor(data, 'mutator'), ...runsFor(data, 'checker')]
  expect(bodyRuns.every((run) => run.containerRunId === loop.id)).toBe(true)
  expect(sorted(runsFor(data, 'mutator').map((run) => run.scopePath))).toEqual([
    'git_wrap:0/loop_wrap:0',
    'git_wrap:0/loop_wrap:1',
  ])
})

test('nested wrappers: git inside git preserves the complete mutation at both boundaries', async () => {
  const { final, data } = getPrefetched('wrapper-git-around-git')
  expect(final.status).toBe('done')

  const outer = onlyRun(data, 'outer_git')
  const inner = onlyRun(data, 'inner_git')
  const outerChanged = outputValue(data, outer.id, 'git_diff')
  const innerChanged = outputValue(data, inner.id, 'git_diff')
  for (const changed of [outerChanged, innerChanged]) {
    expect(changed).toContain('matrix-generated/source.txt')
    expect(changed).toContain('matrix-generated/docs/report.md')
  }

  expect(outer.containerRunId).toBeNull()
  expect(inner.containerRunId).toBe(outer.id)
  expect(inner.scopePath).toBe('outer_git:0')
  const mutator = onlyRun(data, 'mutator')
  expect(mutator.containerRunId).toBe(inner.id)
  expect(mutator.scopePath).toBe('outer_git:0/inner_git:0')
})
