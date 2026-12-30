// The release-upgrade verifier runs two cases side by side, and each starts real daemons on ports it picked
// itself. A port was drawn, let go and bound by the daemon only at the end of its start, so two cases could be
// given one number; "ready" was any answer on that port. Such a case works in its neighbour's home and blames
// the release: a 404 for its own task, ECONNREFUSED, or "Old daemon exited". Nightlies 49867904822,
// 51362660240 and 52124448081 fit this; the collision itself was not seen there, because no port and no
// daemon log had been kept.
// A small stand-in program plays the released binary; no release is downloaded.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { startOldDaemon } from '../../../scripts/release-upgrade/lib/daemon'
import type { OldDaemon } from '../../../scripts/release-upgrade/lib/daemon'
import type { BinaryEvidence } from '../../../scripts/release-upgrade/lib/binaries'
import { readRegistry, REPO_ROOT, sha256 } from '../../../scripts/release-upgrade/lib/io'
import { executableName, nativePlatform } from '../../../scripts/release-upgrade/lib/model'
import type { ReleaseEntry } from '../../../scripts/release-upgrade/lib/model'
import { verifyCase } from '../../../scripts/release-upgrade/verify'

const platform = nativePlatform()
const release = readRegistry().releases.find((r) => r.tag === 'v0.18.10')!

let root: string
let running: OldDaemon[]
let neighbours: { stop(force?: boolean): unknown }[]
let nextPorts: number[]
let drawn: { mockRestore(): void }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aw-upgrade-ports-'))
  running = []
  neighbours = []
  nextPorts = []
  // What the system answers to "give me a free port", in the order a test wants it: one answer per
  // server, because listening asks for the address as well.
  const address = Server.prototype.address
  const answers = new WeakMap<Server, number>()
  drawn = spyOn(Server.prototype, 'address').mockImplementation(function (this: Server) {
    const port = answers.get(this) ?? nextPorts.shift()
    if (port === undefined) return address.call(this)
    answers.set(this, port)
    return { port, address: '127.0.0.1', family: 'IPv4' }
  })
  // The runtime adapter is compiled on first use; no stand-in ever starts it.
  const source = join(REPO_ROOT, 'scripts/release-upgrade/lib/runtime-shim.ts')
  const shim = join(root, 'cache/runtime-shim', platform, sha256(readFileSync(source)))
  mkdirSync(shim, { recursive: true })
  writeFileSync(join(shim, process.platform === 'win32' ? 'opencode.exe' : 'opencode'), '')
  writeFileSync(join(root, 'stub'), '')
})
afterEach(async () => {
  drawn.mockRestore()
  for (const daemon of running) await daemon.stop()
  for (const neighbour of neighbours) await neighbour.stop(true)
  rmSync(root, { recursive: true, force: true })
})

/** A program with the outside of a daemon: works for a while, binds, says so, answers `/health`. */
function standIn(options: { bindsAfterMs?: number; api?: string } = {}): {
  binary: BinaryEvidence
  release: ReleaseEntry
} {
  const text = `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs'
const home = process.env.AGENT_WORKFLOW_HOME
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
if (!existsSync(home + '/token')) writeFileSync(home + '/token', 'token of ' + home)
await Bun.sleep(${options.bindsAfterMs ?? 0})
try {
  Bun.serve({ port, hostname: '127.0.0.1', fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/health') return Response.json({ ok: true })
    if (path === '/home') return new Response(home)
    ${options.api ?? "return Response.json({ code: 'not-found' }, { status: 404 })"}
  } })
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
console.log('INFO  [daemon] listening url=http://127.0.0.1:' + port + '/')
`
  const digest = sha256(text)
  const directory = join(root, 'cache/binaries', platform, digest)
  const path = join(directory, executableName(platform))
  mkdirSync(directory, { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, 0o755)
  const source = { ...Object.values(release.binaries)[0]!, sha256: digest }
  return {
    binary: {
      path,
      tag: release.tag,
      commit: release.commit,
      platform,
      kind: source.kind,
      evidenceLevel: source.evidenceLevel,
      sha256: digest,
      verification: 'registry-sha256',
    },
    release: { ...release, binaries: { [platform]: source } },
  }
}

/** Starts a stand-in in a home that has been started before, as every start of a case but the first. */
async function start(
  name: string,
  program = standIn(),
  startupTimeoutMs = 20_000,
): Promise<OldDaemon> {
  const home = join(root, name)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'token'), `token of ${home}`)
  const daemon = await startOldDaemon({
    home,
    ...program,
    stubPath: join(root, 'stub'),
    cacheDir: join(root, 'cache'),
    startupTimeoutMs,
  })
  running.push(daemon)
  return daemon
}

