// RFC-633 §2.3 / §14 第 13 项（design/RFC-633-observability-complete-live-statistics/design.md）——
// 门轮次状态的每一个写入点，要么追加一条协作持久事件，要么调用「事实已变」提示。
//
// 为什么存在：运行统计投影只在被告知时重算一个单元。评审、反问、提问的大多数步骤追加协作持久事件，
// 由消费者 `observation-projection-collaboration` 置标记；但反问轮的封存、放弃、重开与取消（终态清扫、
// 修复、工作组与房间）走答案写入端口的 `transition`，答案草稿与追问只发进程内帧，评审修复的撤回批准、
// 上游刷新作废待审文档也没有事件——设计第 3 轮 B4 指出这些写入后统计就停在旧值上。现在它们一律调用
// `collaborationFactsChangedAfterCommit`（提交之后才告诉投影）。本守卫锁两件事：
//   ① 写门轮次状态的位置（`clarify_rounds`、`clarify_answers`、`clarify_answer_attributions`、
//      `clarify_answer_drafts`、`doc_versions`、`review_comments` 六张表的 insert / update / delete）
//      与下面的账本**逐条相等**——新的写入点不登记就红，账本里已经不写的条目也红（提示删掉）；
//   ② 账本里每一条都真的走了它登记的那条路：`hint` 的那个函数体里调用了提示；`event` 的那个函数体
//      （或登记为 file 时那个文件）里调用了登记的 `append…CommittedEvent`。
// 一个写入点的「所在」= 它最近的具名函数（函数声明、方法、赋给变量或属性的箭头函数），连同它所在的
// 顶层声明：`文件#顶层名` 或 `文件#顶层名>内层名`。离线的迁移与转换代码（路径含 `/migration/`）
// 不在运行期写，不在管辖范围。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const ROOT = resolve(import.meta.dir, '../../../..')
const PREFIX = 'packages/backend/src/'
const COLLABORATION = PREFIX + 'modules/collaboration/infrastructure/'

const GATE_ROUND_TABLES: ReadonlySet<string> = new Set([
  'clarifyRounds',
  'clarifyAnswers',
  'clarifyAnswerAttributions',
  'clarifyAnswerDrafts',
  'docVersions',
  'reviewComments',
])
/** The "facts changed" exit of collaboration (`infrastructure/collaborationFactChanges.ts`). */
const HINT = 'collaborationFactsChangedAfterCommit'
const EVENT_APPEND = /^append[A-Za-z]*CommittedEvent$/

type Signal =
  | { readonly kind: 'hint' }
  | { readonly kind: 'event'; readonly via: string; readonly where: 'function' | 'file' }

const hint: Signal = { kind: 'hint' }
const event = (via: string, where: 'function' | 'file' = 'function'): Signal => ({
  kind: 'event',
  via,
  where,
})

/**
 * Every gate-round write site and how the statistics hear about it. A new writer must be added
 * here with its path; a removed one must leave.
 */
