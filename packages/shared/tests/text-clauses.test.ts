// The helper the source locks of all three packages share: what it reports, and what it calls blind.

import { describe, expect, test } from 'bun:test'
import { blindClauses, brokenClauses, regionOf, type SourceLock } from './helpers/sourceLock'

const LOCK: SourceLock = {
  says: ['await store.write(row)', /export (?:async )?function save\(/],
  never: ['store.writeSync(', [/\blegacySave\w*\(/g, 'legacySaveAll(rows)']],
  times: { 'store.write(': 1 },
}

describe('source locks', () => {
  test('a text that keeps every clause breaks none', () => {
    const text = 'export async function save(row) { await store.write(row) }'
    expect(brokenClauses(text, LOCK)).toEqual([])
    expect(brokenClauses(text, {})).toEqual([])
  })

  test('each broken clause is named, also when a pattern carries the global flag and is asked twice', () => {
    const text =
      'function put(row) { store.write(a); store.write(b); store.writeSync(row); legacySave(row) }'
    const broken = [
      'missing: await store.write(row)',
      'missing: /export (?:async )?function save\\(/',
      'forbidden: store.writeSync(',
      'forbidden: /\\blegacySave\\w*\\(/g',
      '2 of 1: store.write(',
    ]
    expect(brokenClauses(text, LOCK)).toEqual(broken)
    expect(brokenClauses(text, LOCK)).toEqual(broken)
  })

  test('a clause that a breaking text does not trip is blind, and so is a lock without clauses', () => {
    expect(blindClauses({ LOCK })).toEqual([])
    expect(
      blindClauses({
        always: { says: [/x*/] },
        dead: { never: [[/\blegacySave\(/, 'legacySaveAll(rows)'], 'fine('] },
        zero: { times: { 'gone(': 0 } },
        empty: {},
      }),
    ).toEqual(['always: /x*/', 'dead: /\\blegacySave\\(/', 'zero: gone(', 'empty: no clause'])
  })

  test('a region runs from its first marker to the next end marker, and is empty when one is missing', () => {
    const text = 'a = 1; function f() { return 1 } function g() { return 2 }'
    expect(regionOf(text, 'function f', 'function g')).toBe('function f() { return 1 } ')
    expect(regionOf(text, 'function f', 10)).toBe('function f')
    expect(regionOf(text, 'function h', 'function g')).toBe('')
    expect(regionOf(text, 'function g', 'function h')).toBe('')
  })
})
