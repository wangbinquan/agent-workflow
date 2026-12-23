// RFC-395 II-pre：GC 旧债以真实计划阶段销账，保留 finding ID 与原有双向守卫。
// RFC-317 B0 — 三份机器账本的闭合守卫。
//
// 这一批只落账本与闭合断言，**不落 R1/R2 的边相等断言**（那是 B3，连同它的
// 正反 fixture 一起落）。即便如此，本文件已经关掉一个真实的洞：
// `architecture/guard-manifest.json` 与磁盘上的守卫文件**两向钉死**——今天删掉
// 或改名任何一个架构守卫，`git rm` 是一个比它所防的违规更小、更绿的 diff，
// 没有任何测试会红（findings.md CC-07）。加上这条之后，删守卫必须显式改账本。
//
// RFC-735 —— 每一行守卫还要写明**为什么留着**（RFC-733 design §1.4、RFC-294 design §13.6）：`keep` 要么是长期的，指向
// 封闭名单 `invariants` 里的一条不变量；要么是临时的，写保护对象、退役条件与替代证据。四条判据都在本文件：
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

interface DebtEntry {
  readonly rule: string
  readonly from: string
  readonly to: string
  readonly specifier: string
  readonly edgeKind: 'type' | 'value'
  readonly syntax: string
  readonly owner: string
  readonly why: string
  readonly removeAfterWave: string
  readonly findingId: string
}

