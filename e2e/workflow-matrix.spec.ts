// End-to-end workflow catalog (core constructs: validation, inputs, outputs,
// linear DAG, git/loop/fanout wrappers). Advanced nested-wrapper, human-gate,
// and runtime-lifecycle cases run in parallel in `workflow-matrix-advanced.spec.ts`.
//
// RFC-634: independent pure-API task runs execute 4-way concurrently via `runWithConcurrency(4)`
// in `beforeAll` so all 17 runnable scenarios complete in ~1/4 wall-clock while preserving every
// individual `test(...)` title, ledger anchor, and assertion.

import { expect, test } from '@playwright/test'

import {
  WORKFLOW_MATRIX_CATALOG_FILES,
  createWorkflowMatrixHarness,
  expectHttp,
  frameKey,
  onlyRun,
  outputValue,
  runWithConcurrency,
  runsFor,
  sorted,
  type NodeRunsResponse,
  type TaskRow,
  type ValidationIssue,
} from './helpers/workflowMatrix'

const matrix = createWorkflowMatrixHarness(WORKFLOW_MATRIX_CATALOG_FILES)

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
  if (!entry) throw new Error(`missing prefetched workflow-matrix result: ${key}`)
  if (!entry.ok) throw entry.error
  return entry.value
}

// A ceiling for one pre-run task, not its expected time. The seventeen runs go four at a time
// inside the 300-second hook; the heaviest (loop around fan-out: up to three generations of five
// shards and an aggregator) did not finish within the helper's 45 seconds on a Windows runner that
// ran the whole shard 1.5 times slower than usual, twice in a row — a hook's work is repeated on
// retry on the same runner (e2e-cross-os-nightly run 46901637514, shard 3/4, 2026-12-02).
const PRE_RUN_TERMINAL_MS = 120_000

async function runAndFetch(launch: () => Promise<TaskRow>): Promise<PrefetchedRun> {
  const task = await launch()
  const final = await matrix.waitForTerminal(task.id, PRE_RUN_TERMINAL_MS)
  const data = await matrix.nodeRuns(task.id)
  return { final, data }
}

test.setTimeout(180_000)

