// RFC-717 — fixtures for the archive member tests: a git mirror with task worktrees carrying in-flight work, task rows
// that point at them, and a SQLite source home (pointer + in-memory database) whose backup captures them.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { createInMemoryDb } from './sqliteDatabase'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { taskFixture, workflowFixture } from './model'
import { runTestGit } from './testGit'

export const git = (cwd: string, args: readonly string[]) => runTestGit(args, 30_000, { cwd })

/** A mirror repository (main: `file.txt`) under `root/repo`. */
export async function mirrorRepository(root: string): Promise<string> {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  await git(repoPath, ['init', '-b', 'main'])
  await git(repoPath, ['config', 'user.email', 't@t'])
  await git(repoPath, ['config', 'user.name', 't'])
  writeFileSync(join(repoPath, 'file.txt'), 'base\n')
  await git(repoPath, ['add', '.'])
  await git(repoPath, ['commit', '-m', 'init'])
  return repoPath
}

/** A task worktree on its own branch with in-flight work (modified tracked file, untracked files, a 0755 script). */
export async function taskWorktree(
  root: string,
  repoPath: string,
  taskId: string,
  content = 'MODIFIED\n',
): Promise<{ readonly branch: string; readonly path: string }> {
  const branch = `agent-workflow/${taskId}`
  const path = join(root, 'worktrees', taskId)
  mkdirSync(join(root, 'worktrees'), { recursive: true })
  await git(repoPath, ['worktree', 'add', '-b', branch, path])
  writeFileSync(join(path, 'file.txt'), content)
  writeFileSync(join(path, 'untracked.txt'), `NEW ${taskId}\n`)
  mkdirSync(join(path, 'data'), { recursive: true })
  for (let i = 0; i < 8; i++) writeFileSync(join(path, 'data', `f${i}.txt`), `${taskId} ${i}\n`)
  mkdirSync(join(path, 'bin'), { recursive: true })
  writeFileSync(join(path, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(join(path, 'bin', 'run.sh'), 0o755)
  return { branch, path }
}

export async function seedTask(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly status: string
    readonly repoPath: string
    readonly worktreePath: string
    readonly branch: string
    readonly workflowId?: string
  },
): Promise<void> {
  await taskFixture(db, {
    id: input.id,
    name: `task ${input.id.slice(-2)}`,
    workflowId: input.workflowId ?? 'rfc717-workflow',
    workflowSnapshot: '{}',
    repoPath: input.repoPath,
    worktreePath: input.worktreePath,
    baseBranch: 'main',
    branch: input.branch,
    status: input.status as never,
    inputs: '{}',
    startedAt: 0,
  })
}

export async function seedWorkflow(db: PersistenceDb, id = 'rfc717-workflow'): Promise<void> {
  await workflowFixture(db, {
    id,
    name: `Workflow ${id}`,
    definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
  })
}

/** A SQLite source home: an in-memory database whose active generation a pointer v2 names. */
export function sqliteSourceHome(appHome: string) {
  mkdirSync(appHome, { recursive: true })
  const db = createInMemoryDb()
  const { generation_id: generationId } = db.$client
    .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
    .get() as { generation_id: string }
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
      contractDigest: persistenceHead().contract.contract.digest,
      planDigest: persistenceHead().sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  return db
}

/** `git worktree list --porcelain` paths of a mirror. */
export async function worktreeList(repoPath: string): Promise<string[]> {
  return (await git(repoPath, ['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
}
