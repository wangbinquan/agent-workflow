// RFC-066 / RFC-130 — a task may hold several repositories. Every isolated worktree is made for all of them, and an agent is
// told all of them. No behaviour test runs an agent in a task with more than one repository: RFC-735 cut each list below down
// to its first repository and twelve test files on multi-repository tasks stayed green, so these places are read from the
// source.
//
// What this file no longer says has a behaviour test that turns red when the wiring is broken (RFC-735 tried each): the git
// wrapper compares every writable repository (`rfc413-port-bindings`), the task's diff joins the repositories under their
// headers (`task-diff-multi-repo`), a resume checks and resets the worktrees (`rfc098-snapshot-pin`,
// `scheduler-audit-s02-multirepo-retry-rollback-noop`), an agent starts in its isolated worktree
// (`opencode-spawn-pwd-env`).

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

/** From the property of the ports object to the next one. */
const ISOLATION: PlacedLock['within'] = ['createIsoUnderLock: (isoKeyRunId', 'persistIsoBase:']

const PLACES = {
  agentIsolation: {
    at: 'composition/agentNodeExecution.ts',
    within: ISOLATION,
    says: ['canonRepos: state.repos,'],
  },
  scriptIsolation: {
    at: 'composition/scriptNodeExecution.ts',
    within: ISOLATION,
    says: ['canonRepos: state.repos,'],
  },
  childCallIsolation: {
    at: 'composition/childCallNodeExecution.ts',
    within: ISOLATION,
    says: ['canonRepos: state.repos,'],
  },
  wrapperIsolation: {
    at: 'engine/kernel/wrapperIsolation.ts',
    within: ['const handle = await createIsoUnderLock({', '\n  })'],
    says: ['canonRepos: ports.repos,'],
  },
  // What `{{__repos__}}`, `{{__repo_names__}}` and `{{__repo_count__}}` say: the worktrees of this run, never the task's own.
  singleNodePrompt: {
    at: 'engine/node/agent-single/runAgentSingleNode.ts',
    within: ['templateMeta: {', '})),'],
    says: ['repos: isoHandle.repos.map('],
  },
  shardPrompt: {
    at: 'engine/node/agent-single/runFanoutShard.ts',
    within: ['templateMeta: {', '})),'],
    says: ['repos: iso.repos.map('],
  },
  aggregatorPrompt: {
    at: 'engine/node/agent-single/runFanoutAggregator.ts',
    within: ['templateMeta: {', '})),'],
    says: ['repos: iso.repos.map('],
  },
  workgroupPrompt: {
    at: 'engine/node/agent-single/runWorkgroupHost.ts',
    within: ['templateMeta: {', '})),'],
    says: ['repos: iso.repos.map('],
  },
  // A retry looks whether every repository can go back before it touches one; without `checkOnly` the look is the reset.
  retryBaseline: {
    at: 'infrastructure/taskRouteCommandSession.ts',
    within: ['checkRollbackBaseline: (target, run) =>', 'killRunProcessTree:'],
    says: ['rollbackNodeRunWorktrees(target, run.rollback, { checkOnly: true }, log, git)'],
  },
} satisfies Record<string, PlacedLock>

test('every isolated worktree and every prompt knows all repositories of the task', () => {
  const read = (file: string) =>
    readFileSync(resolve(import.meta.dir, '../src/modules/task-execution', file), 'utf8')
  expect(brokenPlaces(read, PLACES)).toEqual([])
})

test('negative control: a source that breaks a clause is seen', () => {
  expect(blindClauses(PLACES)).toEqual([])
})
