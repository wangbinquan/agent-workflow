// RFC-630 AC-11 / AC-13 (design/RFC-630-observability-scope-aspect-navigation, proposal §7 and
// §9, design §9.5 and §10) — a source-level guard on the names and the entries outside the page.
//
// Locks:
//   · each of the seven entry files calls `observationLink(` exactly once;
//   · nothing under src still refers to the removed page: no `processMetricsLink`, no import from
//     `process-metrics/`, no `.process-metrics` class, no import of the deleted old-page files or
//     of the two old vocabularies;
//   · the names proposal §7 replaces (its left column) do not occur in the observation vocabulary,
//     in the node drawer and its texts, in the node-run table of the task page and its texts, or
//     in the entries and their texts; the drawer and the table say 执行时长, not 耗时;
//   · the page keeps one rule each for what the clean-up consolidated: one status label of a unit
//     (`UnitStatus.tsx`), one date-time format (`observationFormat.ts`), one name of a runtime
//     (`runtimeLabel`, reading the pricing vocabulary).
//
// The guard proves itself twice (RFC-317 T13 / T14): it asserts how many source files it walked,
// so an empty scan cannot pass as "nothing found", and it feeds fabricated source to the same
// matchers the scan uses, so a matcher that stopped matching cannot pass either.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { enUS } from '../src/i18n/en-US'
import { zhCN } from '../src/i18n/zh-CN'

const SRC = resolve(import.meta.dirname, '..', 'src')
const read = (file: string) => readFileSync(join(SRC, ...file.split('/')), 'utf8')

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, acc)
    else if (/\.(ts|tsx|css)$/.test(name)) acc.push(path)
  }
  return acc
}

const FILES = walk(SRC).map((path) => ({
  file: relative(SRC, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}))

const count = (source: string, token: string) => source.split(token).length - 1

function between(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex + start.length)
  expect(startIndex, `missing source boundary: ${start}`).toBeGreaterThanOrEqual(0)
  expect(endIndex, `missing source boundary: ${end}`).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex + end.length)
}

/** Every string leaf of a message tree, joined. */
function texts(node: unknown): string {
  if (typeof node === 'string') return node
  return Object.values(node as Record<string, unknown>)
    .map(texts)
    .join('\n')
}

const ENTRY_FILES = [
  'routes/workflows.edit.tsx',
  'routes/workgroups.detail.tsx',
  'routes/digital-employees.$typeRef.tsx',
  'routes/tasks.detail.tsx',
  'routes/employee-cases.$caseId.tsx',
  'components/NodeDetailDrawer.tsx',
  'routes/agents.detail.tsx',
] as const

/** The names in the left column of proposal §7. */
const REPLACED = [
  '期间 Token',
  'Token 合计',
  '总 tokens',
  '缓存创建',
  '人民币估值',
  '墙钟',
  '运行态时长',
  '合并冲突处理',
  '提交与推送',
  '变更叙述',
  '过程主题分析',
  '系统执行',
  '人的介入',
  '查看度量',
  '过程度量',
] as const

/** The names of `names` that occur in a text. */
const namesIn = (text: string, names: readonly string[]): string[] =>
  names.filter((name) => text.includes(name))

const expectNone = (where: string, text: string, names: readonly string[]) => {
  expect(namesIn(text, names), where).toEqual([])
}