test.beforeAll(async () => {
  test.setTimeout(300_000)
  await matrix.setup()
  const jobs: Array<readonly [string, () => Promise<PrefetchedRun>]> = [
    [
      'prompt-input-kinds',
      () =>
        runAndFetch(() =>
          matrix.launchOk('prompt-input-kinds.yaml', {
            explicit_text: 'literal {{auto_text}}',
            auto_text: 'auto-appended',
            files: 'docs/a.md\ndocs/b.md',
            mode: 'thorough',
            tags: '["api","docs"]',
            branch: '{"kind":"branch","ref":"main"}',
          }),
        ),
    ],
    [
      'upload-input-roundtrip',
      () =>
        runAndFetch(async () => {
          const result = await matrix.launchMultipart('upload-input-roundtrip.yaml', {}, [
            {
              inputKey: 'attachments',
              filename: 'one.md',
              content: '# upload one\n',
              type: 'text/markdown',
            },
            {
              inputKey: 'attachments',
              filename: 'two.md',
              content: '# upload two\n',
              type: 'text/markdown',
            },
          ])
          await expectHttp(result.response, 201, 'launch upload-input-roundtrip.yaml')
          if (result.task === undefined) throw new Error('multipart launch returned no task')
          return result.task
        }),
    ],
    [
      'upload-input-overwrite',
      () =>
        runAndFetch(async () => {
          const result = await matrix.launchMultipart('upload-input-overwrite.yaml', {}, [
            {
              inputKey: 'spec',
              filename: 'a.md',
              content: '# uploaded-overwrite\n',
              type: 'text/markdown',
            },
          ])
          await expectHttp(result.response, 201, 'launch upload-input-overwrite.yaml')
          if (result.task === undefined) throw new Error('multipart launch returned no task')
          return result.task
        }),
    ],
    [
      'output-kinds-roundtrip',
      () => runAndFetch(() => matrix.launchOk('output-kinds-roundtrip.yaml')),
    ],
    [
      'linear-fan-in',
      () =>
        runAndFetch(() => matrix.launchOk('linear-fan-in.yaml', { topic: 'wrapper semantics' })),
    ],
    [
      'wrapper-git-change-set',
      () =>
        runAndFetch(() =>
          matrix.launchOk('wrapper-git-change-set.yaml', {
            change_request: 'create source and documentation',
          }),
        ),
    ],
    ['wrapper-git-noop', () => runAndFetch(() => matrix.launchOk('wrapper-git-noop.yaml'))],
    [
      'wrapper-loop-port-empty.yaml',
      () =>
        runAndFetch(() => matrix.launchOk('wrapper-loop-port-empty.yaml', { goal: 'converge' })),
    ],
    [
      'wrapper-loop-port-equals.yaml',
      () =>
        runAndFetch(() => matrix.launchOk('wrapper-loop-port-equals.yaml', { goal: 'converge' })),
    ],
    [
      'wrapper-loop-port-count-lt.yaml',
      () =>
        runAndFetch(() => matrix.launchOk('wrapper-loop-port-count-lt.yaml', { goal: 'converge' })),
    ],
    [
      'wrapper-loop-exhausted',
      () => runAndFetch(() => matrix.launchOk('wrapper-loop-exhausted.yaml')),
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
    4,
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

test('catalog: every YAML imports; runnable definitions validate; a wrapper inside a fan-out is rejected statically', async () => {
  const staticallyValid = WORKFLOW_MATRIX_CATALOG_FILES.filter(
    (file) => file !== 'wrapper-fanout-unsupported-inner.yaml',
  )
  await Promise.all(
    staticallyValid.map(async (file) => {
      const receipt = await matrix.validate(file)
      const errors = receipt.issues.filter((issue) => (issue.severity ?? 'error') === 'error')
      expect(errors, `${file} validation errors`).toEqual([])
      expect(receipt.ok, `${file} validation result`).toBe(true)
    }),
  )

  const invalid = await matrix.validate('wrapper-fanout-unsupported-inner.yaml')
  expect(invalid.ok).toBe(false)
  expect(invalid.issues.map((issue) => issue.code)).toContain(
    'wrapper-fanout-unsupported-inner-kind',
  )
  expect(invalid.issues.map((issue) => issue.code)).not.toContain('wrapper-loop-nested')
})

test('workflow launch input contract rejects missing, unknown, and picker-incompatible values', async () => {
  const valid = {
    explicit_text: 'literal {{auto_text}}',
    auto_text: 'auto-appended',
    files: 'docs/a.md\ndocs/b.md',
    mode: 'thorough',
    tags: '["api","docs"]',
    branch: '{"kind":"branch","ref":"main"}',
  }
  const cases: Array<{
    label: string
    inputs: Record<string, string>
    issue: string
  }> = [
    {
      label: 'missing required',
      inputs: { ...valid, explicit_text: '' },
      issue: 'required-input-missing',
    },
    {
      label: 'unknown key',
      inputs: { ...valid, stale: 'invisible' },
      issue: 'unknown-input',
    },
    {
      label: 'enum outside choices',
      inputs: { ...valid, mode: 'hidden' },
      issue: 'enum-value-invalid',
    },
    {
      label: 'files below minCount',
      inputs: { ...valid, files: 'docs/a.md' },
      issue: 'input-count-too-small',
    },
    {
      label: 'malformed git picker value',
      inputs: { ...valid, branch: '{"kind":"branch","ref":""}' },
      issue: 'git-value-invalid',
    },
  ]

  await Promise.all(
    cases.map(async (scenario) => {
      const result = await matrix.launch('prompt-input-kinds.yaml', scenario.inputs)
      expect(result.response.status, scenario.label).toBe(422)
      const body = (await result.response.json()) as {
        code: string
        details?: { issues?: Array<{ code: string }> }
      }
      expect(body.code, scenario.label).toBe('workflow-inputs-invalid')
      expect(
        body.details?.issues?.map((issue) => issue.code),
        scenario.label,
      ).toContain(scenario.issue)
      expect(result.task).toBeUndefined()
    }),
  )
})

test('prompt injection: all non-upload input kinds, auto-append, built-ins, and literal tokens arrive once', async () => {
  const { final, data } = getPrefetched('prompt-input-kinds')
  expect(final.status).toBe('done')

  const auditor = onlyRun(data, 'prompt_auditor')
  expect(auditor.promptText).toContain('literal {{auto_text}}')
  expect(auditor.promptText).toContain('## auto_text')
  expect(auditor.promptText).toContain('## files')
  expect(auditor.promptText).toContain('## tags')
  expect(auditor.promptText).toContain('## branch')
  expect(auditor.promptText).toContain('node=prompt_auditor')
  expect(auditor.promptText).toContain('iteration=0')
  expect(auditor.promptText).toContain('repo_count=1')
  expect(auditor.promptText).not.toContain('task={{__task_id__}}')
  expect(outputValue(data, auditor.id, 'report')).toBe('prompt-input-context-ok')
})

test('upload input: multipart files land before dispatch and their packed paths reach the prompt', async () => {
  const { final, data } = getPrefetched('upload-input-roundtrip')
  expect(final.status).toBe('done')

  const reader = onlyRun(data, 'upload_reader')
  expect(reader.promptText).toContain('matrix-uploads/one.md')
  expect(reader.promptText).toContain('matrix-uploads/two.md')
  expect(outputValue(data, reader.id, 'report')).toBe('upload-roundtrip-ok')
})

test('upload input (overwrite): the uploaded file replaces the committed repo file, keeping its path', async () => {
  const { final, data } = getPrefetched('upload-input-overwrite')
  expect(final.status).toBe('done')

  const reader = onlyRun(data, 'overwrite_reader')
  expect(reader.promptText).toContain('docs/a.md')
  expect(reader.promptText).not.toContain('docs/a (1).md')
  expect(outputValue(data, reader.id, 'report')).toBe('upload-overwrite-ok')
})

test('output kinds: scalar, markdown, path, list, list-path, list-markdown, and signal round-trip', async () => {
  const { final, data } = getPrefetched('output-kinds-roundtrip')
  expect(final.status).toBe('done')

  const producer = onlyRun(data, 'kind_producer')
  expect(outputValue(data, producer.id, 'text')).toBe('plain-value')
  expect(outputValue(data, producer.id, 'markdown')).toBe('# Inline document')
  expect(outputValue(data, producer.id, 'file')).toBe('matrix-generated/kinds/one.md')
  expect(outputValue(data, producer.id, 'names')).toBe('alpha\nbeta')
  expect(outputValue(data, producer.id, 'documents')).toBe(
    '# First document\n<!-- @@aw-doc-boundary@@ -->\n# Second document',
  )
  expect(outputValue(data, producer.id, 'files')).toBe(
    'matrix-generated/kinds/one.md\nmatrix-generated/kinds/two.md',
  )
  expect(outputValue(data, producer.id, 'done_signal')).toBe('')

  const projected = onlyRun(data, 'final_output')
  const projectedKinds = new Map(
    data.outputs
      .filter((output) => output.nodeRunId === projected.id)
      .map((output) => [output.port, output.kind]),
  )
  expect(projectedKinds).toEqual(
    new Map([
      ['text', 'string'],
      ['markdown', 'markdown'],
      ['file', 'path<md>'],
      ['names', 'list<string>'],
      ['documents', 'list<markdown>'],
      ['files', 'list<path<md>>'],
      ['done_signal', 'signal'],
    ]),
  )
})

test('linear DAG: parallel branches fan in deterministically and surface an output', async () => {
  const { final, data } = getPrefetched('linear-fan-in')
  expect(final.status).toBe('done')

  expect(runsFor(data, 'source_a')).toHaveLength(1)
  expect(runsFor(data, 'source_b')).toHaveLength(1)
  const merge = onlyRun(data, 'merge')
  expect(merge.promptText).toContain('alpha-fragment')
  expect(merge.promptText).toContain('beta-fragment')
  expect(merge.promptText).toContain('---')
  expect(outputValue(data, merge.id, 'answer')).toBe('merged-alpha-beta')
})

test('wrapper-git: waits for its external input, captures both changed paths, and feeds downstream', async () => {
  const { final, data } = getPrefetched('wrapper-git-change-set')
  expect(final.status).toBe('done')

  const wrapper = onlyRun(data, 'git_wrap')
  expect(wrapper.status).toBe('done')
  const changed = outputValue(data, wrapper.id, 'git_diff')
  expect(changed).toContain('matrix-generated/source.txt')
  expect(changed).toContain('matrix-generated/docs/report.md')

  const summary = onlyRun(data, 'summarize')
  expect(summary.promptText).toContain('matrix-generated/source.txt')
  expect(summary.promptText).toContain('matrix-generated/docs/report.md')
  expect(outputValue(data, summary.id, 'answer')).toBe('git-summary-complete')
})

test('wrapper-git: a successful no-op inner scope completes with an empty generated diff', async () => {
  const { final, data } = getPrefetched('wrapper-git-noop')
  expect(final.status).toBe('done')

  const wrapper = onlyRun(data, 'git_wrap')
  expect(wrapper.status).toBe('done')
  expect(runsFor(data, 'observer')).toHaveLength(1)
  expect(outputValue(data, wrapper.id, 'git_diff')).toBe('')
})

for (const scenario of [
  {
    file: 'wrapper-loop-port-empty.yaml',
    port: 'final_status',
    expected: '',
  },
  {
    file: 'wrapper-loop-port-equals.yaml',
    port: 'final_status',
    expected: 'done',
  },
  {
    file: 'wrapper-loop-port-count-lt.yaml',
    port: 'final_items',
    expected: 'only-one',
  },
] as const) {
  test(`${scenario.file}: exits after two iterations and promotes the terminal port`, async () => {
    const { final, data } = getPrefetched(scenario.file)
    expect(final.status).toBe('done')

    const wrapper = onlyRun(data, 'loop_wrap')
    expect(wrapper.status).toBe('done')
    const workerRuns = runsFor(data, 'loop_worker')
    expect(workerRuns.map((run) => run.iteration)).toEqual([0, 1])
    expect(workerRuns.every((run) => run.status === 'done')).toBe(true)
    expect(outputValue(data, wrapper.id, scenario.port)).toBe(scenario.expected)
  })
}

test('wrapper-loop exhaustion is a terminal failure and preserves the exhausted wrapper row', async () => {
  const { final, data } = getPrefetched('wrapper-loop-exhausted')
  expect(final.status).toBe('failed')

  const loop = onlyRun(data, 'loop_wrap')
  expect(loop.status).toBe('exhausted')
  expect(loop.errorMessage).toContain('max iterations reached')
  expect(runsFor(data, 'loop_worker').map((run) => run.iteration)).toEqual([0, 1])
})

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
