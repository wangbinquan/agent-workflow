// RFC-317 — 两份机器清单（`commons-manifest.json`、`guard-manifest.json`）的闭合守卫。
//
// 第三份 `commons-debt.json` 在 2026-12-23 退役：它的边早已清零（`rfc317-module-boundary` 现在直接不许有），登记的 79 条 P3
// 逐条复核后写在 `design/RFC-317-commons-boundary-hardening/review-2026-12-23.md`。
//
// `architecture/guard-manifest.json` 与磁盘上的守卫文件**两向钉死**——没有这条时删掉
// 或改名任何一个架构守卫，`git rm` 是一个比它所防的违规更小、更绿的 diff，
// 没有任何测试会红（findings.md CC-07）。加上这条之后，删守卫必须显式改账本。
//
// RFC-735 —— 每一行守卫还要写明**为什么留着**（RFC-733 design §1.4、RFC-294 design §13.6）：`keep` 要么是长期的，指向
// 封闭名单 `invariants` 里的一条不变量（一次扫描问好几件事的，另外几条写在 `also`）；要么是临时的，写保护对象、退役条件与替代证据。
// 四条判据都在本文件：
//   ① 名单与 `lasting` 的行两个方向都对得上，每条不变量写明出处；
//   ② `lasting` 的结构守卫（ast / source-text / regex）要有负对照；
//   ③ 退役条件已满足而该行还在就失败，认不出的条件也失败；
//   ④ 每一行恰好是登记的那几列，新守卫没有 `keep` 过不了。
// 放在这里，是因为本文件在只改文档的 CI 档里也跑，而 `rfcDone` 正是在只改文档的提交里翻转的。只读检出里就有的文件。
//
// 三条自检纪律（`docs/dev-gotchas.md`）：
//   ① 枚举用 readdirSync 递归/直读，不用 `git ls-files`——后者看不见未跟踪的
//      新文件，会让本批新增文件整批假绿（RFC-311 T19 事故）；
//   ② 每个扫描都断言语料非空，扫到 0 个必须红，而不是安静通过；
//   ③ 断言用精确相等（toEqual / toBe），不用 `>=` / `<=`——`<=` 型棘轮会留下
//      可复用的松弛槽位（findings.md G-04 实测今天就有 3 个免费槽位）。

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { GUARD_FILE_NAME_PATTERN, guardTestFiles } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

interface CommonsKernel {
  readonly id: string
  readonly title: string
  readonly owner: string
  readonly layer: string
  readonly core: boolean
  readonly files: readonly string[]
  readonly singleSourceOf: string
  readonly claimAudit: string
  readonly auditedBy: string
  readonly guards: readonly string[]
}

interface GuardEntry {
  readonly id: string
  readonly file: string
  readonly runner: 'bun' | 'vitest'
  readonly mechanism: 'ast' | 'behaviour' | 'regex' | 'source-text'
  readonly corpusScanner: boolean
  readonly minCorpusFiles: number | null
  readonly assertsAbsence: boolean
  readonly negativeFixture: boolean
  readonly keep: GuardKeep
}

type RetireWhen =
  | { readonly pathGone: string }
  | { readonly countZero: string }
  | { readonly rfcDone: string }

type GuardKeep =
  | {
      readonly kind: 'lasting'
      readonly invariant: string
      /** 一份守卫一次扫描问好几件事时，它另外守着的那几条。 */
      readonly also?: readonly string[]
    }
  | {
      readonly kind: 'temporary'
      readonly protects: string
      readonly retireWhen: RetireWhen
      readonly replacedBy: string
    }

interface Invariant {
  readonly id: string
  readonly statement: string
  readonly source: string
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), 'utf8')) as T
}

const commons = readJson<{ kernels: CommonsKernel[] }>('architecture/commons-manifest.json')
const guardManifest = readJson<{ guards: GuardEntry[]; invariants: Invariant[] }>(
  'architecture/guard-manifest.json',
)

// ---------------------------------------------------------------------------
// RFC-735 —— 守卫为什么留着：四条判据，都是喂得进伪造登记表的纯函数
// ---------------------------------------------------------------------------

