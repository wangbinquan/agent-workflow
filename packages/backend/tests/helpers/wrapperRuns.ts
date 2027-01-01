// Workflows with wrappers, and the runs of a task in them, one line of text each: for the rules that read nothing else.
import {
  buildWorkflowScopeParentMap,
  WORKFLOW_SCHEMA_VERSION,
  type NodeRunStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'

import { resolveSourceFrame } from '@/modules/task-execution/domain/environmentChain'
import { newestSettledAt, runsByPlace } from '@/modules/task-execution/domain/runsByPlace'
import { WRAPPER_GOES_ON } from '@/modules/task-execution/domain/wrapperBody'
import { wrapperExternalUpstreamSources } from '@/modules/task-execution/domain/wrapperGraph'
import type { OpenableWrapperRun } from '@/modules/task-execution/domain/wrapperOpening'

/** A run, with the columns that those rules read. */
export type RunRow = { -readonly [Column in keyof OpenableWrapperRun]: OpenableWrapperRun[Column] }

const kindOf = (id: string) =>
  id.startsWith('git') ? 'wrapper-git' : id.startsWith('fan') ? 'wrapper-fanout' : 'wrapper-loop'

/**
 * Wrappers as `name: [body]`, and the edges as `from>to`. One that is no `git…` and no `fan…` is a loop, with three rounds
 * at most. Any other name is an agent.
 */
export function graph(
  wrappers: Readonly<Record<string, readonly string[]>>,
  ...edges: readonly string[]
): WorkflowDefinition {
  const ends = edges.map((edge) => edge.split('>') as [string, string])
  const names = new Set([
    ...Object.keys(wrappers),
    ...Object.values(wrappers).flat(),
    ...ends.flat(),
  ])
  return {
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [],
    nodes: [...names].map((id) =>
      wrappers[id] === undefined
        ? { id, kind: 'agent-single' }
        : {
            id,
            kind: kindOf(id),
            ...(kindOf(id) === 'wrapper-loop' ? { maxIterations: 3 } : {}),
            nodeIds: wrappers[id],
          },
    ),
    edges: ends.map(([from, to]) => {
      const boundary = wrappers[from]?.includes(to)
        ? 'wrapper-input'
        : wrappers[to]?.includes(from)
          ? 'wrapper-output'
          : undefined
      return {
        id: `${from}>${to}`,
        // What comes in at `doc` of a wrapper is `doc` for the nodes in it; what they give it goes out at `out`.
        source: { nodeId: from, portName: boundary === 'wrapper-input' ? 'doc' : 'out' },
        target: { nodeId: to, portName: boundary === 'wrapper-output' ? 'out' : 'doc' },
        ...(boundary === undefined ? {} : { boundary }),
      }
    }),
  } as unknown as WorkflowDefinition
}

/**
 * Runs as `node:status` in the order they were made; the ids are `r0`, `r1` and so on. `node:status@wrapper` is in the body
 * of the newest run of that wrapper, and `node:status@loop#2` in its third round, which the loop has come to then. The
 * runs in a wrapper that is no loop carry the round that this one is in.
 *
 * What else there is about a run follows after blanks: the state of its merge; `goes-on` for one that goes on from the run
 * before it; `retried` for what a retry has left; `answered` for one that is told what a person has answered; `sent-back` by
 * a review; `reads=node:run,…` for the runs that it has read; and what is in its progress: `list=a,b` for the files,
 * `handed-over=7` for the newest run at that moment, and `made=…` for the structure. `stands-aside=7:a,b` and `ends=7:a,b`
 * are what it writes right before it merges what it has, to go on later or because it is done: the newest run at that moment,
 * and the files that count once that has come out.
 */
export function runs(...texts: readonly string[]): RunRow[] {
  const filesOf = (text: string) => text.split(',').filter((file) => file !== '')
  const rows: RunRow[] = []
  /** By wrapper run, the one whose body it has. */
  const bodies = new Map<string, string>()
  const newest = (nodeId: string | undefined) => rows.filter((row) => row.nodeId === nodeId).at(-1)
  for (const [seq, text] of texts.entries()) {
    const [run, ...about] = text.split(' ')
    const [what, place] = run!.split('@')
    const [nodeId, status] = what!.split(':') as [string, NodeRunStatus]
    const [wrapper, round] = place?.split('#') ?? []
    const around = newest(wrapper)
    if (wrapper !== undefined && around === undefined)
      throw new Error(`no run of ${wrapper} before ${text}`)
    const isInALoop = wrapper !== undefined && kindOf(wrapper) === 'wrapper-loop'
    const iteration = Number(round ?? (isInALoop ? undefined : around?.iteration) ?? 0)
    if (round !== undefined) addProgress(around!, { iteration })
    const id = `r${seq}`
    const row: RunRow = {
      id,
      seq,
      nodeId,
      status,
      containerRunId: around === undefined ? null : bodies.get(around.id)!,
      iteration,
      // The parts of a fan-out are started by its run.
      parentNodeRunId: wrapper?.startsWith('fan') === true ? around!.id : null,
      rerunCause: null,
      mergeState: null,
      supersededByReview: null,
      wrapperProgressJson: null,
      consumedUpstreamRunsJson: null,
    }
    bodies.set(id, id)
    for (const word of about) {
      const [name, value = ''] = word.split('=') as [string, string | undefined]
      if (name === 'goes-on') {
        row.rerunCause = WRAPPER_GOES_ON
        bodies.set(id, bodies.get(newest(nodeId)!.id)!)
      } else if (name === 'retried') row.rerunCause = 'retry-node'
      else if (name === 'answered') row.rerunCause = 'clarify-answer'
      else if (name === 'sent-back') row.supersededByReview = 'rejected'
      else if (name === 'reads')
        row.consumedUpstreamRunsJson = JSON.stringify(
          Object.fromEntries(value.split(',').map((read) => read.split(':') as [string, string])),
        )
      else if (name === 'list') addProgress(row, { listed: filesOf(value), start: null })
      else if (name === 'handed-over') addProgress(row, { handedOver: Number(value) })
      else if (name === 'stands-aside' || name === 'ends') {
        const [upTo, files] = value.split(':') as [string, string?]
        addProgress(row, {
          merging: {
            upTo: Number(upTo),
            handsOver: name === 'stands-aside',
            ...(files === undefined ? {} : { listed: filesOf(files) }),
          },
        })
      } else if (name === 'made') addProgress(row, { structure: value })
      else row.mergeState = name
    }
    rows.push(row)
  }
  return rows
}

/**
 * The same runs, each with what it had found when it began, as the scheduler writes that down in a task with this workflow:
 * the last result by then of whatever it reads. That of a git wrapper or a loop holds what is read in it as well; that of
 * a fan-out, or of a wrapper whose branch was not taken, only what it reads itself. A run that says what it has read keeps
 * that, and so does one that has yet to begin, which has read nothing.
 */
export function havingRead(definition: WorkflowDefinition, rows: RunRow[]): RunRow[] {
  const parents = buildWorkflowScopeParentMap(definition)
  const withoutBodies = {
    ...definition,
    nodes: definition.nodes.map(({ id, kind }) => ({ id, kind })),
  } as unknown as WorkflowDefinition
  for (const [index, row] of rows.entries()) {
    if (row.consumedUpstreamRunsJson !== null || row.status === 'pending') continue
    const before = runsByPlace(rows.slice(0, index))
    const isReadInside = !row.nodeId.startsWith('fan') && row.status !== 'skipped'
    const sources = wrapperExternalUpstreamSources(
      row.nodeId,
      isReadInside ? definition : withoutBodies,
    )
    const reads: Record<string, string> = {}
    for (const nodeId of sources) {
      const found = resolveSourceFrame({
        sourceNodeId: nodeId,
        targetNodeId: row.nodeId,
        parents,
        frame: { containerRunId: row.containerRunId, iteration: row.iteration },
        containerRows: { get: before.byId },
      })
      const newest = found.ok ? newestSettledAt({ nodeId, ...found.frame }, before) : undefined
      if (newest !== undefined) reads[nodeId] = newest.id
    }
    row.consumedUpstreamRunsJson = JSON.stringify(reads)
  }
  return rows
}

/** Adds to the progress of a wrapper run, which has the form that the product stores. */
export function addProgress(row: RunRow, more: Readonly<Record<string, unknown>>): void {
  const before =
    row.wrapperProgressJson !== null
      ? (JSON.parse(row.wrapperProgressJson) as object)
      : kindOf(row.nodeId) === 'wrapper-git'
        ? {
            kind: 'git',
            baseline: 'c0',
            preDirty: {},
            baselines: { '': 'c0' },
            preDirtyByRepo: { '': {} },
            phase: 'inner-running',
          }
        : { kind: 'loop', iteration: 0, phase: 'inner-running' }
  row.wrapperProgressJson = JSON.stringify({ ...before, ...more })
}
