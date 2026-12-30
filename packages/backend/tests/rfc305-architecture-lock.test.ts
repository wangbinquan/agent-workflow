// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-395 II-pre：守卫改锁生产路径或删除后的精确存量，保留原扫描判据。
// RFC-305 architecture lock: additions must flow through the shared catalog,
// the identity-access public surface, and the sole transactional writer.
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { relative, resolve, join } from 'node:path'
import { PERMISSIONS, SYSTEM_DOMAIN_POINTS } from '@agent-workflow/shared'
import ts from 'typescript'
import { cachedSourceUnit, repoTsFiles } from './architecture/census'

import { tmpdir } from 'node:os'

import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createInMemoryDb } from './helpers/sqliteDatabase'
// RFC-672: the tools and kinds moved to their owners; the test surface is the composition root's assembly.
import { ALL_TOOLS } from './helpers/mcpToolSurface'
import { allRouteMeta } from '../src/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '../src/modules/system-operations/composition/databaseMigration'

const openTestApplication = registerProviderHttpApplicationLifetime()

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const BACKEND_SRC = resolve(REPO_ROOT, 'packages', 'backend', 'src')
const IDENTITY_ROOT = resolve(BACKEND_SRC, 'modules', 'identity-access')
const FRONTEND_SRC = resolve(REPO_ROOT, 'packages', 'frontend', 'src')

function sourceFiles(root: string, extensions = ['.ts']): string[] {
  return repoTsFiles(root, REPO_ROOT).filter((path) =>
    extensions.some((extension) => path.endsWith(extension)),
  )
}

function relativeToRepo(file: string): string {
  return relative(REPO_ROOT, file).replaceAll('\\', '/')
}

// RFC-704 T2a: Reuse `census.ts`'s process-level `cachedSourceUnit` + `repoTsFiles` cache so
// `rfc305-architecture-lock` shares the already-parsed backend + frontend ASTs across the batch.
function readSourceText(file: string): string {
  return cachedSourceUnit(file, REPO_ROOT).text
}

function parse(file: string): ts.SourceFile {
  return cachedSourceUnit(file, REPO_ROOT).source
}

function stringLiterals(file: string): ReadonlyArray<string> {
  const values: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) values.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(parse(file))
  return values
}

function exportedNames(file: string): string[] {
  const names = new Set<string>()
  const source = parse(file)
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined) {
      if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.add(element.name.text)
      }
      continue
    }
    const exported =
      (ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined)?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      ) ?? false
    if (!exported) continue
    if (
      ts.isClassDeclaration(statement) ||
      ts.isFunctionDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      if (statement.name !== undefined) names.add(statement.name.text)
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text)
      }
    }
  }
  return [...names].sort()
}

function identityAccessImportsOutsideOwner(): string[] {
  const imports: string[] = []
  for (const file of sourceFiles(BACKEND_SRC)) {
    if (file.startsWith(`${IDENTITY_ROOT}/`)) continue
    if (!readSourceText(file).includes('modules/identity-access/')) continue
    for (const value of stringLiterals(file)) {
      if (!value.includes('modules/identity-access/')) continue
      imports.push(`${relativeToRepo(file)} -> ${value}`)
    }
  }
  return imports.sort()
}

/**
 * 某份已解析源码里，是否存在命中 pattern 的**字符串 / 模板字面量**。**纯函数**
 * ——扫描与 RFC-317 T14 的「matcher 自证」共用它，避免判据长出第二份实现。
 */
