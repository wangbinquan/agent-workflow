// RFC-734 step 5 — what a repeated repository preparation takes back before it starts (RFC-287, `reclaimStalePrepArtifacts`).
//
// A daemon that dies between creating the worktree and filling in the task row leaves `{appHome}/worktrees/{slug}/{task}` and the
// branch `agent-workflow/{task}` in the mirror. Both names follow from the task's id, so every later attempt would meet them.
// The reclaim looks in the mirrors the task was launched from. RFC-734 hands it the two ids of the task the preparation has
// read, where it used to decode the task's stored source for them. Only source-text checks looked at this function
// (`rfc287-t13-deferred-prep` F3 to F6); this file runs it on real repositories, with the task read as the preparation reads it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createRepoGroup } from '@/modules/source-control/application/repositoryGroups'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { composeRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { getTask } from '@/modules/task-execution/infrastructure/taskDetailRead'
import { createLogger } from '@/platform/logging/logger'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { repoGroupNodesFromAttachments } from './helpers/repoGroupFixture'
import { withLocalRepositoryPreparation } from './helpers/sourceControlTaskPorts'

const TASK = '01JR734RECLAIMTASK00000000'
const NEIGHBOUR = '01JR734RECLAIMNEIGHBOUR000'
const WORKFLOW = '01JR734RECLAIMWORKFLOW0000'

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(
    ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, stdout: 'pipe', stderr: 'pipe' },
  )
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`)
  return run.stdout.toString().trim()
}

describeEachProvider('RFC-734 the leftovers of an earlier preparation', (harness) => {
  let root = ''
  let appHome = ''

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rfc734-reclaim-')))
    appHome = join(root, 'home')
    mkdirSync(join(appHome, 'worktrees'), { recursive: true })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const leaf = (mirror: string) => join(appHome, 'worktrees', mirror, TASK)
  const branches = (mirror: string) =>
    git(join(root, mirror), 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')
  const worktrees = (mirror: string) =>
    git(join(root, mirror), 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree ')).length

  /** A mirror with what a preparation of TASK left behind: a worktree on its branch, the branch of a second mount, a neighbour's. */
  async function mirrorWithLeftovers(id: string): Promise<string> {
    const path = join(root, id)
    mkdirSync(path)
    git(path, 'init', '-q', '-b', 'main')
    writeFileSync(join(path, 'README.md'), id)
    git(path, 'add', '.')
    git(path, 'commit', '-q', '-m', 'first')
    git(path, 'worktree', 'add', '-q', '-b', `agent-workflow/${TASK}`, leaf(id))
    git(path, 'branch', `agent-workflow/${TASK}-2`)
    git(path, 'branch', `agent-workflow/${NEIGHBOUR}`)
    await insertOne(harness.db, tablesOf(harness.db).cachedRepos, {
      id,
      urlHash: `h_${id}`,
      urlRedacted: `https://git.example.invalid/${id}.git`,
      localPath: path,
      defaultBranch: 'main',
      lastFetchedAt: 1,
      createdAt: 1,
    })
    return id
  }

  /** Runs the reclaim as the retried preparation does: on the task its detail read gives, through the preparation binding. */
  async function reclaim(source: { cachedRepoId?: string; repoGroupId?: string }): Promise<void> {
    const { db } = harness
    await workflowFixture(db, {
      id: WORKFLOW,
      name: 'w',
      definition: '{}',
      createdAt: 1,
      updatedAt: 1,
    })
    await taskFixture(db, {
      id: TASK,
      workflowId: WORKFLOW,
      workflowSnapshot: { $schema_version: 3, nodes: [], edges: [] },
      repoPath: '',
      worktreePath: '',
      baseBranch: 'main',
      branch: '',
      status: 'pending',
      inputs: {},
      startedAt: 1,
      ...source,
    })
    const task = await getTask({ db, createWorkflowExecutionQueries }, TASK)
    if (task === null) throw new Error('the task is not there')
    await composeRepositoryPreparation(
      withLocalRepositoryPreparation({ db, appHome }),
    ).reclaimStalePreparation(task, createLogger('rfc734'))
  }

  const CLEAN = ['agent-workflow/' + NEIGHBOUR, 'main']
  const LEFT = [
    `agent-workflow/${NEIGHBOUR}`,
    `agent-workflow/${TASK}`,
    `agent-workflow/${TASK}-2`,
    'main',
  ]

  test('of a task on one repository: folder, registration and branches go, in that mirror only', async () => {
    const own = await mirrorWithLeftovers('01JR734MIRRORONE0000000000')
    const other = await mirrorWithLeftovers('01JR734MIRROROTHER00000000')
    expect([branches(own), worktrees(own)]).toEqual([LEFT, 2])
    await reclaim({ cachedRepoId: own })
    expect([existsSync(leaf(own)), branches(own), worktrees(own)]).toEqual([false, CLEAN, 1])
    // Another repository's mirror is not looked at: the task was not launched from it. (Folders are found by the task's id.)
    expect(branches(other)).toEqual(LEFT)
    // What the reclaim is for: the next attempt creates the same names.
    git(join(root, own), 'worktree', 'add', '-q', '-b', `agent-workflow/${TASK}`, leaf(own))
  })

  test('of a task on a repository group: every member’s mirror, and no other', async () => {
    const { db } = harness
    const members = [
      await mirrorWithLeftovers('01JR734MIRRORMEMBER1000000'),
      await mirrorWithLeftovers('01JR734MIRRORMEMBER2000000'),
    ]
    const other = await mirrorWithLeftovers('01JR734MIRROROUTSIDE000000')
    const group = await createRepoGroup(
      { store: composeRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)) },
      {
        name: 'rfc734',
        description: '',
        nodes: repoGroupNodesFromAttachments(
          members.map((cachedRepoId, index) => ({
            kind: 'repo' as const,
            cachedRepoId,
            ref: '',
            subdir: '',
            mountPath: `r${index}`,
            readonly: false,
          })),
        ),
      },
      null,
    )
    await reclaim({ repoGroupId: group.id })
    for (const member of members)
      expect([existsSync(leaf(member)), branches(member), worktrees(member)]).toEqual([
        false,
        CLEAN,
        1,
      ])
    expect(branches(other)).toEqual(LEFT)
  })
})