interface RegisteredFinding {
  readonly findingId: string
  readonly title: string
  readonly why: string
  readonly removeWhen: string
  /** RFC-317 T67 —— 在本 RFC 内被修掉的条目在此点名任务号（见下方断言）。 */
  readonly resolvedIn?: string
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
  | { readonly kind: 'lasting'; readonly invariant: string }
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
const debt = readJson<{
  baseline: {
    inboundEdges: number
    outboundEdges: number
    registeredFindings: number
  }
  entries: DebtEntry[]
  registeredFindings: RegisteredFinding[]
}>('architecture/commons-debt.json')
const guardManifest = readJson<{ guards: GuardEntry[]; invariants: Invariant[] }>(
  'architecture/guard-manifest.json',
)

const FINDINGS_PATH = 'design/RFC-317-commons-boundary-hardening/findings.md'

// ---------------------------------------------------------------------------
// RFC-735 —— 守卫为什么留着：四条判据，都是喂得进伪造登记表的纯函数
// ---------------------------------------------------------------------------

const GUARD_COLUMNS =
  'assertsAbsence corpusScanner file id keep mechanism minCorpusFiles negativeFixture runner'

const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
const columnsOf = (value: object): string => Object.keys(value).sort().join(' ')

/** ④ 每一行恰好是登记的那几列，`keep` 恰好是两种形状之一。 */
function rowShapeProblems(rows: readonly GuardEntry[]): string[] {
  return rows.flatMap((row): string[] => {
    if (columnsOf(row) !== GUARD_COLUMNS) return [`${row.id}: columns are ${columnsOf(row)}`]
    const { keep } = row
    if (keep.kind === 'lasting')
      return columnsOf(keep) === 'invariant kind' && filled(keep.invariant)
        ? []
        : [`${row.id}: a lasting guard names one invariant and nothing else`]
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
  const named = rows.flatMap((row) => (row.keep.kind === 'lasting' ? [row.keep.invariant] : []))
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
      row.keep.kind === 'lasting' && !ids.includes(row.keep.invariant)
        ? [`${row.id}: unlisted invariant ${row.keep.invariant}`]
        : [],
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

describe('RFC-317 — 精确债务账本（architecture/commons-debt.json）', () => {
  test('baseline 计数与数组长度一致（账本自身不能撒谎）', () => {
    const inbound = debt.entries.filter((entry) => entry.rule === 'R1-inbound-module-internals')
    const outbound = debt.entries.filter((entry) => entry.rule === 'R2-outbound-module-to-legacy')
    expect(inbound.length).toBe(debt.baseline.inboundEdges)
    expect(outbound.length).toBe(debt.baseline.outboundEdges)
    expect(debt.registeredFindings.length).toBe(debt.baseline.registeredFindings)
    expect(inbound.length + outbound.length).toBe(debt.entries.length)
  })

  test('每条债务的起点文件存在，且 why / removeAfterWave 非空且点名具体波次', () => {
    const bad = debt.entries
      .filter(
        (entry) =>
          !existsSync(resolve(REPO_ROOT, entry.from)) ||
          entry.why.trim() === '' ||
          entry.removeAfterWave.trim() === '' ||
          !/RFC-\d{3}|W\d/.test(entry.removeAfterWave),
      )
      .map((entry) => `${entry.rule} ${entry.from} -> ${entry.to}`)
    expect(bad, 'removeAfterWave 必须点名具体波次 / RFC 号，不接受「以后再说」').toEqual([])
  })

  // 债务身份 = rule + from + specifier + edgeKind + syntax（RFC-294 W0-R 的 exact
  // exception schema 把 edgeKind 算进身份）。同一文件对同一目标既有 value 边又有
  // type 边是**两条**债：前者是运行时依赖，后者只泄漏形状，清偿波次可以不同。
  test('债务条目不重复', () => {
    const keys = debt.entries.map(
      (entry) => `${entry.rule}|${entry.from}|${entry.specifier}|${entry.edgeKind}|${entry.syntax}`,
    )
    expect(keys.length - new Set(keys).size).toBe(0)
  })

  test('P3 登记面与 findings.md 的 gid 两向钉死', () => {
    const findings = readFileSync(resolve(REPO_ROOT, FINDINGS_PATH), 'utf8')
    const p3InDoc = [...findings.matchAll(/^### ([A-Z]+-\d+) · P3 ·/gm)].map((match) => match[1]!)
    expect(
      p3InDoc.length,
      '扫到 0 条 P3 说明 findings.md 的标题格式变了，本断言已失效',
    ).toBeGreaterThan(0)
    const p3InLedger = debt.registeredFindings.map((finding) => finding.findingId)
    expect(p3InLedger.sort(), '账本里的 P3 与 findings.md 不一致：漏登记或已修未销账').toEqual(
      p3InDoc.sort(),
    )
  })

  test('每条 P3 登记都带 why 与 removeWhen', () => {
    const bad = debt.registeredFindings
      .filter((finding) => finding.why.trim() === '' || finding.removeWhen.trim() === '')
      .map((finding) => finding.findingId)
    expect(bad).toEqual([])
  })

  /**
   * RFC-317 T67 —— 账本自己不能变成过期断言。
   *
   * 79 条 P3 入账时统一写着「本 RFC 只登记不修」。到收口时其中 17 条**已经在本
   * RFC 内被修掉**（T43 删死表、T61/T63 前端、T66 逐条改对过期断言…），账本却
   * 还在说它们没修——这正是本 RFC 要治的那一类：**账本比代码老，而读者信账本**。
   * 已解决的条目加 `resolvedIn` 并改写 `why`；这条断言钉死 `resolvedIn` 必须
   * 点名一个**真实存在于本 RFC plan.md 里的任务号**，而不是一句好听的话。
   */
  test('已解决的 P3 必须点名原 RFC 或后继 RFC 中真实存在的任务号', () => {
    const plan = readFileSync(
      resolve(REPO_ROOT, 'design/RFC-317-commons-boundary-hardening/plan.md'),
      'utf8',
    )
    const known = new Set([...plan.matchAll(/\bT(\d{1,3})\b/g)].map((match) => `T${match[1]!}`))
    expect(known.size, 'plan.md 里一个任务号都没解析出来，本断言的派生端断了').toBeGreaterThan(20)

    // RFC-392: a successor can close an old finding; its actual plan remains the authority.
    const successor = readFileSync(
      resolve(REPO_ROOT, 'design/RFC-392-unified-test-entry/plan.md'),
      'utf8',
    )
    const databaseRebuild = readFileSync(
      resolve(REPO_ROOT, 'design/RFC-395-database-target-schema-rebuild/plan.md'),
      'utf8',
    )
    // RFC-650 closed TP-14 (the WebSocket lease and token admission became channel data).
    const websocketMove = readFileSync(
      resolve(REPO_ROOT, 'design/RFC-650-websocket-into-platform/plan.md'),
      'utf8',
    )
    const knownByRfc = new Map([
      ['RFC-317', known],
      [
        'RFC-650',
        new Set([...websocketMove.matchAll(/\bT(\d{1,3})\b/g)].map((match) => `T${match[1]!}`)),
      ],
      [
        'RFC-395',
        new Set([...databaseRebuild.matchAll(/\b(?:T\d{1,3}|II-pre)\b/g)].map((match) => match[0])),
      ],
      [
        'RFC-392',
        new Set([...successor.matchAll(/\bT(\d{1,3})\b/g)].map((match) => `T${match[1]!}`)),
      ],
    ])
    expect(knownByRfc.get('RFC-392')!.size).toBe(8)
    expect(knownByRfc.get('RFC-650')!.has('T1')).toBe(true)
    expect(knownByRfc.get('RFC-395')!.has('II-pre')).toBe(true)
    const bad: string[] = []
    for (const finding of debt.registeredFindings) {
      const resolvedIn = finding.resolvedIn
      if (resolvedIn === undefined) continue
      const tasks = [...resolvedIn.matchAll(/\b(?:T\d{1,3}|II-pre)\b/g)].map((match) => match[0])
      const rfc = resolvedIn.match(/RFC-\d+/)?.[0]
      const declared = rfc === undefined ? undefined : knownByRfc.get(rfc)
      if (
        tasks.length === 0 ||
        declared === undefined ||
        tasks.some((task) => !declared.has(task))
      ) {
        bad.push(`${finding.findingId}: resolvedIn='${resolvedIn}'`)
      }
    }
    expect(bad, 'resolvedIn 必须点名已登记的 RFC 与其 plan.md 中真实存在的任务或阶段').toEqual([])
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
    ]
    expect(invariantProblems(invariants, rows, known)).toEqual([
      'one-writer: listed twice',
      'Not An Id: not an id',
      'Not An Id: says nothing',
      'Not An Id: names no source',
      'gone-source: unknown source RFC-2',
      'gone-source: unknown source design/gone.md',
      'b-guard: unlisted invariant not-on-the-list',
      'nobody-guards-it: no guard keeps it',
    ])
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
      'lifecycle-grep-guard.test.ts',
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
