// RFC-633 proposal §4.5 / design §11 (design/RFC-633-observability-complete-live-statistics) — a
// source-level guard: every number of the observation page now covers every unit, so nothing on
// the page may still speak of — or read — the limits the statistics no longer have.
//
// Locks:
//   · no source file uses the removed limit constants (OBSERVATION_UNIT_LIMIT, …), and "按任务与交办
//     看" takes its top 50 from the shared OBSERVATION_UNIT_TOP instead of a constant of its own;
//   · the page reads none of the removed fields (`partial`, `truncated`, `unitLimit`, a breakdown's
//     `rest`) — except the text-theme analysis, whose 2,000-unit input limit stays (a model's input,
//     not a statistic);
//   · the vocabulary no longer has their keys or their sentences, in either language, and the
//     theme analysis keeps its own;
//   · the matchers match what they are meant to (fed fabricated source), and the scan saw files.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { observationEn, observationZh } from '../src/i18n/observation'

const SRC = resolve(import.meta.dirname, '..', 'src')

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, acc)
    else if (/\.(ts|tsx)$/.test(name)) acc.push(path)
  }
  return acc
}

const FILES = walk(SRC).map((path) => ({
  file: relative(SRC, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}))
const PAGE = FILES.filter(({ file }) => file.startsWith('components/observability/'))

const REMOVED_CONSTANTS = [
  'OBSERVATION_UNIT_LIMIT',
  'OBSERVATION_LIVE_LIMIT',
  'OBSERVATION_LIVE_ROWS',
  'OBSERVATION_UNIT_CALL_LIMIT',
  'OBSERVATION_CALL_LIST_LIMIT',
  'OBSERVATION_BREAKDOWN_ROWS',
]

/** A removed constant, as a whole word (OBSERVATION_UNIT_LIMIT is not OBSERVATION_UNIT_TOP). */
const usesConstant = (text: string, name: string) => new RegExp(`\\b${name}\\b`).test(text)

/**
 * Reading a field the contract no longer has: `x.partial`, `x?.truncated`, `x.unitLimit`, `x.rest`
 * — a property of something, never a spread (`...rest`) or a word in a string.
 */
const readsRemovedField = (text: string): string[] =>
  [
    // Quoted text (an i18n key such as 'observation.themes.truncated') is not a read.
    ...text
      .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''")
      .matchAll(/(?<=[\w\])])\??\.(partial|truncated|unitLimit|rest)\b(?!\s*[:(])/g),
  ].map((match) => match[1]!)

/** Leaves of a message tree, by dotted key. */
function leaves(node: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  if (typeof node === 'string') out.set(prefix, node)
  else
    for (const [key, value] of Object.entries(node as Record<string, unknown>))
      for (const [leaf, text] of leaves(value, prefix === '' ? key : `${prefix}.${key}`))
        out.set(leaf, text)
  return out
}

const zh = leaves(observationZh)
const en = leaves(observationEn)

