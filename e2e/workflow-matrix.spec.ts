// End-to-end workflow catalog (core constructs: validation, inputs, outputs,
// linear DAG, git/loop/fanout wrappers). Advanced nested-wrapper, human-gate,
// and runtime-lifecycle cases run in parallel in `workflow-matrix-advanced.spec.ts`.

import { expect, test } from '@playwright/test'

import {
  WORKFLOW_MATRIX_CATALOG_FILES,
  createWorkflowMatrixHarness,
  expectHttp,
  frameKey,
  onlyRun,
  outputValue,
  runsFor,
  sorted,
  type ValidationIssue,
} from './helpers/workflowMatrix'

const matrix = createWorkflowMatrixHarness(WORKFLOW_MATRIX_CATALOG_FILES)

test.setTimeout(180_000)

test.beforeAll(() => matrix.setup())
test.afterAll(() => matrix.teardown())

test('catalog: every YAML imports; runnable definitions validate; a wrapper inside a fan-out is rejected statically', async () => {
  // RFC-354: loop-in-loop validates like any other nesting (the RFC-094
  // `wrapper-loop-nested` ban is retired), while the fan-out body rule moved
  // from a runtime failure to a schema-time error.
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
  const task = await matrix.launchOk('prompt-input-kinds.yaml', {
    explicit_text: 'literal {{auto_text}}',
    auto_text: 'auto-appended',
    files: 'docs/a.md\ndocs/b.md',
    mode: 'thorough',
    tags: '["api","docs"]',
    branch: '{"kind":"branch","ref":"main"}',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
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
  const final = await matrix.waitForTerminal(result.task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(result.task.id)
  const reader = onlyRun(data, 'upload_reader')
  expect(reader.promptText).toContain('matrix-uploads/one.md')
  expect(reader.promptText).toContain('matrix-uploads/two.md')
  expect(outputValue(data, reader.id, 'report')).toBe('upload-roundtrip-ok')
})

// RFC-262: the whole point of `onConflict: overwrite` is that the packed path
// keeps the ORIGINAL name, so repo-internal references to it resolve to what
// the user just uploaded. `docs/a.md` is committed in the fixture repo above.
test('upload input (overwrite): the uploaded file replaces the committed repo file, keeping its path', async () => {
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
  const final = await matrix.waitForTerminal(result.task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(result.task.id)
  const reader = onlyRun(data, 'overwrite_reader')
  expect(reader.promptText).toContain('docs/a.md')
  expect(reader.promptText).not.toContain('docs/a (1).md')
  // The stub asserted on disk that the committed content is gone and that no
  // renamed copy exists; reaching this port means both held.
  expect(outputValue(data, reader.id, 'report')).toBe('upload-overwrite-ok')
})

test('output kinds: scalar, markdown, path, list, list-path, list-markdown, and signal round-trip', async () => {
  const task = await matrix.launchOk('output-kinds-roundtrip.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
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
  const task = await matrix.launchOk('linear-fan-in.yaml', { topic: 'wrapper semantics' })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  expect(runsFor(data, 'source_a')).toHaveLength(1)
  expect(runsFor(data, 'source_b')).toHaveLength(1)
  const merge = onlyRun(data, 'merge')
  expect(merge.promptText).toContain('alpha-fragment')
  expect(merge.promptText).toContain('beta-fragment')
  expect(merge.promptText).toContain('---')
  expect(outputValue(data, merge.id, 'answer')).toBe('merged-alpha-beta')
})

test('wrapper-git: waits for its external input, captures both changed paths, and feeds downstream', async () => {
  const task = await matrix.launchOk('wrapper-git-change-set.yaml', {
    change_request: 'create source and documentation',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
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
  const task = await matrix.launchOk('wrapper-git-noop.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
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
    const task = await matrix.launchOk(scenario.file, { goal: 'converge' })
    const final = await matrix.waitForTerminal(task.id)
    expect(final.status).toBe('done')

    const data = await matrix.nodeRuns(task.id)
    const wrapper = onlyRun(data, 'loop_wrap')
    expect(wrapper.status).toBe('done')
    const workerRuns = runsFor(data, 'loop_worker')
    expect(workerRuns.map((run) => run.iteration)).toEqual([0, 1])
    expect(workerRuns.every((run) => run.status === 'done')).toBe(true)
    expect(outputValue(data, wrapper.id, scenario.port)).toBe(scenario.expected)
  })
}

test('wrapper-loop exhaustion is a terminal failure and preserves the exhausted wrapper row', async () => {
  const task = await matrix.launchOk('wrapper-loop-exhausted.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('failed')

  const data = await matrix.nodeRuns(task.id)
  const loop = onlyRun(data, 'loop_wrap')
  expect(loop.status).toBe('exhausted')
  expect(loop.errorMessage).toContain('max iterations reached')
  expect(runsFor(data, 'loop_worker').map((run) => run.iteration)).toEqual([0, 1])
})

test('wrapper-fanout: shards paths, broadcasts context, joins, aggregates, and renames output', async () => {
  const task = await matrix.launchOk('wrapper-fanout-aggregate.yaml', {
    docs: 'docs/a.md\ndocs/b.md\ndocs/c.md',
    context: 'shared-policy',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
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
  const task = await matrix.launchOk('wrapper-fanout-aggregate.yaml', {
    docs: '',
    context: 'empty-case',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const wrapper = onlyRun(data, 'fan_wrap')
  expect(wrapper.status).toBe('done')
  expect(runsFor(data, 'fan_worker')).toEqual([])
  expect(runsFor(data, 'fan_aggregator')).toEqual([])
  expect(outputValue(data, wrapper.id, 'final_report')).toBe('')
})

test('wrapper-fanout: one failed shard waits for the join and fails the wrapper without aggregation', async () => {
  const task = await matrix.launchOk('wrapper-fanout-aggregate.yaml', {
    docs: 'docs/a.md\ndocs/fail.md\ndocs/c.md',
    context: 'failure-case',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('failed')

  const data = await matrix.nodeRuns(task.id)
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
  const task = await matrix.launchOk('wrapper-fanout-aggregate.yaml', {
    docs: 'docs/a.md\ndocs/a.md',
    context: 'duplicate-case',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const workers = runsFor(data, 'fan_worker')
  expect(workers).toHaveLength(2)
  expect(workers.map((run) => run.shardKey).sort()).toEqual(['docs/a.md', 'docs/a.md#1'])
  const aggregator = onlyRun(data, 'fan_aggregator')
  expect(aggregator.promptText).toContain('### docs/a.md')
  expect(aggregator.promptText).toContain('### docs/a.md#1')
})

test('a wrapper inside a fan-out never starts: the launch gate rejects it with the exact issue', async () => {
  // RFC-354: the fan-out body rule moved from a runtime failure
  // (`v1-unsupported-inner-kind`) to the schema-time
  // `wrapper-fanout-unsupported-inner-kind`, so the task is refused before any
  // row is minted.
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
  const task = await matrix.launchOk('wrapper-git-around-fanout.yaml', {
    docs: 'docs/a.md\ndocs/b.md',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const git = onlyRun(data, 'git_wrap')
  const fanout = onlyRun(data, 'fan_wrap')
  expect(fanout.parentNodeRunId).toBeNull()
  const workers = runsFor(data, 'fan_mutator')
  expect(workers).toHaveLength(2)
  expect(workers.every((run) => run.parentNodeRunId === fanout.id)).toBe(true)
  const changed = outputValue(data, git.id, 'git_diff')
  expect(changed).toContain('matrix-generated/fanout/a.txt')
  expect(changed).toContain('matrix-generated/fanout/b.txt')

  // RFC-354 frames: the git wrapper is a top-scope row, the fan-out hangs off
  // it, and the shards hang off the fan-out — a two-level containment chain
  // read root→here. The two shards share ONE frame (same generation, same
  // round) and are told apart by `shardKey`, never by the frame.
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
  const task = await matrix.launchOk('wrapper-loop-around-fanout.yaml', {
    docs: 'docs/a.md\ndocs/b.md',
    goal: 'converge every document',
  })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const loop = onlyRun(data, 'loop_wrap')
  expect(runsFor(data, 'fan_wrap').map((run) => run.iteration)).toEqual([0, 1])
  expect(runsFor(data, 'fan_worker')).toHaveLength(4)
  expect(runsFor(data, 'fan_aggregator').map((run) => run.iteration)).toEqual([0, 1])
  expect(outputValue(data, loop.id, 'final_status')).toBe('done')
  expect(outputValue(data, loop.id, 'final_report')).toBe('fanout-generation-1')

  // RFC-354 frames: each loop round opens its OWN fan-out generation, and a
  // round's shards hang off that round's generation row. Without the frame the
  // two rounds' shard rows collide on (nodeId, iteration, shardKey).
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
  const task = await matrix.launchOk('wrapper-loop-around-git.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const loop = onlyRun(data, 'loop_wrap')
  expect(runsFor(data, 'git_wrap').map((run) => run.iteration)).toEqual([0, 1])
  expect(runsFor(data, 'mutator').map((run) => run.iteration)).toEqual([0, 1])
  const lastChanged = outputValue(data, loop.id, 'last_changed')
  expect(lastChanged).toContain('matrix-generated/nested/iter-1.txt')
  expect(lastChanged).not.toContain('matrix-generated/nested/iter-0.txt')
  expect(outputValue(data, loop.id, 'final_status')).toBe('done')

  // RFC-354 frames: every round opens a fresh git generation, and that round's
  // mutator hangs off ITS generation — which is what makes the diff above a
  // per-round change set rather than a running union. The checker is a direct
  // loop member, so it stays in the loop's own frame one level up.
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
  const task = await matrix.launchOk('wrapper-git-around-loop.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const git = onlyRun(data, 'git_wrap')
  expect(runsFor(data, 'loop_wrap')).toHaveLength(1)
  expect(runsFor(data, 'mutator').map((run) => run.iteration)).toEqual([0, 1])
  const allChanged = outputValue(data, git.id, 'git_diff')
  expect(allChanged).toContain('matrix-generated/nested/iter-0.txt')
  expect(allChanged).toContain('matrix-generated/nested/iter-1.txt')

  // RFC-354 frames: the mirror image of git-in-loop — ONE loop generation for
  // the whole git scope, with both rounds inside it. Same node ids, same
  // counters, opposite containment; only the frame tells the two shapes apart.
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
  const task = await matrix.launchOk('wrapper-git-around-git.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const outer = onlyRun(data, 'outer_git')
  const inner = onlyRun(data, 'inner_git')
  const outerChanged = outputValue(data, outer.id, 'git_diff')
  const innerChanged = outputValue(data, inner.id, 'git_diff')
  for (const changed of [outerChanged, innerChanged]) {
    expect(changed).toContain('matrix-generated/source.txt')
    expect(changed).toContain('matrix-generated/docs/report.md')
  }

  // RFC-354 frames: two git wrappers with no loop anywhere still form a
  // containment chain, and the breadcrumb records it.
  expect(outer.containerRunId).toBeNull()
  expect(inner.containerRunId).toBe(outer.id)
  expect(inner.scopePath).toBe('outer_git:0')
  const mutator = onlyRun(data, 'mutator')
  expect(mutator.containerRunId).toBe(inner.id)
  expect(mutator.scopePath).toBe('outer_git:0/inner_git:0')
})