/** What in one source file still refers to the removed page. */
function removedPageRefs(file: string, text: string): string[] {
  const found: string[] = []
  if (text.includes('processMetricsLink')) found.push(`${file}: processMetricsLink`)
  if (/(?:from|import)\s*['"][^'"]*process-metrics\//.test(text))
    found.push(`${file}: import from process-metrics/`)
  if (file.endsWith('.css') && text.includes('.process-metrics'))
    found.push(`${file}: .process-metrics rule`)
  if (/['"`\s.]process-metrics(?:__[\w-]+|--[\w-]+)?['"`]/.test(text))
    found.push(`${file}: process-metrics class name`)
  if (/className=\{?['"`][^'"`]*\bprocess-metrics\b/.test(text))
    found.push(`${file}: process-metrics className`)
  return found
}

/** An import of a deleted file of the old page, or of one of the two old vocabularies. */
const DELETED_IMPORT =
  /(?:from|import)\s*['"][^'"]*(?:(?:observability\/|\.\/)(?:RunObservability|ObservationOverview|ObservationTasks|ObservationTaskDetail|ObservationAgents|ObservationSystem|ObservationUsage|ObservationDailyChart)(?:\.css)?|(?:i18n\/|\.\/)(?:runObservability|processMetrics))['"]/
const importsDeleted = (text: string): boolean => DELETED_IMPORT.test(text)

/** A text key of one of the two old vocabularies. */
const usesOldVocabulary = (text: string): boolean =>
  /\bt\(\s*['`](?:runObservability|processMetrics)\./.test(text)

/** A date or time formatted outside the page's one formatter. */
const formatsDateLocally = (text: string): boolean => /\.toLocale(?:Date|Time)?String\(/.test(text)

describe('RFC-630 guard: entries', () => {
  test.each(ENTRY_FILES)('%s calls observationLink( exactly once', (file) => {
    expect(count(read(file), 'observationLink(')).toBe(1)
  })
})

describe('RFC-630 guard: nothing refers to the removed page', () => {
  test('the scan sees the source tree (an empty scan would find nothing either)', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(600)
    expect(
      FILES.filter(({ file }) => file.startsWith('components/observability/')).length,
    ).toBeGreaterThanOrEqual(30)
  })

  test('no processMetricsLink, no import from process-metrics/, no .process-metrics class', () => {
    expect(FILES.flatMap(({ file, text }) => removedPageRefs(file, text))).toEqual([])
  })

  test('no import of the deleted files of the old page or of the two old vocabularies', () => {
    expect(FILES.filter(({ text }) => importsDeleted(text)).map(({ file }) => file)).toEqual([])
    expect(FILES.some(({ file }) => file.startsWith('components/process-metrics/'))).toBe(false)
    expect(
      FILES.filter(
        ({ file, text }) =>
          (file.endsWith('.ts') || file.endsWith('.tsx')) && usesOldVocabulary(text),
      ).map(({ file }) => file),
    ).toEqual([])
  })
})

describe('RFC-630 guard: the matchers still match (fabricated source, no real file)', () => {
  test('a reference to the removed page is reported, each form by its own rule', () => {
    expect(
      removedPageRefs(
        'routes/demo.tsx',
        "import { processMetricsLink } from '../components/process-metrics/links'",
      ),
    ).toEqual([
      'routes/demo.tsx: processMetricsLink',
      'routes/demo.tsx: import from process-metrics/',
    ])
    expect(removedPageRefs('styles.css', '.process-metrics__tile { color: red; }')).toEqual([
      'styles.css: .process-metrics rule',
    ])
    expect(
      removedPageRefs('routes/demo.tsx', 'const row = <li className="process-metrics__row" />;'),
    ).toEqual(['routes/demo.tsx: process-metrics class name'])
    expect(
      removedPageRefs('routes/demo.tsx', 'const page = <div className="page process-metrics" />;'),
    ).toEqual([
      'routes/demo.tsx: process-metrics class name',
      'routes/demo.tsx: process-metrics className',
    ])
    // The page that replaced it is not a reference to the removed one.
    expect(
      removedPageRefs(
        'routes/demo.tsx',
        "import { observationLink } from '../components/observability/observationLinks'",
      ),
    ).toEqual([])
  })

  test('an import of a deleted file or of an old vocabulary is reported', () => {
    expect(
      importsDeleted("import { ObservationOverview } from './observability/ObservationOverview'"),
    ).toBe(true)
    expect(importsDeleted("import './RunObservability.css';")).toBe(true)
    expect(importsDeleted("import { processMetrics } from './i18n/processMetrics'")).toBe(true)
    expect(
      importsDeleted("import { ObservationPage } from './observability/ObservationPage'"),
    ).toBe(false)
    expect(usesOldVocabulary("const label = t('runObservability.overview.title');")).toBe(true)
    expect(usesOldVocabulary('const label = t(`processMetrics.entry.label`);')).toBe(true)
    expect(usesOldVocabulary("const label = t('observation.aspect.overview');")).toBe(false)
  })

  test('a replaced name and a local date format are reported', () => {
    expect(namesIn("const copy = { title: '过程度量', total: 'Token 合计' };", REPLACED)).toEqual([
      'Token 合计',
      '过程度量',
    ])
    expect(namesIn("const copy = { title: '运行观测', total: 'Token' };", REPLACED)).toEqual([])
    expect(formatsDateLocally('const at = new Date(value).toLocaleString();')).toBe(true)
    expect(formatsDateLocally('const at = new Date(value).toLocaleDateString(locale);')).toBe(true)
    expect(formatsDateLocally('const at = dateTime(value, language);')).toBe(false)
  })
})

describe('RFC-630 guard: the names of proposal §7 outside the page', () => {
  test('the observation vocabulary uses none of the replaced names', () => {
    expectNone('i18n/observation.ts', read('i18n/observation.ts'), REPLACED)
  })

  test('the node drawer and its texts', () => {
    const drawer = read('components/NodeDetailDrawer.tsx')
    expectNone('NodeDetailDrawer.tsx', drawer, [...REPLACED, '耗时'])
    expectNone('zh-CN nodeDrawer', texts(zhCN.nodeDrawer), [
      ...REPLACED,
      '耗时',
      '输入 tokens',
      '输出 tokens',
      '初次',
    ])
    expectNone('en-US nodeDrawer', texts(enUS.nodeDrawer), [
      'Tokens in',
      'Tokens out',
      'Tokens total',
      'Cache create',
    ])
    // The causes of an execution in the run history: 首次执行、失败重试 #n、评审返工 #n、反问后续跑 #n、
    // 其它重跑, named as the observation page names the causes (`observation.cause.*`).
    for (const bundle of [zhCN, enUS]) {
      const cause = bundle.observation.cause
      expect(bundle.nodeDrawer.iterInitial).toBe(cause.first)
      expect(bundle.nodeDrawer.iterRetry).toBe(`${cause['auto-retry']} #{{n}}`)
      expect(bundle.nodeDrawer.iterReview).toBe(`${cause['review-rework']} #{{n}}`)
      expect(bundle.nodeDrawer.iterClarify).toBe(`${cause['clarify-rerun']} #{{n}}`)
      expect(bundle.nodeDrawer.iterOtherRerun).toBe(cause['other-rerun'])
      // A manual retry's placeholder row, named as the unit's operations name the user's retry.
      expect(bundle.nodeDrawer.iterManualRetry).toBe(
        bundle.observation.unit.operations.action['task-retry-node'],
      )
    }
    // Two names that the observation page does not have. It counts these runs of a wrapper as "其它重跑": all that its
    // figures ask is whether a run was the first. In the history the rows stand one above the other, and only their names
    // say whether the wrapper kept what it had done.
    expect([zhCN.nodeDrawer.iterWentOn, zhCN.nodeDrawer.iterStartedOver]).toEqual([
      '接着跑',
      '重新开始',
    ])
    expect([enUS.nodeDrawer.iterWentOn, enUS.nodeDrawer.iterStartedOver]).toEqual([
      'Continued',
      'Started over',
    ])
    for (const bundle of [zhCN, enUS])
      for (const name of [bundle.nodeDrawer.iterWentOn, bundle.nodeDrawer.iterStartedOver])
        expect(Object.values(bundle.observation.cause)).not.toContain(name)
    // The four token classes, their sum and the execution time come from the observation
    // vocabulary; the drawer's own keys for them are gone.
    for (const key of [
      'observation.tokens.input',
      'observation.tokens.cacheRead',
      'observation.tokens.cacheWrite',
      'observation.tokens.output',
      'observation.tokens.total',
      'observation.duration.runTime',
    ])
      expect(drawer).toContain(`t('${key}')`)
    for (const key of [
      'statDuration',
      'statTokensIn',
      'statTokensOut',
      'statTokensTotal',
      'statCacheCreate',
      'statCacheRead',
      'tokenPrefix',
    ]) {
      expect(drawer).not.toContain(`nodeDrawer.${key}`)
      expect(Object.keys(zhCN.nodeDrawer)).not.toContain(key)
      expect(Object.keys(enUS.nodeDrawer)).not.toContain(key)
    }
  })

  test('the node-run table of the task page and its texts', () => {
    const table = between(
      read('routes/tasks.detail.tsx'),
      'function NodeRunsTable(',
      '\nfunction CommitRunRow(',
    )
    expect(table).toContain("t('observation.duration.runTime')")
    expect(table).not.toContain("t('tasks.colDuration')")
    expect(Object.keys(zhCN.tasks)).not.toContain('colDuration')
    const keys = [...table.matchAll(/\bt\(\s*'([\w.-]+)'/g)].map((match) => match[1]!)
    expect(keys.length).toBeGreaterThan(5)
    const value = (key: string) =>
      key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], zhCN)
    expectNone('node-run table texts', keys.map((key) => String(value(key) ?? '')).join('\n'), [
      ...REPLACED,
      '耗时',
    ])
  })

  test('the entries and their texts', () => {
    const blocks: [string, string][] = [
      [
        'workflows.edit',
        between(read('routes/workflows.edit.tsx'), '{canOpenObservation && (', '/>'),
      ],
      [
        'workgroups.detail',
        between(read('routes/workgroups.detail.tsx'), '{canOpenObservation && (', '/>'),
      ],
      [
        'digital-employees',
        between(
          read('routes/digital-employees.$typeRef.tsx'),
          '{canOpenObservation ? (',
          ') : null}',
        ),
      ],
      [
        'tasks.detail',
        between(read('routes/tasks.detail.tsx'), '{observationTarget !== null && (', '</Link>'),
      ],
      [
        'employee-cases',
        between(read('routes/employee-cases.$caseId.tsx'), '{canOpenObservation ? (', ') : null}'),
      ],
      [
        'agents.detail',
        between(read('routes/agents.detail.tsx'), '{canOpenObservation && (', '</Link>'),
      ],
      [
        'NodeDetailDrawer',
        between(read('components/NodeDetailDrawer.tsx'), '{observation !== null && (', '</Link>'),
      ],
    ]
    for (const [where, block] of blocks) {
      expect(block, where).toContain("t('observation.entry.label')")
      expectNone(where, block, REPLACED)
      expect(block, where).not.toContain('processMetrics.entry')
      expect(block, where).not.toContain('metricsActionHint')
    }
    expectNone('observation.entry (zh)', texts(zhCN.observation.entry), REPLACED)
    expect(zhCN.observation.entry.label).toBe('查看观测')
    for (const bundle of [zhCN, enUS]) {
      expect(Object.keys(bundle.editor)).not.toContain('metricsActionHint')
      expect(Object.keys(bundle.workgroups)).not.toContain('metricsActionHint')
    }
  })
})

describe('RFC-630 guard: one rule each on the page', () => {
  const page = FILES.filter(({ file }) => file.startsWith('components/observability/'))

  test('one status label of a unit', () => {
    const owners = page
      .filter(({ text }) => /export function (UnitStatus|caseStatusOf)\b/.test(text))
      .map(({ file }) => file)
    expect(owners).toEqual(['components/observability/UnitStatus.tsx'])
    for (const file of ['UnitsTable.tsx', 'UnitView.tsx']) {
      const text = read(`components/observability/${file}`)
      expect(text).toContain("import { UnitStatus } from './UnitStatus'")
      expect(text).not.toMatch(/function (UnitStatusLabel|caseLabel|caseStatusOf)\b/)
    }
  })

  test('one date-time format', () => {
    // Settings › Token 成本 (the price editor and its history) is not the observation page.
    const allowed = new Set([
      'components/observability/observationFormat.ts',
      'components/observability/PriceEditor.tsx',
      'components/observability/PriceHistory.tsx',
    ])
    expect(
      page
        .filter(({ file, text }) => !allowed.has(file) && formatsDateLocally(text))
        .map(({ file }) => file),
    ).toEqual([])
    // The local formatter the unit view once had (`unitTime`), not `unitTimelineRows` and its kin.
    expect(read('components/observability/unitViewModel.ts')).not.toMatch(/function unitTime\b/)
  })

  test('one name of a runtime, from the pricing vocabulary', () => {
    expect(
      page
        .filter(
          ({ file, text }) =>
            file !== 'components/observability/observationFormat.ts' &&
            text.includes('observationBuiltinProtocol('),
        )
        .map(({ file }) => file),
    ).toEqual([])
    const format = read('components/observability/observationFormat.ts')
    expect(format).toContain("t('observationPricing.builtinRuntime'")
    for (const { file, text } of page)
      expect([
        file,
        /['`](?:runObservability|observation\.records\.calls)\.builtinRuntime/.test(text),
      ]).toEqual([file, false])
    expect(read('components/observability/RuntimePricing.tsx')).toContain('runtimeLabel(')
    expect(read('components/observability/CallsTable.tsx')).toContain('runtimeLabel(')
    expect(read('components/observability/BreakdownTable.tsx')).toContain('runtimeLabel(')
  })
})
