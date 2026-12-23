// RFC-395 Q-1: how a v3 archive is written — the row encoding of the JSONL files and what the manifest's digest covers.
// Nothing in the application reads an archive back (RFC-735 A1 removed the reader only these cases called): the files are
// the user's, so the encoding and the digest are the whole contract.
import { expect, test } from 'bun:test'
import type { TaskArchiveV3Manifest } from '@/platform/contracts/taskArchive'
import {
  encodeTaskArchiveValue,
  taskArchiveManifestDigest,
  taskArchiveV3Sections,
} from '@/modules/task-execution/infrastructure/taskArchiveWire'

test('v3 wire keeps nested bytes and large integers, and leaves JSON text alone', () => {
  expect(
    encodeTaskArchiveValue({
      a: [new Uint8Array([0, 255]), 9007199254740993n],
      text: '{"codec":"bytes@1"}',
      json: '[ 1 ]',
    }),
  ).toEqual({
    a: [
      { codec: 'bytes@1', base64: 'AP8=' },
      { codec: 'bigint@1', decimal: '9007199254740993' },
    ],
    text: '{"codec":"bytes@1"}',
    json: '[ 1 ]',
  })
})

test('the manifest digest changes with every field it covers', () => {
  const sections = taskArchiveV3Sections()
  const tables = Object.values(sections).flatMap((section) => section.tables)
  const manifest: Omit<TaskArchiveV3Manifest, 'digest'> = {
    schemaVersion: 3,
    rootTaskId: 't',
    taskIds: ['t'],
    exportedAt: '2026-10-21T00:00:00.000Z',
    sections,
    rows: Object.fromEntries(tables.map((table) => [table, 0])),
    tableDigests: Object.fromEntries(tables.map((table) => [table, 'empty'])),
    terminalMaintenance: { claim: { id: 'claim', memberSetDigest: 'members' }, members: [] },
  }
  const { terminalMaintenance } = manifest
  const variants: Omit<TaskArchiveV3Manifest, 'digest'>[] = [
    manifest,
    { ...manifest, rootTaskId: 'other' },
    { ...manifest, taskIds: ['t', 'child'] },
    { ...manifest, exportedAt: '2026-10-22T00:00:00.000Z' },
    { ...manifest, sections: { ...sections, task: { ...sections.task, tables: ['tasks'] } } },
    { ...manifest, rows: { ...manifest.rows, tasks: 1 } },
    { ...manifest, tableDigests: { ...manifest.tableDigests, tasks: 'changed' } },
    {
      ...manifest,
      terminalMaintenance: {
        ...terminalMaintenance,
        claim: { ...terminalMaintenance.claim, id: 'x' },
      },
    },
    { ...manifest, terminalMaintenance: { ...terminalMaintenance, members: [{ taskId: 't' }] } },
  ]
  expect(new Set(variants.map(taskArchiveManifestDigest)).size).toBe(variants.length)
})
