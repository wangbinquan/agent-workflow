// RFC-746 D — the scans that find the columns PostgreSQL parses as JSON, who reads them in SQL, and who makes their text fit.
//
// The live comparison runs in `rfc629-shared-program-guards`, which has the types of all of `src/` loaded anyway. What it
// guards: `\u0000` or a lone half of a character in such a text turns a write into an error on PostgreSQL alone, and a task
// whose failure cannot be written down stays `running`. A new column of that kind has to name its writers. Here stand the
// controls: what each scan has to find, and what it must not take for a finding.
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import type { ColumnDefinition } from '@/platform/persistence/schema/contribution'
import {
  cleansStoredJson,
  columnsParsedByTheSchema,
  textsReadInSql,
} from '../helpers/parsedJsonColumns'

const column = (name: string, more: Partial<ColumnDefinition> = {}): ColumnDefinition => ({
  name,
  codec: 'jsonText',
  nullable: true,
  primary: false,
  default: { kind: 'none' },
  ...more,
})
const written = (postgresql: string) =>
  ({ kind: 'raw', reason: 'a control of the scan', sqlite: '1', postgresql }) as const
const source = (text: string) => ts.createSourceFile('probe.ts', text, ts.ScriptTarget.Latest, true)

describe('the schema says which columns PostgreSQL parses', () => {
  const table = {
    id: 'probes',
    columns: {
      noteJson: column('note_json'),
      receiptJson: column('receipt_json'),
      claimJson: column('claim_json'),
      wish: column('wish', { document: { kind: 'requested-source', version: 2 } }),
      settings: column('settings', { codec: 'jsonDoc' }),
      contentRefJson: column('content_ref_json', {
        document: { kind: 'content-ref', version: 1, inlineBytesColumn: 'inline_bytes' },
      }),
    },
    checks: [
      {
        name: 'receipt',
        expression: written('"receipt_json" IS NULL OR json_valid("receipt_json")'),
      },
      { name: 'size', expression: written('length("note_json") < 10') },
    ],
    indexes: [
      {
        name: 'claim',
        unique: false,
        nulls: 'distinct',
        columns: [written("(claim_json::jsonb ->> 'owner')")],
        where: null,
      },
    ],
  } as const

  test('by a CHECK, by an index, by a document of the platform and by the kind of the column', () => {
    expect(columnsParsedByTheSchema([table])).toEqual([
      'probes.claim_json',
      'probes.receipt_json',
      'probes.settings',
      'probes.wish',
    ])
  })

  test('a JSON text that nothing parses, and a reference to content, are not among them', () => {
    expect(columnsParsedByTheSchema([{ ...table, checks: [], indexes: [] }])).toEqual([
      'probes.settings',
      'probes.wish',
    ])
  })
})

test('a member taken out of a stored text in SQL is found by the function that does it', () => {
  expect(
    textsReadInSql(
      source(`
        const name = engineOf(db).jsonMemberText(columns.config, 'name')
        const cases = engine.jsonPathArray(
          t.snapshotJson, ['spec', 'cases'])
        const text = (key: string) => engineForHandle(db).jsonPathText(source, [key])
        // engine.jsonMemberText(columns.other, 'name')
        const other = engine.jsonMember(columns.other)
        const words = "engine.jsonMemberText(columns.other, 'name')"
      `),
    ),
  ).toEqual(['columns.config', 't.snapshotJson', 'source'])
})

test('a file makes a text fit when it calls for it, not when it only names it', () => {
  for (const call of ['cleanTextValues(row)', 'cleanJsonText(text)', 'cleanText(title)'])
    expect([call, cleansStoredJson(source(`const stored = JSON.stringify(${call})`))]).toEqual([
      call,
      true,
    ])
  for (const idle of [
    "import { cleanTextValues } from '@agent-workflow/shared'",
    '// JSON.stringify(cleanTextValues(row))',
    "const words = 'cleanJsonText(text)'",
    'const stored = JSON.stringify(row)',
  ])
    expect([idle, cleansStoredJson(source(idle))]).toEqual([idle, false])
})
