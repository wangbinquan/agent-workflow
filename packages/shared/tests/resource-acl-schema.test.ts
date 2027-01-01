import { describe, expect, test } from 'bun:test'
// RFC-750: looked up by name below, so that on code without the refusal's schema only its own cases fail.
import * as resourceAcl from '../src/schemas/resourceAcl'
import { UpdateResourceAclBodySchema } from '../src/schemas/resourceAcl'

describe('UpdateResourceAclBodySchema', () => {
  test('requires the immutable resource id and observed ACL revision', () => {
    expect(UpdateResourceAclBodySchema.safeParse({ visibility: 'private' }).success).toBe(false)
    expect(
      UpdateResourceAclBodySchema.safeParse({
        visibility: 'private',
        expectedResourceId: 'agent-id',
      }).success,
    ).toBe(false)
    expect(
      UpdateResourceAclBodySchema.safeParse({
        visibility: 'private',
        expectedAclRevision: 2,
      }).success,
    ).toBe(false)
  })

  test('accepts one mutation field with the complete OCC fence', () => {
    // RFC-324 —— 授权名单从 `userIds: string[]` 换成带档位的 `grants`。旧字段被
    // 删除而不是保留：两种表达同一份名单，就得回答「同时出现时听谁的」。
    expect(
      UpdateResourceAclBodySchema.parse({
        grants: [{ userId: 'user-a', level: 'read' }],
        expectedResourceId: 'agent-id',
        expectedAclRevision: 2,
      }),
    ).toEqual({
      grants: [{ userId: 'user-a', level: 'read' }],
      expectedResourceId: 'agent-id',
      expectedAclRevision: 2,
    })
  })

  test('RFC-324 —— 档位是封闭两值域；旧 userIds 不再被接受', () => {
    expect(
      UpdateResourceAclBodySchema.safeParse({
        grants: [{ userId: 'user-a', level: 'manage' }],
        expectedResourceId: 'agent-id',
        expectedAclRevision: 2,
      }).success,
      '第三档只能是拼写错误——本 RFC 明确选了两档',
    ).toBe(false)
    expect(
      UpdateResourceAclBodySchema.safeParse({
        userIds: ['user-a'],
        expectedResourceId: 'agent-id',
        expectedAclRevision: 2,
      }).success,
      '静默忽略旧字段比报错更糟：调用方会以为授权成功了',
    ).toBe(false)
  })

  test('the OCC fence alone is not a mutation', () => {
    expect(
      UpdateResourceAclBodySchema.safeParse({
        expectedResourceId: 'agent-id',
        expectedAclRevision: 2,
      }).success,
    ).toBe(false)
  })
})

// RFC-750 (B-14): a clarify draft save may name the version its answer was typed on; a refused one returns what is stored.
describe('RFC-750 — clarify draft versions', () => {
  const answer = { selectedOptionIndices: [1], customText: 'text' }

  test('a save carries null, a version or no condition at all', () => {
    const save = { roundId: 'round', questionId: 'a', ...answer }
    const { ClarifyDraftSaveBodySchema } = resourceAcl
    expect(ClarifyDraftSaveBodySchema.parse(save)).toEqual(save)
    for (const ifUpdatedAt of [null, 0, 1_700_000_000_000])
      expect(ClarifyDraftSaveBodySchema.parse({ ...save, ifUpdatedAt })).toEqual({
        ...save,
        ifUpdatedAt,
      })
    for (const ifUpdatedAt of [-1, 1.5, '1700000000000', true])
      expect(
        ClarifyDraftSaveBodySchema.safeParse({ ...save, ifUpdatedAt }).success,
        JSON.stringify(ifUpdatedAt),
      ).toBe(false)
  })

  test('a refusal is a draft, a submitted answer or neither, each with everything it needs', () => {
    const { ClarifyDraftRefusalSchema } = resourceAcl
    expect(ClarifyDraftRefusalSchema, 'ClarifyDraftRefusalSchema').toBeDefined()
    const common = { resource: 'clarify-draft', questionId: 'a' }
    const editor = { userId: 'user-a', role: 'owner' }
    const refusals = [
      { ...common, state: 'draft', answer, updatedAt: 1_700_000_000_000, editor },
      { ...common, state: 'submitted', answer },
      { ...common, state: 'none' },
    ]
    for (const refusal of refusals) {
      expect<unknown>(ClarifyDraftRefusalSchema.parse(refusal)).toEqual(refusal)
      for (const field of Object.keys(refusal)) {
        const { [field as keyof typeof refusal]: _left, ...rest } = refusal
        expect(
          ClarifyDraftRefusalSchema.safeParse(rest).success,
          `${refusal.state} without ${field}`,
        ).toBe(false)
      }
    }
    // A draft from an older database can have no recorded editor: that is said, not left out.
    const [draft] = refusals
    expect(ClarifyDraftRefusalSchema.safeParse({ ...draft, editor: null }).success).toBe(true)
  })
})