/** The home of the daemon that answers where this one is said to be. */
const homeBehind = async (daemon: OldDaemon) => (await fetch(`${daemon.baseUrl}/home`)).text()
const logOf = (name: string) => readFileSync(join(root, name, 'release-upgrade-daemon.log'), 'utf8')

/** A daemon of somebody else: healthy, and on a port of its own. */
function neighbour(): number {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) =>
      new URL(request.url).pathname === '/health'
        ? Response.json({ ok: true })
        : new Response('the neighbour'),
  })
  neighbours.push(server)
  return server.port!
}
async function freeNumber(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const port = server.port!
  await server.stop(true)
  return port
}

describe('ports of the release-upgrade daemons', () => {
  test('a number given to one daemon is not given to a second one before the first has ended', async () => {
    const port = await freeNumber()
    nextPorts = [port, port]
    const [slow, quick] = await Promise.all([
      start('slow', standIn({ bindsAfterMs: 1_500 })),
      start('quick'),
    ])
    expect(await homeBehind(slow)).toBe(slow.home)
    expect(await homeBehind(quick)).toBe(quick.home)
    // Held from the draw on: neither had to find out by failing to bind.
    expect(logOf('slow') + logOf('quick')).not.toContain('in use')

    const holder = [slow, quick].find((daemon) => daemon.baseUrl.endsWith(`:${port}`))!
    await holder.stop()
    nextPorts = [port]
    expect((await start('later')).baseUrl).toBe(`http://127.0.0.1:${port}`)
  }, 30_000)

  test('an answer of another process is not readiness: the daemon starts again on a free port', async () => {
    const foreign = neighbour()
    nextPorts = [foreign]
    const daemon = await start('home', standIn({ bindsAfterMs: 600 }))
    expect(await homeBehind(daemon)).toBe(daemon.home)
    const starts = logOf('home').match(/^\[release-upgrade\].*$/gm)!
    expect(starts).toEqual([
      expect.stringMatching(new RegExp(`^.* v0\\.18\\.10 pid=\\d+ port=${foreign} start=1/3$`)),
      expect.stringMatching(
        new RegExp(`^.* v0\\.18\\.10 pid=\\d+ port=${new URL(daemon.baseUrl).port} start=2/3$`),
      ),
    ])
  }, 30_000)

  test('three taken ports end the start with an error that says so', async () => {
    const taken = [neighbour(), neighbour(), neighbour()]
    nextPorts = [...taken]
    const error = await start('home', standIn({ bindsAfterMs: 600 })).then(
      () => null,
      (reason: Error) => reason,
    )
    expect(error?.message).toStartWith(
      `Not a failure of the release: 3 starts, and another process had the port each time (${taken.join(', ')}). ` +
        `Last start: Port ${taken[2]} belongs to another process (it answered /health as a daemon does): ` +
        `the own daemon could not bind it and exited with code 1; see ${join(root, 'home', 'release-upgrade-daemon.log')}\n`,
    )
  }, 30_000)

  test('a start that times out says whether something else answered, ends its child and gives its number back', async () => {
    const foreign = neighbour()
    nextPorts = [foreign]
    // The stand-in is still at work when the limit runs out: only the neighbour answers on the port.
    await expect(start('home', standIn({ bindsAfterMs: 60_000 }), 500)).rejects.toThrow(
      `Daemon readiness timed out on port ${foreign}; /health was answered there, ` +
        'but this daemon never wrote that it is listening; see ',
    )
    // The child of the failed start is ended, not left behind.
    const pid = Number(/ pid=(\d+) /.exec(logOf('home'))![1])
    expect(() => process.kill(pid, 0)).toThrow()

    await neighbours.pop()!.stop(true)
    nextPorts = [foreign]
    expect((await start('later')).baseUrl).toBe(`http://127.0.0.1:${foreign}`)

    // Nobody answers on the port: the message must not send the reader after another process.
    const silent = await freeNumber()
    nextPorts = [silent]
    const quiet = await start('quiet', standIn({ bindsAfterMs: 60_000 }), 500).then(
      () => null,
      (reason: Error) => reason,
    )
    expect(quiet?.message).toStartWith(`Daemon readiness timed out on port ${silent}; see `)
  }, 30_000)

  test('a daemon that ends for its own reason is not started again', async () => {
    const program = standIn({ bindsAfterMs: 0 })
    writeFileSync(program.binary.path, `#!${process.execPath}\nconsole.error('no');process.exit(4)`)
    const port = await freeNumber()
    nextPorts = [port]
    await expect(start('home', program)).rejects.toThrow(
      `Daemon exited before readiness on port ${port}: exited with code 4; see `,
    )
    expect(logOf('home').match(/^\[release-upgrade\]/gm)).toHaveLength(1)
  }, 30_000)
})

