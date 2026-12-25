import { writeSync } from 'node:fs'
import { errorCode } from '@/platform/errors/errorText'

const STDERR_FD = 2

/** Writes straight to the inherited descriptor: a work loop that blocks the event loop still gets its line out. */
export function writeStderr(text: string): void {
  writeSync(STDERR_FD, text)
}

/** The same for a child whose parent reads the lines: a killed parent closes its pipe, and the child still finishes. */
export function writeStderrWhileRead(text: string): void {
  try {
    writeStderr(text)
  } catch (error) {
    if (!['EPIPE', 'EIO'].includes(errorCode(error) ?? '')) throw error
  }
}

/**
 * A line for the process that started this one: `start` relays the stderr of its `db migration auto` child into its own log,
 * lines that begin with `WARN ` as warnings. stdout is never used for it: it carries `--json` results, and the logger writes
 * there.
 */
export function writeRelayedLine(line: string, warning?: boolean): void {
  writeStderrWhileRead(`${warning ? 'WARN ' : ''}${line}\n`)
}
