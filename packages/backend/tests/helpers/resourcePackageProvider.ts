import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { Actor } from './auth/actor'
import { createCapabilityTemplatePackageMutationOwner } from '../../src/modules/development-automation/composition/capabilityTemplateOperations'
import { createMcpTransactionLifecycle } from '../../src/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import {
  composeResourcePackageCatalog,
  composeResourcePackageProvider,
} from '../../src/modules/resource-catalog/composition/resourcePackageRuntime'
import { createResourcePackageAtomicApplyOperations } from '../../src/modules/resource-catalog/infrastructure/resourcePackageAtomicApply'
import { createResourcePackageReadPort } from '../../src/modules/resource-catalog/infrastructure/packageResourceRows'
import { createFileSkillPackageContentReader } from '../../src/modules/resource-catalog/infrastructure/local/fileSkillPackageContentReader'
import { readPackageSkillTree } from '../../src/modules/resource-catalog/application/package/skillTree'
import type { SkillPackageContentReader } from '../../src/modules/resource-catalog/application/skills/packageContentReader'
import { createSkillRowReads } from '../../src/modules/resource-catalog/infrastructure/skills/skillRowReads'
import { createResourcePackageExecutionAdapter } from '../../src/modules/resource-catalog/application/package/execution'
import { createResourcePackagePluginInstaller } from '../../src/modules/resource-catalog/composition/resourcePackagePluginInstaller'
import { walkExportClosureFromReadPort } from '../../src/modules/resource-catalog/application/package/closure'
import { exportResourcePackageFromReadPort } from '../../src/modules/resource-catalog/application/package/export'
import { buildPackagePreviewFromReadPort } from '../../src/modules/resource-catalog/application/package/preview'
import { standaloneResourcePackageProviderSelections } from './resourceCatalog'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { createRuntimeAvailabilityLookup } from '@/modules/runtime-management/composition/runtimeProfileRows'
type ClosureParameters = Parameters<typeof walkExportClosureFromReadPort>
type PreviewParameters = Parameters<typeof buildPackagePreviewFromReadPort>
type ExportParameters = Parameters<typeof exportResourcePackageFromReadPort>

/**
 * RFC-359 —— 两台 apply 引擎合一后，**测试装的就是生产装的那一条**（此前这里装的是
 * SQLite 专属的 `createSqliteResourcePackageExecutionAdapter`，而生产 PostgreSQL 那台装的
 * 是原子 apply——判据于是只跑在一台机器上）。
 *
 * apply 会话在 `create()` 里把 `context.authority` 解回 Actor 并与传入的 Actor 对照，所以夹具
 * 必须说清「这条装配代表谁」：给 `actor` 就认它，多身份用例自带 `authorityResolver`。
 */
export function composeSqliteResourcePackageCatalogForTest(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly box: SecretBox
  readonly actor?: Actor
  readonly authorityResolver?: Parameters<
    typeof composeResourcePackageProvider
  >[0]['authorityResolver']
}) {
  const actor = input.actor
  const provider = composeResourcePackageProvider({
    runtimeLookup: createRuntimeAvailabilityLookup,
    accounts: createAccountDirectoryReads,
    db: input.db,
    appHome: input.appHome,
    authorityResolver: input.authorityResolver ?? {
      resolve: () => {
        if (actor === undefined) throw new Error('resource-package-test-actor-not-provided')
        return actor
      },
    },
    mcpLifecycle: createMcpTransactionLifecycle(),
    capabilityTemplates: createCapabilityTemplatePackageMutationOwner({ db: input.db }),
    // RFC-525: the provider takes the standalone selections it used to default to.
    ...standaloneResourcePackageProviderSelections({
      db: input.db,
      appHome: input.appHome,
      pluginInstaller: createResourcePackagePluginInstaller(),
    }),
  })
  return composeResourcePackageCatalog({
    provider,
    execution: createResourcePackageExecutionAdapter({
      box: input.box,
      provider,
      atomicApply: createResourcePackageAtomicApplyOperations({
        db: input.db,
        box: input.box,
      }),
    }),
  })
}

/** Test-only SQLite binding for the provider-neutral package closure. */
export function walkExportClosure(
  db: PersistenceDb,
  actor: ClosureParameters[1],
  root: ClosureParameters[2],
): ReturnType<typeof walkExportClosureFromReadPort> {
  return walkExportClosureFromReadPort(
    createResourcePackageReadPort(
      db,
      createAccountDirectoryReads,
      createCapabilityTemplatePackageMutationOwner({ db }),
    ),
    actor,
    root,
  )
}

/** Test-only SQLite binding for provider-neutral package preview. */
export function buildPackagePreview(
  db: PersistenceDb,
  actor: PreviewParameters[1],
  pkg: PreviewParameters[2],
  options: PreviewParameters[3],
): ReturnType<typeof buildPackagePreviewFromReadPort> {
  return buildPackagePreviewFromReadPort(
    createResourcePackageReadPort(
      db,
      createAccountDirectoryReads,
      createCapabilityTemplatePackageMutationOwner({ db }),
    ),
    actor,
    pkg,
    options,
  )
}

/** Test-only SQLite/filesystem binding for provider-neutral package export. */
export function exportResourcePackage(
  db: PersistenceDb,
  actor: ExportParameters[2],
  root: ExportParameters[3],
  options: ExportParameters[4] &
    Readonly<{
      appHome: string
      /** Where the files of a skill are read; left out, those of a standalone deployment. */
      skillPackageContent?: SkillPackageContentReader
    }>,
): ReturnType<typeof exportResourcePackageFromReadPort> {
  return exportResourcePackageFromReadPort(
    createResourcePackageReadPort(
      db,
      createAccountDirectoryReads,
      createCapabilityTemplatePackageMutationOwner({ db }),
    ),
    (skillId) =>
      readPackageSkillTree(
        createSkillRowReads(db),
        options.skillPackageContent ?? createFileSkillPackageContentReader(options.appHome, db),
        skillId,
      ),
    actor,
    root,
    options,
  )
}
