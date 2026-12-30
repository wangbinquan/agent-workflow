import { runGit, type GitRunResult } from '@/platform/execution/local/gitProcess'

const TRIES = 5

/** What git says when a folder of the ref was gone again, or when it was gone before the lock file could be made in it. */
const FOLDER_WAS_GONE =
  /unable to create directory for |Unable to create '.*\.lock': No such file or directory/

/**
 * `git update-ref` for a ref below a folder that another run may be emptying in the same moment. A run that is over
 * deletes its refs, and git removes the folders this leaves empty; a ref that is just being made in one of them is then
 * refused, with nothing changed. The next try makes the folder anew.
 */
export async function setGitRef(
  repoPath: string,
  args: readonly string[],
  opts?: Parameters<typeof runGit>[2],
  run: typeof runGit = runGit,
): Promise<GitRunResult> {
  for (let tries = 1; ; tries += 1) {
    const result = await run(repoPath, ['update-ref', ...args], opts)
    if (result.exitCode === 0 || tries === TRIES || !FOLDER_WAS_GONE.test(result.stderr))
      return result
  }
}
