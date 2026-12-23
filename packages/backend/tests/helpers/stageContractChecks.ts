// RFC-304 / RFC-307 — the stage contracts' self-checks. A sequence is fixed platform code, so nothing can mis-wire it at runtime;
// these catch a person adding or reordering a stage. Only the tests run them, so they live here (RFC-732); until then they sat in
// the domain files without a production caller.
import {
  CODE_CAPABILITIES,
  type CodeCapabilityId,
  type StageContract,
  type StageContractRegistry,
  type StageDef,
} from '@/modules/development-automation/domain/capability-templates/stageContract'
import { lookupStageContract } from '@/modules/development-automation/domain/capability-templates/capabilityRegistry'

/** The capabilities that have a contract, in the order the platform lists them. */
export function registeredCapabilities(): readonly CodeCapabilityId[] {
  return CODE_CAPABILITIES.filter((capability) => lookupStageContract(capability) !== undefined)
}

type StageContractIssue = {
  code:
    | 'stage-name-duplicate'
    | 'stage-requires-unsatisfied'
    | 'invoke-target-unknown'
    | 'invoke-range-unknown'
    | 'invoke-range-inverted'
    | 'invoke-cycle'
  stageName: string
  message: string
}

/**
 * Self-check a contract.
 *
 * Returns every issue rather than throwing on the first: when someone reorders
 * a sequence, they usually break several `requires` at once, and reporting them
 * one per run turns a five-minute fix into five edit/run cycles.
 */
export function validateStageContract(
  contract: StageContract,
  registry: StageContractRegistry = () => undefined,
): StageContractIssue[] {
  const issues: StageContractIssue[] = []
  const seen = new Set<string>()
  const produced = new Set<string>()

  for (const stage of contract.stages) {
    if (seen.has(stage.name)) {
      issues.push({
        code: 'stage-name-duplicate',
        stageName: stage.name,
        // Hooks mount by name, so two stages sharing one would silently run a
        // hook twice — or against the wrong stage.
        message: `duplicate stage name '${stage.name}' (hooks mount by name)`,
      })
    }
    seen.add(stage.name)

    for (const need of stage.requires) {
      if (!produced.has(need)) {
        issues.push({
          code: 'stage-requires-unsatisfied',
          stageName: stage.name,
          message: `stage '${stage.name}' requires '${need}', which no upstream stage produces`,
        })
      }
    }

    if (stage.kind === 'invoke') {
      issues.push(...checkInvoke(contract, stage, registry))
    }

    for (const out of stage.produces) produced.add(out)
  }

  return issues
}

function checkInvoke(
  parent: StageContract,
  stage: StageDef & { kind: 'invoke' },
  registry: StageContractRegistry,
): StageContractIssue[] {
  const issues: StageContractIssue[] = []
  const target = registry(stage.invokes.capability)
  if (target === undefined) {
    issues.push({
      code: 'invoke-target-unknown',
      stageName: stage.name,
      message: `stage '${stage.name}' invokes unknown capability '${stage.invokes.capability}'`,
    })
    return issues
  }

  const names = target.stages.map((s) => s.name)
  const fromIdx = names.indexOf(stage.invokes.from)
  const toIdx = names.indexOf(stage.invokes.to)
  for (const [label, idx, value] of [
    ['from', fromIdx, stage.invokes.from],
    ['to', toIdx, stage.invokes.to],
  ] as const) {
    if (idx === -1) {
      issues.push({
        code: 'invoke-range-unknown',
        stageName: stage.name,
        message: `stage '${stage.name}' invokes ${label} stage '${value}', absent from '${target.capability}'`,
      })
    }
  }
  if (fromIdx !== -1 && toIdx !== -1 && fromIdx > toIdx) {
    issues.push({
      code: 'invoke-range-inverted',
      stageName: stage.name,
      message: `stage '${stage.name}' invokes an inverted range [${stage.invokes.from}, ${stage.invokes.to}]`,
    })
  }

  // Recursion: an invoke chain that reaches its own capability again would
  // never terminate. Walk the reachable set rather than testing only the direct
  // target — `a → b → a` is the shape a two-capability pair falls into.
  if (reachesCapability(target, parent.capability, registry, new Set([target.capability]))) {
    issues.push({
      code: 'invoke-cycle',
      stageName: stage.name,
      message: `stage '${stage.name}' invokes '${target.capability}', which reaches back to '${parent.capability}'`,
    })
  }
  return issues
}

