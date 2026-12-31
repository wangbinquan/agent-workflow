import type { WrapperDataPort } from '../../application/ports/wrapperData'
import type { WrapperScopeDriverPort } from '../../application/ports/wrapperScopeDriver'
import type {
  WrapperWorkspacePort,
  WrapperWorkspaceScene,
} from '../../application/ports/wrapperWorkspace'
import {
  endedList,
  gitWrapperListProgress,
  joinedLists,
  listAtTheEnd,
  readGitWrapperList,
  type GitState,
  type GitWrapperList,
  type ListedRun,
} from '../../domain/gitWrapperList'
import { progressOf, type WrapperProgress } from '../../domain/wrapperProgress'
import type {
  OpenWrapperGeneration,
  WrapperExecutionRequest,
  WrapperPreparation,
  WrapperRunSnapshot,
  WrapperSettlement,
  WrapperStrategy,
} from '../../domain/wrapperExecution'
import {
  handOverWrapper,
  keptProgress,
  mergeWrapper,
  wrapperBodyFailed,
  wrapperSettlement,
} from './strategySupport'

/** The folder that the wrapper works in, and its list, with the stretch that has begun there. */
interface OpenStretch {
  readonly scene: WrapperWorkspaceScene
  readonly list: GitWrapperList & { readonly start: GitState }
}

/** Owns the git wrapper's list of changed files (`domain/gitWrapperList.ts`), its progress and its merge. */
export class GitStrategy implements WrapperStrategy<'wrapper-git'> {
  readonly kind = 'wrapper-git' as const

  constructor(
    private readonly data: WrapperDataPort,
    private readonly scopeDriver: WrapperScopeDriverPort,
    private readonly workspace: WrapperWorkspacePort,
  ) {}

  async prepare(
    request: WrapperExecutionRequest<'wrapper-git'>,
  ): Promise<WrapperPreparation<'wrapper-git'>> {
    if (request.scope.directNodeIds.length === 0) {
      return {
        kind: 'rejected',
        outcome: {
          kind: 'failed',
          summary: `wrapper-git ${request.node.id} has no inner nodes`,
          message: 'wrapper-empty',
        },
      }
    }
    return {
      kind: 'ready',
      execute: (generation) => this.executePrepared(request, generation),
      handOver: (generation) =>
        handOverWrapper(
          { data: this.data, scopeDriver: this.scopeDriver, workspace: this.workspace },
          request,
          generation,
          {
            iteration: request.iteration,
            open: () => this.open(generation),
            end: async (upTo, opened) => {
              if (opened !== null) await this.end(generation, opened, { upTo, handsOver: true })
              else {
                const list = await this.endedListOf(generation.previous!)
                if (list !== null)
                  await this.keep(generation, list, 'awaiting', { upTo, handsOver: true })
              }
            },
          },
        ),
    }
  }

  /** The list in the progress of a run; null when nothing can be read there. */
  private listOf(run: WrapperRunSnapshot): GitWrapperList | null {
    const warn = (message: string) => this.data.reportDiagnostic({ level: 'warn', message })
    return readGitWrapperList(progressOf(run, { warn }))
  }

  /** The same for a run whose last stretch is over. */
  private async endedListOf(run: WrapperRunSnapshot): Promise<GitWrapperList | null> {
    const list = this.listOf(run)
    return list === null ? null : await this.ended({ runId: run.id, list })
  }

  private async ended({ runId, list }: ListedRun): Promise<GitWrapperList> {
    const output = list.listed === null ? await this.data.outputOf(runId, 'git_diff') : null
    return endedList(list, output?.content ?? null)
  }