describe('what a failed case says about its daemon', () => {
  async function failedCase(api?: string): Promise<{ reason: string; log: string }> {
    const program = standIn({ api })
    const result = await verifyCase({
      release: program.release,
      variant: 'sqlite',
      candidate: program.binary,
      protocol: program.release,
      candidateHead: null,
      directOpen: false,
      chain: [],
      binaryOptions: { allowTagBuild: false, cacheDir: join(root, 'cache') },
      stubPath: join(root, 'stub'),
      refuses: false,
    })
    expect(result.status).toBe('failed')
    const path = /see (\S+release-upgrade-daemon\.log)/.exec(result.reason!)?.[1]
    if (!path) throw new Error(`No daemon log is named: ${result.reason}`)
    const log = readFileSync(path, 'utf8')
    rmSync(dirname(path), { recursive: true, force: true })
    return { reason: result.reason!, log }
  }

  test('its port, its exit code and the end of its log when it ended by itself', async () => {
    const { reason, log } = await failedCase("console.error('out of luck'); process.exit(7)")
    const port = / port=(\d+) /.exec(log)![1]
    expect(reason).toMatch(
      new RegExp(`Daemon v0\\.18\\.10 \\(pid \\d+\\) on port ${port} had exited with code 7; see `),
    )
    expect(reason).toEndWith('out of luck\n')
  }, 30_000)

  test('its port and that it still runs when a request failed', async () => {
    const { reason, log } = await failedCase()
    const port = / port=(\d+) /.exec(log)![1]
    expect(reason).toContain('HTTP 404')
    expect(reason).toMatch(new RegExp(`on port ${port} is still running; see `))
  }, 30_000)

  test('the candidate half of a case says the same', () => {
    const verify = readFileSync(join(REPO_ROOT, 'scripts/release-upgrade/verify.ts'), 'utf8')
    expect(verify).toContain(
      'result.reason = daemon ? await daemon.describeFailure(message) : message',
    )
  })
})

