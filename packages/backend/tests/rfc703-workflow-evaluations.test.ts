import { wsRef } from './helpers/workspaceRefs'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  ReviewCheckContentSchema,
  ReviewCommentSchema,
  EvaluationSpecSchema,
  ObservationScopesQuerySchema,
  WorkflowDefinitionSchema,
} from '@agent-workflow/shared'
import { createReviewCheckStore } from '@/modules/memory/infrastructure/reviewCheckStore'
import { sourceKey, checkDigest, checkSummary } from '@/modules/memory/domain/reviewCheck'
import { createCapabilityGroupStore } from '@/modules/run-observability/infrastructure/capabilityGroupStore'
import { groupSummary } from '@/modules/run-observability/domain/capabilityGroups'
import { evaluationSummary } from '@/modules/task-execution/domain/workflowEvaluation'
import { reviewDigest } from '@/modules/task-execution/domain/reviewExperiment'
import { type PersistenceInsertValues } from '@/platform/persistence/singleInsert'
import type { EvaluationSpec, ReviewRunPlan, ReviewSample } from '@agent-workflow/shared'
import { createReviewRuns } from '@/modules/task-execution/application/reviewRuns'
import { createWorkflowEvaluations } from '@/modules/task-execution/application/workflowEvaluations'
import { createWorkflowEvaluationStore } from '@/modules/task-execution/infrastructure/workflowEvaluationStore'
import { projectEvaluation } from '@/modules/run-observability/domain/evaluationReport'
import { spec, baseline, modelUpgrade, verdict } from './helpers/workflowEvaluation'
import { author, reviewer, settled } from './helpers/reviewExperiment'
import { callRowsOf } from './helpers/observationSeed'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createReviewUsage } from '@/modules/run-observability/infrastructure/reviewUsage'
import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider('RFC-703 frozen operations and reports', (h) => {
  test('reasoning is a subset of output and cache tokens are counted once, including failed calls', async () => {
    const { observationCalls, observationCallModels } = tablesOf(h.db)
    const taskId = 'reasoning-task'
    for (const id of ['normal', 'failed']) {
      const { call, models } = callRowsOf({
        id,
        taskId,
        startedAt: 1,
        agentName: 'reviewer',
        status: id === 'normal' ? 'done' : 'failed',
        models: [
          {
            model: 'model',
            input: 10,
            cacheRead: 2,
            cacheWrite: 3,
            output: 9,
            costNano: 500000000,
          },
        ],
      })
      await insertOne(h.db, observationCalls, { ...call, reasoningTokens: 6 })
      await insertOne(h.db, observationCallModels, {
        ...models[0]!,
        reasoningTokens: 6,
        priceId: 'sample-price',
      })
    }
    expect(await createReviewUsage(h.db)(taskId)).toMatchObject({
      inputTokens: 30,
      outputTokens: 18,
      modelCost: 1,
      knownModelCost: 1,
    })
  })
  function fixture(owner = 'author') {
    const store = createWorkflowEvaluationStore(h.db)
    const tasks = new Map<string, { plan: ReviewRunPlan; sample: ReviewSample }>()
    const state = {
      content: 'original',
      status: 'done',
      lost: false,
      drift: false,
      actual: 'an observed issue',
    }
    const runs = createReviewRuns({
      facts: {
        source: async (taskId, repoId) => ({
          taskId,
          repoId,
          baseline: 'base',
          name: taskId,
          ancestry: [taskId],
          root: taskId,
          sourceRef: null,
          workspace: wsRef(taskId),
          mount: '',
          input: { taskId },
        }),
        choices: async () => [],
        reviewCase: async () => null,
        production: async () => false,
        existing: async (id) => {
          const task = tasks.get(id)
          if (!task) return null
          const output = settled(task.plan).output!
          return {
            owner,
            purpose: 'evaluation',
            startedAt: 10,
            finishedAt: state.status === 'running' ? null : 20,
            generation: 2,
            status: state.status,
            error: state.status === 'failed' ? 'timeout' : null,
            raw: JSON.stringify({
              ...output,
              actual: state.actual,
              findings: task.plan.method.id === 'B' ? [{ id: 'f', text: 'delivery' }] : [],
            }),
          }
        },
      },
      caseRepository: async () => null,
      visible: async () => true,
      read: async (taskId) => ({ oversized: false, content: state.content + taskId, size: 8 }),
      diff: async () => state.content,
      available: async () => [baseline.workflow, modelUpgrade.workflow],
      method: async (_actor, id) => {
        if (id === 'B') return modelUpgrade
        return state.drift ? { ...baseline, method: { ...baseline.method, revision: 9 } } : baseline
      },
      launch: async (_user, plan, _workflow, sample) => {
        if (tasks.has(plan.taskId)) throw Error('duplicate task binding')
        tasks.set(plan.taskId, { plan, sample })
        if (state.lost) throw Error('lost after persistence')
      },
      cancel: async () => {},
      usage: async (id) => {
        const a = settled(tasks.get(id)!.plan)
        return {
          inputTokens: a.inputTokens,
          outputTokens: a.outputTokens,
          models: a.models,
          modelCost: 3,
          toolCost: 0,
          priceRevision: a.priceRevision,
        }
      },
    })
    const open = () =>
      createWorkflowEvaluations({
        store,
        runs,
        check: async () => {
          throw new Error('No optional check provider')
        },
        accounts: { activeUserIds: async (ids) => ids.filter((id) => id === 'reviewer') },
        price: async (runtime, model) => ({ runtime, model, priceId: 'price-1', maxRate: 1e-6 }),
      })
    async function start(s: EvaluationSpec = spec(1), requestId = 'freeze') {
      const p = await open().preview(author, s)
      expect(p.blockers).toEqual([])
      const input = { spec: s, budgetConfirmed: true as const, requestId, previewDigest: p.digest }
      return { created: await open().freeze(author, input), input }
    }
    return { tasks, state, open, start, store }
  }
  test('RFC-702/703: read the curated release rows through each real store and resume the stopped pair', async () => {
    // These hand-authored rows use the release wire format; do not construct
    // them from the live writer, evaluator, migration or mapper.
    async function read(n: string) {
      const seed = (await Bun.file(
        import.meta.dir + '/fixtures/release-upgrade/seeds/epoch2/' + n + '.json',
      ).json()) as { rows: { table: string; values: Record<string, unknown> }[] }
      const { table, values } = seed.rows[0]!
      return {
        table,
        values: Object.fromEntries(
          Object.entries(values).map(([name, value]) => [
            name.replace(/_([a-z])/gu, (_m, k: string) => k.toUpperCase()),
            name === 'pending' ? !!value : value,
          ]),
        ),
      }
    }
    const { reviewChecks, workflowEvaluations, capabilityGroups } = tablesOf(h.db)
    const check = await read('0026'),
      batch = await read('0027'),
      group = await read('0028')
    expect([check.table, batch.table, group.table]).toEqual([
      'review_checks',
      'workflow_evaluations',
      'capability_groups',
    ])
    await insertOne(
      h.db,
      reviewChecks,
      check.values as PersistenceInsertValues<typeof reviewChecks>,
    )
    await insertOne(
      h.db,
      workflowEvaluations,
      batch.values as PersistenceInsertValues<typeof workflowEvaluations>,
    )
    await insertOne(
      h.db,
      capabilityGroups,
      group.values as PersistenceInsertValues<typeof capabilityGroups>,
    )
    const checks = createReviewCheckStore(h.db)
    const record = (await checks.byId(String(check.values.id)))!
    const source = record.sources[0]!,
      v1 = record.revisions[0]!
    expect(ReviewCommentSchema.parse(source.comment).anchor.selectedText).toBe(
      'duplicate notification',
    )
    expect((await checks.bySource(sourceKey(source), record.repoId))?.id).toBe(record.id)
    expect(checkSummary(record)).toMatchObject({
      name: '同一请求重放',
      state: 'draft',
      activeRevision: null,
    })
    expect(checkDigest(ReviewCheckContentSchema.parse(v1.content))).toBe(v1.digest)
    expect(source.target.ancestry).toContain(source.taskId)
    const groups = createCapabilityGroupStore(h.db)
    const saved = (await groups.get(record.owner, 'own', String(group.values.id)))!
    expect(groupSummary(saved)).toEqual(JSON.parse(String(group.values.summaryJson)))
    expect(await groups.list(record.owner, 'all')).toHaveLength(0)
    const version = saved.versions[0]!
    expect(ObservationScopesQuerySchema.parse(version.window)).toMatchObject({ tzOffset: 480 })
    expect(version.members[0]?.status).toBe('unknown-version')
    expect(version.coverage).toMatchObject({ complete: false, backfill: { done: 3, total: 5 } })
    const { tasks, store, open } = fixture(record.owner)
    const id = String(batch.values.id),
      actor = { ...author, user: { ...author.user, id: record.owner } }
    const row = (await store.get(id))!
    expect(evaluationSummary(row)).toEqual(JSON.parse(String(batch.values.summaryJson)))
    expect(EvaluationSpecSchema.parse(row.spec)).toEqual(row.spec)
    const { digest, ...visible } = row.preview
    expect(reviewDigest([row.spec, visible])).toBe(digest)
    expect((await open().detail(actor, id)).preview.samples[0]?.oracle.basis).toBe(
      'Service specification 2.2.',
    )
    for (const entry of (await store.packages(id)).methods) {
      expect(WorkflowDefinitionSchema.parse(entry.selected.workflow.definition).nodes).toHaveLength(
        3,
      )
      expect(reviewDigest(entry.selected.workflow)).toBe(entry.selected.method.digest)
    }
    const previous = await open().facts.snapshot(actor, id, 2)
    expect(previous.cells.map((c) => [c.variant, c.repeat, c.attempts.length])).toEqual([
      ['A', 1, 0],
      ['B', 1, 0],
    ])
    await open().command(actor, id, 'resume', { requestId: 'restored-resume', expectedVersion: 2 })
    await open().tick()
    await open().tick()
    expect(tasks.size).toBe(2)
    for (const { sample } of tasks.values()) {
      expect(sample.files[0]?.content).toBe('first\nsecond')
      expect(JSON.stringify(sample)).not.toContain('Service specification')
    }
    expect(await open().detail(actor, id)).toMatchObject({ status: 'completed', pendingReviews: 2 })
    expect(await open().facts.snapshot(actor, id, 2)).toEqual(previous)
  })
  test('scenario history is pinned to the originating group and independent from the template history and blinded queue', async () => {
    const { open, start } = fixture()
    const origin = {
      type: 'workflow',
      subjectId: 'original',
      groupId: 'delivery',
      groupRevision: 2,
      theme: 'Delivery v2',
      templateOnly: true,
      from: 1,
      to: 100,
      unitIds: [],
    }
    const { created } = await start({ ...spec(1), origin })
    const query = {
      page: 1,
      size: 5,
      groupId: 'delivery',
      originId: 'original',
      originType: 'workflow',
    }
    expect((await open().list(author, query)).items[0]).toMatchObject({
      id: created.id,
      origin,
      workflowId: 'A',
    })
    expect((await open().list(author, { ...query, groupId: 'other' })).total).toBe(0)
    expect((await open().list(author, { page: 1, size: 5, workflowId: 'original' })).total).toBe(0)
    expect((await open().list(reviewer, query)).total).toBe(0)
    expect((await open().list(reviewer, { page: 1, size: 5 })).items[0]?.origin).toBeUndefined()
    await expect(open().detail(reviewer, created.id, undefined, true)).rejects.toThrow()
    expect((await open().detail(author, created.id)).preview.materials).toBeUndefined()
    expect(
      (await open().detail(author, created.id, undefined, true)).preview.materials?.[0]?.files[0]
        ?.content,
    ).toBe('originalQ1')
  })
  test('RFC-746: an answer with a NUL or half a character leaves its evaluation in both lists that look into the snapshot', async () => {
    // PostgreSQL takes members out of the stored snapshot for these two lists and refuses the escapes of such characters:
    // the list by check failed as a whole, and the list by origin left the evaluation out without a word.
    const { open, start, state, store } = fixture()
    state.actual = `seen \0, cut ${'\u{1f600}'.slice(0, 1)}`
    const origin = {
      type: 'workflow',
      subjectId: 'original',
      groupId: 'delivery',
      groupRevision: 2,
      theme: 'Delivery v2',
      templateOnly: true,
      from: 1,
      to: 100,
      unitIds: [],
    }
    const { created } = await start({ ...spec(1), origin })
    for (let turn = 0; turn < 4; turn++) await open().tick()
    const stored = (await store.get(created.id))!
    expect(
      stored.cells.flatMap(({ attempts }) => attempts.map((a) => a.receipt.output?.actual)),
    ).toEqual(stored.cells.map(() => 'seen \ufffd, cut \ufffd'))
    const page = { page: 1, size: 5 }
    expect(await open().list(author, { ...page, groupId: 'delivery' })).toMatchObject({
      total: 1,
      items: [{ id: created.id }],
    })
    expect((await open().list(author, { ...page, checkId: 'some-check' })).total).toBe(0)
    await store.update(created.id, (row) => {
      row.spec.cases[0]!.checkRef = { id: 'some-check', revision: 1 }
      row.version++
    })
    expect(await open().list(author, { ...page, checkId: 'some-check' })).toMatchObject({
      total: 1,
      items: [{ id: created.id }],
    })
  })
  test('freeze compares candidate bytes, method revision and reviewer. Duplicate requests do not launch twice', async () => {
    const { open, state, tasks } = fixture()
    const s = spec(1)
    const self = await open().preview(author, { ...s, reviewerId: author.user.id })
    expect(self.blockers.map((b) => b.code)).toContain('independent-reviewer')
    const p = await open().preview(author, s)
    const input = {
      spec: s,
      budgetConfirmed: true as const,
      requestId: 'same',
      previewDigest: p.digest,
    }
    state.content = 'changed'
    await expect(open().freeze(author, input)).rejects.toThrow()
    state.content = 'original'
    const first = await open().freeze(author, input)
    expect((await open().freeze(author, input)).id).toBe(first.id)
    await expect(
      open().freeze(author, { ...input, spec: { ...s, name: 'changed' } }),
    ).rejects.toThrow()
    expect(tasks.size).toBe(0)
    expect(
      (await open().list(author, { page: 1, size: 5, workflowId: 'A', revision: 1 })).total,
    ).toBe(1)
    expect((await open().list(reviewer, { page: 1, size: 5 })).items[0]).toMatchObject({
      workflowId: '',
      reviewOnly: true,
      reports: [],
    })
    state.drift = true
    state.content = 'repaired'
    await open().tick()
    await open().tick()
    const calls = [...tasks.values()]
    expect(calls).toHaveLength(2)
    expect(calls[0]?.sample).toEqual(calls[1]?.sample)
    expect(calls[1]?.sample.files[0]?.content).toBe('originalQ1')
    expect(JSON.stringify(calls)).not.toContain('Independent specification')
    expect(JSON.stringify(calls)).not.toContain('Only visible to the reviewer')
    const row = await open().detail(author, first.id)
    await expect(
      open().candidate(author, row.id, {
        requestId: 'candidate',
        report: row.version,
        expectedVersion: row.version,
        variant: 'B',
        baselineDigest: baseline.method.digest,
      }),
    ).rejects.toThrow()
  })
  test('stop drains the existing generation, new daemon resumes only unstarted work in alternating order', async () => {
    const { open, start, tasks, state } = fixture()
    const { created } = await start(spec(2))
    state.status = 'running'
    state.lost = true
    await open().tick()
    const row = await open().detail(author, created.id)
    expect(row.inFlight).toBe(1)
    const stopped = await open().command(author, row.id, 'stop', {
      expectedVersion: row.version,
      requestId: 'stop',
    })
    expect(stopped.status).toBe('stopping')
    await open().tick()
    expect(tasks.size).toBe(1)
    state.status = 'interrupted'
    await open().tick()
    expect((await open().detail(author, row.id)).cells[0]?.attempts[0]?.receipt.state).toBe(
      'unverified',
    )
    state.status = 'done'
    await open().tick()
    const done = await open().detail(author, row.id)
    expect(done).toMatchObject({ status: 'stopped', unstarted: 3, settled: 1 })
    await expect(
      open().command(author, row.id, 'resume', {
        expectedVersion: row.version,
        requestId: 'stale',
      }),
    ).rejects.toThrow()
    await open().command(author, row.id, 'resume', {
      expectedVersion: done.version,
      requestId: 'resume',
    })
    for (let i = 0; i < 4; i++) await open().tick()
    expect([...tasks.values()].map((v) => v.plan.method.id)).toEqual(['A', 'B', 'B', 'A'])
    expect((await open().detail(author, row.id)).status).toBe('completed')
    expect(
      (await open().facts.snapshot(author, row.id, done.version)).cells.map(
        (c) => c.attempts.length,
      ),
    ).toEqual([1, 0, 0, 0])
  })
  test('reserve before dispatch. Missing balance cannot be bypassed by manual retry or resume', async () => {
    const { open, start } = fixture()
    const s = spec(2)
    s.policy.totalTokens = s.policy.budget.maxTotalTokens
    const { created } = await start(s)
    await open().tick()
    const result = await open().detail(author, created.id)
    expect(result).toMatchObject({
      remainingTokens: 0,
      status: 'stopped',
      stopReason: 'budget',
      unstarted: 3,
    })
    await expect(
      open().command(author, created.id, 'resume', {
        requestId: 'resume',
        expectedVersion: result.version,
      }),
    ).rejects.toThrow()
    await expect(
      open().retry(author, created.id, result.cells[0]!.id, {
        requestId: 'retry',
        expectedVersion: result.version,
        expectedAttempt: 1,
      }),
    ).rejects.toThrow()
  })
  test('retry is explicit, attempt-fenced and idempotent. Settled and stopping requests cannot be retried', async () => {
    const { open, start, state, tasks } = fixture()
    const s = spec(1)
    s.policy.retries = 1
    const { created } = await start(s)
    await open().tick()
    state.status = 'failed'
    await open().tick()
    const row = await open().detail(author, created.id)
    expect(row).toMatchObject({ status: 'running', settled: 2, retryable: 1 })
    const id = row.retryableIds[0]!,
      input = { requestId: 'retry', expectedVersion: row.version, expectedAttempt: 1 }
    await expect(
      open().retry(author, row.id, id, { ...input, expectedAttempt: 2 }),
    ).rejects.toThrow()
    const retry = await open().retry(author, row.id, id, input)
    expect((await open().retry(author, row.id, id, input)).version).toBe(retry.version)
    expect(retry).toMatchObject({ planned: 2, inFlight: 1 })
    state.status = 'done'
    await open().tick()
    expect(tasks.size).toBe(3)
    const done = await open().detail(author, row.id)
    expect(done.status).toBe('completed')
    expect(done.cells[1]?.attempts.map((a) => a.receipt.state)).toEqual(['timeout', 'completed'])
    await expect(
      open().retry(author, row.id, id, {
        ...input,
        requestId: 'another',
        expectedVersion: done.version,
        expectedAttempt: 2,
      }),
    ).rejects.toThrow()
    const early = await open().facts.snapshot(author, row.id, row.version)
    expect(early.cells[1]?.attempts).toHaveLength(1)
  })
  test('finish waives remaining retries. Early disclosure cannot be credited as blind', async () => {
    const { open, start, state } = fixture()
    const s = spec(1)
    s.policy.retries = 1
    const { created } = await start(s)
    await open().tick()
    state.status = 'failed'
    await open().tick()
    const row = await open().detail(author, created.id)
    const done = await open().command(author, row.id, 'finish', {
      requestId: 'finish',
      expectedVersion: row.version,
    })
    expect(done.status).toBe('completed')
    const visible = await open().command(reviewer, row.id, 'reveal', {
      requestId: 'reveal',
      expectedVersion: done.version,
    })
    const item = (await open().queue(reviewer, row.id)).items[0]!
    expect(item.blind).toBe(false)
    await open().verdict(reviewer, row.id, verdict(item.reviewId, 1, false))
    const current = await open().detail(reviewer, visible.id)
    expect(current.cells[0]!.attempts[0]?.verdicts[0]?.blind).toBe(false)
  })
  test('corrected answers are checked against the original package even after both arms are rejudged', async () => {
    const { open, start, state, store } = fixture()
    const plan = spec(2)
    plan.cases[0]!.input = '检查提交记录，历史结论为重复 扣款'
    const { created, input } = await start(plan)
    const id = created.id
    for (let i = 0; i < 4; i++) await open().tick()
    const query = { scope: 'all', attempt: 'first', sample: 'all' } as const
    const review = async (version: number) => {
      const queue = await open().queue(reviewer, id)
      for (const item of queue.items.filter((i) => i.oracle.version === version)) {
        const n = Number(item.oracle.issues[0]!.id.slice(-1))
        await open().verdict(reviewer, id, {
          ...verdict(item.reviewId, n, !!item.findings.length, version),
          requestId: 'judge-' + version + '-' + item.reviewId,
          expectedSequence: version - 1,
        })
      }
      return open().facts.snapshot(author, id)
    }
    const initial = await review(1)
    expect(projectEvaluation(initial, query).decision).toBe('consider')
    const original = await open().detail(author, id)
    const receipts = original.cells.map((c) => c.attempts[0]!.receipt)
    state.content = 'changed since freeze'
    async function correct(version: number, description: string) {
      const current = await open().detail(author, id)
      const oracle = structuredClone(current.preview.samples[0]!.oracle)
      oracle.version = version
      oracle.issues[0]!.description = description
      return open().correct(author, id, {
        caseKey: 'Q1',
        oracle,
        expectedVersion: current.version,
        requestId: 'revision-' + version,
        reason: '核对问题定义',
      })
    }
    const corrected = await correct(2, '重复扣款')
    expect(corrected.answerConflicts).toEqual([
      { code: 'answer-in-input', caseKey: 'Q1', field: 'Q1' },
    ])
    expect((await open().preview(author, corrected.spec)).blockers.map((b) => b.code)).toContain(
      'answer-in-input',
    )
    const conflicted = await review(2)
    const historicalDetail = await open().detail(author, id, original.version)
    expect(historicalDetail.preview).toEqual(original.preview)
    expect(historicalDetail.spec).toEqual(original.spec)
    expect(historicalDetail.cells).toEqual(original.cells)
    expect(historicalDetail.answerConflicts).toEqual([])
    expect(historicalDetail.changes).toEqual(original.changes)
    const result = projectEvaluation(conflicted, {
      ...query,
      sample: 'holdout',
      attempt: 'final',
      scope: 'paired',
    })
    expect(result.decision).toBe('insufficient')
    expect(result.complete).toBe(1)
    expect(result.reasons).toContain('oracle-material-conflict')
    expect(
      result.rows.filter((r) => r.caseKey === 'Q1').map((r) => [r.first, r.final, r.paired]),
    ).toEqual([
      ['unknown', 'unknown', false],
      ['unknown', 'unknown', false],
    ])
    expect(JSON.stringify(conflicted)).not.toContain('重复扣款')
    expect((await correct(3, 'originalQ2')).answerConflicts).toEqual([
      { caseKey: 'Q1', field: 'Q2', code: 'answer-in-input' },
    ])
    const cross = await review(3)
    expect(projectEvaluation(cross, query).complete).toBe(0)
    const historical = (await store.get(id))!
    for (const c of historical.corrections) delete c.conflicts
    const { workflowEvaluations: table } = tablesOf(h.db)
    await h.db
      .update(table)
      .set({ snapshotJson: JSON.stringify(historical) })
      .where(eq(table.id, id))
    expect((await store.get(id))!.corrections[1]).not.toHaveProperty('conflicts')
    expect(await open().facts.snapshot(author, id)).toEqual(cross)
    expect((await open().freeze(author, input)).answerConflicts).toEqual(cross.answerConflicts)
    expect((await open().detail(author, id)).answerConflicts).toEqual(cross.answerConflicts)
    expect((await correct(4, 'main.ts')).answerConflicts).toContainEqual({
      caseKey: 'Q1',
      field: 'Q2',
      code: 'answer-in-path',
    })
    await review(4)
    const prompt = original.preview.variants[0]!.steps[0]!.prompt.trim()
    expect((await correct(5, prompt)).answerConflicts).toContainEqual({
      caseKey: 'Q1',
      field: 'A',
      code: 'answer-in-method',
    })
    await review(5)
    expect((await correct(6, '独立账单核验结果')).answerConflicts).toEqual([])
    const clean = await review(6)
    expect(projectEvaluation(clean, query).decision).toBe('consider')
    expect(await open().facts.snapshot(author, id, initial.report.revision)).toEqual(initial)
    expect(await open().facts.snapshot(author, id, conflicted.report.revision)).toEqual(conflicted)
    expect((await open().detail(author, id)).cells.map((c) => c.attempts[0]!.receipt)).toEqual(
      receipts,
    )
  })
  test('blind both approvals and discoveries, exact match, replace a judgment and revise both arms without rewriting a report', async () => {
    const { open, start } = fixture()
    const { created } = await start()
    const id = created.id
    await open().tick()
    await open().tick()
    await expect(open().detail(reviewer, id)).rejects.toThrow()
    await expect(open().facts.snapshot(reviewer, id)).rejects.toThrow()
    await expect(open().queue(author, id)).rejects.toThrow()
    const q = await open().queue(reviewer, id)
    expect(q.remaining).toBe(2)
    for (const privateKey of [
      'variant',
      'taskId',
      'modelCost',
      'priceRevision',
      'agentId',
      'methodDigest',
    ])
      expect(JSON.stringify(q)).not.toContain('"' + privateKey + '"')
    const hit = q.items.find((i) => i.findings.length)!,
      pass = q.items.find((i) => !i.findings.length)!
    expect((await open().material(reviewer, id, pass.reviewId)).files[0]?.content).toBe(
      'originalQ1',
    )
    const decision = verdict(hit.reviewId, 1, true)
    await expect(open().verdict(author, id, decision)).rejects.toThrow()
    await expect(
      open().verdict(reviewer, id, { ...decision, falsePositives: ['f'] }),
    ).rejects.toThrow()
    await expect(open().verdict(reviewer, id, { ...decision, matches: [] })).rejects.toThrow()
    await open().verdict(reviewer, id, verdict(pass.reviewId, 1, false))
    const judged = await open().verdict(reviewer, id, decision)
    expect(judged.remaining).toBe(0)
    expect((await open().verdict(reviewer, id, decision)).version).toBe(judged.version)
    const facts = await open().facts.snapshot(author, id, judged.version)
    const query = { scope: 'all', attempt: 'first', sample: 'all' } as const
    expect(projectEvaluation(facts, query).decision).toBe('consider')
    const candidate = await open().candidate(author, id, {
      variant: 'B',
      baselineDigest: baseline.method.digest,
      requestId: 'draft',
      report: judged.version,
      expectedVersion: judged.version,
    })
    expect(candidate.differences).toEqual(['model'])
    expect(JSON.stringify(candidate)).not.toContain('reviewFrozenAgent')
    const replace = {
      ...decision,
      requestId: 'update',
      expectedSequence: 1,
      matches: [],
      unresolved: ['f'],
    }
    await expect(open().verdict(reviewer, id, replace)).rejects.toThrow()
    const edit = await open().verdict(reviewer, id, { ...replace, reason: 'possible new issue' })
    expect(projectEvaluation(await open().facts.snapshot(author, id), query).complete).toBe(0)
    await open().correct(author, id, {
      requestId: 'oracle',
      expectedVersion: edit.version,
      caseKey: 'Q1',
      oracle: { ...hit.oracle, version: 2 },
      reason: 'contract clarified',
    })
    expect((await open().queue(reviewer, id)).remaining).toBe(2)
    expect(await open().facts.snapshot(author, id, judged.version)).toEqual(facts)
    expect(projectEvaluation(await open().facts.snapshot(author, id), query).reasons).toContain(
      'oracle-changed',
    )
  })
  test('changing the baseline preserves dataset history and invalidates an earlier holdout preview', async () => {
    const { open, start } = fixture()
    const tuned = spec(2)
    Object.assign(tuned.cases[0]!, {
      partition: 'development',
      relation: 'original',
      usedForTuning: true,
    })
    const second = spec(2)
    second.datasetRevision = 2
    const [a, b] = second.variants
    second.variants = [
      { ...a!, method: b!.method },
      { ...b!, method: a!.method },
    ]
    const clean = await open().preview(author, second)
    expect(clean.blockers).toEqual([])
    await start(tuned)
    const app = open()
    const current = await app.preview(author, second)
    expect(current.blockers).toContainEqual({ code: 'used-for-tuning', field: 'Q1' })
    for (const previewDigest of [clean.digest, current.digest])
      await expect(
        app.freeze(author, {
          spec: second,
          requestId: 'swap',
          budgetConfirmed: true,
          previewDigest,
        }),
      ).rejects.toThrow()
    const other = await app.preview(author, { ...second, datasetId: 'unrelated-series' })
    expect(other.blockers).toEqual([])
    const otherAuthor = { ...author, user: { ...author.user, id: 'different-author' } }
    expect((await app.preview(otherAuthor, second)).blockers).toEqual([])
    const patched = { ...second, cases: tuned.cases }
    await start(patched, 'corrected')
  })
  test('answers in short Chinese text or a selected path cannot enter a frozen task', async () => {
    const { open, tasks } = fixture()
    for (const [field, answer] of [
      ['input', '重复扣款'],
      ['path', '用户重复扣款'],
    ] as const) {
      const s = spec(1)
      const item = s.cases[0]!
      item.oracle.issues[0]!.description = answer
      if (field === 'path') item.target.paths = ['修复' + answer + '.ts']
      else item.input = '历史复核结论为' + answer
      const p = await open().preview(author, s)
      expect(p.blockers).toContainEqual({ code: 'answer-in-input', field: 'Q1' })
      await expect(
        open().freeze(author, {
          spec: s,
          requestId: field,
          budgetConfirmed: true,
          previewDigest: p.digest,
        }),
      ).rejects.toThrow()
    }
    await open().tick()
    expect(tasks.size).toBe(0)
  })
  test('tuned families remain development-only in future batches and dataset revisions cannot be reused for different inputs', async () => {
    const { open, start } = fixture()
    const s = spec(1)
    s.cases[0]!.partition = 'development'
    s.cases[0]!.usedForTuning = true
    await start(s)
    const changed = spec(1)
    changed.cases[0]!.input = 'Fresh wording'
    const p = await open().preview(author, changed)
    expect(p.blockers.map((b) => b.code)).toContain('used-for-tuning')
    expect(p.blockers.map((b) => b.code)).toContain('dataset-revision-conflict')
  })
})
