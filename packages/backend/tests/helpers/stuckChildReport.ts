// What a child program was doing when it did not end. A case that waits for a child and reaches its time limit says only
// that it timed out; with these the log also holds the child's command, its output so far, its processes and where they
// wait. The reports only read and print, but they hold the event loop while `ps` and `sample` run: seconds, on macOS.
import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Both `ChildProcess` (node) and `Subprocess` (Bun) have these. Bun types `signalCode` as a signal name or a number,
 * node as a name; `tsc` rejects a `Subprocess` when this says `string | null` (`tsgo` lets it through, so only the
 * nightly parity check saw it).
 */
export interface ObservedChild {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode: string | number | null
}

const TOOL_LIMIT_MS = 5_000
const TREE_PROCESSES = 12
const CALL_GRAPH_CHARACTERS = 8_000
const DIRECTORY_ENTRIES = 80

function toolOutput(command: string, args: readonly string[]): string {
  const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: TOOL_LIMIT_MS })
  if (result.error) return `${command}: ${result.error.message}\n`
  return result.stdout || result.stderr || ''
}

function attempt(read: () => string): string {
  try {
    return read()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** `pid` and what it started, from one `ps` listing (header first). */
export function processTreeRows(
  listing: string,
  pid: number,
): readonly { readonly pid: number; readonly row: string }[] {
  const rows = listing.split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s/.exec(row)
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), row }] : []
  })
  const tree = rows.filter((entry) => entry.pid === pid)
  for (let index = 0; index < tree.length; index++)
    tree.push(...rows.filter((entry) => entry.parent === tree[index]!.pid))
  return tree.map((entry) => ({ pid: entry.pid, row: entry.row.trimEnd() }))
}

function whereItWaits(pid: number): string {
  if (process.platform === 'darwin') {
    const sampled = toolOutput('/usr/bin/sample', [
      String(pid),
      '1',
      '-mayDie',
      '-file',
      '/dev/stdout',
    ])
    const start = sampled.indexOf('Call graph:')
    const end = sampled.indexOf('Total number in stack')
    return (start === -1 ? sampled : sampled.slice(start, end === -1 ? undefined : end)).slice(
      0,
      CALL_GRAPH_CHARACTERS,
    )
  }
  if (process.platform !== 'linux') return ''
  const threads = attempt(() =>
    readdirSync(`/proc/${pid}/task`)
      .map((thread) => {
        const read = (name: string) =>
          attempt(() => readFileSync(`/proc/${pid}/task/${thread}/${name}`, 'utf8').trim())
        return `  thread ${thread} ${read('comm')}: waits in ${read('wchan') || '(running)'}`
      })
      .join('\n'),
  )
  const files = attempt(() =>
    readdirSync(`/proc/${pid}/fd`)
      .map((fd) => `  fd ${fd} -> ${attempt(() => readlinkSync(`/proc/${pid}/fd/${fd}`))}`)
      .join('\n'),
  )
  return `${threads}\n${files}\n`
}

/** How the child stands, and where it and what it started wait. */
export function describeChild(child: ObservedChild): string {
  if (child.pid === undefined) return 'the child has no process id: it was never started'
  const ended = child.exitCode !== null || child.signalCode !== null
  const standing = ended
    ? `process ${child.pid} has ended (exit code ${child.exitCode}, signal ${child.signalCode}); what is missing is the end of its output or the event that reports it`
    : `process ${child.pid} is still running`
  const listing = toolOutput('ps', ['-axww', '-o', 'pid,ppid,stat,etime,time,command'])
  const tree = processTreeRows(listing, child.pid)
  return [
    standing,
    tree.length === 0 ? 'ps does not list it' : (listing.split('\n')[0] ?? ''),
    ...tree
      .slice(0, TREE_PROCESSES)
      .flatMap((entry) => [entry.row, whereItWaits(entry.pid)])
      .filter((text) => text !== ''),
  ].join('\n')
}

