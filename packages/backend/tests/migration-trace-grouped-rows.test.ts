// `db migration trace` explains what became of a row of the old database. Most rows are explained by the receipts of the run.
// The others need the frozen source again: a row that was converted together with its task is looked up there, and one whose
// receipts do not say where it went is converted once more. Every old installation holds such a row
// (`employee_os_writer_state`), and where the upgrade had to clear one reference to a row that was gone, nearly every
// converted row is one. Both were done without what the run itself had been given:
//   - on PostgreSQL, the archive of the source: `v3-postgresql-archive-required` instead of an answer;
//   - the facts of the old installation's next start: `v2-boot-skill-fact-missing`, or the like for a setting or a link.
// The only test of a replay hands these pieces in itself. Here the command is asked after a real upgrade. (That the old database
// is opened once for a question, and not once for every task it held, is counted in `rfc395-v3-trace`.)
import { expect, test } from 'bun:test'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { mkdirSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { DecodedSourceRow } from '@/platform/persistence/migration/sourceTypes'
import { frozenValues } from './helpers/rfc395V2/frozenValues'
import { autoUpgradeFixture, type AutoUpgradeFixture } from './helpers/rfc398AutoUpgrade'
import { postgresqlAutoUpgradeFixture } from './helpers/rfc398AutoUpgradePostgresql'
import { describeRfc398Postgresql, pgQuote } from './helpers/rfc398Postgresql'

type OldRow = readonly [table: string, row: DecodedSourceRow]
const TASK = 'task-of-the-old-release'
const definition = JSON.stringify({
  $schema_version: 7,
  inputs: [],
  nodes: [{ id: 'node', kind: 'script' }],
  edges: [],
})
const oldTask = (id: string, status: string): OldRow => [
  'tasks',
  frozenValues('tasks', {
    id,
    name: status,
    workflow_id: 'flow',
    workflow_snapshot: definition,
    status,
    inputs: '{}',
  }),
]
/** With everything the old release kept of a run, so that only its task says where it went. */
const oldRun = (id: string, task: string, status: string): OldRow => [
  'node_runs',
  frozenValues('node_runs', {
    id,
    task_id: task,
    node_id: 'node',
    status,
    scope_path: '',
    iteration: 0,
    retry_index: 0,
    review_iteration: 0,
    operation_generation: 0,
    envelope_nonce: 'recorded-nonce',
    seq: 1,
  }),
]
/** A finished task of a workgroup, and a skill: what a skill becomes depends on what the old release would do at its start. */
const ROWS: readonly OldRow[] = [
  ['workflows', frozenValues('workflows', { id: 'flow', name: 'flow', definition })],
  oldTask(TASK, 'done'),
  oldRun('finished-run', TASK, 'done'),
  ['workgroup_task_state', frozenValues('workgroup_task_state', { task_id: TASK })],
  ['skills', frozenValues('skills', { id: 'skill', name: 'skill' })],
]
/**
 * What an old file can hold besides, and a server cannot: rows whose task or user is gone, and a time that is none. An upgrade
 * nobody attends accepts them, and whoever reads the file again has to accept them too. The task that was running is ended by
 * the upgrade.
 */
const LEFT_BEHIND: readonly OldRow[] = [
  ['workgroup_task_state', frozenValues('workgroup_task_state', { task_id: 'deleted-by-hand' })],
  [
    'resource_grants',
    frozenValues('resource_grants', {
      resource_type: 'workflow',
      resource_id: 'flow',
      user_id: 'deleted-by-hand',
      added_by: 'deleted-by-hand',
    }),
  ],
  oldTask('running-task', 'running'),
  oldRun('running-run', 'running-task', 'running'),
  [
    'workgroup_task_state',
    frozenValues('workgroup_task_state', { task_id: 'running-task', updated_at: 'yesterday' }),
  ],
]

/**
 * Upgrades and asks; moves the installation to another folder and asks for a row that is read again; completes the upgrade,
 * which takes the old file into the folder of the operation, and asks a last time.
 */
async function expectExplained(
  f: Pick<AutoUpgradeFixture, 'home' | 'spawn' | 'sessions'>,
  proof: Readonly<Record<'workflows' | 'workgroup_task_state' | 'node_runs', string>>,
): Promise<void> {
  let home = f.home
  const ask = async (...args: string[]) => {
    const child = f.spawn(['db', 'migration', ...args, '--json'], { AGENT_WORKFLOW_HOME: home })
    expect({ code: await child.exited, said: child.error + child.output }).toMatchObject({
      code: 0,
    })
    return JSON.parse(child.output) as { proof: string; class: string; targets: unknown[] }
  }
  await ask('auto')
  const operation = f.sessions()[0]!.operationId
  const trace = (table: string, id: string, ...flags: string[]) =>
    ask('trace', operation, table, JSON.stringify([{ type: 'text', value: id }]), ...flags)
  const converted = async (table: keyof typeof proof, id: string) => {
    const answer = await trace(table, id)
    expect(answer).toMatchObject({ proof: proof[table], class: 'converted' })
    expect(answer.targets).toContainEqual(expect.objectContaining({ table, present: true }))
  }

  /** The receipts do not say what became of this row, on either engine: the old database is read once more. */
  const readAgain = async () =>
    expect(await trace('employee_os_writer_state', 'global')).toMatchObject({
      proof: 'replay',
      class: 'converted',
    })

  await converted('workflows', 'flow')
  await converted('workgroup_task_state', TASK)
  await converted('node_runs', 'finished-run')
  await readAgain()
  expect(await trace('tasks', 'never-existed', '--replay')).toMatchObject({
    proof: 'not-found',
    targets: [],
  })
  // The operation recorded where everything was; the installation has moved since.
  home = join(f.home, 'moved')
  mkdirSync(home)
  for (const name of readdirSync(f.home))
    if (name !== 'moved') renameSync(join(f.home, name), join(home, name))
  await readAgain()
  await ask('complete', operation)
  await converted('workgroup_task_state', TASK)
}

test('what the receipts of an upgrade do not say is read from the old file, also after the upgrade was completed', async () => {
  const f = await autoUpgradeFixture()
  try {
    const source = new Database(join(f.home, 'db.sqlite'))
    try {
      for (const [table, row] of [...ROWS, ...LEFT_BEHIND])
        source
          .query(
            `INSERT INTO ${table} (${Object.keys(row).map(pgQuote).join(',')})
             VALUES (${Object.keys(row)
               .map(() => '?')
               .join(',')})`,
          )
          .run(
            ...Object.values(row).map(
              (value) => (typeof value === 'boolean' ? Number(value) : value) as SQLQueryBindings,
            ),
          )
    } finally {
      source.close()
    }
    // One reference was cleared at the end of the upgrade, so where a converted row went is worked out by converting it again.
    await expectExplained(f, {
      workflows: 'replay',
      workgroup_task_state: 'replay',
      node_runs: 'replay',
    })
  } finally {
    await f.close()
  }
}, 180_000)

describeRfc398Postgresql('an old database on a server', () => {
  test('answers the same', async () => {
    const f = await postgresqlAutoUpgradeFixture()
    try {
      for (const [table, row] of ROWS)
        await f.source.sql.unsafe(
          `INSERT INTO agent_workflow.${pgQuote(table)} (${Object.keys(row).map(pgQuote).join(',')})
           VALUES (${Object.keys(row)
             .map((_, index) => `$${index + 1}`)
             .join(',')})`,
          Object.values(row),
        )
      await expectExplained(f, {
        workflows: 'unit-range',
        workgroup_task_state: 'group-unit',
        node_runs: 'group-unit',
      })
    } finally {
      await f.close()
    }
  }, 240_000)
})