const GUARD_COLUMNS =
  'assertsAbsence corpusScanner file id keep mechanism minCorpusFiles negativeFixture runner'

const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
const columnsOf = (value: object): string => Object.keys(value).sort().join(' ')
/** 一行长期守卫守着的不变量：头一条，加上 `also` 里的。 */
const heldBy = ({ keep }: GuardEntry): readonly string[] =>
  keep.kind === 'lasting' ? [keep.invariant, ...(keep.also ?? [])] : []

/** ④ 每一行恰好是登记的那几列，`keep` 恰好是两种形状之一。 */
function rowShapeProblems(rows: readonly GuardEntry[]): string[] {
  return rows.flatMap((row): string[] => {
    if (columnsOf(row) !== GUARD_COLUMNS) return [`${row.id}: columns are ${columnsOf(row)}`]
    const { keep } = row
    if (keep.kind === 'lasting') {
      const held = heldBy(row)
      return ['invariant kind', 'also invariant kind'].includes(columnsOf(keep)) &&
        keep.also?.length !== 0 &&
        held.every(filled) &&
        new Set(held).size === held.length
        ? []
        : [`${row.id}: a lasting guard names its invariant, and under \`also\` what else it holds`]
    }
    const whole =
      keep.kind === 'temporary' &&
      columnsOf(keep) === 'kind protects replacedBy retireWhen' &&
      filled(keep.protects) &&
      filled(keep.replacedBy) &&
      ['countZero', 'pathGone', 'rfcDone'].includes(columnsOf(keep.retireWhen)) &&
      Object.values(keep.retireWhen).every(filled)
    return whole
      ? []
      : [`${row.id}: a temporary guard says protects, one retireWhen and replacedBy`]
  })
}

/** ① 名单与 `lasting` 的行两个方向都对得上；每条不变量写明出处，出处里的 RFC 与文档都真实存在。 */
function invariantProblems(
  invariants: readonly Invariant[],
  rows: readonly GuardEntry[],
  known: { readonly rfc: (id: string) => boolean; readonly document: (path: string) => boolean },
): string[] {
  const ids = invariants.map((invariant) => invariant.id)
  const named = rows.flatMap(heldBy)
  return [
    ...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `${id}: listed twice`),
    ...ids.filter((id) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)).map((id) => `${id}: not an id`),
    ...invariants.flatMap(({ id, statement, source }) => {
      const rfcs = source.match(/RFC-\d+/g) ?? []
      const documents = source.match(/[\w./-]+\.md\b/g) ?? []
      return [
        ...(filled(statement) ? [] : [`${id}: says nothing`]),
        ...(rfcs.length + documents.length > 0 ? [] : [`${id}: names no source`]),
        ...rfcs.filter((rfc) => !known.rfc(rfc)).map((rfc) => `${id}: unknown source ${rfc}`),
        ...documents.filter((d) => !known.document(d)).map((d) => `${id}: unknown source ${d}`),
      ]
    }),
    ...rows.flatMap((row) =>
      heldBy(row)
        .filter((held) => !ids.includes(held))
        .map((held) => `${row.id}: unlisted invariant ${held}`),
    ),
    ...ids.filter((id) => !named.includes(id)).map((id) => `${id}: no guard keeps it`),
  ]
}

/**
 * ② 长期的结构守卫要有负对照；行为用例靠变异与故障注入证明，不要求这一列。`mechanism` 是人写的，`corpusScanner` 由文件算出
 * （rfc317-guard-corpus-floor）：扫语料的守卫写成 `behaviour`，就躲过了负对照，所以也报。
 */
function negativeControlProblems(rows: readonly GuardEntry[]): string[] {
  return rows
    .filter((row) => row.keep.kind === 'lasting')
    .flatMap((row): string[] => {
      if (row.mechanism === 'behaviour')
        return row.corpusScanner ? [`${row.id}: scans the corpus, so it is no behaviour test`] : []
      return row.negativeFixture
        ? []
        : [`${row.id}: lasting ${row.mechanism} guard without a negative control`]
    })
}

