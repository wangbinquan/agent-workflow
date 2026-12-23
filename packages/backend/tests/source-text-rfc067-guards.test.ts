// RFC-067 — the author a task commits as. What a run's environment carries and what the launch stores has behaviour tests
// (`runtime-opencode-golden`, `task-start-git-identity`, `rfc370-task-script-family`; RFC-735 broke each place and they
// turned red). Two things only show in the source:
//   - six more places hand the task's identity on, the automatic commit and the agent that words its message among them;
//   - nobody writes `[user]` into a git configuration. `git config` inside a worktree writes the repository's shared
//     `.git/config`, so two tasks on one repository would overwrite each other's author (design.md §7).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { backendUnits } from './architecture/census'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const BACKEND = resolve(import.meta.dir, '..')
const IDENTITY = ['gitUserName: task.gitUserName,', 'gitUserEmail: task.gitUserEmail,']
const DISPATCH = {
  shard: { at: 'agent-single/runFanoutShard.ts', says: IDENTITY },
  aggregator: { at: 'agent-single/runFanoutAggregator.ts', says: IDENTITY },
  workgroupTurn: { at: 'agent-single/runWorkgroupHost.ts', says: IDENTITY },
  mergeAgent: { at: 'shared/resolveMergeConflicts.ts', says: IDENTITY },
  // Twice in one file: for the agent that words the commit message, and for the commit (whose author commit-push-runner reads).
  automaticCommit: {
    at: 'commit-push/runCommitPush.ts',
    times: Object.fromEntries(IDENTITY.map((line) => [line, 2])),
  },
} satisfies Record<string, PlacedLock>

/** `git config [--flag …] user.name|email` as an argument list; `-c user.name=…` lasts for one command and is fine. */
const writesAuthor = (text: string): boolean =>
  /['"]config['"]\s*,(?:\s*['"]--?[\w-]+['"]\s*,)*\s*['"]user\.(?:name|email)/.test(text)

describe('RFC-067 — the author of a task', () => {
  test('every other place hands the identity of the task on', () => {
    const read = (path: string) =>
      readFileSync(resolve(BACKEND, 'src/modules/task-execution/engine/node', path), 'utf-8')
    expect(brokenPlaces(read, DISPATCH)).toEqual([])
  })

  test('no production source writes an author into a git configuration', () => {
    const units = backendUnits(resolve(BACKEND, '../..'))
    expect(units.length).toBeGreaterThanOrEqual(2000)
    expect(units.filter((unit) => writesAuthor(unit.text)).map((unit) => unit.path)).toEqual([])
  })

  test('negative control: a dropped identity and a written author are seen', () => {
    expect(blindClauses(DISPATCH)).toEqual([])
    expect(writesAuthor("await runGit(worktreePath, ['config', 'user.name', name])")).toBe(true)
    expect(writesAuthor("git.run(['config', '--local', 'user.email', email])")).toBe(true)
    expect(writesAuthor("await runGit(path, ['-c', `user.name=${name}`, 'commit'])")).toBe(false)
  })
})
