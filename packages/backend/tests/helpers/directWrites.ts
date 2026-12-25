// RFC-739 — who writes a table directly, and which columns, read from the types.
//
// RFC-053 and RFC-097 let nothing but the state machine change the status of a node run or a task (scheduler audit S-14), and
// RFC-144 nothing but its own kernel a run's `merge_state`. The three inventories that held this looked for the words
// `.update(tasks)` and `.update(nodeRuns)`: another name for the table (`const t = tables.tasks`), a table handed out by a
// function or taken by an index was not seen. Every table type of the schema carries the table's name, so the scan asks the
// type checker which table `update(x)` is given, whatever `x` is called, and which columns what `.set(…)` is given has.
//
// `rfc629-shared-program-guards` runs it over all of `src/` with the program it has loaded anyway and compares it with the
// ledgers below, row by row in both directions; `rfc739-direct-writes` keeps the controls. A value that may be one of several
// tables counts for each of them. An insert through the platform's `insertOne(db, table, row)` counts like `db.insert(table)`.
// Not seen: a table behind a type parameter, whose name is no longer a literal (such a call has no names here; the shared test
// expects no update of that kind, and `tableStatements.ts` lists where a table is a parameter); a table typed `any`; `update`
// taken off its handle first (`const { update } = db`); and a statement written as text, which RFC-395's guard refuses outside
// the platform.
import ts from 'typescript'

export interface TableWrite {
  /** The names, in the database, of the tables it may be (`node_runs`); none when the type does not say. */
  readonly tables: readonly string[]
  /** What an upsert does to a row it finds is an update of its own beside the insert. */
  readonly kind: 'insert' | 'update'
  /** The columns its values may name, read from their type. */
  readonly columns: readonly string[]
  readonly line: number
  /** What the call is given, as it is written. */
  readonly text: string
  /** `rfc053-allow-direct-status-write` stands in the five lines above: the write is meant. It lets nothing pass by itself. */
  readonly meant: boolean
}

const typeOf = (checker: ts.TypeChecker, symbol: ts.Symbol | undefined): ts.Type | undefined =>
  symbol === undefined ? undefined : checker.getTypeOfSymbol(symbol)

const alternatives = (type: ts.Type): readonly ts.Type[] => (type.isUnion() ? type.types : [type])

/** Every table type holds its own name as a literal: `_: { name: 'tasks' }`. */
export function tableNames(type: ts.Type, checker: ts.TypeChecker): readonly string[] {
  const names = new Set<string>()
  for (const part of alternatives(type)) {
    const name = typeOf(checker, typeOf(checker, part.getProperty('_'))?.getProperty('name'))
    for (const literal of name === undefined ? [] : alternatives(name)) {
      if (!literal.isStringLiteral()) return []
      names.add(literal.value)
    }
    if (name === undefined) return []
  }
  return [...names].sort()
}

export const isTable = (type: ts.Type, checker: ts.TypeChecker): boolean =>
  alternatives(type).every((part) => {
    const brand = typeOf(checker, typeOf(checker, part.getProperty('_'))?.getProperty('brand'))
    return brand !== undefined && brand.isStringLiteral() && brand.value === 'Table'
  })

/** `x.name(…)` and `x['name'](…)`. */
const callOf = (node: ts.Node | undefined, name: string): ts.CallExpression | null =>
  node !== undefined &&
  ts.isCallExpression(node) &&
  ((ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name) ||
    (ts.isElementAccessExpression(node.expression) &&
      ts.isStringLiteral(node.expression.argumentExpression) &&
      node.expression.argumentExpression.text === name))
    ? node
    : null

/** The calls chained behind this one: `a(…).b(…).c(…)` gives `b` and `c` for `a`. */
function chained(call: ts.CallExpression): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  let at: ts.Node = call
  while (
    ts.isPropertyAccessExpression(at.parent) &&
    at.parent.expression === at &&
    ts.isCallExpression(at.parent.parent) &&
    at.parent.parent.expression === at.parent
  ) {
    at = at.parent.parent
    found.push(at as ts.CallExpression)
  }
  return found
}