/** 检出里能回答的三件事：路径在不在、`counts.json` 的上限、RFC 索引里的状态。 */
interface RetirementFacts {
  readonly pathExists: (path: string) => boolean
  readonly countMax: (id: string) => number | undefined
  readonly rfcStatus: (id: string) => string | undefined
}

/** ③ 退役条件已满足而该行还在；条件点名的计数或 RFC 不存在（永远不会满足）同样是错。 */
function retirementProblems(rows: readonly GuardEntry[], facts: RetirementFacts): string[] {
  return rows.flatMap((row): string[] => {
    if (row.keep.kind === 'lasting') return []
    const when = row.keep.retireWhen
    if ('pathGone' in when)
      return facts.pathExists(when.pathGone)
        ? []
        : [`${row.id}: retire it, ${when.pathGone} is gone`]
    if ('countZero' in when) {
      const max = facts.countMax(when.countZero)
      if (max === undefined) return [`${row.id}: no count ${when.countZero}`]
      return max === 0 ? [`${row.id}: retire it, ${when.countZero} is 0`] : []
    }
    const status = facts.rfcStatus(when.rfcDone)
    if (status === undefined) return [`${row.id}: ${when.rfcDone} is not in the RFC index`]
    if (status.startsWith('Done')) return [`${row.id}: retire it, ${when.rfcDone} is Done`]
    return /^(?:Draft|In Progress)/.test(status)
      ? []
      : [`${row.id}: ${when.rfcDone} is ${status.slice(0, 24)}, name its successor`]
  })
}

