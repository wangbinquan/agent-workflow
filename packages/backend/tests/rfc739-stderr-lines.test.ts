// RFC-739 (design §6): a line on stderr was written by four hands: two that forgave a parent which had gone away and two that
// did not. Guarded here, with a real child process because a broken pipe cannot be staged otherwise: a child whose lines are
// read by its parent finishes its work after the parent was killed; whoever must know that nobody reads is still told; and any
// other failure of the descriptor is not swallowed by either.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { runTestCommand } from './helpers/testCommand'

const CHILD = join(import.meta.dir, 'helpers', 'rfc739StderrChild.ts')

/** Runs the child under a shell command that arranges its descriptors: `$1` is Bun, `$2` the child. */
const run = (command: string) =>
  runTestCommand(['sh', '-c', command, 'sh', process.execPath, CHILD], {
    timeoutMs: 20_000,
    label: 'stderr child',
  })

test('while somebody reads, both writers write their line', async () => {
  expect(await run('"$1" run "$2" 2>&1')).toBe(
    'first\nsecond\n{"plain":"written","whileRead":"written"}\n',
  )
}, 30_000)

test('a line for the process that relays it stands on its own, and a warning says so at its start', async () => {
  expect(await run('"$1" run "$2" --relayed 2>&1 >/dev/null')).toBe(
    'database migration: freeze 1/2\nWARN the old database is kept\n',
  )
}, 30_000)

test('once the reader is gone, only the forgiving writer goes on', async () => {
  // stderr goes to a pipe whose reader has already ended; stdout still reaches the test.
  expect(await run('{ "$1" run "$2" --unread 2>&1 >&3 | true; } 3>&1')).toBe(
    '{"plain":"EPIPE","whileRead":"written"}\n',
  )
}, 30_000)

test('a descriptor that fails for any other reason is reported by both', async () => {
  expect(await run('"$1" run "$2" --closed')).toBe('{"plain":"EBADF","whileRead":"EBADF"}\n')
}, 30_000)
