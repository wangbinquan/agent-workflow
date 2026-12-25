// RFC-392: select one development purpose binding for all application participants.
// RFC-431: every deployment selects all three purposes; the standalone ones are composed here.
// RFC-566: the selection types are declared here — they join Integration's adapter bindings with Development Automation's
// document writer and evidence store, and only bootstrap reads them.
import type {
  ApprovalAdapterBinding,
  PipelineAdapterBinding,
  RequirementAdapterBinding,
} from '@/modules/integration/public/participants'
import { createLocalDevelopmentAdapterEffects } from '@/modules/integration/composition/developmentAdapterProgram'
import {
  createLocalEvidenceStagingFactory,
  createLocalEvidenceStagingNamespace,
  createFileEvidenceDocumentCommandsOnFirstWrite,
} from '@/modules/development-automation/composition/evidenceStaging'
import { join } from 'node:path'
import type {
  EvidenceArtifactPort,
  EvidenceDocumentCommands,
} from '@/modules/development-automation/composition'

/** Integration's requirement binding with Development Automation's document writer. */
export interface RequirementPurposeSelection extends RequirementAdapterBinding {
  readonly documentCommands: EvidenceDocumentCommands
}

/** RFC-431: each deployment selects all three purposes (standalone: `composeLocalDevelopmentPurposes`). */
export interface DevelopmentPurposeSelection {
  readonly requirement: RequirementPurposeSelection
  readonly pipeline: PipelineAdapterBinding
  readonly approval: ApprovalAdapterBinding
}

/** The selected purposes with the evidence store their documents belong to. */
export interface SelectedDevelopmentPurposeRoot extends DevelopmentPurposeSelection {
  readonly evidenceArtifacts: EvidenceArtifactPort
}

/**
 * RFC-431: the standalone purposes — the local adapter programs, staging into the selected evidence store.
 * Nothing here touches the disk: the evidence store and the requirement document writer open on first use.
 */
export function composeLocalDevelopmentPurposes(input: {
  readonly appHome: string
  readonly evidenceArtifacts: EvidenceArtifactPort
}): DevelopmentPurposeSelection {
  const content = createLocalEvidenceStagingNamespace(input.evidenceArtifacts)
  const native = createLocalDevelopmentAdapterEffects({
    namespace: content.namespace,
    resolveStaging: (reference) => content.resolve(reference),
  })
  const nativeBinding = (mockKey: string) => {
    const secretSource = Object.freeze({ ...process.env })
    const mockUrl = process.env[mockKey]
    return {
      configurationFor(content: Parameters<RequirementAdapterBinding['configurationFor']>[0]) {
        return native.configurationFor({
          adapterContent: content,
          secretSource,
          ...(mockUrl === undefined ? {} : { extraEnv: { [mockKey]: mockUrl } }),
        })
      },
    }
  }
  const stagingRoot = join(input.appHome, 'evidence', 'staging')
  return {
    requirement: {
      ...nativeBinding('AW_REQUIREMENT_MOCK_URL'),
      effects: native.requirement,
      staging: createLocalEvidenceStagingFactory(content, {
        kind: 'requirement',
        root: stagingRoot,
      }),
      documentCommands: createFileEvidenceDocumentCommandsOnFirstWrite({
        evidence: input.evidenceArtifacts,
        stagingRoot,
      }),
    },
    pipeline: {
      ...nativeBinding('AW_PIPELINE_MOCK_URL'),
      effects: native.pipeline,
      staging: {
        collect: createLocalEvidenceStagingFactory(content, {
          kind: 'temporary',
          prefix: 'aw-pipeline-sink-',
        }),
        trigger: createLocalEvidenceStagingFactory(content, {
          kind: 'temporary',
          prefix: 'aw-pipeline-trigger-',
        }),
        rerun: createLocalEvidenceStagingFactory(content, {
          kind: 'temporary',
          prefix: 'aw-pipeline-rerun-',
        }),
      },
    },
    approval: {
      ...nativeBinding('AW_APPROVAL_MOCK_URL'),
      effects: native.approval,
      staging: createLocalEvidenceStagingFactory(content, {
        kind: 'temporary',
        prefix: 'aw-approval-adapter-',
      }),
    },
  }
}

/** One object for every sub-composition. RFC-739: whether a purpose is complete is checked by the owner that uses it, where it
 * is composed — Integration its programs and their staging, Development Automation the document writer. */
export function composeDevelopmentPurposeRoot(input: {
  readonly selection: DevelopmentPurposeSelection
  readonly evidenceArtifacts: EvidenceArtifactPort
}): SelectedDevelopmentPurposeRoot {
  const { requirement, pipeline, approval } = input.selection
  return { requirement, pipeline, approval, evidenceArtifacts: input.evidenceArtifacts }
}
