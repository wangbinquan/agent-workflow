// The helper the source locks of all three packages share: what it reports, and what it calls blind.

import { describe, expect, test } from 'bun:test'
import {
  blindClauses,
  brokenClauses,
  brokenPlaces,
  regionOf,
  type PlacedLock,
  type SourceLock,
} from './helpers/sourceLock'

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

  test('clauses in order: each is found first after the one before it is', () => {
    const lock = { order: ['await prepare(', 'await park(', 'publish('] }
    expect(brokenClauses('await prepare(a); await park(b); publish(c); publish(d)', lock)).toEqual(
      [],
    )
    expect(brokenClauses('await prepare(a); publish(c); await park(b); publish(c)', lock)).toEqual([
      'out of order: publish(',
    ])
    expect(brokenClauses('await park(b); publish(c)', lock)).toEqual([
      'out of order: await prepare(',
    ])
    expect(blindClauses({ lock, alone: { order: ['publish('] } })).toEqual([
      'alone: order: publish(',
    ])
  })

  test('a region runs from its first marker to the next end marker, and is empty when one is missing', () => {
    const text = 'a = 1; function f() { return 1 } function g() { return 2 }'
    expect(regionOf(text, 'function f', 'function g')).toBe('function f() { return 1 } ')
    expect(regionOf(text, 'function f', 10)).toBe('function f')
    expect(regionOf(text, 'function h', 'function g')).toBe('')
    expect(regionOf(text, 'function g', 'function h')).toBe('')
  })

  test('a placed lock reads its file, its region, and without white space when it says so', () => {
    const files: Record<string, string> = {
      'a.ts':
        'function save(tx) {\n  return rows(\n    tx,\n  )\n}\nfunction load(db) {\n  return rows(db)\n}\n',
    }
    const read = (path: string) => files[path] ?? ''
    const locks = {
      save: { at: 'a.ts', within: ['function save', '\n}\n'], compact: true, says: ['rows(tx,)'] },
      load: { at: 'a.ts', within: ['function load', '\n}\n'], says: ['rows(db)'], never: ['tx'] },
    } satisfies Record<string, PlacedLock>
    expect(brokenPlaces(read, locks)).toEqual([])
    files['a.ts'] = files['a.ts']!.replace('    tx,', '    db,').replace('rows(db)\n', 'rows(tx)\n')
    expect(brokenPlaces(read, locks)).toEqual([
      'save: missing: rows(tx,)',
      'load: missing: rows(db)',
      'load: forbidden: tx',
    ])
    // A place whose file or region is gone would keep every `never` for free.
    const gone = ['save: nothing to read', 'load: nothing to read']
    expect(brokenPlaces(() => '', locks)).toEqual(gone)
    expect(brokenPlaces(() => 'function store() {}\n', locks)).toEqual(gone)
  })
})
