// RFC-746 D — the characters a database text or a program argument cannot hold: where they are found, how a person is
// told, and what stands in their place in a text a program wrote.

import { describe, expect, test } from 'bun:test'
import {
  cleanJsonText,
  cleanText,
  cleanTextValues,
  findNulTexts,
  nulTextRefusal,
  replaceNul,
  showNul,
} from '../src'

const EMOJI = '\u{1F600}'
const HIGH_HALF = EMOJI[0]!
const LOW_HALF = EMOJI[1]!

describe('findNulTexts', () => {
  test('finds texts at any depth, in arrays and in member names, in document order', () => {
    const value = {
      name: 'fine',
      definition: { inputs: [{ label: 'ok' }, { label: 'boom\u0000bang' }] },
      tags: ['a', 'b\u0000'],
      'odd\u0000name': 'x\u0000y',
    }
    expect(findNulTexts(value)).toEqual([
      { path: ['definition', 'inputs', 1, 'label'], near: 'boom␀bang' },
      { path: ['tags', 1], near: 'b␀' },
      { path: ['odd␀name'], near: 'odd␀name' },
      { path: ['odd␀name'], near: 'x␀y' },
    ])
  })

  test('a text on its own has an empty path', () => {
    expect(findNulTexts('\u0000')).toEqual([{ path: [], near: '␀' }])
  })

  test('stops at the limit', () => {
    const value = ['\u0000', '\u0000', '\u0000']
    expect(findNulTexts(value, { limit: 1 })).toHaveLength(1)
    expect(findNulTexts(value, { limit: 2 }).map(({ path }) => path)).toEqual([[0], [1]])
    expect(findNulTexts(value)).toHaveLength(3)
  })

  test('shows 20 characters on each side and every further NUL among them', () => {
    const [found] = findNulTexts(`${'a'.repeat(30)}\u0000${'b'.repeat(5)}\u0000${'c'.repeat(30)}`)
    expect(found!.near).toBe(`${'a'.repeat(20)}␀${'b'.repeat(5)}␀${'c'.repeat(14)}`)
  })

  test('the excerpt never starts or ends with half of an emoji', () => {
    const before = findNulTexts(`${EMOJI}${'a'.repeat(19)}\u0000`)[0]!
    expect(before.near).toBe(`${'a'.repeat(19)}␀`)
    const after = findNulTexts(`\u0000${'b'.repeat(19)}${EMOJI}`)[0]!
    expect(after.near).toBe(`␀${'b'.repeat(19)}`)
  })

  test('six characters that only spell the escape are plain text', () => {
    // What a JSON body says with `"\\u0000"`: a backslash followed by u0000.
    expect(findNulTexts(JSON.parse('{"a":"\\\\u0000"}'))).toEqual([])
    expect(findNulTexts(JSON.parse('{"a":"\\u0000"}'))).toHaveLength(1)
  })

  test('leaves out the places a caller takes as they are, and nothing below or beside them', () => {
    const value = { answers: [{ questionId: 'q\u0000', text: 't\u0000' }] }
    const accepts = (path: readonly (string | number)[]) => path.at(-1) === 'questionId'
    expect(findNulTexts(value, { accepts }).map(({ path }) => path)).toEqual([
      ['answers', 0, 'text'],
    ])
  })

  test('numbers, booleans, null and undefined hold no text', () => {
    expect(findNulTexts({ a: 1, b: true, c: null, d: undefined })).toEqual([])
    expect(findNulTexts(undefined)).toEqual([])
  })
})

