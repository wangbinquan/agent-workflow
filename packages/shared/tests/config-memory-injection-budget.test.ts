// RFC-746 C1 — `memoryInjectionBudget`, the setting that says how much approved memory an agent run gets per scope.
//
// It was stored for a long time before anything read it. These cases catch a shape that would lose or silently change what
// somebody has already written: the four numbers of a configuration older than the repository-group scope, a zero taken
// for "not set", and an object that leaves a number out (an older program refuses to start on such a file).

import { describe, expect, test } from 'bun:test'
import {
  ConfigPatchSchema,
  ConfigSchema,
  DEFAULT_CONFIG,
  DEFAULT_MEMORY_INJECTION_BUDGET,
  resolveMemoryInjectionBudget,
} from '../src/schemas/config.js'

const FOUR = { agent: 11, workflow: 22, repo: 33, global: 44 }
const FIVE = { ...FOUR, repoGroup: 55 }
const SCOPES = ['agent', 'workflow', 'repo', 'repoGroup', 'global'] as const

const stored = (memoryInjectionBudget: unknown) =>
  ConfigSchema.safeParse({ ...DEFAULT_CONFIG, memoryInjectionBudget })
const patched = (memoryInjectionBudget: unknown) =>
  ConfigPatchSchema.safeParse({ memoryInjectionBudget })

describe('the numbers in use', () => {
  test('nothing set: the five defaults, and a copy the caller may change', () => {
    const first = resolveMemoryInjectionBudget(undefined)
    expect(first).toEqual({ agent: 1500, workflow: 800, repo: 800, repoGroup: 800, global: 500 })
    first.agent = 1
    expect(resolveMemoryInjectionBudget()).toEqual(DEFAULT_MEMORY_INJECTION_BUDGET)
  })

  test('the four numbers written before repository groups existed keep their values; only the missing fifth is filled in', () => {
    const parsed = stored(FOUR)
    expect(parsed.success && parsed.data.memoryInjectionBudget).toEqual(FOUR)
    expect(resolveMemoryInjectionBudget(FOUR)).toEqual({ ...FOUR, repoGroup: 800 })
  })

  test('0 is a value, not a missing one', () => {
    const none = { agent: 0, workflow: 0, repo: 0, repoGroup: 0, global: 0 }
    expect(resolveMemoryInjectionBudget(none)).toEqual(none)
  })

  test('the defaults are not written into a new configuration, so a later change of a default reaches everybody who set nothing', () => {
    expect(DEFAULT_CONFIG).not.toHaveProperty('memoryInjectionBudget')
    expect(ConfigSchema.parse(DEFAULT_CONFIG)).not.toHaveProperty('memoryInjectionBudget')
  })
})

describe('what can be stored and what can be saved', () => {
  test('five numbers and the older four are accepted by both', () => {
    for (const parse of [stored, patched]) {
      expect(parse(FIVE).success).toBe(true)
      expect(parse(FOUR).success).toBe(true)
    }
  })

  test('each of the four original numbers is required: leaving one out would put it back to its default unnoticed', () => {
    for (const scope of ['agent', 'workflow', 'repo', 'global'] as const) {
      const { [scope]: _left, ...rest } = FIVE
      expect({ scope, stored: stored(rest).success, patched: patched(rest).success }).toEqual({
        scope,
        stored: false,
        patched: false,
      })
    }
    expect(patched({ agent: 100 }).success).toBe(false)
  })

  test('every number is a whole one from 0 to 8000', () => {
    for (const scope of SCOPES) {
      for (const parse of [stored, patched]) {
        expect(parse({ ...FIVE, [scope]: 0 }).success).toBe(true)
        expect(parse({ ...FIVE, [scope]: 8000 }).success).toBe(true)
        for (const wrong of [-1, 8001, 12.5, '100']) {
          expect({ scope, wrong, accepted: parse({ ...FIVE, [scope]: wrong }).success }).toEqual({
            scope,
            wrong,
            accepted: false,
          })
        }
      }
    }
  })

  test('null removes the setting when saved; a stored configuration never holds it', () => {
    const cleared = patched(null)
    expect(cleared.success && cleared.data.memoryInjectionBudget).toBeNull()
    expect(stored(null).success).toBe(false)
  })
})
