// Child-process fixture of `rfc739-stderr-lines.test.ts`: writes one line with each of the two writers and says on stdout what
// came of it — `written`, or the code of the failure. `--unread` first waits until nobody reads stderr any more; `--closed`
// closes the descriptor, which is a failure of another kind. `--relayed` only writes two lines for the process that relays them.
import { closeSync, writeSync } from 'node:fs'
import { errorCode } from '@/platform/errors/errorText'
import { writeRelayedLine, writeStderr, writeStderrWhileRead } from '@/platform/logging/stderrLine'

const STDERR_FD = 2
const STDOUT_FD = 1

function outcome(write: () => void): string {
  try {
    write()
    return 'written'
  } catch (error) {
    return errorCode(error) ?? 'failed without a code'
  }
}

if (process.argv.includes('--relayed')) {
  writeRelayedLine('database migration: freeze 1/2')
  writeRelayedLine('the old database is kept', true)
  process.exit(0)
}
if (process.argv.includes('--unread')) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && outcome(() => writeSync(STDERR_FD, '.')) === 'written')
    await Bun.sleep(5)
}
if (process.argv.includes('--closed')) closeSync(STDERR_FD)
const plain = outcome(() => writeStderr('first\n'))
const whileRead = outcome(() => writeStderrWhileRead('second\n'))
writeSync(STDOUT_FD, JSON.stringify({ plain, whileRead }) + '\n')