/** The entries below `directory` with size and age, so a half-made repository or a left lock file can be seen. */
export function describeDirectory(directory: string): string {
  const lines: string[] = []
  const visit = (path: string, name: string): void => {
    if (lines.length >= DIRECTORY_ENTRIES) return
    const stat = lstatSync(path)
    if (name !== '')
      lines.push(
        `  ${name}${stat.isDirectory() ? '/' : ` ${stat.size} bytes`}, changed ${Math.round((Date.now() - stat.mtimeMs) / 1000)} s ago`,
      )
    if (!stat.isDirectory()) return
    for (const entry of readdirSync(path).sort())
      visit(join(path, entry), name === '' ? entry : `${name}/${entry}`)
  }
  try {
    visit(directory, '')
  } catch (error) {
    lines.push(`  ${error instanceof Error ? error.message : String(error)}`)
  }
  return `${directory}:\n${lines.length === 0 ? '  (empty)' : lines.join('\n')}`
}

/** A stream read as it comes, so what a child wrote is known before it ends. */
export function collectOutput(stream: ReadableStream<Uint8Array>) {
  let text = ''
  let ended = false
  const read = async (): Promise<string> => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true })
    text += decoder.decode()
    ended = true
    return text
  }
  return {
    done: read(),
    describe: (name: string) =>
      `${name} (${ended ? 'ended' : 'still open'}, ${text.length} characters): ${text === '' ? '(nothing)' : text}`,
  }
}

/** Prints one report when the child has not ended after `afterMs`. Call the returned function when it has. */
export function reportWhileStillRunning(input: {
  readonly command: readonly string[]
  readonly cwd: string
  readonly child: ObservedChild
  readonly output: () => string
  readonly afterMs?: number
  readonly write?: (report: string) => void
}): () => void {
  const afterMs = input.afterMs ?? 10_000
  const timer = setTimeout(() => {
    const report = [
      `[stuck child] ${input.command.join(' ')}`,
      `no end after ${afterMs} ms in ${input.cwd}`,
      `output so far: ${input.output() || '(nothing)'}`,
      describeChild(input.child),
      `the directory now: ${describeDirectory(input.cwd)}`,
    ].join('\n')
    ;(input.write ?? console.error)(report)
  }, afterMs)
  return () => clearTimeout(timer)
}

export interface CaseSteps {
  /** Names what the case waits for from now on; `details` is asked only when the report is due. */
  begin(step: string, details?: () => string | Promise<string>): void
}

const DETAILS_LIMIT_MS = 20_000

/**
 * Runs a case that names its steps. When it has not ended after `afterMs`, one report says which steps it went through,
 * which one it is in and what that step has to tell; `afterReport` may then end what the case waits for.
 */
export async function withStepReport<T>(
  options: {
    readonly name: string
    readonly afterMs: number
    readonly afterReport?: () => void
    readonly detailsLimitMs?: number
    readonly write?: (report: string) => void
  },
  work: (steps: CaseSteps) => Promise<T>,
): Promise<T> {
  const startedAt = performance.now()
  const since = () => Math.round(performance.now() - startedAt)
  const steps: string[] = []
  let details: (() => string | Promise<string>) | undefined
  const report = async (): Promise<void> => {
    const told = [
      `[stuck case] ${options.name}: no end after ${since()} ms`,
      ...steps,
      '  (the last one has not ended)',
    ]
    let limit: ReturnType<typeof setTimeout> | undefined
    try {
      if (details)
        told.push(
          await Promise.race([
            Promise.resolve(details()),
            new Promise<string>((resolve) => {
              limit = setTimeout(
                () => resolve('(the details did not come)'),
                options.detailsLimitMs ?? DETAILS_LIMIT_MS,
              )
            }),
          ]),
        )
    } catch (error) {
      told.push(`the details failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(limit)
    }
    ;(options.write ?? console.error)(told.join('\n'))
    options.afterReport?.()
  }
  const timer = setTimeout(() => void report(), options.afterMs)
  try {
    return await work({
      begin(step, tell) {
        steps.push(`  +${since()} ms ${step}`)
        details = tell
      },
    })
  } finally {
    clearTimeout(timer)
  }
}
