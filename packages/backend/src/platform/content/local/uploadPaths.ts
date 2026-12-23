// RFC-370: physical upload compatibility helpers, preserved from services/upload.
import { existsSync, lstatSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, normalize, resolve, sep } from 'node:path'
import { ValidationError } from '@/platform/errors/domainErrors'
import { realpathInside } from '@/platform/workspace/local/safePath'

export function assertTargetDirInsideWorktree(worktreeRoot: string, targetAbs: string): void {
  let probe = targetAbs
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  // realpathInside resolves symlinks on both `worktreeRoot` and `probe` and
  // throws ValidationError('path-traversal') when probe escapes the root.
  realpathInside(worktreeRoot, probe)
}

export function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/** Confirm `child` resolves to a path under `root`. Throws ValidationError. */
export function assertInsideWorktree(root: string, child: string): string {
  if (isAbsolute(child)) {
    throw new ValidationError(
      'upload-target-absolute',
      `targetDir must be repo-relative, got: ${child}`,
    )
  }
  const rootResolved = resolve(root)
  const target = resolve(rootResolved, normalize(child))
  const rootPrefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep
  if (target !== rootResolved && !target.startsWith(rootPrefix)) {
    throw new ValidationError('upload-target-escape', `targetDir escapes the worktree: ${child}`)
  }
  return target
}
