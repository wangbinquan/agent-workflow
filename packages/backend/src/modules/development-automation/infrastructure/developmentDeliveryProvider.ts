// RFC-359 W4-D13 —— development 交付面的仓库 / MR 事实目录：一份实现，两个 provider 共用。
// 无密钥嵌入下的「volatile 仓库 URL」按数据库句柄身份取（此前只有 SQLite 版接了这条回退）。
//
// RFC-471（RFC-294 W9-D）：代码托管绑定（按远端 URL 选连接、拼调用依赖）归 integration 的
// `createDevelopmentCodeHostBinding`（RFC-502 起在 application），它经本 provider 的 `resolveRepository` 取远端；
// 这里只答仓库远端、MR 事实目标与 pipeline 执行。接口定义从 `services/developmentDeliveryDeps.ts` 迁来。
// RFC-566：pipeline 执行面用本模块的端口 `SelectedPipelineEvidenceRunnerPort`（integration 的实现由 bootstrap 交入、结构上满足）。
// RFC-638：仓库远端经本模块的端口 `DevelopmentRepositoryRemotes` 取（source-control 的实现由 bootstrap 交入）；本文件不再读
// `cached_repos`，也不再解封凭据 URL。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { DevelopmentRepositoryRemotes } from '../application/ports/developmentRepositoryRemotes'
import type { SelectedPipelineEvidenceRunnerPort } from '../application/ports/reconcilerPorts'

export interface DevelopmentDeliveryProvider {
  resolveRepository(repositoryId: string): Promise<{
    readonly remoteUrl: string
    readonly defaultBranch: string | null
  } | null>
  readMrFactTarget(input: {
    readonly missionId: string
    readonly mrClaimId: string
  }): Promise<{ readonly repositoryId: string; readonly mrIid: string } | null>
  readonly pipeline: SelectedPipelineEvidenceRunnerPort
}

interface DevelopmentDeliveryDirectory {
  mrFactTarget(input: {
    readonly missionId: string
    readonly mrClaimId: string
  }): Promise<{ readonly repositoryId: string; readonly mrIid: string } | null>
}

function providerFrom(input: {
  readonly directory: DevelopmentDeliveryDirectory
  readonly repositories: DevelopmentRepositoryRemotes
  readonly pipeline: SelectedPipelineEvidenceRunnerPort
}): DevelopmentDeliveryProvider {
  const provider: DevelopmentDeliveryProvider = {
    resolveRepository: (repositoryId: string) => input.repositories.resolve(repositoryId),
    readMrFactTarget: (target: { readonly missionId: string; readonly mrClaimId: string }) =>
      input.directory.mrFactTarget(target),
    pipeline: input.pipeline,
  }
  return Object.freeze(provider)
}

function directoryOf(db: PersistenceDb): DevelopmentDeliveryDirectory {
  return {
    async mrFactTarget(input) {
      const { developmentMissions, developmentMrClaims } = tablesOf(db)
      return (
        (
          await db
            .select({
              repositoryId: developmentMissions.repositoryId,
              mrIid: developmentMrClaims.mrIid,
            })
            .from(developmentMissions)
            .innerJoin(
              developmentMrClaims,
              and(
                eq(developmentMrClaims.id, input.mrClaimId),
                eq(developmentMrClaims.missionId, developmentMissions.id),
              ),
            )
            .where(eq(developmentMissions.id, input.missionId))
            .limit(1)
        )[0] ?? null
      )
    },
  }
}

export function createDevelopmentDeliveryProvider(input: {
  readonly db: PersistenceDb
  readonly repositories: DevelopmentRepositoryRemotes
  readonly pipeline: SelectedPipelineEvidenceRunnerPort
}): DevelopmentDeliveryProvider {
  return providerFrom({
    directory: directoryOf(input.db),
    repositories: input.repositories,
    pipeline: input.pipeline,
  })
}