const SIGNALLED_WRITERS: Readonly<Record<string, Signal>> = {
  // The clarify answer port: drafts, seal, follow-ups and the event-less transitions.
  [`${COLLABORATION}clarifyAnswerWrite.ts#createClarifyAnswerWritePort>saveDraft`]: hint,
  [`${COLLABORATION}clarifyAnswerWrite.ts#createClarifyAnswerWritePort>seal`]: hint,
  [`${COLLABORATION}clarifyAnswerWrite.ts#createClarifyAnswerWritePort>appendQuestions`]: hint,
  [`${COLLABORATION}clarifyAnswerWrite.ts#createClarifyAnswerWritePort>apply`]: hint,
  // Opening a review or clarify gate appends `human-gate-opened` in the same park transaction.
  [`${COLLABORATION}humanGateOpenParticipant.ts#projectReviewGateOpen`]: event(
    'appendHumanGateOpenedCommittedEvent',
    'file',
  ),
  [`${COLLABORATION}humanGateOpenParticipant.ts#projectClarifyGateOpen`]: event(
    'appendHumanGateOpenedCommittedEvent',
    'file',
  ),
  // RFC-687: the review dispatch's writes are its store's and session's members now, each calling the hint HEAD's
  // `review.ts` gave it. Creating a document version for a review round (single-doc or multi-doc), on the root handle:
  [`${COLLABORATION}review/reviewDispatchStore.ts#createReviewDispatchStore>insertDocumentVersion`]:
    hint,
  // The empty-source refresh of a stale review round (the comment delete and the supersede, HEAD's one hinted block):
  [`${COLLABORATION}review/reviewDispatchStore.ts#createReviewDispatchSession>supersedePendingDocuments`]:
    hint,
  // RFC-686: the review comment writes are the route session's members now; each write's committed event is appended by
  // the same session (one transaction, committed or rolled back together), so each member is signalled by it.
  ...Object.fromEntries(
    ['insertComment', 'updateCommentText', 'deleteComment'].map((member) => [
      `${COLLABORATION}review/reviewRouteStore.ts#createReviewRouteSession>${member}`,
      event('appendReviewCommentsChangedCommittedEvent', 'file'),
    ]),
  ),
  // RFC-685: the review decision's writes are its session's members now; the decision's committed event is appended
  // by the same session (one transaction, committed or rolled back together), so each member is signalled by it.
  ...Object.fromEntries(
    [
      'applySelection',
      'insertComment',
      'archiveDocument',
      'deleteDocumentComments',
      'rejectSiblingDocument',
    ].map((member) => [
      `${COLLABORATION}review/reviewDecisionSession.ts#createReviewDecisionSession>${member}`,
      event('appendHumanGateDecisionCommittedEvent', 'file'),
    ]),
  ),
  [`${COLLABORATION}review/reviewRouteStore.ts#createReviewRouteSession>updateSelection`]: event(
    'appendReviewSelectionChangedCommittedEvent',
    'file',
  ),
  // RFC-751: a wrapper starts anew, and what its reviews still showed before counts no more. Its question rounds go
  // through the answer port (`transition`, above).
  [`${COLLABORATION}gateCallOff.ts#createGateCallOffSession>retireDocuments`]: hint,
  // RFC-057 R1 repair: un-approving a review document.
  [`${COLLABORATION}reviewRepairParticipant.ts#createReviewRepairParticipant>unapprove`]: hint,
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

function tableName(expression: ts.Expression | undefined): string | null {
  if (expression === undefined) return null
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  return null
}

/** `x.insert(T)`, `x.update(T)`, `x.delete(T)`, `insertOne(x, T, …)` or `batchInsert(x, T, …)` on a gate-round table. */
export function isGateRoundWrite(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  if (
    ts.isPropertyAccessExpression(callee) &&
    ['insert', 'update', 'delete'].includes(callee.name.text)
  )
    return GATE_ROUND_TABLES.has(tableName(node.arguments[0]) ?? '')
  if (ts.isIdentifier(callee) && ['insertOne', 'batchInsert'].includes(callee.text))
    return GATE_ROUND_TABLES.has(tableName(node.arguments[1]) ?? '')
  return false
}

function functionName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? null
  if (ts.isMethodDeclaration(node))
    return ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
    if (
      ts.isPropertyAssignment(parent) &&
      (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))
    )
      return parent.name.text
  }
  return null
}

function topLevelName(statement: ts.Statement): string {
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
    return statement.name?.text ?? '$anonymous'
  if (ts.isVariableStatement(statement)) {
    const first = statement.declarationList.declarations[0]
    if (first !== undefined && ts.isIdentifier(first.name)) return first.name.text
  }
  return '$file'
}

interface WriteOwner {
  readonly key: string
  readonly unit: SourceUnit
  /** The nearest named function around the write (the top-level statement when there is none). */
  readonly body: ts.Node
}

