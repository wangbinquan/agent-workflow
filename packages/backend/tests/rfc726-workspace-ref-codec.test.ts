// RFC-726 (RFC-294 W5 step two, lower half, one) — the workspace / repository reference codec.
//
// Why this file exists: the brand is type-only, so the codec must hand every value through byte for byte (a host path, a
// `cs-workspace:` reference, Windows separators, non-ASCII) — stored values, digests, DTOs and helper command arguments are
// computed from what it returns. Only the unbound spellings differ by function: the public decoders turn `''` and NULL into
// `null`; `workspaceRefOrNull` turns a branded reference's stored `''` into `null` (and mints nothing); the stored-spelling
// and bound decoders return exactly what they were given.
import { describe, expect, test } from 'bun:test'

import {
  boundRepositoryRef,
  boundWorkspaceRef,
  storedRepositoryRef,
  storedWorkspaceRef,
  workspaceRefFromStored,
  workspaceRefOrNull,
} from '@/modules/source-control/public/types'

const VALUES = [
  '/home/agent-workflow/.agent-workflow/worktrees/repo/01JR726TASK0000000000000',
  'cs-workspace:01JR726TASK0000000000000/worktrees/01JR726TASK0000000000000',
  'cs-workspace:system%3Aintent/scratch',
  'C:\\Users\\aw\\worktrees\\repo\\task',
  '/tmp/中文 目录/with spaces',
  ' ',
]

describe('RFC-726 workspace reference codec', () => {
  test("public decoders: unbound (`''` and NULL) is null, every other value passes through unchanged", () => {
    for (const decode of [workspaceRefFromStored]) {
      expect(decode('')).toBeNull()
      expect(decode(null)).toBeNull()
      for (const value of VALUES) {
        const ref = decode(value)
        expect<unknown>(ref).toBe(value)
        expect(Buffer.from(ref ?? '', 'utf8').equals(Buffer.from(value, 'utf8'))).toBe(true)
      }
    }
  })

  test("stored-spelling decoders keep the stored spelling (no normalization of `''` or NULL)", () => {
    for (const decode of [storedWorkspaceRef, storedRepositoryRef]) {
      expect<unknown>(decode('')).toBe('')
      expect<unknown>(decode(null)).toBeNull()
      for (const value of VALUES) expect<unknown>(decode(value)).toBe(value)
    }
  })

  test("the public spelling of a stored reference: only `''` becomes null, a bound reference passes through unchanged", () => {
    expect(workspaceRefOrNull('')).toBeNull()
    expect(workspaceRefOrNull(storedWorkspaceRef(''))).toBeNull()
    for (const value of VALUES) {
      expect<unknown>(workspaceRefOrNull(boundWorkspaceRef(value))).toBe(value)
      expect<unknown>(workspaceRefOrNull(storedWorkspaceRef(value))).toBe(value)
    }
  })

  test('bound decoders hand the value on as it is (an empty value is not refused or rewritten)', () => {
    for (const decode of [boundWorkspaceRef, boundRepositoryRef]) {
      expect<unknown>(decode('')).toBe('')
      for (const value of VALUES) expect<unknown>(decode(value)).toBe(value)
    }
  })

  test('a reference serializes to the same JSON as the string it was decoded from', () => {
    for (const value of VALUES) {
      expect(JSON.stringify({ workspaceRef: workspaceRefFromStored(value) })).toBe(
        JSON.stringify({ workspaceRef: value }),
      )
      expect(JSON.stringify([storedRepositoryRef(value)])).toBe(JSON.stringify([value]))
    }
    expect(JSON.stringify({ workspaceRef: storedWorkspaceRef('') })).toBe('{"workspaceRef":""}')
  })
})
