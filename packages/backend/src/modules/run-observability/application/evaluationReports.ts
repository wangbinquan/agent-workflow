import {
  EvaluationReportQuerySchema,
  ObservationUnitsQuerySchema,
  type EvaluationReportQuery,
  type EvaluationSummary,
  type CapabilityGroupSummary,
  type CapabilityMember,
  type CapabilityUnit,
  type CapabilityDraft,
  type CapabilityProjection,
  type CapabilityResource,
  type CapabilitySave,
  type CapabilityEvidence,
  type CapabilityGroups,
} from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { CapabilityStore, EvaluationFacts } from './ports/evaluationFacts'
import type { ObservationQueries } from './process/observationApi'
import { viewerOf } from './process/observationApi'
import { projectEvaluation } from '../domain/evaluationReport'
import { groupVersions, unitTotals } from '../domain/capabilityGroups'

type Window = CapabilityDraft['window']
type Dependencies = {
  store: CapabilityStore
  queries: Pick<ObservationQueries, 'scopes'> & {
    units(...args: Parameters<ObservationQueries['units']>): Promise<{
      readonly viewerScope: 'all' | 'own'
      readonly coverage: CapabilityProjection['coverage']
      readonly items: readonly CapabilityUnit[]
      readonly total: number
    } | null>
  }
  facts: EvaluationFacts
}
const hash = (value: unknown) => sha256Hex(JSON.stringify(value))
const scopeOf = (actor: Actor): CapabilityProjection['scope'] =>
  viewerOf(actor).canReadAll ? 'all' : 'own'
const changed = () =>
  new ConflictError(
    'capability-group-changed',
    'The members, their evidence or this window have changed. Preview again.',
  )
const resourceKey = (m: CapabilityMember) => m.type + '/' + m.id
const notFound = () =>
  new NotFoundError('capability-group-missing', 'No such group or revision in this scope')

