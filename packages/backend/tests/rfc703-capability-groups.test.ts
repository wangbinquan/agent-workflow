import { test, expect } from 'bun:test'
import type {
  CapabilityDraft,
  EvaluationSummary,
  ObservationCoverage,
  CapabilityUnit,
} from '@agent-workflow/shared'
import { createEvaluationReports } from '@/modules/run-observability/application/evaluationReports'
import { createCapabilityGroupStore } from '@/modules/run-observability/infrastructure/capabilityGroupStore'
import { describeEachProvider } from './helpers/eachProvider'
import { author, reviewer } from './helpers/reviewExperiment'
import { handCalculation, spec } from './helpers/workflowEvaluation'

describeEachProvider('RFC-703 groups by actual version and time window', (h) => {
  function fixture() {
    const coverage: ObservationCoverage = {
      complete: true,
      version: 1,
      coveredFrom: 0,
      backfill: { total: 3, done: 3 },
      lagMs: null,
      failedUnits: 0,
      unfinishedProjected: true,
    }
    const data = handCalculation(false, spec(2))
    const summary = {
      id: data.id,
      workflowId: 'A',
      workflowRevision: 1,
      version: 1,
      reports: [data.report],
    } as EvaluationSummary
    const time = { from: 20, to: 5000, tzOffset: 480 }
    const members = [
      { type: 'workflow' as const, id: 'A', source: 'handoffs', proposal: 'Compare smaller model' },
      { type: 'workgroup' as const, id: 'B', source: 'advice' },
    ]
    const state = {
      revision: 1 as number | null,
      coverage,
      ready: true,
      stale: false,
      visits: [] as number[],
      summaries: [summary],
      snapshots: [] as Array<[string, number | undefined]>,
    }
    const open = () =>
      createEvaluationReports({
        store: createCapabilityGroupStore(h.db),
        queries: {
          async scopes(_actor, q) {
            if (!state.ready) throw new Error('observation-not-covered')
            return {
              from: q.from,
              to: q.to,
              asOf: 1000,
              viewerScope: 'all',
              coverage,
              recentUnits: null,
              revisions: null,
              types: members.map((m) => ({
                type: m.type,
                units: m.id === 'A' ? 2 : 1,
                capabilities: [{ ...m, name: m.id, deleted: false, units: m.id === 'A' ? 2 : 1 }],
              })),
            }
          },
          async units(_actor, q) {
            state.visits.push(q.page)
            expect({ from: q.from, to: q.to, tzOffset: q.tzOffset }).toEqual(time)
            if (q.type !== 'workflow' && q.type !== 'workgroup')
              throw new Error('Unexpected unit type')
            const wf = q.type === 'workflow'
            const unit = {
              type: q.type,
              unitId: 'run-' + q.page,
              taskId: 'task-' + q.page,
              name: 'Delivery',
              revision: wf ? state.revision : null,
              startedAt: 300 - q.page,
              interventions: q.page === 1 ? 1 : 0,
              archived: q.page !== 1,
              status: 'done',
            } satisfies CapabilityUnit
            return {
              items: [unit],
              page: q.page,
              pageSize: 1,
              viewerScope: 'all',
              total: wf ? 2 : 1,
              coverage: { ...coverage, version: state.stale && q.page > 1 ? 4 : 3 },
            }
          },
        },
        facts: {
          snapshot: async (_actor, id, revision) => {
            state.snapshots.push([id, revision])
            return data
          },
          list: async (_actor, q) =>
            q.workflowId === 'A'
              ? { items: state.summaries, total: state.summaries.length }
              : { items: [], total: 0 },
        },
      })
    const first: CapabilityDraft = {
      name: 'Delivery checks',
      window: time,
      expectedVersion: 0,
      members: [members[0]!],
    }
    async function save(draft: CapabilityDraft, requestId: string) {
      const preview = await open().preview(author, draft)
      const input = { requestId, draft, previewDigest: preview.digest }
      const saved = await open().save(author, input)
      expect(await open().save(author, input)).toEqual(saved)
      return saved
    }
    return { open, state, time, members, first, save }
  }
  test('use the last settled report before the exclusive end, irrespective of later edits and list order', async () => {
    const { open, state, first } = fixture()
    const one = state.summaries[0]!,
      report = one.reports[0]!
    one.reports = [
      { ...report, revision: 2, createdAt: 4980 },
      { ...report, revision: 3, createdAt: 5200 },
    ]
    state.summaries.push({
      ...one,
      id: 'other',
      reports: [
        { ...report, revision: 4, createdAt: 4999 },
        { ...report, revision: 5, createdAt: 5000 },
      ],
    })
    const result = await open().preview(author, first)
    expect(result.members[0]?.latest).toMatchObject({ id: 'other', report: 4, at: 4999 })
    expect(state.snapshots).toEqual([['other', 4]])
  })
  test('same typed unit in overlapping groups counts once, shared ids across types remain distinct', async () => {
    const { open, state, time, first, members, save } = fixture()
    expect((await open().list(author, time)).items).toHaveLength(0)
    const one = await save(first, 'one')
    expect(one.members[0]?.proposal).toBe('Compare smaller model')
    expect(one.members[0]?.status).toBe('comparable')
    expect(one.members[0]?.latest?.misses).toEqual([{ caseKey: 'Q1', issue: 'critical-Q1' }])
    const two = await save({ ...first, members, name: 'All delivery' }, 'two')
    expect(two.teamTotal).toBe(3)
    expect(two.overlaps).toHaveLength(2)
    expect(two.members[1]).toMatchObject({ status: 'unsupported', revisions: [null], latest: null })
    state.visits = []
    const list = await open().list(author, time)
    expect(list).toMatchObject({ teamTotal: 3, interventions: 2 })
    expect(state.visits.sort()).toEqual([1, 1, 2])
    expect(list.items).toHaveLength(2)
    await expect(open().revision(reviewer, one.id)).rejects.toThrow()
  })
  test('unknown historical version, old comparable evidence and frozen membership never inherit live state', async () => {
    const { open, state, time, first, members, save } = fixture()
    const original = await save(first, 'first')
    state.revision = null
    const live = await open().list(author, time)
    expect(live.groups[0]?.members[0]).toMatchObject({
      status: 'unknown-version',
      latest: null,
      revisions: [null],
    })
    state.revision = 2
    expect((await open().list(author, time)).groups[0]?.members[0]).toMatchObject({
      status: 'outdated',
      latest: null,
      historical: { workflowRevision: 1 },
    })
    const previous = await open().revision(author, original.id, 1)
    expect(previous).toEqual(original)
    const current = await save({ ...first, id: original.id, members, expectedVersion: 1 }, 'revise')
    expect(current.version).toBe(2)
    expect((await open().revision(author, original.id, 1)).members).toHaveLength(1)
    await expect(
      open().preview(author, { ...first, id: original.id, expectedVersion: 1 }),
    ).rejects.toThrow()
  })
  test('incomplete backfill, changing projections and stale preview must not produce false zeroes', async () => {
    const { open, state, time, first } = fixture()
    state.ready = false
    await expect(open().list(author, time)).rejects.toThrow('observation-not-covered')
    state.ready = true
    state.stale = true
    await expect(open().preview(author, first)).rejects.toThrow()
    state.stale = false
    const ready = await open().preview(author, first)
    state.revision = 2
    await expect(
      open().save(author, { draft: first, previewDigest: ready.digest, requestId: 'first' }),
    ).rejects.toThrow()
    expect((await open().list(author, time)).items).toHaveLength(0)
  })
})
