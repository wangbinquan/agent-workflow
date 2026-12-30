// RFC-130 T1 — per-node isolated worktree + serial merge-back git primitives.
//
// Locks the util/git.ts primitives that PR-A's scheduler wiring builds on, against
// real temp git repos. Each test asserts a design invariant (design.md refs inline):
//   - snapshotFullState captures untracked (D2) without touching the real index
//   - createIsolatedWorktree makes upstream changes UNSTAGED so plain `git diff`
//     still shows them (D23/D28, `reset --mixed` not `--soft`) + reflects deletions
//   - mergeTreeInMemory: non-overlapping = clean auto-merge, overlapping = conflict (D3)
//   - materializeTree applies add/mod/delete + file↔dir replacement, HEAD unchanged,
//     delta UNSTAGED (§5.3, Codex gate 五/六轮 deletion + blocking-dir handling)
//   - residualConflictMarkers pure oracle; isoRefName distinct base/node refs (D26)

import { resolveSubmoduleParams } from '@/modules/source-control/infrastructure/local/submoduleParams'
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commitTree,
  createIsolatedWorktree,
  isoRefName,
  materializeTree,
  mergeTreeInMemory,
  snapshotFullState,
} from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'
// RFC-586: the marker oracle moved from util/git into the merge-conflict domain file.
import {
  parseConflictManifest,
  residualConflictMarkers,
} from '../src/modules/source-control/domain/mergeConflictResolution'