function sourceHasCodePattern(source: ts.SourceFile, pattern: RegExp): boolean {
  let matched = false
  const visit = (node: ts.Node): void => {
    if (matched) return
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateExpression(node) ||
      ts.isTaggedTemplateExpression(node)
    ) {
      if (pattern.test(node.getText(source))) matched = true
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return matched
}

function filesContainingCodePattern(root: string, pattern: RegExp): string[] {
  const matches: string[] = []
  for (const file of sourceFiles(root, ['.ts', '.tsx'])) {
    if (!pattern.test(readSourceText(file))) continue
    if (sourceHasCodePattern(parse(file), pattern)) matches.push(relativeToRepo(file))
  }
  return matches.sort()
}

function filesContainingIdentifier(root: string, identifier: string): string[] {
  const matches: string[] = []
  for (const file of sourceFiles(root, ['.ts', '.tsx'])) {
    if (!readSourceText(file).includes(identifier)) continue
    const source = parse(file)
    let matched = false
    const visit = (node: ts.Node): void => {
      if (matched) return
      if (ts.isIdentifier(node) && node.text === identifier) matched = true
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (matched) matches.push(relativeToRepo(file))
  }
  return matches.sort()
}

function filesReadingAccountRole(root: string): string[] {
  const matches: string[] = []
  for (const file of sourceFiles(root, ['.ts', '.tsx'])) {
    const text = readSourceText(file)
    if (!text.includes('role') || !text.includes('user')) continue
    const source = parse(file)
    let matched = false
    const visit = (node: ts.Node): void => {
      if (matched) return
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'role' &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'user'
      ) {
        matched = true
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (matched) matches.push(relativeToRepo(file))
  }
  return matches.sort()
}

function filesCallingTableMethod(root: string, method: string, table: string): string[] {
  const matches: string[] = []
  for (const file of sourceFiles(root)) {
    if (!readSourceText(file).includes(table)) continue
    const source = parse(file)
    let matched = false
    const visit = (node: ts.Node): void => {
      if (matched) return
      if (
        ts.isCallExpression(node) &&
        ((ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method) ||
          (method === 'insert' &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'insertOne')) &&
        node.arguments.some((argument) => ts.isIdentifier(argument) && argument.text === table)
      ) {
        matched = true
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (matched) matches.push(relativeToRepo(file))
  }
  return matches.sort()
}

describe('RFC-305 identity-access architecture', () => {
  test('public entrypoints expose only the reviewed exact contracts', () => {
    const publicRoot = resolve(IDENTITY_ROOT, 'public')
    expect(
      sourceFiles(publicRoot).map((file) => relative(publicRoot, file).replaceAll('\\', '/')),
    ).toEqual([
      // RFC-639: commands.ts held only UpdateOwnProfile, which only the auth route read; the route moved into the module
      // and the file is gone.
      // RFC-551: events.ts held only the event sink port and its event, which no other module read; both moved into
      // `application/ports/identityAccessEventSink.ts` and the file is gone.
      'operations.ts',
      'participants.ts',
      'queries.ts',
      'types.ts',
    ])
    // RFC-551: the descriptor factory and its dependencies moved into `application/userOperationDescriptors.ts`; the
    // OIDC identity ports and the owner-identity batch size are no longer re-exported (no other module read them).
    // RFC-639: the OIDC provider repository (RFC-552 debt for the legacy provider service) left with that service.
    expect(exportedNames(resolve(publicRoot, 'operations.ts'))).toEqual(['IdentityUserOperations'])
    // RFC-551: the access query, its input, the git commit identity query and `requireUserAccess` had no reader outside
    // the module.
    // RFC-552: the owner identity read port is a query; it moved here from operations.ts.
    // RFC-639: GetUserProfile left with the auth route, its only outside reader.
    expect(exportedNames(resolve(publicRoot, 'queries.ts'))).toEqual(['OwnerIdentityQueries'])
    // RFC-551: `AdminUserAccessView` moved into `application/view.ts`, the view the user operations project from.
    // RFC-639: UserAccessError (now in the domain) and the Bearer reader left with the auth and user routes.
    // RFC-643: the three token snapshot redaction values RFC-639 offered to the legacy auth/tokenRedaction.ts are
    // withdrawn: that file is split by owner, the MCP record mask lives in @agent-workflow/shared.
    expect(exportedNames(resolve(publicRoot, 'types.ts'))).toEqual([
      'ManagedUserStatus',
      'ResolvedAuthoritySubject',
    ])
    expect(exportedNames(resolve(publicRoot, 'participants.ts'))).toEqual([
      'AdmittedDaemonCredential',
      'AdmittedPatCredential',
      'AdmittedSessionCredential',
      'AuthenticatedAuthoritySnapshot',
      'AuthenticatedPrincipal',
      // RFC-317 T41（findings TP-03）—— 出站授权围栏的同步读契约曾以两个 public 名字（`UserAccessFenceReader`、
      // `AuthorityFenceRecord`）出现在这里；RFC-650 把判定收进 identity-access（`accountFence`），两个名字撤回。
      'CommandContext',
      'CurrentSubjectAccessResolver',
      'DelegatedAuthorityAdmission',
      'DelegatedRequestAuthority',
      'DelegatedRequestAuthorityFactory',
      'DirectAuthenticatedAuthority',
      'DirectAuthorityAdmission',
      'DirectAuthorityBinding',
      'DirectAuthorityIdentity',
      'DirectCommandContextFactory',
      'DirectQueryContextFactory',
      'DirectRequestAuthority',
      'DirectTransport',
      'HttpAuthenticationParticipant',
      'IdempotentCommandContext',
      'LegacyActorProjection',
      'PresenceConnectionTracker',
      'PresenceLease',
      'PresenceQuery',
      'PrincipalSource',
      'QueryContext',
      'RequestAuthority',
      'ValidatedIdempotencyKey',
      'WebSocketAuthenticationParticipant',
      'WebSocketCredential',
    ])
  }, 20_000)

  test('module composition and public contracts have only the reviewed consumers', () => {
    expect(identityAccessImportsOutsideOwner()).toEqual([
      // RFC-643: the legacy auth/ directory is gone; auth/tokenRedaction.ts was split by owner and read nothing here.
      // RFC-427: the CLI user / package command assembly moved here from main.ts.
      'packages/backend/src/bootstrap/commandBootstraps.ts -> @/modules/identity-access/composition',
      // RFC-659: the package command binds identity-access's account reads for the resource-package runtime.
      'packages/backend/src/bootstrap/commandBootstraps.ts -> @/modules/identity-access/composition/accountDirectoryReads',
      'packages/backend/src/bootstrap/commandBootstraps.ts -> @/modules/identity-access/composition/userOperations',
      // RFC-370 M0 / §9.2 V9：托管装配只在 bootstrap，装配 CrewStation 的 HTTP / WebSocket
      // 凭据适配器、来源令牌校验与恢复请求人解析。
      'packages/backend/src/bootstrap/crewstation.ts -> @/modules/identity-access/composition/authentication',
      // RFC-658: the cross-context closure binds identity-access's active-user read for task-execution's launches and
      // recovery (the daemon and the maintenance worker share the closure).
      'packages/backend/src/bootstrap/crossContextClosure.ts -> @/modules/identity-access/composition/activeUserReads',
      'packages/backend/src/bootstrap/daemonApplication.ts -> @/modules/identity-access/composition',
      // RFC-472: the application root composes identity-access's owner admission for intent's port.
      'packages/backend/src/bootstrap/daemonApplication.ts -> @/modules/identity-access/composition/authentication',
      'packages/backend/src/bootstrap/daemonApplication.ts -> @/modules/identity-access/composition/ownerIdentityQueries',
      // RFC-639: the auth runtime, token call audit, OIDC provider factory and auth route mounts moved into the root.
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/composition',
      // RFC-616: process metrics name who started, reviewed and answered. The HTTP root composes the owner
      // lookup the task list uses and hands it to run-observability's identity port.
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/composition/ownerIdentityQueries',
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/composition/providerOperations',
      // RFC-639: the route mounts and the OIDC probe adapter are offered from composition/routes.ts (HTTP only; RFC-698 adds
      // the daemon start, which takes the OIDC login flow table's factory from it).
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/composition/routes',
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/composition/userOperations',
      'packages/backend/src/bootstrap/daemonHttpComposition.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/bootstrap/daemonModules/providerCore.ts -> @/modules/identity-access/composition',
      // RFC-659: the provider core offers identity-access's account reads to the other bundles (RFC-380 keeps them off it).
      'packages/backend/src/bootstrap/daemonModules/providerCore.ts -> @/modules/identity-access/composition/accountDirectoryReads',
      'packages/backend/src/bootstrap/daemonModules/providerCore.ts -> @/modules/identity-access/composition/authentication',
      'packages/backend/src/bootstrap/daemonModules/providerCore.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/bootstrap/daemonSessionInput.ts -> @/modules/identity-access/composition',
      'packages/backend/src/bootstrap/daemonStart.ts -> @/modules/identity-access/composition',
      // RFC-698: the daemon start builds the OIDC login flow table once (a host-level service, as the secret box) and takes
      // its factory from composition/routes.ts.
      'packages/backend/src/bootstrap/daemonStart.ts -> @/modules/identity-access/composition/routes',
      // RFC-359 AC-1（plan §5hn 之后的盘点，第 3 刀）：`bootstrap/daemonStart.ts` 是 SQLite 的**第三个
      // 组合根**（`server.ts` / `postgresqlDaemonApplication.ts` 早就在这张表上），列表行的
      // owner 身份投影在这里装配后注入任务路由——与另外两个根同形。
      // RFC-370 M0：启动参数携带部署选定的凭据适配器（类型），两个 provider 根按它装配。
      'packages/backend/src/bootstrap/deploymentProfile.ts -> @/modules/identity-access/composition/authentication',
      // RFC-734: the two halves of `server.ts`: the steps around the routes, and the route table.
      'packages/backend/src/bootstrap/httpApplication.ts -> @/modules/identity-access/composition/authentication',
      'packages/backend/src/bootstrap/httpApplication.ts -> @/modules/identity-access/composition/routes',
      'packages/backend/src/bootstrap/httpApplication.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/bootstrap/httpRoutes.ts -> @/modules/identity-access/composition',
      'packages/backend/src/bootstrap/httpRoutes.ts -> @/modules/identity-access/composition/routes',
      'packages/backend/src/bootstrap/httpRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/bootstrap/maintenanceJobBindings.ts -> @/modules/identity-access/composition',
      'packages/backend/src/bootstrap/maintenanceWorkerGraph.ts -> @/modules/identity-access/composition',
      // RFC-395: the schema-only composition entry is imported and re-exported at the collection root.
      'packages/backend/src/bootstrap/persistenceSchema.ts -> @/modules/identity-access/composition/schema',
      // RFC-431: the standalone profile states the local credential adapters as its selection.
      'packages/backend/src/bootstrap/standalone.ts -> @/modules/identity-access/composition/authentication',
      'packages/backend/src/cli/package.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/cli/user.ts -> @/modules/identity-access/public/operations',
      'packages/backend/src/cli/user.ts -> @/modules/identity-access/public/participants',
      // RFC-642: each context declares the request actor type once in its own `application/ports/actor.ts`.
      // RFC-644: the MCP surface moved into platform/mcp and reads platform's own principal, so its two rows left.
      'packages/backend/src/modules/collaboration/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/application/activityOperations.ts -> @/modules/identity-access/public/participants',
      // RFC-497: the development configuration use case moved from composition/configOperations.ts.
      'packages/backend/src/modules/development-automation/application/configOperationHandlers.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/application/configOperations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/application/missionOperations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/inbound/http/developmentConfigRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/inbound/http/developmentMissionRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/development-automation/inbound/http/employeeCaseRoutes.ts -> @/modules/identity-access/public/participants',
      // RFC-517: Intent's platform inventory participant moved from the module root to application.
      'packages/backend/src/modules/digital-employee/application/platformInventoryParticipant.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/digital-employee/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      // RFC-561: the inventory types (and their authority import) moved from public/participants into the module's ports.
      'packages/backend/src/modules/digital-employee/application/ports/platformInventory.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/event-center/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/event-center/composition/required-ports.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/application/ports/scheduledTaskPersistence.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/application/scheduledTasks.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/application/webhookDispatch.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/inbound/http/scheduledTaskRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/integration/inbound/http/webhookTriggerRoutes.ts -> @/modules/identity-access/public/participants',
      // RFC-503: the platform inventory participant moved from composition/platformInventory.ts.
      'packages/backend/src/modules/intent/application/platformInventoryParticipant.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/application/ports/intentApplyOperations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/application/ports/intentPersistence.ts -> @/modules/identity-access/public/participants',
      // RFC-561: Intent's platform inventory names its two cross-context sources with its own ports.
      'packages/backend/src/modules/intent/application/ports/platformInventorySources.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/application/resourceCatalog.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/composition/resourceCatalog.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/intent/inbound/http/intentSessionRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/knowledge-evolution/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      // RFC-552: the fusion persistence port (and the authority snapshot it takes) left knowledge-evolution's public.
      'packages/backend/src/modules/knowledge-evolution/application/ports/fusionPersistence.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/knowledge-evolution/inbound/http/fusionRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/application/ports/resourceScopeAccess.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/composition.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/inbound/http/memoryRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/infrastructure/memoryCatalogOperations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/public/commands.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/memory/public/queries.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/agents/importPorts.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/catalogOperationDescriptors.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/intent/artifactOwners.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/mcps/diagnosticsContracts.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/mcps/diagnosticsOperations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/package/execution.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/package/packageApplication.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/package/ports.ts -> @/modules/identity-access/public/participants',
      // RFC-504: the resource-package staging and the intent-context authority resolver moved out of composition.
      'packages/backend/src/modules/resource-catalog/application/package/stagedExecution.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/participants/intentContextResourceAuthorization.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/application/resourceCatalogQuery.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/composition/providerResourceCatalog.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/inbound/http/mcpRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/inbound/http/resourcePackageRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/infrastructure/agentImportQueries.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/infrastructure/agentImportSnapshot.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourceParticipants.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourcePorts.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/infrastructure/mcpDiagnosticsContexts.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/public/operations.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/public/participants.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/resource-catalog/public/queries.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/run-observability/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/application/ports/realtimeCompositionPolicy.ts -> @/modules/identity-access/public/participants',
      // RFC-650: the presence port the WebSocket channel table calls, and the table itself (the opaque authority type).
      'packages/backend/src/modules/runtime-management/application/ports/realtimePresence.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/application/realtimeChannelAccess.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/composition.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/runtime-management/public/participants.ts -> @/modules/identity-access/public/participants',
      // RFC-650: runtime-management withdrew its two compatibility re-exports; one (authority-type) import remains.
      'packages/backend/src/modules/source-control/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/source-control/application/repositoryLaunchSnapshot.ts -> @/modules/identity-access/public/participants',
      // RFC-638: the account push-credential binding moved from `routes/` into source-control's inbound layer.
      'packages/backend/src/modules/source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts -> @/modules/identity-access/public/participants',
      // RFC-499: the preparation binding moved from composition/repositoryPreparation.ts into infrastructure.
      'packages/backend/src/modules/source-control/infrastructure/repositoryPreparationBridge.ts -> @/modules/identity-access/public/participants',
      // RFC-550: the descriptor factories and the command / query ports left system-operations' public (no other module
      // read them) and took their CommandContext / QueryContext imports along; the descriptor contracts stay public.
      'packages/backend/src/modules/system-operations/application/operationDescriptors.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      // RFC-561: the system overview names its five sources with its own ports.
      'packages/backend/src/modules/system-operations/application/ports/systemOverviewSources.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/application/systemOperationPorts.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/inbound/http/backupRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/inbound/http/databaseMigrationRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/inbound/http/overviewRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/inbound/http/restoreRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/system-operations/public/commands.ts -> @/modules/identity-access/public/participants',
      // RFC-576: `public/operations` no longer declares the descriptor contracts, so it no longer names identity-access.
      'packages/backend/src/modules/system-operations/public/queries.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-catalog/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      // RFC-420: the call node's delegated owner actor resolves through the public delegated factory type.
      'packages/backend/src/modules/task-execution/application/childCallInheritance.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/application/ports/actor.ts -> @/modules/identity-access/public/participants',
      // RFC-589: the agent / workgroup launch contracts (and their authority import) moved here from public/commands.
      'packages/backend/src/modules/task-execution/application/ports/subjectTaskLaunch.ts -> @/modules/identity-access/public/participants',
      // RFC-370 §9.2 V4: recovery requests act as the requesting platform user's AW account.
      'packages/backend/src/modules/task-execution/application/ports/taskClarifyDirectiveRoutes.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/application/ports/taskCommandContext.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/application/ports/taskExecutionResourceSnapshots.ts -> @/modules/identity-access/public/participants',
      // RFC-561: the task overview query type (and its authority import) moved here from public/queries.
      'packages/backend/src/modules/task-execution/application/ports/taskOverviewQuery.ts -> @/modules/identity-access/public/participants',
      // RFC-678: the workgroup task room moved here from resource-catalog; its authority type (`WorkgroupOperationContext`)
      // is declared in the room's ports from identity-access's direct authority (RFC-642 keeps `ports/actor.ts` to its alias).
      'packages/backend/src/modules/task-execution/application/ports/workgroupTaskRoom.ts -> @/modules/identity-access/public/participants',
      // RFC-739: launching a review run acts for its author; the delegated requests came here from the daemon application.
      'packages/backend/src/modules/task-execution/application/reviewRunLaunch.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/application/taskExecutionAdmission.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/composition/taskEngineRuntimeOptions.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/composition/taskExecutionRuntimeParticipants.ts -> @/modules/identity-access/public/participants',
      // RFC-682: the route operations' dependency type (`owners: OwnerIdentityQueries`) moved to the composition with
      // `TaskRouteOperationsDependencies`; the list items' owner lookup moved to the read adapter (both type-only).
      'packages/backend/src/modules/task-execution/composition/taskRouteOperations.ts -> @/modules/identity-access/public/queries',
      // RFC-423: the hosted recovery selection and the recovery selection contracts moved into infrastructure.
      'packages/backend/src/modules/task-execution/infrastructure/crewstation/hostedRecoverySelection.ts -> @/modules/identity-access/public/participants',
      // RFC-357：列表页把 owner 身份收成一个**注入的端口**（`OwnerIdentityQueries`，
      // identity-access 的 exact public 面），由装配根提供实现。下面四条都是 type-only
      // 的 public 消费，与 postgresqlTaskRouteOperations 那条同型；模块自己去 compose
      // 别的 context 的 provider 才是被 RFC-328 判红的形状，这里刻意不那么做。
      // RFC-359 AC-1（第 13 刀）**销账**：`/api/tasks` 的两个 provider 绑定合成一个中立工厂，
      // SQLite 那半退役，这条边随之出账（共用实现那条 `taskRouteOperations.ts` 仍在下面）。
      'packages/backend/src/modules/task-execution/infrastructure/durableRepositoryPreparation.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/infrastructure/preMaterializedRepositoryWorkspace.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/infrastructure/repositoryPreparationBinding.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/infrastructure/taskCatalogSources.ts -> @/modules/identity-access/public/queries',
      'packages/backend/src/modules/task-execution/infrastructure/taskListPage/database.ts -> @/modules/identity-access/public/queries',
      'packages/backend/src/modules/task-execution/infrastructure/taskListPage/projection.ts -> @/modules/identity-access/public/queries',
      'packages/backend/src/modules/task-execution/infrastructure/taskRecoverySelection.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/infrastructure/taskRouteReads.ts -> @/modules/identity-access/public/queries',
      'packages/backend/src/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/task-execution/public/commands.ts -> @/modules/identity-access/public/participants',
      'packages/backend/src/modules/workspace-insight/application/ports/actor.ts -> @/modules/identity-access/public/participants',
    ])
    // RFC-359（plan §5hc）：给它一个显式超时，与本文件其余 6 条同 scan 面的用例一致。
    // 它扫整棵 `packages/backend/src` 并逐文件解析字符串字面量，耗时随仓库增长；
    // CI 的 macOS runner 上实测 6762ms，撞穿 bun 的 5s 默认超时——**不是断言失败**
    // （同一条判据本地单跑 1 pass，整份文件 15 pass）。邻居们早就写着 `}, 20_000)`，
    // 这一条是漏网的。
  }, 20_000)

  test('role/grants/revision/audit retain a single production writer', () => {
    // RFC-359 W4-D8：identity-access 的持久化只剩一份中立实现，授权与审计不再有裸 SQL 写者——
    // 写点按 drizzle 表标识符扫。bootstrap 首管理员的用户与审计行由 auth 自己落（admin 没有默认附加授权）。
    expect(filesCallingTableMethod(BACKEND_SRC, 'insert', 'users')).toEqual([
      // RFC-639: the auth persistence moved into identity-access's infrastructure.
      'packages/backend/src/modules/identity-access/infrastructure/authPersistence.ts',
      'packages/backend/src/modules/identity-access/infrastructure/userAccessPersistence.ts',
    ])
    expect(
      filesContainingCodePattern(
        BACKEND_SRC,
        /(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+user_permission_grants/i,
      ),
    ).toEqual([])
    for (const method of ['insert', 'delete']) {
      expect(filesCallingTableMethod(BACKEND_SRC, method, 'userPermissionGrants')).toEqual([
        'packages/backend/src/modules/identity-access/infrastructure/userAccessPersistence.ts',
      ])
    }
    expect(filesCallingTableMethod(BACKEND_SRC, 'update', 'userPermissionGrants')).toEqual([])
    expect(filesContainingCodePattern(BACKEND_SRC, /INSERT\s+INTO\s+user_access_audit/i)).toEqual(
      [],
    )
    expect(filesCallingTableMethod(BACKEND_SRC, 'insert', 'userAccessAudit')).toEqual([
      'packages/backend/src/modules/identity-access/infrastructure/authPersistence.ts',
      'packages/backend/src/modules/identity-access/infrastructure/userAccessPersistence.ts',
    ])
    expect(
      filesContainingCodePattern(BACKEND_SRC, /(?:UPDATE|DELETE\s+FROM)\s+user_access_audit/i),
    ).toEqual([])

    const roleRevisionWriters = sourceFiles(BACKEND_SRC)
      .filter((file) => {
        const text = readFileSync(file, 'utf8')
        return /\bvalues\.(?:role|accessRevision)\s*=/.test(text)
      })
      .map(relativeToRepo)
    expect(roleRevisionWriters).toEqual([
      'packages/backend/src/modules/identity-access/infrastructure/userAccessPersistence.ts',
    ])
    expect(filesContainingIdentifier(BACKEND_SRC, 'ROLE_PERMISSIONS')).toEqual([])
  }, 20_000)

  test('authority and directory views consume one-statement access snapshots', () => {
    const authority = readFileSync(
      resolve(IDENTITY_ROOT, 'application', 'queries', 'resolveAuthority.ts'),
      'utf8',
    )
    const directory = readFileSync(
      resolve(IDENTITY_ROOT, 'application', 'queries', 'getUserAccess.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(IDENTITY_ROOT, 'infrastructure', 'userAccessPersistence.ts'),
      'utf8',
    )
    expect(authority).toContain('findAccessSnapshot')
    expect(authority).not.toContain('.findUser(')
    expect(authority).not.toContain('.listGrants(')
    expect(directory).toContain('findAccessSnapshot')
    expect(directory).toContain('listAccessSnapshots')
    expect(directory).not.toContain('.findUser(')
    expect(directory).not.toContain('.listGrants(')
    expect(repository).toContain(
      '.leftJoin(userPermissionGrants, eq(userPermissionGrants.userId, users.id))',
    )
  })
})

describe('RFC-305 permission catalog architecture', () => {
  beforeEach(() => {
    useScopedRouteRegistry({ reset: true })
  })

  test('route and MCP authorization expose a single permission axis', async () => {
    // `databaseMigration` 不是可选装饰：不给它，`mountApiRoutes` 里
    // `routes.databaseMigration?.(app)` 整组跳过，量到的就是**比生产小一圈**的面
    // （RFC-329 的守卫当年正是这么读成 440 条而不是 470 条的）。
    // 更要紧的是它会踩到一颗跨文件的雷：操作目录是模块级全局态，
    // `rfc099-acl-endpoints-matrix` 先跑过就会把 `system-operations.get-database-runtime.v1`
    // 的**声明**留在目录里，而本文件装的应用**不挂它的绑定**，于是 `assertOperationCatalogClosed`
    // 当场抛「declared operation has no mounted binding」——两个文件单独跑都绿、
    // 排到同一个分片里才红（plan §5gk 实撞）。补上这一组两件事一起解决。
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc305-lock-'))
    await openTestApplication(
      { provider: 'sqlite', db: createInMemoryDb() },
      {
        token: 'd'.repeat(64),
        appHome: home,
        configPath: join(home, 'config.json'),
        opencodeVersion: 'test',
        dbVersion: 162,
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 30)),
        databaseMigration: composeDatabaseMigrationModule({
          schemaHistory: persistenceSchemaBinding.history,
          fileSnapshots: createFileSnapshotTracker(),
          contract: getLogicalSchemaContract(),
          gateOperationDigests,
          sqlitePath: join(home, 'db.sqlite'),
          operationsRoot: join(home, 'database-migrations'),
          generationPointerPath: join(home, 'database-generation.json'),
          configuration: createFileDatabaseConfiguration(join(home, 'config.json')),
          admission: {
            async freezeAndDrain() {},
            async reopenSqlite() {},
            async activatePostgresql() {},
            async openPostgresqlAdmission() {},
          },
        }),
      },
    )

    for (const route of allRouteMeta()) expect(route).not.toHaveProperty('identity')
    for (const tool of ALL_TOOLS) expect(tool).not.toHaveProperty('identity')
    // RFC-640: the route registry moved into platform/http.
    expect(
      readFileSync(resolve(BACKEND_SRC, 'platform', 'http', 'routeRegistry.ts'), 'utf8'),
    ).not.toContain('actor.user.role')
    // RFC-644: the MCP tool table moved into platform/mcp.
    expect(readFileSync(resolve(BACKEND_SRC, 'platform', 'mcp', 'tools.ts'), 'utf8')).not.toContain(
      'actor.user.role ===',
    )
  })

  test('roles remain presentation/preset data and never become authorization predicates', () => {
    const presentationRoleComparisonAllowlist = new Set([
      // Account-role counts shown in the user directory; this does not gate an action.
      'packages/frontend/src/lib/user-directory.ts',
      // These two `role` fields belong to task/intent attribution, not AccountRole.
      'packages/frontend/src/components/AttributionChip.tsx',
      'packages/frontend/src/routes/intent.detail.tsx',
      // RFC-324 权限面板：给管理员被授权人渲染一句「只读档对他无效」的提示。
      // 它渲染的是一个 <p>，不闸任何动作——面板照常允许把他设成 read，服务端
      // 判定也完全不看这里。已知局限（有意接受）：bypass 真正的来源是
      // `resource-acl:bypass` 权限点而非角色本身，所以某人若把 manager 预设改成
      // 不含该点，这句提示会多提醒一次。多提醒的代价是一句多余的说明，漏提醒的
      // 代价是 owner 以为自己锁住了一个锁不住的人——两害相权取其轻。要根治得让
      // 后端逐 grantee 回一个 bypass 标记（`grants[].bypasses`），记在
      // design/RFC-324-graded-resource-grants/design.md §14。
      'packages/frontend/src/components/AclPanel.tsx',
    ])
    const retiredAuthorizationHelpers = new Set([
      'adminShortCircuit',
      'isAdminActor',
      'isAdminAtRequest',
      'isResourceAdminRole',
      'useIsAdmin',
      'useIsResourceAdmin',
    ])
    const offenders: string[] = []
    for (const root of [BACKEND_SRC, FRONTEND_SRC]) {
      for (const file of sourceFiles(root, ['.ts', '.tsx'])) {
        const source = parse(file)
        const relativeFile = relativeToRepo(file)
        const visit = (node: ts.Node): void => {
          if (ts.isIdentifier(node) && retiredAuthorizationHelpers.has(node.text)) {
            const position = source.getLineAndCharacterOfPosition(node.getStart(source))
            offenders.push(`${relativeFile}:${position.line + 1} retired ${node.text}`)
          }
          if (ts.isBinaryExpression(node)) {
            const operator = node.operatorToken.kind
            const isComparison = [
              ts.SyntaxKind.EqualsEqualsToken,
              ts.SyntaxKind.EqualsEqualsEqualsToken,
              ts.SyntaxKind.ExclamationEqualsToken,
              ts.SyntaxKind.ExclamationEqualsEqualsToken,
            ].includes(operator)
            const roleNames = new Set(['admin', 'manager', 'user', 'guest'])
            const propertyRole = (candidate: ts.Expression): boolean =>
              ts.isPropertyAccessExpression(candidate) && candidate.name.text === 'role'
            const roleLiteral = (candidate: ts.Expression): boolean =>
              ts.isStringLiteralLike(candidate) && roleNames.has(candidate.text)
            const comparesRoleLiteral =
              isComparison &&
              ((propertyRole(node.left) && roleLiteral(node.right)) ||
                (roleLiteral(node.left) && propertyRole(node.right)))
            if (comparesRoleLiteral && !presentationRoleComparisonAllowlist.has(relativeFile)) {
              const position = source.getLineAndCharacterOfPosition(node.getStart(source))
              offenders.push(`${relativeFile}:${position.line + 1} ${node.getText(source)}`)
            }
          }
          ts.forEachChild(node, visit)
        }
        visit(source)
      }
    }
    expect(offenders).toEqual([])

    // The backend may resolve a preset only through identity-access/shared helpers;
    // it must never read the preset table directly. The frontend reads it only in
    // the user-access editor model, never in route/component authorization gates.
    expect(filesContainingIdentifier(BACKEND_SRC, 'ROLE_PERMISSIONS')).toEqual([])
    expect(filesContainingIdentifier(FRONTEND_SRC, 'ROLE_PERMISSIONS')).toEqual([
      'packages/frontend/src/lib/user-permissions.ts',
    ])

    // Account-role reads are restricted to preset resolution, wire/display metadata,
    // and the access editor. Adding another read requires an explicit architecture
    // review; authorization consumers should read Actor.permissions instead.
    expect(filesReadingAccountRole(BACKEND_SRC)).toEqual([
      // RFC-734: `GET /api/whoami` states the caller's role (it was in `server.ts`).
      'packages/backend/src/modules/identity-access/inbound/http/whoamiRoute.ts',
      // The identity-access writer copies the initial preset into its audit
      // record; it never branches authorization behavior on the role.
      'packages/backend/src/modules/identity-access/infrastructure/userAccessPersistence.ts',
      // RFC-642: `auth/actor.ts` retired; the preset resolution the shared buildActor did for memory's
      // re-read actor moved into memory's own pure rule.
      'packages/backend/src/modules/memory/application/actorFromAccount.ts',
      // RFC-583: the documentation binding moved into system-operations' inbound layer (the same read).
      'packages/backend/src/modules/system-operations/inbound/http/docsRoutes.ts',
      // RFC-644: the MCP tool table (describe_capabilities shows the role) moved into platform/mcp.
      'packages/backend/src/platform/mcp/tools.ts',
    ])
    expect(filesReadingAccountRole(FRONTEND_SRC)).toEqual([
      // RFC-324 权限面板：只用来渲染「只读档对管理员无效」那句提示（display
      // metadata），不闸任何动作；局限与根治方向见上面 allowlist 处的注释。
      'packages/frontend/src/components/AclPanel.tsx',
      'packages/frontend/src/components/UserMenu.tsx',
      'packages/frontend/src/components/account/AccountOverviewPanel.tsx',
      'packages/frontend/src/components/users/EditUserDialog.tsx',
    ])
  }, 20_000)

  test('every system-domain point has an AST string-literal production consumer', () => {
    const consumed = new Set(
      sourceFiles(BACKEND_SRC).flatMap((file) =>
        stringLiterals(file).filter((value) =>
          (SYSTEM_DOMAIN_POINTS as readonly string[]).includes(value),
        ),
      ),
    )
    expect([...SYSTEM_DOMAIN_POINTS].filter((permission) => !consumed.has(permission))).toEqual([])
  }, 20_000)

  test('both user dialogs render the shared catalog and contain no permission id table', () => {
    const createDialog = resolve(FRONTEND_SRC, 'components', 'users', 'CreateUserDialog.tsx')
    const editDialog = resolve(FRONTEND_SRC, 'components', 'users', 'EditUserDialog.tsx')
    const permissionIds = new Set<string>(PERMISSIONS)
    for (const file of [createDialog, editDialog]) {
      const text = readFileSync(file, 'utf8')
      expect(text).toContain("from '@/components/users/UserPermissionCatalog'")
      expect(text).toContain('<UserPermissionCatalog')
      expect(stringLiterals(file).filter((value) => permissionIds.has(value))).toEqual([])
    }

    const model = readFileSync(resolve(FRONTEND_SRC, 'lib', 'user-permissions.ts'), 'utf8')
    expect(model).toContain('PERMISSION_CATALOG')
    expect(model).toContain('PERMISSIONS.map')
    const component = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'users', 'UserPermissionCatalog.tsx'),
      'utf8',
    )
    expect(component).not.toMatch(/selectAll|select-all|select all/i)
  })

  test('guest presentation keeps navigation stable and gates nested data by exact capability', () => {
    const navigation = readFileSync(resolve(FRONTEND_SRC, 'lib', 'nav.ts'), 'utf8')
    const shellNavigation = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'shell', 'ShellNavigation.tsx'),
      'utf8',
    )
    const appShell = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'shell', 'AppShell.tsx'),
      'utf8',
    )
    const appPortal = readFileSync(resolve(FRONTEND_SRC, 'components', 'AppPortal.tsx'), 'utf8')
    const memoryBadge = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'shell', 'MemoryPendingBadge.tsx'),
      'utf8',
    )
    const taskWizard = readFileSync(resolve(FRONTEND_SRC, 'routes', 'tasks.new.tsx'), 'utf8')
    const repoSourceRow = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'launch', 'RepoSourceRow.tsx'),
      'utf8',
    )
    const agentForm = readFileSync(resolve(FRONTEND_SRC, 'components', 'AgentForm.tsx'), 'utf8')
    const workflowEditor = readFileSync(
      resolve(FRONTEND_SRC, 'routes', 'workflows.edit.tsx'),
      'utf8',
    )
    const agentFormCallers = sourceFiles(FRONTEND_SRC, ['.ts', '.tsx']).filter((file) =>
      readFileSync(file, 'utf8').includes('<AgentForm'),
    )

    expect(shellNavigation).toContain('NAV_GROUPS.map')
    expect(shellNavigation).not.toMatch(/useCurrentPermissions|navGroupsForPermissions/)
    expect(navigation).toContain('navPermissionsForPath')
    expect(navigation).toContain('TASK_SOURCE_REGISTRATIONS.map')
    expect(navigation).toContain('source.creation.requiredPermission')
    expect(appShell).toContain('navPermissionsForPath(pathname)')
    expect(appShell).toContain('destinationPermissions.some')
    expect(appShell).toContain('lastAuthorizedDestinationRef')
    expect(appShell).toContain('mountDestination &&')
    expect(appShell).toContain('<Activity')
    expect(appShell).toContain('<RoutePortalScope active={destinationGranted}>')
    expect(appShell).toContain('authorityNavigationBlockedRef.current = preserveDestination')
    expect(appShell).toContain('shouldBlockFn: blockWhileAuthorityIsUnsettled')
    expect(appPortal).toContain('RoutePortalActiveContext')
    expect(appPortal).toContain('return createPortal(children, target ?? document.body)')
    // Two files take something from react-dom: the one portal, and the flush that shows new content before the focus is
    // put on it (2026-12-27).
    expect(
      sourceFiles(FRONTEND_SRC, ['.ts', '.tsx'])
        .map((file) => [relativeToRepo(file), readFileSync(file, 'utf8')] as const)
        .flatMap(([file, source]) =>
          [...source.matchAll(/import ([^']+) from 'react-dom'/g)].map(
            (match) => `${file} ${match[1]}`,
          ),
        ),
    ).toEqual([
      'packages/frontend/src/components/AppPortal.tsx { createPortal }',
      'packages/frontend/src/lib/show-and-focus.ts { flushSync }',
    ])
    expect(appShell).toContain("permissions.has('memory:read')")
    expect(memoryBadge).toContain("usePermission('memory:read')")
    expect(memoryBadge).toContain('enabled: canReadMemory')
    expect(agentForm).toContain('enabled: runtimeRegistryReadable')
    expect(agentForm).toContain(
      'runtimeRegistryReadable ? (runtimesQuery.data?.runtimes ?? []) : []',
    )
    expect(agentFormCallers.map(relativeToRepo)).toEqual([
      'packages/frontend/src/routes/agents.detail.tsx',
      'packages/frontend/src/routes/agents.new.tsx',
    ])
    for (const caller of agentFormCallers) {
      expect(readFileSync(caller, 'utf8')).toContain('runtimeRegistryReadable={canReadRuntime}')
    }
    expect(workflowEditor).toContain(
      'editorLayoutClass(selection?.id ?? null, workspaceMode, canUpdate)',
    )
    expect(taskWizard).toContain("usePermission('repos:read')")
    expect(taskWizard).toContain("usePermission('scheduled-tasks:create')")
    expect(taskWizard).toContain("usePermission('users:search')")
    expect(taskWizard).toContain('enabled: canReadRepos')
    expect(taskWizard).toContain('enabled: isRelaunch && canReadTasks')
    expect(taskWizard).toContain(
      'enabled: isEdit && canReadScheduledTasks && canUpdateScheduledTasks',
    )
    expect(repoSourceRow).toContain('enabled: catalogEnabled')
    expect(repoSourceRow).toContain('enabled: catalogEnabled && onSelectGroup !== undefined')
    expect(repoSourceRow).toContain('const cachedItems = catalogEnabled')
    expect(repoSourceRow).toContain('catalogItems ??')
    expect(repoSourceRow).toContain('cached.data?.items.map')
    const userLookup = readFileSync(resolve(FRONTEND_SRC, 'hooks', 'useUserLookup.ts'), 'utf8')
    expect(userLookup).toContain('canSearchUsers ? (query.data ?? []) : []')
  }, 20_000)
})