/** RFC 索引（`design/plan.md` 的表）里每个 RFC 的状态：该行最后一格；单元格里的竖线写作 `\\|`。 */
function rfcStatuses(plan: string): Map<string, string> {
  return new Map(
    plan.split('\n').flatMap((line): [string, string][] => {
      const id = /^\| \[(RFC-\d+)\]\(/.exec(line)?.[1]
      const status = line.split(/(?<!\\)\|/).at(-2)
      return id === undefined || status === undefined
        ? []
        : [[id, status.replaceAll('*', '').trim()]]
    }),
  )
}

describe('RFC-317 — 公共内核清单（architecture/commons-manifest.json）', () => {
  test('语料非空：清单本身不能扫成空', () => {
    expect(commons.kernels.length).toBeGreaterThan(50)
  })

  test('每个内核声明的文件都真实存在（清单↔源码闭合的一半）', () => {
    const missing = commons.kernels
      .flatMap((kernel) => kernel.files.map((file) => ({ id: kernel.id, file })))
      .filter(({ file }) => !existsSync(resolve(REPO_ROOT, file)))
      .map(({ id, file }) => `${id}: ${file}`)
    expect(missing, '清单指向了不存在的文件——要么文件被删/改名，要么清单没跟上').toEqual([])
  })

  test('id 唯一，owner / layer / singleSourceOf 均非空', () => {
    const ids = commons.kernels.map((kernel) => kernel.id)
    expect([...new Set(ids)].sort()).toEqual([...ids].sort())
    const incomplete = commons.kernels
      .filter(
        (kernel) =>
          kernel.owner.trim() === '' ||
          kernel.layer.trim() === '' ||
          kernel.owner === 'unassigned' ||
          kernel.singleSourceOf.trim() === '',
      )
      .map((kernel) => kernel.id)
    expect(incomplete, '公共内核不允许存在「owner 待定」桶（RFC-294 AC-2）').toEqual([])
  })

  test('core 内核非空——D4 的字面量预算归零面必须真实存在', () => {
    expect(commons.kernels.filter((kernel) => kernel.core).length).toBeGreaterThan(20)
  })
})

describe('RFC-317 — 守卫清单（architecture/guard-manifest.json）两向钉死', () => {
  const onDisk = guardTestFiles(REPO_ROOT)

  test('语料非空：磁盘上确实扫得到守卫文件', () => {
    expect(onDisk.length).toBeGreaterThan(80)
  })

  test('清单与磁盘逐条相等——删守卫 / 改守卫名 / 加守卫不登记，三种都红', () => {
    const listed = guardManifest.guards.map((guard) => guard.file).sort()
    expect(
      listed,
      '守卫被删或改名时这里会红：请显式改 architecture/guard-manifest.json 并写清处置（改指向更强断言 / 整删 / 登记豁免，见 docs/dev-gotchas.md）',
    ).toEqual(onDisk)
  })

  test('清单里的守卫文件都存在，id 唯一', () => {
    const missing = guardManifest.guards
      .map((guard) => guard.file)
      .filter((file) => !existsSync(resolve(REPO_ROOT, file)))
    expect(missing).toEqual([])
    const ids = guardManifest.guards.map((guard) => guard.id)
    expect([...new Set(ids)].sort()).toEqual([...ids].sort())
  })
})

describe('RFC-735 —— 每条守卫写明为什么留着，条件满足了就退役', () => {
  const { guards, invariants } = guardManifest
  const statuses = rfcStatuses(readFileSync(resolve(REPO_ROOT, 'design/plan.md'), 'utf8'))
  const { counts } = readJson<{ counts: Record<string, { max: number }> }>(
    'architecture/counts.json',
  )
  const exists = (path: string): boolean => existsSync(resolve(REPO_ROOT, path))

  test('语料非空：名单、RFC 索引与计数都读得到', () => {
    expect(invariants.length).toBeGreaterThan(30)
    expect(statuses.size).toBeGreaterThan(700)
    expect(Object.keys(counts).length).toBeGreaterThan(30)
  })

  test('④ 每一行恰好是登记的那几列，`keep` 恰好是两种形状之一', () => {
    expect(rowShapeProblems(guards)).toEqual([])
  })

  test('① 不变量名单与 `lasting` 的行两个方向都对得上，每条写明出处', () => {
    expect(
      invariantProblems(invariants, guards, { rfc: (id) => statuses.has(id), document: exists }),
      '新守卫先从名单里找它守的那条；真是新的不变量才加一条，写一句话和出处',
    ).toEqual([])
  })

  test('② 长期的结构守卫都有负对照', () => {
    expect(negativeControlProblems(guards)).toEqual([])
  })

  test('③ 没有一条守卫过了自己的退役条件还留着', () => {
    expect(
      retirementProblems(guards, {
        pathExists: exists,
        countMax: (id) => counts[id]?.max,
        rfcStatus: (id) => statuses.get(id),
      }),
      '条件已满足：按 `replacedBy` 核对替代证据之后删掉这条守卫和它的一行，或者写明新的条件',
    ).toEqual([])
  })
})

describe('RFC-735 —— 判据自证：伪造的登记表逐条被认出', () => {
  const lasting = (id: string, invariant: string, more: Partial<GuardEntry> = {}): GuardEntry => ({
    id,
    file: `packages/backend/tests/${id}.test.ts`,
    runner: 'bun',
    mechanism: 'ast',
    corpusScanner: true,
    minCorpusFiles: 10,
    assertsAbsence: true,
    negativeFixture: true,
    keep: { kind: 'lasting', invariant },
    ...more,
  })
  const temporary = (id: string, retireWhen: RetireWhen): GuardEntry =>
    lasting(id, '', {
      keep: { kind: 'temporary', protects: 'the old door', retireWhen, replacedBy: 'the new door' },
    })

  test('④ 多一列、少一列、没有 `keep`、混了两种形状、空的一栏、两个退役条件都不行', () => {
    const { keep: _keep, ...withoutKeep } = lasting('no-keep-guard', 'one-writer')
    const problems = rowShapeProblems([
      lasting('whole-guard', 'one-writer'),
      temporary('whole-temporary-guard', { pathGone: 'packages/backend/src/old.ts' }),
      withoutKeep as GuardEntry,
      { ...lasting('old-column-guard', 'one-writer'), lines: 12 } as GuardEntry,
      lasting('blank-invariant-guard', ' '),
      lasting('mixed-guard', 'one-writer', {
        keep: { kind: 'lasting', invariant: 'one-writer', replacedBy: 'x' } as GuardKeep,
      }),
      lasting('two-invariants-guard', 'one-writer', {
        keep: { kind: 'lasting', invariant: 'one-writer', also: ['one-reader'] },
      }),
      lasting('nothing-else-guard', 'one-writer', {
        keep: { kind: 'lasting', invariant: 'one-writer', also: [] },
      }),
      lasting('said-twice-guard', 'one-writer', {
        keep: { kind: 'lasting', invariant: 'one-writer', also: ['one-writer'] },
      }),
      temporary('two-conditions-guard', {
        pathGone: 'packages/backend/src/old.ts',
        rfcDone: 'RFC-1',
      } as RetireWhen),
      temporary('unknown-condition-guard', { someday: 'soon' } as unknown as RetireWhen),
      lasting('unknown-kind-guard', '', { keep: { kind: 'signal' } as unknown as GuardKeep }),
    ])
    expect(problems.map((problem) => problem.split(':')[0])).toEqual([
      'no-keep-guard',
      'old-column-guard',
      'blank-invariant-guard',
      'mixed-guard',
      'nothing-else-guard',
      'said-twice-guard',
      'two-conditions-guard',
      'unknown-condition-guard',
      'unknown-kind-guard',
    ])
  })

  test('① 名单外的不变量、没有守卫的不变量、重复与不合写法的 id、空话、没有或认不出的出处都不行', () => {
    const known = {
      rfc: (id: string): boolean => id === 'RFC-1',
      document: (path: string): boolean => path === 'design/design.md',
    }
    const invariants: Invariant[] = [
      { id: 'one-writer', statement: 'one writer', source: 'RFC-1 design §2' },
      { id: 'one-writer', statement: 'one writer', source: 'design/design.md §9' },
      { id: 'nobody-guards-it', statement: 'nobody', source: 'RFC-1' },
      { id: 'Not An Id', statement: ' ', source: 'someone said so' },
      { id: 'gone-source', statement: 'gone', source: 'RFC-2 and design/gone.md' },
    ]
    const rows = [
      lasting('a-guard', 'one-writer'),
      lasting('b-guard', 'not-on-the-list'),
      lasting('c-guard', 'Not An Id'),
      lasting('d-guard', 'gone-source'),
      lasting('e-guard', 'one-writer', {
        keep: { kind: 'lasting', invariant: 'one-writer', also: ['gone-source', 'nor-is-this'] },
      }),
    ]
    expect(invariantProblems(invariants, rows, known)).toEqual([
      'one-writer: listed twice',
      'Not An Id: not an id',
      'Not An Id: says nothing',
      'Not An Id: names no source',
      'gone-source: unknown source RFC-2',
      'gone-source: unknown source design/gone.md',
      'b-guard: unlisted invariant not-on-the-list',
      'e-guard: unlisted invariant nor-is-this',
      'nobody-guards-it: no guard keeps it',
    ])
    // 只在 `also` 里被点名的也算有人守。
    expect(
      invariantProblems(
        [invariants[0]!, { id: 'one-reader', statement: 'one reader', source: 'RFC-1' }],
        [
          lasting('a-guard', 'one-writer', {
            keep: { kind: 'lasting', invariant: 'one-writer', also: ['one-reader'] },
          }),
        ],
        known,
      ),
    ).toEqual([])
    expect(invariantProblems(invariants.slice(0, 1), rows.slice(0, 1), known)).toEqual([])
  })

  test('② 三种结构守卫缺负对照、扫语料却写成行为用例的都被点名；行为用例与临时守卫不要求', () => {
    const bare = { negativeFixture: false }
    expect(
      negativeControlProblems([
        lasting('ast-guard', 'one-writer', bare),
        lasting('text-guard', 'one-writer', { ...bare, mechanism: 'source-text' }),
        lasting('regex-guard', 'one-writer', { ...bare, mechanism: 'regex' }),
        lasting('proved-guard', 'one-writer'),
        lasting('behaviour-guard', 'one-writer', {
          ...bare,
          mechanism: 'behaviour',
          corpusScanner: false,
        }),
        lasting('mislabelled-guard', 'one-writer', { ...bare, mechanism: 'behaviour' }),
        { ...temporary('temporary-guard', { rfcDone: 'RFC-1' }), ...bare },
      ]).map((problem) => problem.split(':')[0]),
    ).toEqual(['ast-guard', 'text-guard', 'regex-guard', 'mislabelled-guard'])
  })

  test('③ 三种条件满足时各报一次；没满足不报；点名不存在的计数或 RFC、已作废的 RFC 也报', () => {
    const facts: RetirementFacts = {
      pathExists: (path) => path === 'packages/backend/src/still-here.ts',
      countMax: (id) => ({ 'cleared-count': 0, 'open-count': 3 })[id],
      rfcStatus: (id) =>
        rfcStatuses(
          [
            '| [RFC-1](./RFC-1-a/proposal.md) | Title with a \\| in it | **Done**（2026-01-01） |',
            '| [RFC-2](./RFC-2-b/proposal.md) | Title | In Progress（T1） |',
            '| [RFC-3](./RFC-3-c/proposal.md) | Title | Superseded by RFC-9 |',
            'RFC-4 is only named in a sentence | Done |',
          ].join('\n'),
        ).get(id),
    }
    expect(
      retirementProblems(
        [
          lasting('lasting-guard', 'one-writer'),
          temporary('path-guard', { pathGone: 'packages/backend/src/gone.ts' }),
          temporary('live-path-guard', { pathGone: 'packages/backend/src/still-here.ts' }),
          temporary('count-guard', { countZero: 'cleared-count' }),
          temporary('live-count-guard', { countZero: 'open-count' }),
          temporary('no-count-guard', { countZero: 'never-counted' }),
          temporary('rfc-guard', { rfcDone: 'RFC-1' }),
          temporary('live-rfc-guard', { rfcDone: 'RFC-2' }),
          temporary('superseded-rfc-guard', { rfcDone: 'RFC-3' }),
          temporary('no-rfc-guard', { rfcDone: 'RFC-4' }),
        ],
        facts,
      ),
    ).toEqual([
      'path-guard: retire it, packages/backend/src/gone.ts is gone',
      'count-guard: retire it, cleared-count is 0',
      'no-count-guard: no count never-counted',
      'rfc-guard: retire it, RFC-1 is Done',
      'superseded-rfc-guard: RFC-3 is Superseded by RFC-9, name its successor',
      'no-rfc-guard: RFC-4 is not in the RFC index',
    ])
  })
})

// RFC-317 T14 —— 负 fixture：把伪造的文件名喂给**枚举守卫用的同一份判据**。
//
// 上面所有「清单与磁盘两向相等」的断言，都建立在 `GUARD_FILE_NAME_PATTERN` 认得出
// 「哪些测试文件是守卫」之上。这个正则一旦被收窄，守卫会安静地从枚举里掉出去：
// 磁盘侧与清单侧**同时**少一条，两向相等依然成立——这正是 CC-07「守卫可被静默
// 删除」的升级版，连删都不用删，改个名或收一下正则就够了。
describe('RFC-317 T14 —— matcher 自证：守卫文件名判据的边界', () => {
  test('六类命名都被认作守卫（少认一类 = 那一类守卫可以静默脱管）', () => {
    for (const name of [
      'rfc294-architecture-preflight.test.ts',
      'rfc281-boundary.integration.test.ts',
      'rfc284-spawn-site-ratchet.test.ts',
      'rfc305-architecture-lock.test.ts',
      'rfc098-node-run-mint-grep-guard.test.ts',
      'scheduler-invariants.test.ts',
    ]) {
      expect(GUARD_FILE_NAME_PATTERN.test(name), `没认出守卫：${name}`).toBe(true)
    }
  })

  test('普通行为测试不被误认（否则清单会被灌进几百个无关文件而失去意义）', () => {
    for (const name of [
      'rfc310-digital-employee-authoring.test.ts',
      'task-archive.test.ts',
      'clarify-dispatch.test.ts',
      // RFC-735：名字里的 block / deadlock 带着 lock，曾让十个行为用例混进清单。
      'rfc098-commitpush-nonblocking.test.ts',
      'rfc108-s6-member-deadlock.test.ts',
    ]) {
      expect(GUARD_FILE_NAME_PATTERN.test(name), `误认成守卫：${name}`).toBe(false)
    }
  })
})
