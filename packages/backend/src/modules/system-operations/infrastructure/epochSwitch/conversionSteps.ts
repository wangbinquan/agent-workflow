// RFC-739: the steps of a conversion as a switch asks for them. Every deployment plans, tries and converts; only an
// installation that converts in a single pass also prepares the run beforehand and lists the references a row may lose.
import { createBootUpgradeFacts } from '@/platform/persistence/migration/conversion/bootUpgradeFacts'
import {
  prepareConversion,
  runConversion,
} from '@/platform/persistence/migration/conversion/engine'
import {
  planConversion,
  type ConversionInput,
} from '@/platform/persistence/migration/conversion/plan'
import type { ConversionRunRequest } from '@/platform/persistence/migration/run/types'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import type { ConversionPort } from '../../application/ports/epochSwitch'
import type { EpochSwitchMaterial } from './switchMaterial'
import { createDryRunSink } from './dryRunSink'

/** A run's request as the converter takes it: both readings of the frozen source, with this release's rules. */
export function epochConversionInput(
  material: Pick<EpochSwitchMaterial, 'conversionInput'>,
  request: ConversionRunRequest,
): ConversionInput {
  return material.conversionInput({
    ...request,
    source: request.source.reader,
    preflight: request.source.preflight,
    ...(request.source.preUpgrade
      ? {
          preUpgradeSource: request.source.preUpgrade.reader,
          preUpgradePreflight: request.source.preUpgrade.preflight,
        }
      : {}),
  })
}

/** What every switch of this release has in common: the schema it converts into, the plan of a run and the checks after it. */
export function createReleaseConversion(
  material: Pick<EpochSwitchMaterial, 'conversionInput' | 'probes' | 'schemaHistory'>,
): Required<
  Pick<
    EpochSwitchDependencies,
    'targetContractDigest' | 'targetPlanDigest' | 'conversionPlan' | 'probes'
  >
> {
  const head = material.schemaHistory.head()
  return {
    targetContractDigest: head.contract.contract.digest,
    targetPlanDigest: (provider) => head[provider].digest,
    conversionPlan: (request) => planConversion(epochConversionInput(material, request)),
    probes: material.probes,
  }
}

export function createConversionSteps(
  material: Pick<EpochSwitchMaterial, 'conversionInput'>,
): Pick<ConversionPort, 'dryRun' | 'run'> {
  return {
    async dryRun(request) {
      const sink = createDryRunSink()
      let stagingPeakBytes = 0
      await runConversion(
        {
          ...epochConversionInput(material, request),
          onStagingPeak: (bytes) => {
            stagingPeakBytes = bytes
          },
        },
        sink,
      )
      return { ...sink.result, stagingPeakBytes }
    },
    run: (request, sink) => runConversion(epochConversionInput(material, request), sink),
  }
}

/** RFC-626: what a switch in one pass needs besides. */
export function createSinglePassSteps(
  material: Pick<EpochSwitchMaterial, 'conversionInput' | 'contributions'>,
): Required<Pick<ConversionPort, 'prepare' | 'references'>> {
  return {
    // RFC-626 §3.1: staging and — with automatic resolution — the tasks the conversion
    // ends, before a target run exists; the run is registered with the plan this returns.
    prepare: (request) => prepareConversion(epochConversionInput(material, request)),
    // RFC-626 §3.3: the references a row survives without, for the finalize step. They are
    // declarations of the contributions and do not depend on the source, so they are taken
    // the way `resolveContributions` takes them, without a source to resolve against.
    references: material.contributions
      .map((entry) => entry.withBootUpgrade?.(createBootUpgradeFacts([])) ?? entry)
      .flatMap((contribution) => contribution.references ?? []),
  }
}
