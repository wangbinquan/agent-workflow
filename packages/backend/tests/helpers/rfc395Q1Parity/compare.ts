import {
  TaskSchema,
  TaskNodeRunsSchema,
  TaskCatalogPageSchema,
  ReviewSummarySchema,
  ClarifyRoundSchema,
  TaskSummarySchema,
  TaskListItemSchema,
  AgentSchema,
  SessionViewResponseSchema,
} from '@agent-workflow/shared'
import { z } from 'zod'
import { Q1_TASK, Q1_CLARIFY_RUN, Q1_AGENT, Q1_AGENT_RELATIONS } from './fixture'

// RFC-630: the run-observation surface (`/api/observability/tasks/:id`, `ObservationTaskDetail`) is
// removed, not re-pointed. The parity oracle compares the bytes one URL answers on the pinned
// epoch-1 binary and on the converted target. RFC-630 deleted that route; its successor
// (`/api/observability/units/:type/:unitId`, `ObservationUnitDetail`) answers another DTO, and the
// pinned binary never served it, so no URL exists that both binaries answer with the same
// contract. The fixture still seeds the epoch-1 call rows; the conversion carries them over and
// the RFC-630 call-store tests read them natively on both providers.

export const Q1_SURFACES = [
  { name: 'task', path: `/api/tasks/${Q1_TASK}`, schema: TaskSchema },
  {
    name: 'task-list',
    path: '/api/tasks?workflow_id=q1-workflow&limit=100',
    schema: z.array(TaskSummarySchema),
  },
  {
    name: 'task-list-items',
    path: '/api/tasks?workflow_id=q1-workflow&limit=100&include_owner=true',
    schema: z.array(TaskListItemSchema),
  },
  { name: 'agent', path: `/api/agents/${Q1_AGENT}`, schema: AgentSchema },
  {
    name: 'session',
    path: `/api/tasks/${Q1_TASK}/node-runs/q1-unknown-run/session`,
    schema: SessionViewResponseSchema,
  },
  { name: 'node-runs', path: `/api/tasks/${Q1_TASK}/node-runs`, schema: TaskNodeRunsSchema },
  {
    name: 'directory',
    path: '/api/task-catalog?q=Q1%20parity%20fixture&limit=100',
    schema: TaskCatalogPageSchema,
  },
  {
    name: 'reviews',
    path: `/api/reviews?taskId=${Q1_TASK}&status=all`,
    schema: z.array(ReviewSummarySchema),
  },
  { name: 'clarify', path: `/api/clarify/${Q1_CLARIFY_RUN}`, schema: ClarifyRoundSchema },
] as const
export type Q1Surface = (typeof Q1_SURFACES)[number]['name']

/** New parity surfaces must exercise their seeded relationships, not empty responses. */
export function assertQ1CaptureContent(surface: Q1Surface, value: unknown): void {
  if (surface === 'task-list' || surface === 'task-list-items') {
    const rows = z.array(z.object({ id: z.string() })).parse(value)
    if (!rows.some((row) => row.id === Q1_TASK)) throw new Error(`q1-empty-${surface}-oracle`)
  }
  if (surface === 'agent') {
    const agent = AgentSchema.parse(value)
    for (const field of ['skills', 'dependsOn', 'mcp', 'plugins'] as const)
      if (JSON.stringify(agent[field]) !== JSON.stringify(Q1_AGENT_RELATIONS[field]))
        throw new Error(`q1-agent-relations-oracle:${field}`)
  }
  if (surface === 'session') {
    const text = JSON.stringify(SessionViewResponseSchema.parse(value))
    for (const expected of [
      'Original prompt',
      'Original session event q1-agent-run',
      'Original session event q1-unknown-run',
    ])
      if (!text.includes(expected)) throw new Error('q1-empty-session-oracle')
  }
}

export interface Q1CaptureWindow {
  readonly startedAt: number
  readonly finishedAt: number
}

/** Stored bytes stay exact except seq backfill. */
export function assertQ1ResponseParity(surface: Q1Surface, before: string, after: string): void {
  if (before === after) return
  if (surface !== 'node-runs') throw new Error(`q1-dto-byte-mismatch:${surface}`)
  const old = JSON.parse(before) as { runs: Record<string, unknown>[] }
  const next = JSON.parse(after) as { runs: Record<string, unknown>[] }
  if (JSON.stringify(old) !== before || JSON.stringify(next) !== after)
    throw new Error('q1-dto-byte-mismatch:serialization')
  if (old.runs.length !== next.runs.length) throw new Error('q1-dto-byte-mismatch:run-count')
  for (const [index, row] of next.runs.entries()) {
    const prior = old.runs[index]!
    if (row.id !== prior.id) throw new Error('q1-dto-byte-mismatch:run-order')
    if (prior.seq === null || !Object.hasOwn(prior, 'seq')) {
      if (typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq))
        throw new Error('q1-seq-not-integer')
      if (Object.hasOwn(prior, 'seq')) row.seq = null
      else delete row.seq
    }
  }
  if (JSON.stringify(next) !== before) throw new Error('q1-dto-byte-mismatch:node-runs')
}
