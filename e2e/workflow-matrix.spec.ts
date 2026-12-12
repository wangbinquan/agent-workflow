// End-to-end workflow catalog — Part 1 (core constructs: validation, inputs, outputs,
// linear DAG, git/loop wrappers). Fanout + nested-wrapper cases run in parallel in
// `workflow-matrix-part2.spec.ts` (RFC-696 T3c); advanced nested-wrapper, human-gate,
// and runtime-lifecycle cases run in parallel in `workflow-matrix-advanced.spec.ts`.

import { expect, test } from '@playwright/test'

import {
  WORKFLOW_MATRIX_CATALOG_FILES,
  createWorkflowMatrixHarness,
  expectHttp,
  onlyRun,
  outputValue,
  runWithConcurrency,
  runsFor,
  type NodeRunsResponse,
  type TaskRow,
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

async function runAndFetch(launch: () => Promise<TaskRow>): Promise<PrefetchedRun> {
  const task = await launch()
  // The seventeen runs go four at a time inside the 300-second hook; the heaviest is the loop
  // around a fan-out (up to three generations of five shards and an aggregator). The wait is the
  // harness's `PREFETCH_TASK_WAIT_MS`.
  const final = await matrix.waitForTerminal(task.id)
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
  ]

  await runWithConcurrency(
    process.platform === 'win32' ? 4 : 6,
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
