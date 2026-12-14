// RFC-702/703 add two trailing task fields to the S15 fixtures. Keep the historic
// digests verbatim. Assert the extension first, then compare every earlier byte,
// including parameter order, against the original SQL/row recordings. Only the
// legacy production scenarios opt in here. New-purpose tests read unmodified rows.
import type { DispatchedStatement } from './statementRecorder'

export function productionTaskSnapshot(
  snapshot: Record<string, string[]>,
): Record<string, string[]> {
  if (!snapshot.tasks?.length) return snapshot
  return {
    ...snapshot,
    tasks: snapshot.tasks.map((text) => {
      // Some suites have already masked numeric timestamps, so the byte string
      // no longer parses as JSON. Pin both column positions and literal values.
      const extension = ',"execution_purpose":"production","relaunch_source_task_id":null}'
      if (!text.endsWith(extension))
        throw new Error('Legacy task must have production purpose and no relaunch source')
      return text.slice(0, -extension.length) + '}'
    }),
  }
}

const tail = '"workspace_root_ref", "execution_purpose", "relaunch_source_task_id"'
const full = '"branch_started_at", ' + tail
const parent = '"catalog_visibility", "execution_purpose", "root_task_id"'

function originalInsert({ sql, values }: DispatchedStatement) {
  const marker = tail + ') values ('
  const at = sql.indexOf(marker)
  if (at < 0) throw new Error('Unexpected production task insert columns: ' + sql.slice(-205))
  const prefix = sql.slice(0, at) + '"workspace_root_ref") values ('
  const params = sql.slice(at + marker.length)
  const match = /^(.*), (\?|\$\d+|default), (null|default)\)$/.exec(params)
  if (!match)
    throw new Error('Unexpected production task insert placeholders: ' + params.slice(-165))
  const [, previous, purpose] = match
  const bind = purpose !== 'default'
  if (
    bind &&
    (values.at(-1) !== 'production' || (purpose !== '?' && purpose !== '$' + values.length))
  )
    throw new Error('Invalid production task insert purpose or bind position')
  return { sql: prefix + previous + ')', values: bind ? values.slice(0, -1) : values }
}

export function productionTaskStatement(
  statement: DispatchedStatement,
): Pick<DispatchedStatement, 'sql' | 'values'> {
  const { sql, values } = statement
  if (
    sql.startsWith('insert into "tasks" (') ||
    sql.startsWith('insert into "agent_workflow"."tasks" (')
  )
    return originalInsert(statement)
  const readsTasks = sql.includes('from "tasks"') || sql.includes('from "agent_workflow"."tasks"')
  if (sql.includes(full) && readsTasks) {
    return { sql: sql.replace(full, '"branch_started_at", "workspace_root_ref"'), values }
  }
  if (sql.includes(parent) && readsTasks) {
    return { sql: sql.replace(parent, '"catalog_visibility", "root_task_id"'), values }
  }
  const index = sql.indexOf('"execution_purpose"')
  if (index >= 0 || sql.includes('"relaunch_source_task_id"'))
    throw new Error(
      'Unreviewed task projection: ' + sql.slice(Math.max(0, index - 70), index + 115),
    )
  if (
    readsTasks &&
    (sql.includes('"branch_started_at", "workspace_root_ref"') ||
      sql.includes('"catalog_visibility", "root_task_id"'))
  )
    throw new Error('Missing task purpose in production task projection')
  return { sql, values }
}

export function clonedProductionStatement(
  statement: DispatchedStatement,
  clone: (value: unknown) => unknown,
) {
  const { sql, values } = productionTaskStatement(statement)
  return { sql, values: clone(values) }
}