describe('nulTextRefusal', () => {
  test('names the first field and its place in the sentence itself', () => {
    expect(
      nulTextRefusal({ definition: { inputs: [{ label: 'boom\u0000bang' }] }, note: '\u0000' }),
    ).toEqual({
      message:
        'field \'definition.inputs.0.label\' contains the NUL character (U+0000), which text cannot hold: "boom␀bang"',
      details: {
        field: 'definition.inputs.0.label',
        near: 'boom␀bang',
        issues: [
          {
            path: ['definition', 'inputs', 0, 'label'],
            message: 'contains the NUL character (U+0000): "boom␀bang"',
          },
          { path: ['note'], message: 'contains the NUL character (U+0000): "␀"' },
        ],
      },
    })
  })

  test('lists at most 20 places', () => {
    const refusal = nulTextRefusal(Array.from({ length: 50 }, () => '\u0000'))
    expect(refusal!.details.issues).toHaveLength(20)
  })

  test('says nothing about a value that holds none', () => {
    expect(nulTextRefusal({ a: 'plain', b: ['␀', '�'] })).toBeNull()
  })
})

describe('showNul', () => {
  test('shows every NUL, and leaves a replacement character that was there before apart from them', () => {
    expect(showNul('a\u0000b\u0000 �')).toBe('a␀b␀ �')
    expect(showNul('plain')).toBe('plain')
  })
})

describe('texts a program wrote', () => {
  test('replaceNul puts the replacement character in the place of each NUL', () => {
    expect(replaceNul('a\u0000b\u0000')).toBe('a�b�')
    expect(replaceNul(`half ${HIGH_HALF}`)).toBe(`half ${HIGH_HALF}`)
  })

  test('cleanText also replaces a half character and keeps a whole one', () => {
    expect(cleanText(`${EMOJI}\u0000${HIGH_HALF}x${LOW_HALF}`)).toBe(`${EMOJI}��x�`)
    expect(cleanText(`cut ${EMOJI}`.slice(0, -1))).toBe('cut �')
  })

  test('cleanTextValues goes through members, names and lists', () => {
    expect(
      cleanTextValues({ 'k\u0000': ['v\u0000', 1, null, { deep: HIGH_HALF }], ok: true }),
    ).toEqual({ 'k�': ['v�', 1, null, { deep: '�' }], ok: true })
  })

  test('cleanTextValues hands back the same object when nothing is replaced', () => {
    const value = { a: ['b', { c: EMOJI }] }
    expect(cleanTextValues(value)).toBe(value)
    const partly = { kept: { a: 1 }, changed: '\u0000' }
    expect(cleanTextValues(partly).kept).toBe(partly.kept)
  })
})

describe('cleanJsonText', () => {
  test('agrees with cleaning the value and writing it again', () => {
    for (const value of [
      { text: 'a\u0000b', 'n\u0000': [HIGH_HALF, LOW_HALF, `${LOW_HALF}${HIGH_HALF}`] },
      ['\\u0000', '\\\u0000', '\\\\', '"', '\n', '\u0001', EMOJI, `${EMOJI}${HIGH_HALF}`],
      'plain',
    ])
      expect(cleanJsonText(JSON.stringify(value))).toBe(JSON.stringify(cleanTextValues(value)))
  })

  test('leaves an escaped backslash alone: what follows it is plain text', () => {
    const json = '{"a":"\\\\u0000","b":"\\\\\\u0000"}'
    expect(cleanJsonText(json)).toBe('{"a":"\\\\u0000","b":"\\\\�"}')
  })

  test('keeps a pair that is written as two escapes, in either case of the digits', () => {
    for (const json of ['"\\ud83d\\ude00"', '"\\uD83D\\uDE00"'])
      expect(cleanJsonText(json)).toBe(json)
    expect(cleanJsonText('"\\uD83D"')).toBe('"�"')
    expect(cleanJsonText('"\\uDE00\\uD83D"')).toBe('"��"')
  })

  test('keeps every other byte, spacing included', () => {
    const json = '{ "a" : "\\u00e9\\t" ,\n  "b" : "\\u0000" }'
    expect(cleanJsonText(json)).toBe('{ "a" : "\\u00e9\\t" ,\n  "b" : "�" }')
  })
})