describe('RFC-305 reusable-authority fences', () => {
  test('delegated authority has concrete opaque factories and reviewed launch consumers', () => {
    const composition = readFileSync(resolve(IDENTITY_ROOT, 'composition.ts'), 'utf8')
    const contexts = readFileSync(
      resolve(IDENTITY_ROOT, 'application', 'operationContext.ts'),
      'utf8',
    )
    // RFC-404: the call node's delegated owner actor is resolved by its composition binding.
    // RFC-420: the resolution moved into application/childCallInheritance.ts; the binding hands it the factory.
    const callBinding = readFileSync(
      resolve(BACKEND_SRC, 'modules', 'task-execution', 'composition', 'childCallNodeExecution.ts'),
      'utf8',
    )
    const callInheritance = readFileSync(
      resolve(BACKEND_SRC, 'modules', 'task-execution', 'application', 'childCallInheritance.ts'),
      'utf8',
    )
    // RFC-438: the scheduled-task service moved into integration application.
    const scheduled = readFileSync(
      resolve(BACKEND_SRC, 'modules', 'integration', 'application', 'scheduledTasks.ts'),
      'utf8',
    )
    // RFC-437: the dispatcher moved into integration application with the webhook family.
    const webhook = readFileSync(
      resolve(BACKEND_SRC, 'modules', 'integration', 'application', 'webhookDispatch.ts'),
      'utf8',
    )
    const eventAutomation = readFileSync(
      resolve(IDENTITY_ROOT, 'application', 'adapters', 'event-automation-adapter.ts'),
      'utf8',
    )

    expect(composition).toContain('new DelegatedOperationContextFactory(')
    expect(contexts).toContain('new WeakMap<')
    expect(contexts).toContain("throw new Error('foreign-delegated-request-authority')")
    expect(callBinding).toContain('.delegatedRequests')
    expect(callInheritance).toContain('.forCall({')
    expect(callInheritance).toContain("'call-workflow'")
    expect(callInheritance).toContain("'call-workgroup'")
    expect(scheduled).toContain('.delegatedRequests.forSchedule({')
    expect(scheduled).toContain('invocation,')
    expect(webhook).toContain('.delegatedRequests.forWebhook({')
    expect(webhook).toContain("type: 'event',")
    expect(eventAutomation).toContain('delegatedRequests.forEventAutomation(input)')
    expect(eventAutomation).toContain("throw new Error('foreign-event-automation-context')")
  })

  test('WS delivery is DB-revision fenced and refreshes the frontend actor cache', () => {
    // RFC-650: the transport moved into platform/websocket; the judgement into identity-access.
    const registry = readFileSync(
      resolve(BACKEND_SRC, 'platform', 'websocket', 'registry.ts'),
      'utf8',
    )
    const connections = readFileSync(
      resolve(BACKEND_SRC, 'platform', 'websocket', 'connections.ts'),
      'utf8',
    )
    const fenceJudgement = readFileSync(
      resolve(BACKEND_SRC, 'modules', 'identity-access', 'application', 'authorityFence.ts'),
      'utf8',
    )
    const hook = readFileSync(resolve(FRONTEND_SRC, 'hooks', 'useWebSocket.ts'), 'utf8')
    const authorityHook = readFileSync(
      resolve(FRONTEND_SRC, 'hooks', 'useAuthoritySync.ts'),
      'utf8',
    )
    const appShell = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'shell', 'AppShell.tsx'),
      'utf8',
    )
    // RFC-317 T41（findings TP-03）—— 这里原本断言 registry.ts **包含**那条
    // `SELECT status, access_revision FROM users WHERE id = ? LIMIT 1`。
    // 要锁的性质是「出站发帧受已提交 DB 行的版本围栏保护」，那条字符串只是当时的
    // 证据；而它同时也是一处跨 context 的裸 SQL——`users` 是 identity-access 的私表，
    // 列名硬编码在传输层里，改名时**这里 typecheck 全绿、运行期在授权围栏上失败**。
    // 现在把证据换成新形状：传输层经端口取围栏、SQL 待在拥有那张表的 context 里。
    // 性质逐条不变，且多锁了一条「传输层不得再退回裸 SQL」。
    const fenceRepository = readFileSync(
      resolve(
        BACKEND_SRC,
        'modules',
        'identity-access',
        'infrastructure',
        'userAccessPersistence.ts',
      ),
      'utf8',
    )
    // RFC-359 W4-D8：同一份实现里，围栏读先问能力矩阵的同步读（SQLite 直接读文件），PG 退回本进程缓存。
    expect(fenceRepository).toContain(
      'SELECT status, access_revision FROM users WHERE id = ${id} LIMIT 1',
    )
    expect(fenceRepository).toContain('engine.readRowSync(')
    expect(registry).toContain('ws.data.accountFence.verdict(ws.data.actor)')
    expect(fenceJudgement).toContain('reader.readAuthorityFence(principal.user.id)')
    expect(registry).toContain('if (!authorityRevisionCurrent(ws)) return')
    // 传输层不得再出现任何 raw client 用法（裸 SQL 会绕过上面那条端口判据）。
    // ⚠️ 必须先剥注释：上面那段解释自己就写着 `db.$client`，裸文本扫描会**撞上
    // 描述自己的注释**而永远为真——这个坑本仓在 RFC-217 的架构守卫上踩过一次。
    const registryCode = registry
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n')
    expect(registryCode).not.toContain('$client')
    expect(connections).toContain("type: 'authority.changed'")
    expect(hook).toContain("type === 'authority.changed'")
    expect(hook).toContain('reconcileAuthority(appQueryClient)')
    expect(authorityHook).toContain('reconcileAuthority(appQueryClient)')
    expect(authorityHook).toContain('WS_PATHS.authority')
    expect(appShell).toContain('useAuthoritySync()')
  })
})