export function tableWrites(source: ts.SourceFile, checker: ts.TypeChecker): TableWrite[] {
  const lines = source.text.split('\n')
  const columnsOf = (values: ts.Type | undefined): readonly string[] => {
    const names = new Set<string>()
    for (const part of values === undefined ? [] : alternatives(values)) {
      const row = checker.isArrayLikeType(part)
        ? checker.getIndexTypeOfType(part, ts.IndexKind.Number)
        : part
      for (const property of row === undefined ? [] : checker.getPropertiesOfType(row))
        names.add(property.name)
    }
    return [...names].sort()
  }
  const typeAt = (value: ts.Expression | undefined): ts.Type | undefined =>
    value === undefined ? undefined : checker.getTypeAtLocation(value)
  const found: TableWrite[] = []
  const visit = (node: ts.Node): void => {
    const one =
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'insertOne'
        ? node
        : null
    const insert = callOf(node, 'insert')
    const given = one?.arguments[1] ?? (insert ?? callOf(node, 'update'))?.arguments[0]
    const table = typeAt(given)
    if (given !== undefined && table !== undefined && isTable(table, checker)) {
      const rest = chained(node as ts.CallExpression)
      const argument = (name: string): ts.Type | undefined =>
        typeAt(rest.map((call) => callOf(call, name)).find((call) => call !== null)?.arguments[0])
      const at = source.getLineAndCharacterOfPosition(node.getStart(source)).line
      const add = (kind: TableWrite['kind'], values: ts.Type | undefined): void => {
        found.push({
          tables: tableNames(table, checker),
          kind,
          columns: columnsOf(values),
          line: at + 1,
          text: given.getText(source).replace(/\s+/g, ' ').slice(0, 80),
          meant: lines
            .slice(Math.max(0, at - 5), at)
            .some((line) => line.includes('rfc053-allow-direct-status-write')),
        })
      }
      if (one !== null) add('insert', typeAt(one.arguments[2]))
      else add(insert === null ? 'update' : 'insert', argument(insert === null ? 'set' : 'values'))
      const upsert = argument('onConflictDoUpdate')?.getProperty('set')
      if (upsert !== undefined) add('update', typeOf(checker, upsert))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** How many of the writes that `counts` names each file holds, for one table. */
export function writesPerFile(
  writes: readonly (TableWrite & { readonly file: string })[],
  table: string,
  counts: (write: TableWrite) => boolean,
): Record<string, number> {
  const perFile: Record<string, number> = {}
  for (const write of writes)
    if (write.tables.includes(table) && counts(write))
      perFile[write.file] = (perFile[write.file] ?? 0) + 1
  return perFile
}
export const updates =
  (column: string) =>
  ({ kind, columns }: TableWrite): boolean =>
    kind === 'update' && columns.includes(column)
export const updatesOthersThan =
  (column: string) =>
  ({ kind, columns }: TableWrite): boolean =>
    kind === 'update' && !columns.includes(column)
export const inserts =
  (column: string) =>
  ({ kind, columns }: TableWrite): boolean =>
    kind === 'insert' && columns.includes(column)

// ---------------------------------------------------------------------------------------------------------------------
// The ledgers. A write that is new here goes through `TaskRuntimeLifecyclePersistence.trySet`, or through
// `NodeRunLifecyclePersistence` (inside a transaction `transitionNodeRunStatusTx` / `setNodeRunStatusTx`), not into a ledger;
// one that is gone takes its row with it, or the difference is the next one's free place.

/**
 * The shared lifecycle CAS and the remaining exact adapters own the direct writes of a task's status. RFC-359 W16 moved the
 * native and async physical kernels into one shared body; their original entry points keep their transaction and return
 * mechanisms. Exact counts keep every physical writer visible.
 */
export const TASK_STATUS_WRITES: Readonly<Record<string, number>> = {
  'modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts': 3,
  // RFC-681：retry 准入的 interrupted CAS 随命令用例的语句迁入命令会话（会话成员 `interruptForRetry`）。
  'modules/task-execution/infrastructure/taskRouteCommandSession.ts': 1,
  'modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts': 1,
  // RFC-359 W1-T1：human-gate 任务跃迁的一份中立实现（SQLite/PG 共用），CAS on lifecycleEventRevision。
  'modules/task-execution/infrastructure/humanGateTaskTransition.ts': 1,
  'modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts': 1,
  // RFC-692：取消的状态 CAS 随取消用例的语句迁入取消存储（会话成员 `cancelStatus`）。
  'modules/task-execution/infrastructure/taskCancelStore.ts': 1,
  // RFC-694：续跑准入（参与者文件）与 repo 准备重试准入（`repositoryPreparationRetryCommand.ts`，已删）的两处
  // `pending` CAS 随两个用例的语句迁入续跑存储（会话成员 `admitResume` / `admitRepositoryPreparationRetry`）；
  // 参与者文件不再写任务状态。
  'modules/task-execution/infrastructure/taskContinuationStore.ts': 2,
}

/** The other direct writes of a task's row: provider-owned companion columns; none of them changes `status`. */
export const OTHER_TASK_WRITES: Readonly<Record<string, number>> = {
  // RFC-395 O1: the source-sealing Task write moved to its owner; still one write.
  // RFC-359 W7：两份 provider 资源上限实现合成一份（`writeLimitReason` 的那一处覆写）。
  'modules/task-execution/infrastructure/taskResourceLimitFacts.ts': 1,
  // RFC-695: the ancestors' `branch_started_at` write is the launch session's member (`advanceBranchStartedAt`).
  'modules/task-execution/infrastructure/taskLaunchStore.ts': 1,
  // RFC-359 W12：来源终止的伴随列写从两个宿主收敛到同一任务执行 atom（SQLite 4 + PG 2 → 1）。
  // writeFence 只写 sourceTerminationFence / sourceTerminationEffectRev，并按任务 id 与
  // lifecycleEventRevision 做 CAS；翻状态仍委托已有的 writeTaskRuntimeLifecycleInTx。
  'modules/task-execution/infrastructure/sourceTerminationTarget.ts': 1,
  // RFC-359 T7c：删除恢复的 branch_started_at 沿父链重算搬进中立实现（services/taskDelete.ts 2 → 1）。
  'modules/task-execution/infrastructure/taskDeleteRecovery.ts': 1,
  // RFC-359 W4-B1 批 2e：两份 provider 恢复实现合成一份。
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts': 2,
  // RFC-350：不活跃超时收割在**已经落进 canceled** 的行上覆盖终态原因文案
  // （`error_summary` / `error_message`），不翻状态——写入门本身要求
  // `status='canceled' AND error_summary = cancelTask 的默认值`，抢不到就是空操作。
  // 与上面那条 ResourceLimitPersistence 的 writeLimitReason 完全同形（两者都已是
  // 双 provider 共用的一份中立实现）。
  'modules/task-execution/infrastructure/taskIdleTimeoutPersistence.ts': 1,
  // RFC-370 v3 V5：托管恢复后的 RFC-213 归一——只写 `auto_recovery_suspended`，不翻状态
  //（运行中任务的 interrupted 走共享的 writeTaskRuntimeLifecycleInTx 内核）。
  // RFC-715：本机恢复（SQLite 与 PostgreSQL）也走这一份，文件随之改名。
  'modules/task-execution/infrastructure/restoreNormalization.ts': 1,
  // RFC-395 II-a A7: transferTaskOwnerInTx moved from collaboration; writes ownerUserId only.
  'modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts': 1,
  // RFC-359 AC-1（第 11 刀）：`cancel` 合一，`services/task.ts` 的 `cancelTask` 只剩薄壳
  //（3 → 2），它那处「父级联撞上一个**已经 canceled** 的子任务时补盖级联来源」的写点
  // 随实现搬到共用那份。RFC-243 §4.3：父任务崩溃后恢复要靠这个标记分清「我自己级联取消的」
  // 与「别人取消了我的子任务」。只写 `error_message`，且写入门是 `status='canceled'`——
  // 不翻状态，抢不到就是空操作，与上面 taskIdleTimeoutPersistence 那条同形。
  // RFC-692：这处写点随取消用例的语句迁入取消存储（会话成员 `stampCascadeOrigin`）。
  'modules/task-execution/infrastructure/taskCancelStore.ts': 1,
  'modules/task-execution/infrastructure/taskPreparationParticipant.ts': 1,
  'modules/task-execution/infrastructure/taskDeletionParticipant.ts': 1,
}

/**
 * RFC-317 T48（findings LC-02）：节点运行状态的直写，逐文件精确计数。`rfc053-allow-direct-status-write` 这个标记只是说明，不放行；每一条直写都绕过
 * `assertNodeRunSourceTerminationAdmission` 与终态覆写闸，今天这几处写的都是没有设防的状态（'canceled' / 'done'），所以没坏事。
 */
export const NODE_RUN_STATUS_WRITES: Readonly<Record<string, number>> = {
  // 内核：`compareAndWriteNodeRunInTx`，`transition` / `set` 与两个事务内入口都经它写。
  'modules/task-execution/infrastructure/nodeRunWriteProtocol.ts': 1,
  // RFC-395 II-a A7：原 terminal sweep 的 2 处 + clarify seal 的 1 处迁入 owner。
  // 写点、CAS 与调用方事务不变，精确总数仍为 3。
  'modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts': 3,
  // The two below own a closed transition in the transaction of what they settle.
  // RFC-359 W8：code-host 恢复的 node_run 投影随成对适配器合一收进两引擎共用的清算模块
  // （此前 PG 侧在 postgresqlTaskExecutionRecovery.ts、SQLite 侧在 onAppliedTx 回调里各写一份）。
  'modules/task-execution/infrastructure/effectQuiescence.ts': 1,
  // 工作组房间收场：挂着等人的宿主运行与任务的失败同一个事务里关掉。
  'modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts': 1,
}

/**
 * RFC-144：`merge_state` 只在自己的迁移里改（`MergeStateLifecyclePersistence`，一条带守卫的 CAS）。一次运行生下来没有它；它的稀疏行由同一份
 * 比较并写的协议在第一次迁移时插入，先锁任务与运行，再读、再插。
 */
export const MERGE_STATE_WRITES: Readonly<Record<string, number>> = {
  'modules/task-execution/infrastructure/nodeRunWriteProtocol.ts': 1,
}