function ownerOf(unit: SourceUnit, node: ts.Node): WriteOwner {
  let named: ts.Node | undefined
  let top: ts.Node = node
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (named === undefined && functionName(current) !== null) named = current
    if (current.parent !== undefined && ts.isSourceFile(current.parent)) top = current
  }
  const topName = ts.isSourceFile(top.parent) ? topLevelName(top as ts.Statement) : '$file'
  const innerName = named === undefined ? null : functionName(named)
  const key =
    innerName === null || innerName === topName
      ? `${unit.path}#${topName}`
      : `${unit.path}#${topName}>${innerName}`
  return { key, unit, body: named ?? top }
}

/** The runtime source files whose writes this guard governs. */
function governed(unit: SourceUnit): boolean {
  return (
    unit.path.startsWith(PREFIX) &&
    !unit.path.includes('/migration/') &&
    !unit.path.startsWith(PREFIX + 'platform/persistence/')
  )
}

/** Every owner of a gate-round write, one entry per owner. */
export function gateRoundWriteOwners(units: readonly SourceUnit[]): WriteOwner[] {
  const owners = new Map<string, WriteOwner>()
  for (const unit of units) {
    if (!governed(unit) || !GATE_ROUND_TABLES_TEXT.test(unit.text)) continue
    walk(unit.source, (node) => {
      if (!isGateRoundWrite(node)) return
      const owner = ownerOf(unit, node)
      if (!owners.has(owner.key)) owners.set(owner.key, owner)
    })
  }
  return [...owners.values()].sort((a, b) => a.key.localeCompare(b.key))
}
const GATE_ROUND_TABLES_TEXT = new RegExp([...GATE_ROUND_TABLES].join('|'))

function calls(node: ts.Node, name: string): boolean {
  let found = false
  walk(node, (child) => {
    if (found || !ts.isCallExpression(child)) return
    const callee = child.expression
    if (
      (ts.isIdentifier(callee) && callee.text === name) ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === name)
    )
      found = true
  })
  return found
}

/** What disagrees between the writers found and the ledger; empty when every writer is signalled. */
export function signalProblems(
  units: readonly SourceUnit[],
  ledger: Readonly<Record<string, Signal>>,
): string[] {
  const problems: string[] = []
  const owners = gateRoundWriteOwners(units)
  const found = new Set(owners.map((owner) => owner.key))
  for (const owner of owners) {
    const signal = ledger[owner.key]
    if (signal === undefined) {
      problems.push(`${owner.key}: writes gate-round state but is not in the ledger`)
      continue
    }
    if (signal.kind === 'hint') {
      if (!calls(owner.body, HINT)) problems.push(`${owner.key}: does not call ${HINT}`)
      continue
    }
    if (!EVENT_APPEND.test(signal.via))
      problems.push(`${owner.key}: ${signal.via} is not a committed event append`)
    else if (!calls(signal.where === 'file' ? owner.unit.source : owner.body, signal.via))
      problems.push(`${owner.key}: does not call ${signal.via}`)
  }
  for (const key of Object.keys(ledger))
    if (!found.has(key)) problems.push(`${key}: in the ledger but writes no gate-round state`)
  return problems.sort()
}

const UNITS = backendUnits(ROOT)
const fake = (path: string, text: string) => sourceUnit(PREFIX + path, text)

