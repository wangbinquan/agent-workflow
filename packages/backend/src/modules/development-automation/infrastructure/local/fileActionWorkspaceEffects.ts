import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_WORKSPACE_DIR } from '@agent-workflow/shared'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { ActionWorkspaceEffects } from '../../application/ports/actionWorkspaceEffects'
import { createFileAutomationWorkspaceEffectsFactory } from './fileAutomationWorkspaceEffects'

/** 整树回退：废弃 workspace（含其父临时目录）。 */
export function discardWorkspace(workspacePath: string): void {
  rmSync(dirname(workspacePath), { recursive: true, force: true })
}

export function createFileActionWorkspaceEffects(): ActionWorkspaceEffects {
  return Object.freeze({
    contents: createFileAutomationWorkspaceEffectsFactory(),
    allocate(storageRootReference?: string) {
      let parent: string
      if (storageRootReference === undefined) {
        parent = mkdtempSync(join(tmpdir(), 'aw-action-ws-'))
      } else {
        mkdirSync(storageRootReference, { recursive: true })
        parent = mkdtempSync(join(storageRootReference, 'action-'))
      }
      return join(parent, 'ws')
    },
    cloneBaseline(workspaceReference, baselineReference) {
      return runGit(dirname(workspaceReference), [
        'clone',
        '--no-hardlinks',
        '--quiet',
        baselineReference,
        workspaceReference,
      ])
    },
    run(workspaceReference, args, options) {
      return runGit(workspaceReference, args as string[], options)
    },
    installPlatformExclude(workspaceReference) {
      mkdirSync(join(workspaceReference, '.git', 'info'), { recursive: true })
      writeFileSync(
        join(workspaceReference, '.git', 'info', 'exclude'),
        `${PLATFORM_WORKSPACE_DIR}/\n`,
      )
    },
    requireEntry(reference) {
      const facts = lstatSync(reference)
      return {
        kind: facts.isSymbolicLink()
          ? 'symlink'
          : facts.isDirectory()
            ? 'directory'
            : facts.isFile()
              ? 'file'
              : 'other',
        mode: facts.mode,
        size: facts.size,
        nlink: facts.nlink,
      }
    },
    discard: discardWorkspace,
  } satisfies ActionWorkspaceEffects)
}