async function initRepo(seed: Record<string, string> = { 'base.txt': 'base\n' }): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc130-'))
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@e.com'])
  await runGit(dir, ['config', 'user.name', 'T'])
  for (const [p, content] of Object.entries(seed)) {
    const abs = join(dir, p)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  return dir
}
async function head(dir: string): Promise<string> {
  return (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim()
}
async function treeOf(dir: string, rev: string): Promise<string> {
  return (await runGit(dir, ['rev-parse', `${rev}^{tree}`])).stdout.trim()
}
async function show(dir: string, ref: string): Promise<string> {
  return (await runGit(dir, ['show', ref])).stdout
}
async function porcelain(dir: string): Promise<string> {
  return (await runGit(dir, ['status', '--porcelain'])).stdout
}
function freshIsoPath(): string {
  const p = mkdtempSync(join(tmpdir(), 'aw-rfc130-iso-'))
  rmSync(p, { recursive: true, force: true }) // worktree add requires the path to not exist
  return p
}

describe('RFC-130 T1 iso worktree primitives', () => {
  test('snapshotFullState captures tracked mods + untracked, leaves real index untouched (D2)', async () => {
    const repo = await initRepo()
    writeFileSync(join(repo, 'base.txt'), 'modified\n') // tracked mod
    writeFileSync(join(repo, 'new.txt'), 'untracked\n') // untracked add
    const snap = await snapshotFullState(repo)
    expect(await show(repo, `${snap}:base.txt`)).toBe('modified\n')
    expect(await show(repo, `${snap}:new.txt`)).toBe('untracked\n')
    // real worktree/index untouched: new.txt still untracked (temp index was used)
    expect(await porcelain(repo)).toContain('?? new.txt')
    rmSync(repo, { recursive: true, force: true })
  })

  test('createIsolatedWorktree: upstream changes UNSTAGED via plain git diff, untracked stays untracked, deletion reflected (D23/D28)', async () => {
    const repo = await initRepo({ 'base.txt': 'base\n', 'del.txt': 'delete-me\n' })
    const taskBase = await head(repo)
    // simulate accumulated upstream changes in the canonical worktree:
    writeFileSync(join(repo, 'base.txt'), 'upstream-modified\n') // mod
    writeFileSync(join(repo, 'added.txt'), 'upstream-added\n') // untracked add
    rmSync(join(repo, 'del.txt')) // deletion
    const snap = await snapshotFullState(repo)

    const iso = freshIsoPath()
    await createIsolatedWorktree({
      resolveSubmoduleParams,
      repoPath: repo,
      isoPath: iso,
      baseSnapshotCommit: snap,
      taskBaseHead: taskBase,
    })
    // iso working tree == snapshot content
    expect(readFileSync(join(iso, 'base.txt'), 'utf8')).toBe('upstream-modified\n')
    expect(existsSync(join(iso, 'added.txt'))).toBe(true)
    expect(existsSync(join(iso, 'del.txt'))).toBe(false) // net checkout removed it
    // HEAD is the task base (not the snapshot)
    expect(await head(iso)).toBe(taskBase)
    // plain `git diff` (UNSTAGED) shows the mod + deletion — the D28 --mixed guarantee
    const diff = (await runGit(iso, ['diff', '--name-only'])).stdout
    expect(diff).toContain('base.txt')
    expect(diff).toContain('del.txt')
    // added.txt is UNTRACKED in the iso (matches today's shared-worktree model)
    expect(await porcelain(iso)).toContain('?? added.txt')

    await runGit(repo, ['worktree', 'remove', '--force', iso])
    rmSync(repo, { recursive: true, force: true })
  })

  test('mergeTreeInMemory: non-overlapping edits auto-merge clean; overlapping edits conflict (D3)', async () => {
    const repo = await initRepo({ 'f.txt': 'L1\nL2\nL3\nL4\nL5\n' })
    const base = await head(repo)
    // ours: change L1
    writeFileSync(join(repo, 'f.txt'), 'OURS\nL2\nL3\nL4\nL5\n')
    const ours = await snapshotFullState(repo)
    await runGit(repo, ['checkout', '--', '.'])
    // theirs (non-overlap): change L5
    writeFileSync(join(repo, 'f.txt'), 'L1\nL2\nL3\nL4\nTHEIRS\n')
    const theirs = await snapshotFullState(repo)
    const clean = await mergeTreeInMemory(repo, { base, ours, theirs })
    expect(clean.conflicts).toEqual([])
    // merged tree has both edits
    expect(await show(repo, `${clean.mergedTree}:f.txt`)).toBe('OURS\nL2\nL3\nL4\nTHEIRS\n')

    // theirs (overlap): change L1 differently
    await runGit(repo, ['checkout', '--', '.'])
    writeFileSync(join(repo, 'f.txt'), 'CONFLICT\nL2\nL3\nL4\nL5\n')
    const theirsC = await snapshotFullState(repo)
    const conflicted = await mergeTreeInMemory(repo, { base, ours, theirs: theirsC })
    expect(conflicted.conflicts).toContain('f.txt')
    // The enriched result carries the raw CONFLICT messages (RFC-130 §6.2③).
    expect(conflicted.rawConflictOutput).toContain('CONFLICT (content): Merge conflict in f.txt')
    rmSync(repo, { recursive: true, force: true })
  })

  // RFC-130 §6.2③ — the producer→classifier seam against REAL git: enriched
  // mergeTreeInMemory.rawConflictOutput → parseConflictManifest must recover the
  // conflict CLASS for content / modify-delete / binary in one three-way merge.
  // Binary + modify-delete are SILENT (no text markers) — the ONLY way to know
  // they conflicted is these messages, so a regression that drops --name-only's
  // replacement parsing would blind the merge agent to them.
  test('mergeTreeInMemory.rawConflictOutput classifies content + modify-delete + binary via parseConflictManifest', async () => {
    const bin0 = 'BIN\x00AAAA\n' // NUL byte ⟹ git treats it as binary
    const repo = await initRepo({ 'f.txt': 'L1\nL2\nL3\n', 'del.txt': 'keep\n', 'b.bin': bin0 })
    const base = await head(repo)
    // ours: edit f.txt L2, DELETE del.txt, change b.bin
    writeFileSync(join(repo, 'f.txt'), 'L1\nOURS\nL3\n')
    rmSync(join(repo, 'del.txt'))
    writeFileSync(join(repo, 'b.bin'), 'BIN\x00OURS\n')
    const ours = await snapshotFullState(repo)
    await runGit(repo, ['checkout', '--', '.'])
    await runGit(repo, ['clean', '-fdq'])
    // theirs: edit f.txt L2 differently, MODIFY del.txt, change b.bin differently
    writeFileSync(join(repo, 'f.txt'), 'L1\nTHEIRS\nL3\n')
    writeFileSync(join(repo, 'del.txt'), 'keep+theirs\n')
    writeFileSync(join(repo, 'b.bin'), 'BIN\x00THEIRS\n')
    const theirs = await snapshotFullState(repo)

    const res = await mergeTreeInMemory(repo, { base, ours, theirs })
    const manifest = parseConflictManifest(res.rawConflictOutput, 'repo')
    const byPath = Object.fromEntries(manifest.map((e) => [e.path, e.type]))
    expect(byPath['f.txt']).toBe('content')
    expect(byPath['del.txt']).toBe('modify-delete')
    expect(byPath['b.bin']).toBe('binary')
    // conflicts[] (paths) stays back-compat: all three present.
    expect(new Set(res.conflicts)).toEqual(new Set(['f.txt', 'del.txt', 'b.bin']))
    rmSync(repo, { recursive: true, force: true })
  })

  // The markers name the commits git was given. A hosted deployment makes the merge again after every submodule its agent
  // has settled, and knows the conflicts it has an answer for by what they look like: with ids that change by the second
  // it asked the agent once more.
  test('mergeTreeInMemory: the same merge a second later is the same to the byte', async () => {
    const repo = await initRepo({ 'f.txt': 'base\n' })
    const base = await head(repo)
    writeFileSync(join(repo, 'f.txt'), 'node\n')
    const theirs = await snapshotFullState(repo)
    writeFileSync(join(repo, 'f.txt'), 'canonical\n')
    const ours = await snapshotFullState(repo)
    const merge = await mergeTreeInMemory(repo, { base, ours, theirs })
    expect(merge.conflicts).toEqual(['f.txt'])
    await Bun.sleep(1_100)
    expect(await mergeTreeInMemory(repo, { base, ours, theirs })).toEqual(merge)
    rmSync(repo, { recursive: true, force: true })
  })

  test('commitTree wraps a tree OID into a worktree-add-able commit (P2-2)', async () => {
    const repo = await initRepo()
    const tree = await treeOf(repo, 'HEAD')
    const base = await head(repo)
    const cmt = await commitTree(repo, tree, base, 'aw-conflict')
    // the returned commit is checkoutable into a worktree
    const iso = freshIsoPath()
    const add = await runGit(repo, ['worktree', 'add', '--detach', iso, cmt])
    expect(add.exitCode).toBe(0)
    expect(existsSync(join(iso, 'base.txt'))).toBe(true)
    await runGit(repo, ['worktree', 'remove', '--force', iso])
    rmSync(repo, { recursive: true, force: true })
  })

  test('materializeTree applies add/mod/delete, keeps HEAD, leaves delta UNSTAGED (§5.3)', async () => {
    const repo = await initRepo({ 'base.txt': 'base\n', 'del.txt': 'gone\n' })
    const taskBase = await head(repo)
    const canonTree = await treeOf(repo, 'HEAD')
    // build a merged tree = { base.txt: 'merged', new.txt added, del.txt removed }
    writeFileSync(join(repo, 'base.txt'), 'merged\n')
    writeFileSync(join(repo, 'new.txt'), 'new\n')
    rmSync(join(repo, 'del.txt'))
    const snap = await snapshotFullState(repo)
    const mergedTree = await treeOf(repo, snap)
    // reset worktree to base (materialize must produce the merged state from clean base)
    await runGit(repo, ['reset', '--hard', taskBase])
    expect(existsSync(join(repo, 'del.txt'))).toBe(true) // back

    await materializeTree(repo, { resolveSubmoduleParams, mergedTree, canonCurrentTree: canonTree })
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('merged\n')
    expect(existsSync(join(repo, 'new.txt'))).toBe(true)
    expect(existsSync(join(repo, 'del.txt'))).toBe(false) // deletion materialized
    expect(await head(repo)).toBe(taskBase) // HEAD unchanged
    // delta is UNSTAGED: base.txt modified + del.txt deleted show in plain diff
    const diff = (await runGit(repo, ['diff', '--name-only'])).stdout
    expect(diff).toContain('base.txt')
    expect(diff).toContain('del.txt')
    rmSync(repo, { recursive: true, force: true })
  })

  test('materializeTree preserves a platform-created conflict merge for deterministic finish', async () => {
    const repo = await initRepo({ 'conflict.txt': 'base\n' })
    const base = await head(repo)
    await runGit(repo, ['checkout', '-qb', 'target'])
    writeFileSync(join(repo, 'conflict.txt'), 'target\n')
    await runGit(repo, ['commit', '-qam', 'target change'])
    const target = await head(repo)
    await runGit(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'conflict.txt'), 'source\n')
    await runGit(repo, ['commit', '-qam', 'source change'])
    const source = await head(repo)

    const merge = await runGit(repo, ['merge', '--no-commit', '--no-ff', target])
    expect(merge.exitCode).not.toBe(0)
    const markerBody = readFileSync(join(repo, 'conflict.txt'), 'utf8')
    expect(markerBody).toContain('<<<<<<<')
    const operationFiles = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE']
      .map((name) => ({ name, path: join(repo, '.git', name) }))
      .filter(({ path }) => existsSync(path))
      .map(({ name, path }) => ({ name, content: readFileSync(path) }))
    expect(
      operationFiles
        .find((file) => file.name === 'MERGE_HEAD')
        ?.content.toString()
        .trim(),
    ).toBe(target)

    const canonicalSnapshot = await snapshotFullState(repo)
    const canonCurrentTree = await treeOf(repo, canonicalSnapshot)
    writeFileSync(join(repo, 'conflict.txt'), 'source + target\n')
    const resolvedSnapshot = await snapshotFullState(repo)
    const mergedTree = await treeOf(repo, resolvedSnapshot)
    writeFileSync(join(repo, 'conflict.txt'), markerBody)

    await materializeTree(repo, {
      resolveSubmoduleParams,
      mergedTree,
      canonCurrentTree,
    })
    expect(readFileSync(join(repo, 'conflict.txt'), 'utf8')).toBe('source + target\n')
    expect(await head(repo)).toBe(source)
    for (const file of operationFiles) {
      expect(readFileSync(join(repo, '.git', file.name))).toEqual(file.content)
    }

    await runGit(repo, ['add', '--', 'conflict.txt'])
    const committed = await runGit(repo, ['commit', '-qm', 'platform conflict finish'])
    expect(committed.exitCode).toBe(0)
    expect((await runGit(repo, ['show', '-s', '--format=%P', 'HEAD'])).stdout.trim()).toBe(
      `${source} ${target}`,
    )
    expect(base).not.toBe(source)
    rmSync(repo, { recursive: true, force: true })
  })

  test('materializeTree handles file→dir replacement (blocking path removed before checkout, Codex 五/六轮)', async () => {
    const repo = await initRepo({ foo: 'i am a file\n' })
    const taskBase = await head(repo)
    const canonTree = await treeOf(repo, 'HEAD')
    // merged tree replaces file `foo` with a directory `foo/` containing foo/bar
    rmSync(join(repo, 'foo'))
    mkdirSync(join(repo, 'foo'))
    writeFileSync(join(repo, 'foo', 'bar'), 'now a dir\n')
    const snap = await snapshotFullState(repo)
    const mergedTree = await treeOf(repo, snap)
    await runGit(repo, ['reset', '--hard', taskBase]) // worktree back: foo is a file again
    expect(existsSync(join(repo, 'foo'))).toBe(true)

    await materializeTree(repo, { resolveSubmoduleParams, mergedTree, canonCurrentTree: canonTree })
    expect(readFileSync(join(repo, 'foo', 'bar'), 'utf8')).toBe('now a dir\n')
    rmSync(repo, { recursive: true, force: true })
  })

  test('residualConflictMarkers pure oracle', () => {
    const written = 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> other\n'
    expect(residualConflictMarkers('clean text\n', written)).toBe(false)
    expect(residualConflictMarkers(written, written)).toBe(true)
    expect(residualConflictMarkers('=======\n', written)).toBe(true)
    expect(residualConflictMarkers('a ======= b\n', written)).toBe(false) // markers must start the line
    expect(residualConflictMarkers('==== not seven ====\n', written)).toBe(false)
    expect(residualConflictMarkers('b\n>>>>>>> other\n', written)).toBe(true)
  })

  // Git writes eight where it merges into two names of one renamed file, and whatever `.gitattributes` says elsewhere.
  test('residualConflictMarkers knows longer markers by the commit behind them', () => {
    const commit = '0123456789abcdef0123456789abcdef01234567'
    for (const size of [8, 32]) {
      const [open, middle, close] = ['<', '=', '>'].map((mark) => mark.repeat(size)) as [
        string,
        string,
        string,
      ]
      for (const [ours, theirs] of [
        [`${commit}:q`, `${commit}:r`],
        ['HEAD', commit],
      ]) {
        const written = `a\n${open} ${ours}\nb\n${middle}\nc\n${close} ${theirs}\n`
        expect(residualConflictMarkers(written, written)).toBe(true)
        expect(residualConflictMarkers(`a\n${open} ${ours}\nb\n`, written)).toBe(true)
        expect(residualConflictMarkers(`a\nc\n${close} ${theirs}\n`, written)).toBe(true)
        expect(residualConflictMarkers(`a\n${middle}\nc\n`, written)).toBe(true)
        expect(residualConflictMarkers('a\nb\nc\n', written)).toBe(false)
      }
      const banner = `${close} start\n${open}\n${close} ${commit}x\n`
      expect(residualConflictMarkers(banner, banner)).toBe(false)
    }
  })

  // A file whose headings are underlined with `=======` could never be settled: the underline was taken for a marker.
  test("residualConflictMarkers leaves the file's own lines of equals signs alone", () => {
    const heading = 'Summary\n=======\n\n'
    const written = `${heading}<<<<<<< HEAD\none\n=======\nuno\n>>>>>>> other\n`
    expect(residualConflictMarkers(`${heading}one, uno\n`, written)).toBe(false)
    expect(residualConflictMarkers('one, uno\n', written)).toBe(false)
    expect(residualConflictMarkers(`${heading}one\n=======\nuno\n`, written)).toBe(true)
    // Git left no such file: whoever settled the conflict wrote it.
    expect(residualConflictMarkers(`${heading}new\n`, null)).toBe(false)
  })

  // The list of a conflict goes into the message: as an argument Linux takes 128 KiB, and macOS 1 MiB for all of them.
  test('commitTree takes a message of any length', async () => {
    const repo = await initRepo()
    const message = `first line\n\n${'x'.repeat(2 * 1024 * 1024)}\n`
    const commit = await commitTree(repo, await treeOf(repo, 'HEAD'), await head(repo), message)
    const written = (await runGit(repo, ['cat-file', 'commit', commit])).stdout
    expect(written.endsWith(`\n\n${message}`)).toBe(true)
    rmSync(repo, { recursive: true, force: true })
  })

  test('isoRefName gives distinct base/node refs under one nodeRun (D26)', () => {
    const b = isoRefName('task1', 'run1', 'base')
    const n = isoRefName('task1', 'run1', 'node')
    expect(b).toBe('refs/agent-workflow/iso/task1/run1/base')
    expect(n).toBe('refs/agent-workflow/iso/task1/run1/node')
    expect(b).not.toBe(n)
  })
})