  /** Opens the folder. What is there is written down when a stretch begins with it, and only then. */
  private async open(generation: OpenWrapperGeneration<'wrapper-git'>): Promise<OpenStretch> {
    const { previous, body } = generation
    // The kernel makes a new folder for a run that was merged, and for one that was stopped before its folder was ready.
    const newFolder =
      previous === null ||
      previous.mergeState === 'merged' ||
      (previous.mergeState === 'isolating' && !previous.hasIsolationBase)
    const hasWritten = previous !== null && previous.wrapperProgressJson !== null
    const list = !hasWritten
      ? joinedLists(await Promise.all(body.listedBefore.map((run) => this.ended(run))))
      : newFolder
        ? await this.endedListOf(previous)
        : this.listOf(previous)

    const scene = await this.workspace.open(generation)
    if (list !== null && list.start !== null) return { scene, list: { ...list, start: list.start } }
    // Work of an agent lies in the folder already, and what was there before can no longer be read: rather list too much.
    const unknownBefore = list === null && hasWritten && !newFolder
    const { baselines, preDirtyByRepo, primaryMount } = await this.workspace.captureGitEntry(
      scene,
      !unknownBefore,
    )
    const start = { baselines, preDirtyByRepo }
    const begun = {
      ...(list ?? { first: start, mainRepo: primaryMount, listed: null }),
      start,
    }
    await this.keep(generation, begun, 'inner-running')
    return { scene, list: begun }
  }

  private keep(
    generation: OpenWrapperGeneration<'wrapper-git'>,
    list: GitWrapperList,
    phase: 'inner-running' | 'awaiting',
    merging?: WrapperProgress['merging'],
  ): Promise<void> {
    return this.data.persistProgress(generation.runId, {
      kind: 'git',
      ...gitWrapperListProgress(list),
      ...keptProgress(generation),
      ...(merging === undefined ? {} : { merging }),
      phase,
    })
  }

  /**
   * Ends the stretch, and answers what the wrapper has changed. That holds once it has been merged: if it is not, the
   * stretch goes on in the same folder, and if the folder is lost, so is what was done in it.
   */
  private async end(
    generation: OpenWrapperGeneration<'wrapper-git'>,
    { scene, list }: OpenStretch,
    merge: { readonly upTo: number; readonly handsOver: boolean },
  ): Promise<readonly string[]> {
    const changedSince = ({ baselines, preDirtyByRepo }: GitState) =>
      this.workspace.changedFiles(scene, baselines, preDirtyByRepo)
    const sinceTheFirstStart = await changedSince(list.first)
    const listed =
      list.listed === null
        ? sinceTheFirstStart
        : listAtTheEnd(sinceTheFirstStart, list.listed, await changedSince(list.start))
    await this.keep(generation, list, 'inner-running', { ...merge, listed: [...listed] })
    return listed
  }

  private async executePrepared(
    request: WrapperExecutionRequest<'wrapper-git'>,
    generation: OpenWrapperGeneration<'wrapper-git'>,
  ): Promise<WrapperSettlement> {
    const { node, iteration, scope } = request
    const opened = await this.open(generation)

    const result = await this.scopeDriver.drive({
      scope,
      containerRunId: generation.body.runId,
      iteration,
      workspace: opened.scene,
    })
    if (result.kind === 'handoff') {
      return { rowStatus: 'interrupted', outcome: { kind: 'handoff' } }
    }
    if (result.kind === 'canceled') {
      return wrapperSettlement('canceled', {
        kind: 'canceled',
        summary: 'inner canceled',
        message: '',
      })
    }
    if (result.kind === 'failed') return wrapperBodyFailed(node, result)
    if (result.kind === 'awaiting_human' || result.kind === 'awaiting_review') {
      await this.keep(generation, opened.list, 'awaiting')
      return wrapperSettlement(result.kind, {
        kind: result.kind,
        summary: result.detail?.summary ?? '',
        message: result.detail?.message ?? '',
      })
    }

    const upTo = await this.data.newestRunSeq()
    let paths: readonly string[]
    try {
      paths = await this.end(generation, opened, { upTo, handsOver: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return wrapperSettlement(
        'failed',
        {
          kind: 'failed',
          summary: `git diff failed: ${message}`,
          message: 'git-diff-failed',
        },
        `git-diff-failed:${message}`,
      )
    }
    await this.data.upsertOutput({
      runId: generation.runId,
      portName: 'git_diff',
      content: paths.join('\n'),
    })

    const unmerged = await mergeWrapper(this.workspace, {
      scene: opened.scene,
      runId: generation.runId,
      node,
      iteration,
    })
    return unmerged ?? wrapperSettlement('done', { kind: 'ok', summary: '', message: '' })
  }
}
