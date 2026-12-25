// RFC-370: a deployment chooses each development purpose whole — its programs, the staging they write into and the document
// writer — and an incomplete choice stops the start before anything is staged or a program is prepared.
// RFC-739: the owner that uses a purpose checks it where it is composed (Integration the three adapters, Development Automation
// the document writer); bootstrap only puts the evidence store beside the selection.
import { describe, expect, test } from 'bun:test'
import { composeDevelopmentPurposeRoot } from '@/bootstrap/developmentPurposeRoot'
import { createSelectedRequirementMaterializer } from '@/modules/development-automation/application/requirementMaterializer'
import { createSelectedApprovalExecutionAdapter } from '@/modules/integration/application/developmentApprovalAdapter'
import { createSelectedPipelineEvidenceAdapter } from '@/modules/integration/application/developmentPipelineAdapter'
import { createSelectedRequirementSourceAdapter } from '@/modules/integration/application/developmentRequirementSourceAdapter'
import type { AdapterConfigurationReference } from '@/modules/integration/application/ports/developmentAdapterEffects'
import {
  MemoryPurposeContent,
  PurposeEffects,
  unusedPurposeEffect,
} from './helpers/developmentPurpose'
import { mintOpaqueIdentity } from '@/platform/contracts/opaqueIdentity'

function choices() {
  const content = new MemoryPurposeContent()
  const configuration: AdapterConfigurationReference = {
    kind: 'development-adapter-configuration',
    reference: mintOpaqueIdentity(),
  }
  const effects = new PurposeEffects(content.namespace, { bind: unusedPurposeEffect })
  const binding = { effects, configurationFor: () => configuration }
  return {
    content,
    effects,
    requirement: { ...binding, staging: content.staging, documentCommands: content.documents },
    pipeline: {
      ...binding,
      staging: { collect: content.staging, trigger: content.staging, rerun: content.staging },
    },
    approval: { ...binding, staging: content.staging },
  }
}
type Choices = ReturnType<typeof choices>

const resolveBinding = unusedPurposeEffect
const requirementAdapter = (binding: Choices['requirement']) =>
  createSelectedRequirementSourceAdapter({ resolveBinding, binding })
const pipelineAdapter = (binding: Choices['pipeline']) =>
  createSelectedPipelineEvidenceAdapter({ resolveBinding, binding })
const approvalAdapter = (binding: Choices['approval']) =>
  createSelectedApprovalExecutionAdapter({ resolveBinding, binding })

/** Nothing was staged, written or started by the choices of `c`. */
function untouched(c: Choices) {
  expect(c.content.calls).toEqual([])
  expect(c.effects.calls).toEqual([])
}

describe('RFC-370 complete purpose root selection', () => {
  test('every purpose and content receiver keeps its exact selected identity', () => {
    const c = choices()
    const root = composeDevelopmentPurposeRoot({
      selection: { requirement: c.requirement, pipeline: c.pipeline, approval: c.approval },
      evidenceArtifacts: c.content.evidence,
    })
    expect(root.requirement).toBe(c.requirement)
    expect(root.pipeline).toBe(c.pipeline)
    expect(root.approval).toBe(c.approval)
    expect(root.evidenceArtifacts).toBe(c.content.evidence)
    expect(root.requirement.documentCommands).toBe(c.content.documents)
    untouched(c)
  })

  test('a complete choice makes its three adapters without touching what was chosen', () => {
    const c = choices()
    requirementAdapter(c.requirement)
    pipelineAdapter(c.pipeline)
    approvalAdapter(c.approval)
    untouched(c)
  })

  for (const [purpose, members] of [
    ['requirement', ['acquire', 'questionsWriteback', 'answersCollect']],
    ['pipeline', ['collect', 'trigger', 'rerun']],
    ['approval', ['submit', 'lookup', 'observe']],
  ] as const) {
    for (const member of members) {
      test(`${purpose} missing ${member} fails before allocation without completing the family`, () => {
        const c = choices()
        const incomplete = Object.create(c.effects) as PurposeEffects
        Object.defineProperty(incomplete, member, { value: undefined })
        expect(() => {
          if (purpose === 'requirement')
            requirementAdapter({ ...c.requirement, effects: incomplete })
          else if (purpose === 'pipeline') pipelineAdapter({ ...c.pipeline, effects: incomplete })
          else approvalAdapter({ ...c.approval, effects: incomplete })
        }).toThrow(`development-adapter-purpose-incomplete:${member}`)
        untouched(c)
      })
    }
  }

  test('each purpose stages into the namespace its programs read', () => {
    const c = choices()
    const other = new MemoryPurposeContent()
    const mismatch = 'development-adapter-staging-namespace-mismatch'
    expect(() => requirementAdapter({ ...c.requirement, staging: other.staging })).toThrow(mismatch)
    for (const operation of ['collect', 'trigger', 'rerun'] as const)
      expect(() =>
        pipelineAdapter({
          ...c.pipeline,
          staging: { ...c.pipeline.staging, [operation]: other.staging },
        }),
      ).toThrow(mismatch)
    expect(() => approvalAdapter({ ...c.approval, staging: other.staging })).toThrow(mismatch)
    untouched(c)
    expect(other.calls).toEqual([])
  })

  test('a purpose without its program configuration, or without a staging factory, is incomplete', () => {
    const c = choices()
    const without = <T extends object>(chosen: T, member: keyof T) => ({
      ...chosen,
      [member]: undefined,
    })
    expect(() =>
      requirementAdapter(without(c.requirement, 'configurationFor') as Choices['requirement']),
    ).toThrow('development-adapter-configuration-binding-incomplete')
    expect(() =>
      pipelineAdapter({
        ...c.pipeline,
        staging: without(c.pipeline.staging, 'rerun') as Choices['pipeline']['staging'],
      }),
    ).toThrow('evidence-staging-factory-incomplete')
    untouched(c)
  })

  test('the requirement materializer needs the document writer of the same choice', () => {
    const c = choices()
    const unused = new Proxy(
      {},
      {
        get(_target, member) {
          throw new Error(`read before the check: ${String(member)}`)
        },
      },
    ) as never
    expect(() =>
      createSelectedRequirementMaterializer({
        bundleRefs: unused,
        store: unused,
        snapshots: unused,
        evidence: c.content.evidence,
        staging: c.requirement.staging,
        documentCommands: {} as Choices['requirement']['documentCommands'],
        source: requirementAdapter(c.requirement),
        now: unusedPurposeEffect,
      }),
    ).toThrow('requirement-document-commands-incomplete')
    untouched(c)
  })
})
