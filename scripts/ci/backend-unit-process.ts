// Runs one unit of a backend shard (a `bun test` process over a list of files) so that the log can always say what ran.
//
// Why: shard 1 of backend-macos-nightly 50610284112 (2026-12-20) ran into the job's 40 minutes and left nothing. The runner
// printed a unit's output only when the unit ended, never named the files of a running unit, and had no limit of its own.
// Now a unit's file list is printed when it starts, its output is printed as it comes, and a unit that reaches its time
// limit is stopped, named and counted as failed. Zero third-party dependencies, like the rest of the shard runner.
import { spawnSync } from 'node:child_process'

export interface ShardUnitRun {
  /** From 1, in the order of the shard's plan (not the order in which the workers take them). */
  readonly number: number
  readonly total: number
  readonly files: readonly string[]
  readonly estimatedMs: number
  readonly limitMs: number
}

/** The exit code of a unit that was stopped at its limit, as `timeout(1)` answers it. */
export const UNIT_STOPPED_EXIT_CODE = 124

const MINUTE_MS = 60_000

/**
 * How long a unit may run, from its estimated time (`ShardExecutionUnit.weightMs`). The estimates come from Linux runners
 * on a normal day. The slowest units seen on the macOS nightly took 5 to 12 times theirs (705 s for 126 s on 2026-12-20,
 * 249 s for 20 s), so a unit gets 15 times its estimate and at least 12 minutes. A file without a recorded time is planned
 * with a default that says nothing: `rfc715-restore-kill-matrix-postgresql` (planned 30 s) took 220 to 350 s in the main CI
 * and once 440 s in the full nightly, so the shortest limit has to clear that one too. A unit must also end before its job
 * does, or nothing is gained: at most 25 of the macOS job's 40 minutes, and 12 of the 15 minutes of the Linux jobs.
 *
 * On Linux that helps only a unit that starts in the first 3 minutes of its job. In the CI logs of December 2026 more than
 * half of the units of the main CI (57 %) and 70 % of those of the full nightly started later, so a hang in one of them
 * meets the end of the job before its own limit; its start line without an end line is then all that names it. A unit that
 * is planned longer than all this gets twice its estimate.
 */
export function unitTimeLimitMs(
  estimatedMs: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const shortest = 12 * MINUTE_MS
  const underTheJob = platform === 'darwin' ? 25 * MINUTE_MS : shortest
  return Math.max(shortest, Math.min(15 * estimatedMs, Math.max(underTheJob, 2 * estimatedMs)))
}

export type UnitStream = 'stdout' | 'stderr'
export type UnitLogWrite = (text: string) => void

const writeToProcess: UnitLogWrite = (text) => {
  process.stdout.write(text)
}

/** Bun opens and closes the group of one test file with these lines on GitHub Actions. */
const START_OF_FILE = '::group::'
const END_OF_FILE = '::endgroup::\n'

/**
 * The one log several units write to. A piece of output is headed by its unit whenever another unit wrote before it.
 *
 * Everything goes to stdout, also what a unit wrote to stderr: with two streams the order of a heading and of what it heads
 * is left to the reader of the pipes, and two large writes cut into each other's lines.
 */
export class ShardLog {
  private lastUnit: string | undefined
  private insideFile = false
  constructor(private readonly write: UnitLogWrite = writeToProcess) {}

  /** A line of the runner itself; it names its unit. */
  say(text: string): void {
    this.leaveFile()
    this.lastUnit = undefined
    this.write(`\n${text}\n`)
  }

  /** `text` is made of whole lines. */
  output(unit: string, text: string): void {
    if (text === '') return
    if (this.lastUnit !== unit) {
      this.leaveFile()
      this.write(`\n--- ${unit}, output ---\n`)
    }
    this.lastUnit = unit
    this.write(text)
    const lines = `\n${text}`
    const start = lines.lastIndexOf(`\n${START_OF_FILE}`)
    const end = lines.lastIndexOf(`\n${END_OF_FILE}`)
    if (start !== end) this.insideFile = start > end
  }