function reachesCapability(
  from: StageContract,
  goal: CodeCapabilityId,
  registry: StageContractRegistry,
  visited: Set<CodeCapabilityId>,
): boolean {
  if (from.capability === goal) return true
  for (const stage of from.stages) {
    if (stage.kind !== 'invoke') continue
    const next = stage.invokes.capability
    if (next === goal) return true
    if (visited.has(next)) continue
    visited.add(next)
    const contract = registry(next)
    if (contract !== undefined && reachesCapability(contract, goal, registry, visited)) return true
  }
  return false
}

/**
 * Validate every shipped contract against the registry itself, so `invoke`
 * ranges resolve against the real targets rather than a test fixture.
 */
export function checkBuiltinContracts(): (StageContractIssue & { capability: CodeCapabilityId })[] {
  return registeredCapabilities().flatMap((capability) =>
    validateStageContract(lookupStageContract(capability)!, lookupStageContract).map((issue) => ({
      ...issue,
      capability,
    })),
  )
}

type StageGraphSoundnessIssue = {
  code: 'produces-unconsumed' | 'requires-unproduced'
  stageName: string
  artifact: string
  message: string
}

/**
 * The other half of the contract's own self-check.
 *
 * `validateStageContract` already reports an artifact a stage requires that
 * nothing upstream produces. It does NOT report the mirror image: an artifact a
 * stage publishes that no downstream stage ever reads. That one is quieter and
 * at least as informative — a dead `produces` means either the consumer was
 * dropped in a refactor (a real defect, and one nothing else would catch) or
 * the declaration was copied from a neighbouring stage and was never true.
 *
 * Drawing the graph is what made this checkable: an unconsumed artifact is
 * exactly a node with an outgoing declaration and no outgoing edge.
 *
 * Three exemptions, each structural rather than convenient:
 *   · the LAST stage of a sequence — a round's final output has no downstream
 *     stage by construction;
 *   · anything an `invoke` stage `collect`s, since the sub-sequence's outputs
 *     are consumed by the PARENT contract, not within the target's own;
 *   · anything the stage DECLARES `terminal` — a branch end, a round end, or an
 *     artifact the dispatcher reads rather than a later stage. Declared, not
 *     inferred: exempting every unconsumed artifact would make this check fire
 *     never, whereas requiring the declaration still catches the case worth
 *     catching — a consumer dropped in a refactor leaves the artifact neither
 *     read nor declared.
 */
export function checkStageGraphSoundness(
  contract: StageContract,
  registry: StageContractRegistry = () => undefined,
): StageGraphSoundnessIssue[] {
  const issues: StageGraphSoundnessIssue[] = []
  const stages = contract.stages
  const lastIndex = stages.length - 1

  // Artifacts some other contract reaches in via `invoke` … collect.
  const collectedElsewhere = new Set<string>()
  for (const capability of CODE_CAPABILITIES) {
    for (const stage of registry(capability)?.stages ?? []) {
      if (stage.kind !== 'invoke') continue
      if (stage.invokes.capability !== contract.capability) continue
      for (const source of Object.values(stage.collect)) collectedElsewhere.add(source)
    }
  }

  stages.forEach((stage, index) => {
    if (index === lastIndex) return
    for (const artifact of stage.produces) {
      if (collectedElsewhere.has(artifact)) continue
      if (stage.terminal?.includes(artifact) === true) continue
      // Consumed downstream, but only while it is still THIS stage's value —
      // a later stage re-producing it ends this one's reach.
      const overwritten = stages.findIndex(
        (s, i) => i > index && s.produces.includes(artifact) && !s.requires.includes(artifact),
      )
      const end = overwritten === -1 ? stages.length : overwritten
      const consumed = stages.some((s, i) => i > index && i < end && s.requires.includes(artifact))
      if (consumed) continue
      issues.push({
        code: 'produces-unconsumed',
        stageName: stage.name,
        artifact,
        message: `stage '${stage.name}' produces '${artifact}', which no downstream stage reads`,
      })
    }
  })

  for (const [index, stage] of stages.entries()) {
    for (const artifact of stage.requires) {
      if (stages.slice(0, index).some((earlier) => earlier.produces.includes(artifact))) continue
      issues.push({
        code: 'requires-unproduced',
        stageName: stage.name,
        artifact,
        message: `stage '${stage.name}' requires '${artifact}', which no upstream stage produces`,
      })
    }
  }

  return issues
}