export function createEvaluationReports({ store, queries, facts }: Dependencies) {
  async function report(actor: Actor, id: string, query: EvaluationReportQuery) {
    return projectEvaluation(await facts.snapshot(actor, id, query.revision), query)
  }
  async function link(
    actor: Actor,
    summary: EvaluationSummary,
    revision: EvaluationSummary['reports'][number],
  ) {
    const data = await facts.snapshot(actor, summary.id, revision.revision)
    const r = projectEvaluation(data, EvaluationReportQuerySchema.parse({}))
    const baseline = r.rows.filter((row) => row.variant === 'A' && row.confirmed)
    const evidence: CapabilityEvidence = {
      id: summary.id,
      report: revision.revision,
      at: revision.createdAt,
      workflowRevision: summary.workflowRevision,
      scenarios: [...new Set(data.samples.map((s) => s.scenario))],
      decision: r.decision,
      misses: baseline.flatMap((row) =>
        row.missed.map((issue) => ({ caseKey: row.caseKey, issue })),
      ),
    }
    return {
      evidence,
      comparable:
        r.complete > 0 &&
        r.complete === r.planned &&
        r.complete >= data.policy.minPairs &&
        !r.report.provisional &&
        data.template !== 'combined' &&
        !r.reasons.some((reason) =>
          ['multiple-changes', 'environment-change', 'runtime-drift'].includes(reason),
        ),
    }
  }
  async function evidence(actor: Actor, id: string, revision: number | null, to: number) {
    // The list is sorted by the latest write. A later correction may reorder
    // old runs, but must not replace the last report visible at window end.
    const candidates: {
      summary: EvaluationSummary
      report: EvaluationSummary['reports'][number]
    }[] = []
    for (let page = 1; ; page++) {
      const found = await facts.list(actor, { workflowId: id, page, size: 25, to })
      for (const summary of found.items) {
        const report = [...summary.reports]
          .reverse()
          .find((r) => !r.provisional && r.createdAt < to)
        if (report) candidates.push({ summary, report })
      }
      if (found.items.length < 25 || page * 25 >= found.total) break
    }
    candidates.sort(
      (a, b) => b.report.createdAt - a.report.createdAt || a.summary.id.localeCompare(b.summary.id),
    )
    let historical: CapabilityEvidence | null = null
    for (const { summary, report } of candidates) {
      if (historical && summary.workflowRevision !== revision) continue
      const candidate = await link(actor, summary, report)
      historical ??= candidate.evidence
      if (revision === null) break
      if (candidate.comparable && revision === summary.workflowRevision)
        return { historical, latest: candidate.evidence }
    }
    return { historical, latest: null }
  }
  async function current(actor: Actor, window: Window, draft?: CapabilityDraft) {
    const scope = scopeOf(actor)
    const { from, to, tzOffset } = window
    const time = { from, to, tzOffset }
    const items = await store.list(actor.user.id, scope)
    const old = items.find((g) => g.id === draft?.id)
    if (draft && (old?.version ?? 0) !== draft.expectedVersion) throw changed()
    const all: CapabilityGroupSummary[] = items.filter((g) => !draft?.id || g.id !== draft.id)
    if (draft)
      all.unshift({
        id: draft.id ?? '',
        name: draft.name,
        version: draft.expectedVersion,
        updatedAt: 0,
        members: draft.members,
      })
    const scoped = await queries.scopes(actor, time)
    const cache = new Map<string, CapabilityResource>()
    const candidateMembers = new Set(draft?.members.map(resourceKey))
    for (const member of all.flatMap((g) => g.members)) {
      const key = resourceKey(member)
      if (cache.has(key)) continue
      const person = scoped.types
        .find((t) => t.type === member.type)
        ?.capabilities.find((c) => c.id === member.id)
      if (!person && candidateMembers.has(key) && !old?.members.some((m) => resourceKey(m) === key))
        throw new ValidationError(
          'capability-unavailable',
          'Select a resource used in this window',
          { key },
        )
      const units: CapabilityUnit[] = []
      // RFC-633 keeps distinct revisions for the entire window and for each capability.
      // Pages of a single capability must agree with one another.
      let memberVersion: number | undefined
      if (person)
        for (let page = 1; ; page++) {
          const result = await queries.units(
            actor,
            ObservationUnitsQuerySchema.parse({
              ...time,
              type: member.type,
              capability: member.id,
              page,
            }),
          )
          if (
            !result ||
            result.viewerScope !== scope ||
            (memberVersion !== undefined && memberVersion !== result.coverage.version)
          )
            throw changed()
          memberVersion = result.coverage.version
          for (const row of result.items)
            units.push({
              type: row.type,
              unitId: row.unitId,
              taskId: row.taskId,
              name: row.name,
              revision: row.revision,
              startedAt: row.startedAt,
              interventions: row.interventions,
              status: row.status,
              archived: row.archived,
            })
          if (units.length >= result.total) break
          if (!result.items.length) throw changed()
        }
      if (
        person &&
        (new Set(units.map((u) => u.unitId)).size !== person.units || units.length !== person.units)
      )
        throw changed()
      const revisions = [...new Set(units.map((u) => u.revision))]
      // The newest observed unit is authoritative even when its revision is null.
      const revision = units[0]?.revision ?? null
      const { historical, latest } =
        member.type === 'workflow' && person
          ? await evidence(actor, member.id, revision, time.to)
          : { historical: null, latest: null }
      const status =
        !person || person.deleted
          ? 'unavailable'
          : member.type !== 'workflow'
            ? 'unsupported'
            : revision === null
              ? 'unknown-version'
              : latest
                ? 'comparable'
                : !historical
                  ? 'no-evaluation'
                  : historical.workflowRevision !== revision
                    ? 'outdated'
                    : 'unconfirmed'
      cache.set(key, {
        ...member,
        name: person?.name ?? null,
        units,
        revisions,
        interventions: units.reduce((n, u) => n + u.interventions, 0),
        historical,
        latest,
        status,
      })
    }
    const grouped = all.map((g) => ({
      name: g.name,
      members: g.members.map((m) => ({
        ...cache.get(resourceKey(m))!,
        source: m.source,
        proposal: m.proposal,
      })),
    }))
    const totals = unitTotals(grouped)
    const priorGroups = groupVersions(items)
    const groups = grouped.map(({ name, members }): CapabilityProjection => {
      const counts = unitTotals([{ members }])
      const unitIds = new Set(members.flatMap((m) => m.units.map((u) => u.type + '/' + u.unitId)))
      const overlaps = totals.overlaps.filter((u) => unitIds.has(u.type + '/' + u.unitId))
      const view = {
        name,
        members,
        scope,
        window: time,
        units: counts.teamTotal,
        interventions: counts.interventions,
        overlaps,
        teamTotal: totals.teamTotal,
      }
      return { ...view, coverage: scoped.coverage, digest: hash([view, priorGroups]) }
    })
    const result: CapabilityGroups = { scope, window: time, items, groups, ...totals }
    return { result, priorGroups }
  }
  async function list(actor: Actor, window: Window) {
    return (await current(actor, window)).result
  }
  async function preview(actor: Actor, draft: CapabilityDraft) {
    return (await current(actor, draft.window, draft)).result.groups[0]!
  }
  async function revision(actor: Actor, id: string, version?: number) {
    const row = await store.get(actor.user.id, scopeOf(actor), id)
    const result = version ? row?.versions[version - 1] : row?.versions.at(-1)
    if (!result) throw notFound()
    return result
  }
  async function save(actor: Actor, input: CapabilitySave) {
    const { draft } = input,
      user = actor.user.id,
      scope = scopeOf(actor)
    const key = hash([user, scope, input.requestId]),
      digest = hash(input)
    const id = draft.id ?? key.slice(0, 26)
    const row = await store.get(user, scope, id)
    const recorded = row?.requests[key]
    if (row && recorded) {
      if (recorded.digest !== digest) throw changed()
      return row.versions[recorded.version - 1]!
    }
    const { result, priorGroups } = await current(actor, draft.window, draft)
    const projected = result.groups[0]!
    if (input.previewDigest !== projected.digest) throw changed()
    const version = draft.expectedVersion + 1
    return store.save(
      { ...projected, id, version, savedAt: Date.now(), author: user },
      draft.expectedVersion,
      key,
      digest,
      priorGroups,
    )
  }
  return Object.freeze({ report, list, preview, revision, save })
}
export type EvaluationReports = ReturnType<typeof createEvaluationReports>