  /** GitHub folds an open group up to its end: a file that did not finish would hide what other writers say after it. */
  private leaveFile(): void {
    if (this.insideFile) this.write(END_OF_FILE)
    this.insideFile = false
  }
}

/**
 * The output of one unit on its way to the log. Several units write at once, so whole test files are passed on where the
 * unit marks them; what has waited since the last `tick` is passed on in whole lines, and an unfinished line once it has
 * stood still for a tick (a program that hangs in the middle of one).
 */
export class UnitOutput {
  private readonly pending: Record<UnitStream, string> = { stdout: '', stderr: '' }
  private readonly unfinished: Record<UnitStream, string> = { stdout: '', stderr: '' }
  /** The end of what was searched already, so that each piece is searched once however much is waiting. */
  private readonly searched: Record<UnitStream, string> = { stdout: '', stderr: '' }
  constructor(
    private readonly unit: string,
    private readonly log: ShardLog,
  ) {}

  push(stream: UnitStream, text: string): void {
    this.pending[stream] += text
    const unsearched = this.searched[stream] + text
    this.searched[stream] = unsearched.slice(1 - END_OF_FILE.length)
    if (!unsearched.includes(END_OF_FILE)) return
    const end = this.pending[stream].lastIndexOf(END_OF_FILE)
    if (end === -1) return
    // What the tests of the file printed themselves goes first: it is on the other stream.
    const other = stream === 'stdout' ? 'stderr' : 'stdout'
    this.pass(other, this.pending[other].lastIndexOf('\n') + 1)
    this.pass(stream, end + END_OF_FILE.length)
  }

  tick(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      this.pass(stream, this.pending[stream].lastIndexOf('\n') + 1)
      const rest = this.pending[stream]
      if (rest !== '' && rest === this.unfinished[stream]) this.finish(stream)
      this.unfinished[stream] = this.pending[stream]
    }
  }

  end(): void {
    this.finish('stdout')
    this.finish('stderr')
  }

  private finish(stream: UnitStream): void {
    const rest = this.pending[stream]
    if (rest !== '' && !rest.endsWith('\n')) this.pending[stream] += '\n'
    this.pass(stream, this.pending[stream].length)
  }

  private pass(stream: UnitStream, length: number): void {
    this.log.output(this.unit, this.pending[stream].slice(0, length))
    this.pending[stream] = this.pending[stream].slice(length)
  }
}

interface ProcessRow {
  readonly pid: number
  readonly row: string
}

/** The process and what it started, as `ps` lists them; empty where there is no `ps`. */
function processTree(pid: number): readonly ProcessRow[] {
  const listing = spawnSync('ps', ['-axww', '-o', 'pid,ppid,stat,etime,time,command'], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 64 * 1024 ** 2,
  })
  const rows = (listing.stdout ?? '').split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s/.exec(row)
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), row: row.trimEnd() }] : []
  })
  const tree = rows.filter((entry) => entry.pid === pid)
  for (let index = 0; index < tree.length; index++)
    tree.push(...rows.filter((entry) => entry.parent === tree[index]!.pid))
  return tree
}