describe('RFC-633 every gate-round write is signalled', () => {
  test('the production corpus: every writer is in the ledger and takes its path', () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(2000)
    expect(gateRoundWriteOwners(UNITS).length).toBeGreaterThanOrEqual(13)
    expect(gateRoundWriteOwners(UNITS).map((owner) => owner.key)).toEqual(
      Object.keys(SIGNALLED_WRITERS).sort((a, b) => a.localeCompare(b)),
    )
    expect(signalProblems(UNITS, SIGNALLED_WRITERS)).toEqual([])
  }, 30_000)

  test('the matcher sees every write shape on every gate-round table, and no read', () => {
    const owners = gateRoundWriteOwners([
      fake(
        'modules/x/infrastructure/writes.ts',
        `export async function a(tx) { await tx.update(docVersions).set({}) }
         export async function b(tx) { await tx.insert(reviewComments).values({}) }
         export async function c(tx) { await tx.delete(tables.clarifyAnswers).where(x) }
         export async function d(tx) { await insertOne(tx, clarifyRounds, {}) }
         export async function e(tx) { await batchInsert(tx, clarifyAnswerDrafts, []) }
         export async function f(tx) { await tx.select().from(clarifyAnswerAttributions) }
         export async function g(tx) { await tx.update(nodeRuns).set({}) }`,
      ),
    ]).map((owner) => owner.key)
    expect(owners).toEqual(
      ['a', 'b', 'c', 'd', 'e'].map(
        (name) => `${PREFIX}modules/x/infrastructure/writes.ts#${name}`,
      ),
    )
  })

  test('an owner is the nearest named function inside its top-level declaration', () => {
    const owners = gateRoundWriteOwners([
      fake(
        'modules/x/infrastructure/port.ts',
        `export function createPort(db) {
           return {
             async save(input) { await session.transaction(async (tx) => { await tx.update(clarifyRounds).set({}) }) },
             async move(input, tx) { const apply = async (w) => { await w.delete(clarifyAnswers) }; return apply(tx) },
           }
         }
         async function top(tx) { await run((batch) => tx.insert(docVersions).values(batch)) }`,
      ),
    ]).map((owner) => owner.key.slice(owner.key.indexOf('#')))
    expect(owners).toEqual(['#createPort>apply', '#createPort>save', '#top'])
  })

  test('an unsignalled writer, an unregistered writer and a stale entry are each reported', () => {
    const path = 'modules/x/infrastructure/unsignalled.ts'
    const key = `${PREFIX}${path}#write`
    const unit = fake(
      path,
      `export async function write(tx) { await tx.update(docVersions).set({}) }`,
    )
    expect(signalProblems([unit], { [key]: hint })).toEqual([`${key}: does not call ${HINT}`])
    expect(signalProblems([unit], {})).toEqual([
      `${key}: writes gate-round state but is not in the ledger`,
    ])
    expect(
      signalProblems(
        [fake(path, `export async function write(tx) { await tx.select().from(docVersions) }`)],
        { [key]: hint },
      ),
    ).toEqual([`${key}: in the ledger but writes no gate-round state`])
  })

  test('a hinted writer and an event writer pass; an event registered by the wrong name does not', () => {
    const path = 'modules/x/infrastructure/signalled.ts'
    const units = [
      fake(
        path,
        `export async function hinted(tx) {
           await tx.update(clarifyRounds).set({})
           collaborationFactsChangedAfterCommit(tx, ['t'])
         }
         export async function evented(tx) {
           await tx.insert(reviewComments).values({})
           await appendReviewCommentsChangedCommittedEvent(tx, {})
         }`,
      ),
    ]
    expect(
      signalProblems(units, {
        [`${PREFIX}${path}#hinted`]: hint,
        [`${PREFIX}${path}#evented`]: event('appendReviewCommentsChangedCommittedEvent'),
      }),
    ).toEqual([])
    expect(
      signalProblems(units, {
        [`${PREFIX}${path}#hinted`]: hint,
        [`${PREFIX}${path}#evented`]: event('publishCommittedEventsAfterCommit'),
      }),
    ).toEqual([
      `${PREFIX}${path}#evented: publishCommittedEventsAfterCommit is not a committed event append`,
    ])
  })

  test('offline migration code is out of scope', () => {
    expect(
      gateRoundWriteOwners([
        fake(
          'modules/collaboration/infrastructure/migration/convert.ts',
          `export async function convert(tx) { await tx.insert(clarifyRounds).values([]) }`,
        ),
      ]),
    ).toEqual([])
  })
})
