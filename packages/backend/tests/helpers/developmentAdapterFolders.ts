// RFC-735 — the local development adapters as production composes them (`composeLocalDevelopmentPurposes`), for a test that
// picks the folder an adapter program writes into and the environment it starts with.
import {
  createLocalEvidenceStagingFactory,
  createLocalEvidenceStagingNamespace,
} from '@/modules/development-automation/composition/evidenceStaging'
import { createLocalDevelopmentAdapterEffects } from '@/modules/integration/composition/developmentAdapterProgram'

type AdapterConfiguration = Parameters<
  ReturnType<typeof createLocalDevelopmentAdapterEffects>['configurationFor']
>[0]

export function developmentAdapterFolders(
  environment: Omit<AdapterConfiguration, 'adapterContent'> = {},
) {
  const folders = createLocalEvidenceStagingNamespace(() => {
    throw new Error('developmentAdapterFolders has no evidence store')
  })
  const native = createLocalDevelopmentAdapterEffects({
    namespace: folders.namespace,
    resolveStaging: (reference) => folders.resolve(reference),
  })
  const configurationFor = (adapterContent: AdapterConfiguration['adapterContent']) =>
    native.configurationFor({ adapterContent, ...environment })
  const temporary = (prefix: string) =>
    createLocalEvidenceStagingFactory(folders, { kind: 'temporary', prefix })
  return {
    requirement: {
      effects: native.requirement,
      configurationFor,
      staging: temporary('aw-requirement-adapter-'),
    },
    pipeline: {
      effects: native.pipeline,
      configurationFor,
      staging: {
        collect: temporary('aw-pipeline-sink-'),
        trigger: temporary('aw-pipeline-trigger-'),
        rerun: temporary('aw-pipeline-rerun-'),
      },
    },
    approval: {
      effects: native.approval,
      configurationFor,
      staging: temporary('aw-approval-adapter-'),
    },
    /** The staging reference that stands for `folder`. */
    stagingAt: (folder: string) => folders.adopt(folder).reference,
  }
}
