// RFC-307 T1 — projecting a stage contract into the graph a person can look at.
//
// The user's complaint that started this RFC: "I have no flow I can execute or
// look at, I don't even know what it actually looks like." RFC-304 shipped five
// capabilities whose sequences are fully specified in `capabilityRegistry.ts`
// — and rendered them in the UI as a single opaque box.
//
// The DAG was already there. `StageBase.requires` / `.produces` name the
// artifacts flowing between stages, which is exactly an edge list; nothing had
// ever read them that way. So this file adds no new source of truth — it is a
// PROJECTION, and that word is load-bearing:
//
//   · The contract stays the only place a sequence is defined. Change a stage
//     and the picture changes with it, because the picture is derived rather
//     than drawn. A hand-maintained diagram is a second copy, and this repo has
//     watched hand-maintained copies drift with nobody noticing
//     (`docs/dev-gotchas.md`).
//   · Nothing here is persisted and nothing enters `workflow_definitions` —
//     RFC-304's D3 ruled stage sequences out of the workflow table, and a
//     read-side projection does not reopen that.
//
// Pure and IO-free on purpose: the whole thing is a function of the contract, so
// it is exhaustively testable and the route that serves it needs no database.

import {
  type CodeCapabilityId,
  type StageContract,
  type StageContractRegistry,
  type StageDef,
} from './stageContract'

/** What kind of thing runs at this step — the four arms of `StageDef`. */
export type StageGraphNodeKind = StageDef['kind']

export interface StageGraphNode {
  /** The stage name. Hooks mount by this, and so does the runtime status join. */
  name: string
  kind: StageGraphNodeKind
  /** Position in the sequence, so a renderer can lay stages out in run order. */
  index: number
  requires: readonly string[]
  produces: readonly string[]
  /** A parallel segment (sharded review). Hooks fire once per segment, not per shard. */
  parallel: boolean
  /**
   * Keys a `pre` hook here may hand back, straight from the contract.
   *
   * Carried into the graph rather than looked up separately because it is the
   * answer to the question the UI has to ask at every hook insertion point:
   * "can a hook here return anything, and what?" An empty list is a real
   * answer — "this hook may read the worktree and abort, but may not inject" —
   * and is not the same as the question never having been asked.
   */
  injectable: readonly string[]
  /**
   * Artifacts this stage publishes that intentionally leave the sequence.
   *
   * The renderer draws these as endpoints. Without it a branch terminus and a
   * stage whose consumer got dropped look identical — a node with an outgoing
   * declaration and no outgoing edge.
   */
  terminal: readonly string[]
  /** Which binding slot supplies this stage's agent. Only for `kind: 'ai'`. */
  agentSlot?: string
  /** Which framework slot supplies this stage's script. Only for `kind: 'script'`. */
  scriptSlot?: string
  /** The sub-sequence this stage runs inline. Only for `kind: 'invoke'`. */
  invokes?: {
    capability: CodeCapabilityId
    from: string
    to: string
    /** Sub-sequence stage names in order, when the target contract resolves. */
    stages: readonly string[]
  }
}

export interface StageGraphEdge {
  id: string
  from: string
  to: string
  /** The artifact that makes this an edge — what actually flows along it. */
  artifact: string
}

export interface StageGraph {
  capability: CodeCapabilityId
  /** The contract version this picture was projected from (T9 staleness check). */
  version: number
  nodes: readonly StageGraphNode[]
  edges: readonly StageGraphEdge[]
}

/**
 * The producer of an artifact, as the runtime sees it: the NEAREST upstream
 * stage that produces it.
 *
 * Nearest rather than all, because a re-produced artifact is an overwrite. If
 * `collect` produces `diff` and a later `refresh` produces `diff` again, a
 * consumer after `refresh` reads the refreshed one — drawing an edge from
 * `collect` as well would show data flowing along a path the run never takes.
 */
function nearestProducer(stages: readonly StageDef[], upto: number, artifact: string): number {
  for (let i = upto - 1; i >= 0; i -= 1) {
    if (stages[i]?.produces.includes(artifact) === true) return i
  }
  return -1
}

/**
 * Project a contract into nodes and edges.
 *
 * `registry` is optional and used only to expand an `invoke` stage's target
 * sub-sequence for display. Without it the invoke node still renders — it just
 * names its target rather than listing its steps — because a picture that
 * refuses to draw when one lookup is unavailable is worse than a partial one.
 */
export function projectStageGraph(
  contract: StageContract,
  registry: StageContractRegistry = () => undefined,
): StageGraph {
  const stages = contract.stages
  const nodes: StageGraphNode[] = stages.map((stage, index) => {
    const base: StageGraphNode = {
      name: stage.name,
      kind: stage.kind,
      index,
      requires: stage.requires,
      produces: stage.produces,
      parallel: stage.parallel === true,
      injectable: stage.injectable ?? [],
      terminal: stage.terminal ?? [],
    }
    if (stage.kind === 'ai') return { ...base, agentSlot: stage.agentSlot }
    if (stage.kind === 'script') return { ...base, scriptSlot: stage.scriptSlot }
    if (stage.kind === 'invoke') {
      const target = registry(stage.invokes.capability)
      return {
        ...base,
        invokes: {
          capability: stage.invokes.capability,
          from: stage.invokes.from,
          to: stage.invokes.to,
          stages: target === undefined ? [] : subSequenceNames(target, stage.invokes),
        },
      }
    }
    return base
  })

  const edges: StageGraphEdge[] = []
  stages.forEach((stage, index) => {
    for (const artifact of stage.requires) {
      const producer = nearestProducer(stages, index, artifact)
      if (producer === -1) continue // Unsatisfied — reported by the tests' soundness check, not drawn.
      const from = stages[producer]?.name
      if (from === undefined) continue
      edges.push({ id: `${from}->${stage.name}:${artifact}`, from, to: stage.name, artifact })
    }
  })

  return { capability: contract.capability, version: contract.version, nodes, edges }
}

function subSequenceNames(
  target: StageContract,
  range: { from: string; to: string },
): readonly string[] {
  const names = target.stages.map((s) => s.name)
  const from = names.indexOf(range.from)
  const to = names.indexOf(range.to)
  if (from === -1 || to === -1 || from > to) return []
  return names.slice(from, to + 1)
}