describe('daemon logs of failed cases as an artifact', () => {
  const script = join(REPO_ROOT, '.github/scripts/release-upgrade-failed-logs.ts')

  test('the collector takes the end of the daemon logs, only of homes no good case claims', () => {
    const homes = join(root, 'tmp')
    const home = (name: string, files: Record<string, string>) => {
      mkdirSync(join(homes, name), { recursive: true })
      for (const [file, text] of Object.entries(files)) writeFileSync(join(homes, name, file), text)
      return join(homes, name)
    }
    const passed = home('aw-release-upgrade-home-passed', { 'release-upgrade-daemon.log': 'no' })
    const expected = home('aw-release-upgrade-home-expected', {
      'release-upgrade-candidate.log': 'no',
    })
    // RFC-749: this case unpacked its home from the backup of another one.
    const unpacked = home('aw-release-upgrade-home-unpacked', {
      'release-upgrade-daemon.log': 'no',
    })
    const madeIn = home('aw-release-upgrade-home-backed-up', { 'release-upgrade-daemon.log': 'no' })
    const failed = home('aw-release-upgrade-home-failed', {
      'release-upgrade-daemon.log': 'old daemon',
      'release-upgrade-candidate.log': `${'x'.repeat(2 * 1024 * 1024)}the end`,
      'release-upgrade-api-before.json': 'no',
      'db.sqlite': 'no',
      token: 'no',
    })
    // It failed while its old home was made: the summary has no home for it.
    home('aw-release-upgrade-home-unclaimed', { 'release-upgrade-daemon.log': 'seeding' })
    home('another-folder', { 'release-upgrade-daemon.log': 'no' })
    const summary = join(root, 'summary.json')
    writeFileSync(
      summary,
      JSON.stringify({
        results: [
          { status: 'passed', home: passed },
          { status: 'expected-failure', home: expected },
          { status: 'passed', home: unpacked, madeIn },
          { status: 'failed', home: failed },
          { status: 'failed' },
          { status: 'skipped' },
        ],
      }),
    )
    const out = join(root, 'out')
    const run = Bun.spawnSync([process.execPath, script, '--summary', summary, '--out', out], {
      env: { ...process.env, TMPDIR: homes, TMP: homes, TEMP: homes },
    })
    expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: '' })
    const files = readdirSync(out, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.includes('.'))
      .map((name) => name.replaceAll('\\', '/'))
      .sort()
    expect(files).toEqual([
      'aw-release-upgrade-home-failed/release-upgrade-candidate.log',
      'aw-release-upgrade-home-failed/release-upgrade-daemon.log',
      'aw-release-upgrade-home-unclaimed/release-upgrade-daemon.log',
    ])
    const candidate = readFileSync(join(out, files[0]!), 'utf8')
    expect(candidate).toHaveLength(1024 * 1024)
    expect(candidate).toEndWith('the end')
  }, 30_000)

  test('nightly and release gate collect and upload them after a failure', () => {
    interface Step {
      if?: string
      uses?: string
      run?: string
      with?: Record<string, unknown>
    }
    for (const [file, job] of [
      ['release-upgrade-nightly.yml', 'verify'],
      ['release.yml', 'upgrade-gate'],
    ] as const) {
      const workflow = parseYaml(
        readFileSync(join(REPO_ROOT, '.github/workflows', file), 'utf8'),
      ) as { jobs: Record<string, { steps: Step[] }> }
      const steps = workflow.jobs[job]!.steps
      const verify = steps.findIndex((s) =>
        s.run?.includes('bun scripts/release-upgrade/verify.ts'),
      )
      const collect = steps.findIndex((s) => s.run?.includes('release-upgrade-failed-logs.ts'))
      const upload = steps.findIndex((s) => s.with?.path === 'release-upgrade-failed-logs')
      expect({ file, order: verify >= 0 && verify < collect && collect < upload }).toEqual({
        file,
        order: true,
      })
      expect(steps[collect]!.run).toBe(
        'bun .github/scripts/release-upgrade-failed-logs.ts --summary release-upgrade-summary.json --out release-upgrade-failed-logs',
      )
      expect(steps[verify]!.run).toContain('--summary release-upgrade-summary.json')
      for (const step of [collect, upload]) expect(steps[step]!.if).toBe('failure() || cancelled()')
      expect(steps[upload]!.uses).toStartWith('actions/upload-artifact@')
      expect(existsSync(script)).toBe(true)
    }
  })
})