// RFC-317 T13 —— 语料非空（守卫的守卫：architecture/rfc317-guard-corpus-floor.test.ts）。
//
// 上面每条断言的绿都可能来自两处：真的没有违规，或者**扫描根失效、语料被筛成空**。
// 两者在断言层面同形，后者是永久静默的假绿。这一条把「扫描器还活着」变成可断言事实；
// 下限同时两向钉进 architecture/guard-manifest.json，静默调低会红。
describe('RFC-317 T13 —— 语料非空', () => {
  test('扫描确实覆盖到源码语料（扫空即假绿）', () => {
    expect(
      sourceFiles(BACKEND_SRC).length + sourceFiles(FRONTEND_SRC, ['.ts', '.tsx']).length,
    ).toBeGreaterThanOrEqual(900)
  }, 20_000)
})

// RFC-317 T14 —— 负 fixture：把伪造的源码喂给**扫描用的同一份判据**。
//
// 本文件里若干条断言的形态是 `expect(filesContainingCodePattern(root, RE)).toEqual([…])`。
// 这类断言的静默失效面在 **AST 遍历**那一环：`sourceHasCodePattern` 只看字符串 /
// 模板字面量，一旦遍历漏掉一种字面量形态（模板串、tagged template），SQL 写在那种
// 形态里就永远扫不到，`toEqual([])` 于是永远成立——与「没人这么写」同形。
describe('RFC-317 T14 —— matcher 自证：字面量扫描必须覆盖三种字面量形态', () => {
  const probe = (text: string): ts.SourceFile =>
    ts.createSourceFile('probe.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

  test('普通字符串 / 模板串 / tagged template 里的 SQL 都扫得到', () => {
    const pattern = /INSERT\s+INTO\s+user_access_audit/i
    for (const fabricated of [
      'db.run("INSERT INTO user_access_audit (id) VALUES (?)")\n',
      'db.run(`INSERT INTO user_access_audit (id) VALUES (${id})`)\n',
      'const q = sql`INSERT INTO user_access_audit (id) VALUES (${id})`\n',
    ]) {
      expect(sourceHasCodePattern(probe(fabricated), pattern), `没扫到：${fabricated}`).toBe(true)
    }
  })

  test('无关 SQL 不误报（规则不能宽到把别的表也算进来）', () => {
    expect(
      sourceHasCodePattern(
        probe('db.run("INSERT INTO resource_grants (id) VALUES (?)")\n'),
        /INSERT\s+INTO\s+user_access_audit/i,
      ),
    ).toBe(false)
  })

  test('注释里写 SQL 不算（注释不是字符串字面量）', () => {
    expect(
      sourceHasCodePattern(
        probe('// INSERT INTO user_access_audit (id) VALUES (?)\nconst x = 1\n'),
        /INSERT\s+INTO\s+user_access_audit/i,
      ),
    ).toBe(false)
  })
})