function killAll(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // It ended by itself in the meantime.
    }
  }
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(0)} s`
const fileLines = (files: readonly string[]): string => files.map((file) => `  ${file}`).join('\n')

const LOG_TICK_MS = 10_000
/** A `bun test` unit prints its command line (every file) in `ps`; this much of a row is enough to know it. */
const PROCESS_ROW_CHARACTERS = 300
/** How long output that is already on its way may still arrive after the unit was stopped. */
const LAST_OUTPUT_MS = 2_000

export interface UnitProcessResult {
  readonly exitCode: number
  readonly stopped: boolean
  readonly durationMs: number
  /** `Subprocess.resourceUsage().maxRSS`. */
  readonly maxRss: number | undefined
}

export async function runUnitProcess(input: {
  readonly command: readonly string[]
  readonly cwd: string
  readonly env?: Record<string, string | undefined>
  /** Names the unit in every line about it, e.g. `Backend shard 1/6 unit 3/12`. */
  readonly name: string
  /** What the start line says beside the counts, e.g. `tier=core, mode=shared`. */
  readonly about: string
  readonly unit: ShardUnitRun
  readonly log: ShardLog
  /** With one worker nothing else writes: the unit writes to the runner's own streams, which already shows it at once. */
  readonly inherit?: boolean
  readonly tickMs?: number
}): Promise<UnitProcessResult> {
  const { command, cwd, env, name, unit, log } = input
  const files = fileLines(unit.files)
  log.say(
    `=== ${name} started (${input.about}, files=${unit.files.length}, estimated ${seconds(unit.estimatedMs)}, limit ${seconds(unit.limitMs)}) ===\n${files}`,
  )
  const startedAt = performance.now()
  const streams = input.inherit === true ? 'inherit' : 'pipe'
  const child = Bun.spawn([...command], {
    cwd,
    ...(env ? { env: env as Record<string, string> } : {}),
    ...(input.inherit === true ? { stdin: 'inherit' as const } : {}),
    stdout: streams,
    stderr: streams,
  })
  const output = new UnitOutput(name, log)
  const readers: { cancel(): Promise<void> }[] = []
  const read = async (stream: UnitStream): Promise<void> => {
    const source = child[stream]
    if (!(source instanceof ReadableStream)) return
    const reader = source.getReader()
    readers.push(reader)
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      output.push(stream, decoder.decode(value, { stream: true }))
    }
    output.push(stream, decoder.decode())
  }
  // The unit ends when its output does, not only its process: a program a test left behind can hold the output open. The
  // limit covers that too.
  const ended = Promise.all([child.exited, read('stdout'), read('stderr')])
  const ticking = setInterval(() => output.tick(), input.tickMs ?? LOG_TICK_MS)
  let limit: ReturnType<typeof setTimeout> | undefined
  const reached = new Promise<'limit'>((resolve) => {
    limit = setTimeout(() => resolve('limit'), unit.limitMs)
  })
  try {
    const stopped = (await Promise.race([ended, reached])) === 'limit'
    if (stopped) {
      const tree = processTree(child.pid)
      const standing =
        child.exitCode === null && child.signalCode === null
          ? 'its bun test process was still running'
          : `its bun test process had already ended (exit code ${child.exitCode}, signal ${child.signalCode}), but a program it started still holds its output open${tree.length === 0 ? '; that program was not found and was not stopped' : ''}`
      killAll(tree.map((entry) => entry.pid))
      child.kill('SIGKILL')
      await Promise.race([ended, Bun.sleep(LAST_OUTPUT_MS)])
      await Promise.all(readers.map((reader) => reader.cancel().catch(() => undefined)))
      output.end()
      // Shown on the summary page of the run, where a red step otherwise says only its exit code.
      if (process.env.GITHUB_ACTIONS === 'true')
        log.say(
          `::error title=${name} stopped at its time limit of ${seconds(unit.limitMs)}::${standing}. Its files:%0A${unit.files.join('%0A')}`,
        )
      const processes = tree.map((entry) => `  ${entry.row.slice(0, PROCESS_ROW_CHARACTERS)}`)
      log.say(
        [
          `=== ${name} STOPPED at its time limit of ${seconds(unit.limitMs)} (estimated ${seconds(unit.estimatedMs)}): ${standing}. The shard fails. ===`,
          'The files of the unit; the output above shows which of them had finished:',
          files,
          'Its processes at that moment:',
          processes.length === 0 ? '  (none listed)' : processes.join('\n'),
        ].join('\n'),
      )
    }
    output.end()
    return {
      exitCode: stopped ? UNIT_STOPPED_EXIT_CODE : await child.exited,
      stopped,
      durationMs: performance.now() - startedAt,
      maxRss: child.resourceUsage()?.maxRSS,
    }
  } finally {
    clearTimeout(limit)
    clearInterval(ticking)
  }
}
