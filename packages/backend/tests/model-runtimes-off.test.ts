// A backend test that composes the daemon and leaves the runtime at its default starts `opencode` from the search path. On a
// developer's machine that was the real program with the developer's account: three files opened sessions with it (found
// 2026-12-23). The shared setup puts a refusing stand-in before an installed one.

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { REFUSED_MODEL_RUNTIMES, withoutInstalledModelRuntimes } from './helpers/modelRuntimesOff'

const SYSTEM_PATH = '/usr/bin:/bin'

/** A folder with a program of that name which answers `--version` and leaves a mark when it is asked for anything else. */
function installed(name: string): { readonly dir: string; readonly mark: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aw-model-runtime-'))
  const mark = join(dir, 'started')
  const program = join(dir, name)
  writeFileSync(
    program,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "9.8.7"; exit 0; fi\necho "$@" > "${mark}"\n`,
  )
  chmodSync(program, 0o755)
  return { dir, mark }
}

async function run(name: string, args: readonly string[], path: string) {
  const program = Bun.which(name, { PATH: path })
  if (program === null) return { code: null, out: '', err: '' }
  const child = Bun.spawn([program, ...args], {
    env: { PATH: path },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, out: out.trim(), err: err.trim() }
}

describe('model runtimes installed on the machine', () => {
  for (const name of ['opencode', 'claude']) {
    test(`${name}: its version may be asked, a session is refused and never reaches it`, async () => {
      const program = installed(name)
      try {
        const installedPath = `${program.dir}${delimiter}${SYSTEM_PATH}`
        const path = withoutInstalledModelRuntimes(installedPath)
        if (process.platform === 'win32') {
          // Windows starts programs by extension; the stand-in is a shell script, so the path is left alone there.
          expect(path).toBe(installedPath)
          return
        }
        expect(path.split(delimiter)[0]).toBe(REFUSED_MODEL_RUNTIMES)

        expect(await run(name, ['--version'], path)).toEqual({ code: 0, out: '9.8.7', err: '' })
        const refused = await run(name, ['run', 'hello'], path)
        expect(refused.code).toBe(97)
        expect(refused.err).toContain(`${name}: refused`)
        expect(existsSync(program.mark)).toBe(false)

        // Asked again in the same process, the path stays as it is.
        expect(withoutInstalledModelRuntimes(path)).toBe(path)
        // Positive control: without the stand-in the program is reached.
        await run(name, ['run', 'hello'], installedPath)
        expect(existsSync(program.mark)).toBe(true)
      } finally {
        rmSync(program.dir, { recursive: true, force: true })
      }
    })
  }

  test('a machine without one keeps its path, so a missing program is still missing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'aw-model-runtime-'))
    try {
      expect(withoutInstalledModelRuntimes(empty)).toBe(empty)
      expect((await run('opencode', ['run'], empty)).code).toBeNull()
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  test('this very process runs behind the stand-in when such a program is installed', () => {
    const path = process.env.PATH ?? ''
    expect(withoutInstalledModelRuntimes(path)).toBe(path)
  })
})
