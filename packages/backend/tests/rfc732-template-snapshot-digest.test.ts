// RFC-732 — one snapshot and one digest of a capability template's body.
//
// A copied template stores `base_snapshot_json` and `base_digest`. Two private copies of the pair used to exist: one wrote them when a
// template was copied, the other when a copy was updated from its upstream and when the report compared the two. The expected values
// below were computed with both copies at `df820f1c1`; a change to the fields, their order or the way a column is read changes what
// is stored next to rows written before, so it must fail here.
import { describe, expect, test } from 'bun:test'
import {
  MERGEABLE_FIELDS,
  mergeableSnapshot,
  templateDigest,
  type CapabilityTemplateBody,
} from '@/modules/development-automation/domain/capability-templates/templateBody'

const BODY: CapabilityTemplateBody = {
  description: 'Reviews a change',
  capability: 'mr-review',
  scriptsJson: '{"collect":{"language":"node","script":"console.log(1)"}}',
  hooksJson: '[{"stage":"publish","phase":"pre"}]',
  paramSchemaJson: '[{"key":"maxComments"}]',
  paramDefaultsJson: '{"maxComments":20}',
  agentBySlotJson: '{"reviewer":"agent-1"}',
  promptBySlotJson: '{"reviewer":"Focus on errors"}',
  paramsJson: '{"maxComments":5}',
  stageContractVer: 4,
}

describe('RFC-732 — the snapshot and digest of a capability template', () => {
  test('the stored forms are the ones written before the two definitions became one', () => {
    expect(templateDigest(BODY)).toBe(
      '586bac955136bdf6cf63d5eb689fdaa2ce8fc599340a8210c80ac67f02ced863',
    )
    expect(JSON.stringify(mergeableSnapshot(BODY))).toBe(
      '{"description":"Reviews a change","scripts":{"collect":{"language":"node","script":"console.log(1)"}},"hooks":[{"stage":"publish","phase":"pre"}],"paramSchema":[{"key":"maxComments"}],"paramDefaults":{"maxComments":20},"agentBySlot":{"reviewer":"agent-1"},"promptBySlot":{"reviewer":"Focus on errors"},"params":{"maxComments":5},"stageContractVer":4}',
    )
    expect(Object.keys(mergeableSnapshot(BODY))).toEqual([...MERGEABLE_FIELDS])
  })

  test('every stored column but the description counts in the digest', () => {
    const { description: _, ...counted } = BODY
    for (const field of Object.keys(counted) as (keyof typeof counted)[]) {
      const changed = { ...BODY, [field]: field === 'stageContractVer' ? 5 : `${BODY[field]} ` }
      expect([field, templateDigest(changed) === templateDigest(BODY)]).toEqual([field, false])
    }
    expect(templateDigest({ ...BODY, description: null })).toBe(templateDigest(BODY))
  })

  test('an unreadable or null column reads as its empty value', () => {
    for (const raw of ['not json', '', 'null'])
      expect(
        mergeableSnapshot({
          description: null,
          capability: 'mr-review',
          scriptsJson: raw,
          hooksJson: raw,
          paramSchemaJson: raw,
          paramDefaultsJson: raw,
          agentBySlotJson: raw,
          promptBySlotJson: raw,
          paramsJson: raw,
          stageContractVer: 1,
        }),
      ).toEqual({
        description: null,
        scripts: {},
        hooks: [],
        paramSchema: [],
        paramDefaults: {},
        agentBySlot: {},
        promptBySlot: {},
        params: {},
        stageContractVer: 1,
      })
  })
})
