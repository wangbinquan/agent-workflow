// RFC-398 §7.3 nightly: the real start applies the schema history, then the SAME
// strict checks before any daemon business writes, then A1 on that same daemon.
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BuiltRelease } from './build'
import { NATIVE_PREPARED } from './cliCommand'
import { checkNativeHistory } from './nativeChecks'
import { startSourceDaemon, type sourceCli } from './daemon'
import { equal, invariant } from './data'
import { epochOperations } from './upgrade'

interface Event {
  point: string
  pid: number
  parent: number
}

async function reached(
  hooks: string,
  point: string,
  child: ReturnType<typeof sourceCli>,
): Promise<Event[]> {
  return new Promise((resolve, reject) => {
    let settled = false
    const watcher = watch(hooks, inspect)
    // macOS may notify before the append completes; no busy polling of a child.
    const fallback = setInterval(inspect, 200)
    const deadline = setTimeout(
      () => finish(new Error(`start barrier ${point} timed out\n${child.output}`)),
      180_000,
    )
    function finish(error: Error | null, events?: Event[]) {
      if (settled) return
      settled = true
      watcher.close()
      clearInterval(fallback)
      clearTimeout(deadline)
      if (error) reject(error)
      else resolve(events!)
    }
    function inspect() {
      try {
        const path = join(hooks, 'events.jsonl')
        if (!existsSync(path)) return
        const events = readFileSync(path, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as Event)
        if (events.some((e) => e.point === point)) finish(null, events)
      } catch (error) {
        finish(error as Error)
      }
    }
    void child.exited.then(
      (code) => finish(new Error(`start exited ${code} before ${point}\n${child.output}`)),
      (error) => finish(error as Error),
    )
    inspect()
  })
}

export async function startUpgradeAndCheck(built: BuiltRelease) {
  const hooks = join(built.home, 'matrix-start-hooks')
  mkdirSync(hooks)
  writeFileSync(join(hooks, 'barriers.json'), JSON.stringify([NATIVE_PREPARED]))
  built.env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE = hooks
  writeFileSync(
    join(built.home, 'bunfig.toml'),
    `preload = [${JSON.stringify(join(import.meta.dir, 'startPreload.ts'))}]\n`,
  )
  const initial = epochOperations(built.home)
  try {
    return await startSourceDaemon(built, {
      cwd: built.home,
      // Only a program run from its source loads the preload.
      forceSource: true,
      async beforeReady(child) {
        try {
          const events = await reached(hooks, NATIVE_PREPARED, child)
          invariant(
            !existsSync(join(built.home, '.daemon.info')),
            'strict checks must precede daemon readiness/writes',
          )
          equal(
            events.filter((e) => e.point === 'delegated'),
            [],
            'native start creates no auto child',
          )
          equal(
            events.find((e) => e.point === NATIVE_PREPARED)!.pid,
            child.process.pid,
            'native history prepared by real start',
          )
          equal(epochOperations(built.home), initial, 'native start creates no conversion')
          checkNativeHistory(built, await built.snapshotTarget())
          console.info(
            `RFC-398 start strict checks passed before daemon writes: ${built.release.tag}/${built.provider}`,
          )
        } finally {
          // Also unblock failures before startSourceDaemon terminates its parent.
          writeFileSync(join(hooks, `${NATIVE_PREPARED}.release`), '')
        }
      },
    })
  } finally {
    delete built.env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
  }
}