describe('RFC-633 guard: the limits are gone', () => {
  test('the scan saw the page', () => {
    expect(FILES.length).toBeGreaterThan(200)
    expect(PAGE.length).toBeGreaterThan(40)
  })

  test('no source file uses a removed limit constant', () => {
    for (const name of REMOVED_CONSTANTS)
      expect(
        FILES.filter(({ text }) => usesConstant(text, name)).map(({ file }) => file),
        name,
      ).toEqual([])
  })

  test('"按任务与交办看" takes its top 50 from the shared contract', () => {
    const card = FILES.find(({ file }) => file === 'components/observability/BreakdownCard.tsx')!
    expect(card.text).toMatch(/OBSERVATION_UNIT_TOP,[\s\S]*?from '@agent-workflow\/shared'/)
    expect(
      FILES.filter(({ text }) => /\bconst OBSERVATION_UNIT_TOP\b/.test(text)).map(
        ({ file }) => file,
      ),
    ).toEqual([])
  })

  test('the page reads none of the removed fields; the theme analysis keeps its own', () => {
    const reading = PAGE.filter(({ file }) => file !== 'components/observability/ThemesCard.tsx')
      .map(({ file, text }) => [file, readsRemovedField(text)] as const)
      .filter(([, fields]) => fields.length > 0)
    expect(reading).toEqual([])
    // The 2,000-unit input of the text-theme analysis is a model's input, not a statistic: it stays.
    const themes = PAGE.find(({ file }) => file === 'components/observability/ThemesCard.tsx')!
    expect(readsRemovedField(themes.text)).toEqual(['truncated'])
  })

  test('the vocabulary has none of the removed keys, in either language', () => {
    for (const key of [
      'scope.partial',
      'notes.partial',
      'breakdown.rest',
      'breakdown.truncated',
      'live.truncated',
      'live.atLeast',
      'live.alertsLowerBound',
      'alerts.openCountLowerBound',
      'actual.partial',
      'records.units.considered',
      'records.units.truncated',
      'records.calls.truncated',
      'records.calls.truncatedUnit',
    ]) {
      expect(zh.has(key), key).toBe(false)
      expect(en.has(key), key).toBe(false)
    }
    // The theme analysis keeps its own note.
    expect(zh.get('themes.truncated')).toBe('文本太多，只分析了最近的一部分。')
  })

  test('nor their sentences', () => {
    const zhBlob = [...zh.values()].join('\n')
    const enBlob = [...en.values()].join('\n')
    for (const text of [
      '搜索与排序覆盖的是统计到的最近',
      '超出上限',
      '选择范围时列出的个数只统计了最近的',
      '这段时间里有调用的任务太多',
      '其余按成本合并',
      '未结束的只统计最近的',
      '超过了统计的上限',
      '最多最近的',
      '调用过多，只显示最近的',
      '只列出最近的 {{limit}}',
      '列出最近的 {{shown}} 条',
      '统计不会自动刷新',
    ])
      expect(zhBlob, text).not.toContain(text)
    for (const text of [
      'only the newest {{limit}}',
      'cover only the newest',
      'Over the limit',
      'only part of them is counted',
      'merged into one “more” row',
      'do not refresh on their own',
    ])
      expect(enBlob, text).not.toContain(text)
  })

  test('the matchers match what they are meant to', () => {
    expect(
      usesConstant('import { OBSERVATION_UNIT_LIMIT } from "x"', 'OBSERVATION_UNIT_LIMIT'),
    ).toBe(true)
    expect(usesConstant('OBSERVATION_UNIT_LIMITS', 'OBSERVATION_UNIT_LIMIT')).toBe(false)
    expect(readsRemovedField('if (note.partial) return')).toEqual(['partial'])
    expect(readsRemovedField('data?.truncated === true')).toEqual(['truncated'])
    expect(readsRemovedField('count(note.unitLimit, language)')).toEqual(['unitLimit'])
    expect(readsRemovedField('breakdown.rest !== null')).toEqual(['rest'])
    // A spread, a usage state named "partial" or an i18n key is not a removed field.
    expect(readsRemovedField('const { page, ...rest } = search')).toEqual([])
    expect(readsRemovedField("costState === 'partial'")).toEqual([])
    expect(readsRemovedField("t('observation.themes.truncated')")).toEqual([])
  })
})

// RFC-633 §7.3: an archived unit keeps only its statistics, so the page offers no way into its
// whole course: the scope bar's unit picker leaves it out, an alert row of it is no link (the
// alert case is a behaviour test in rfc630-observation-live.test.tsx).
describe('RFC-633 archived units are not opened from the scope bar', () => {
  test('the unit picker leaves out the archived ones of a capability', () => {
    const scopeBar = PAGE.find(
      ({ file }) => file === 'components/observability/ObservationScopeBar.tsx',
    )
    expect(scopeBar, 'ObservationScopeBar.tsx').toBeDefined()
    expect(scopeBar!.text).toMatch(
      /recentUnits \?\? \[\]\)\s*\.filter\(\(entry\) => entry\.archived !== true\)/,
    )
  })
})
