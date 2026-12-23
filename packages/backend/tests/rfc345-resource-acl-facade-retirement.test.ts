// RFC-345 T9 — the resource ACL has one public surface.
//
// The facades this file used to list (`services/**`) are all retired, and the folder with them: the exact top level of
// `architecture/rfc317-module-boundary.test.ts` reports one that comes back (RFC-735 removed the empty ledger and its walker).
// What stays: `public/operations.ts` does not offer the retired ACL symbols and does not reach its owners through a chain of
// relative re-exports, the package import takes the owned-resource lookup from its port, and the workflow ACL identity is the
// application's.

import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'

const RETIRED_RESOURCE_ACL_SYMBOLS = [
  'DEFAULT_USER_RESOURCE_VISIBILITY',
  'DisclosedRefs',
  'ResourceAclActorProjection',
  'ResourceAclAudienceAuthority',
  'canEditResourceInTx',
  'canGovernResource',
  'grantsOfUserWhere',
  'hasPrivateResourceAccess',
  'loadGrantLevelsForUser',
  'resolveAccessFrom',
  'resolveResourceAccess',
  'requireResourceView',
] as const

function parsedSource(file: string, source?: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source ?? readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
}

function resolveBackendSpecifier(
  sourceRoot: string,
  file: string,
  specifier: string,
): string | null {
  const unresolved = specifier.startsWith('@/')
    ? resolve(sourceRoot, specifier.slice(2))
    : specifier.startsWith('.')
      ? resolve(dirname(file), specifier)
      : null
  if (unresolved === null) return null
  for (const candidate of [
    unresolved,
    `${unresolved}.ts`,
    `${unresolved}.tsx`,
    join(unresolved, 'index.ts'),
    join(unresolved, 'index.tsx'),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return unresolved.endsWith('.ts') || unresolved.endsWith('.tsx') ? unresolved : `${unresolved}.ts`
}

function explicitRelativeReexports(file: string): string[] {
  return parsedSource(file).statements.flatMap((statement) => {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier === undefined ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith('.')
    ) {
      return []
    }
    return [statement.moduleSpecifier.text]
  })
}

/** Follow aliases used by explicit exports to catch two-hop relative bypasses. */
function relativeExportOriginChains(sourceRoot: string, entry: string): string[] {
  const reviewedPublicFiles = new Set(
    ['commands.ts', 'operations.ts', 'participants.ts', 'queries.ts', 'types.ts'].map((name) =>
      resolve(sourceRoot, 'modules/resource-catalog/public', name),
    ),
  )
  const findings = new Set<string>()

  const traceExport = (
    file: string,
    exportedName: string,
    chain: readonly string[],
    seen: ReadonlySet<string>,
  ): void => {
    const visitKey = `${file}\u0000${exportedName}`
    if (seen.has(visitKey) || !existsSync(file)) return
    const nextSeen = new Set(seen)
    nextSeen.add(visitKey)
    const unit = parsedSource(file)
    const imports = new Map<string, { target: string; imported: string }>()
    const aliases = new Map<string, string>()

    for (const statement of unit.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const target = resolveBackendSpecifier(sourceRoot, file, statement.moduleSpecifier.text)
        if (target === null) continue
        const clause = statement.importClause
        if (clause?.name !== undefined)
          imports.set(clause.name.text, { target, imported: 'default' })
        if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            imports.set(element.name.text, {
              target,
              imported: element.propertyName?.text ?? element.name.text,
            })
          }
        }
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.initializer !== undefined &&
            ts.isIdentifier(declaration.initializer)
          ) {
            aliases.set(declaration.name.text, declaration.initializer.text)
          }
        }
      }
    }

    const traceLocal = (localName: string, localChain: readonly string[]): void => {
      const alias = aliases.get(localName)
      if (alias !== undefined) {
        traceLocal(alias, [...localChain, `${relative(sourceRoot, file)}#${localName}`])
        return
      }
      const binding = imports.get(localName)
      if (binding === undefined) return
      const nextChain = [
        ...localChain,
        `${relative(sourceRoot, file)}#${localName}`,
        `${relative(sourceRoot, binding.target)}#${binding.imported}`,
      ]
      if (!reviewedPublicFiles.has(binding.target)) {
        findings.add(nextChain.join(' -> '))
        return
      }
      traceExport(binding.target, binding.imported, nextChain, nextSeen)
    }

    for (const statement of unit.statements) {
      if (ts.isExportDeclaration(statement)) {
        if (statement.exportClause === undefined) {
          if (
            statement.moduleSpecifier !== undefined &&
            ts.isStringLiteralLike(statement.moduleSpecifier)
          ) {
            const target = resolveBackendSpecifier(sourceRoot, file, statement.moduleSpecifier.text)
            if (target === null) continue
            const nextChain = [...chain, `${relative(sourceRoot, target)}#*`]
            if (!reviewedPublicFiles.has(target)) findings.add(nextChain.join(' -> '))
            else traceExport(target, exportedName, nextChain, nextSeen)
          }
          continue
        }
        if (!ts.isNamedExports(statement.exportClause)) continue
        for (const element of statement.exportClause.elements) {
          if (element.name.text !== exportedName) continue
          const imported = element.propertyName?.text ?? element.name.text
          if (
            statement.moduleSpecifier !== undefined &&
            ts.isStringLiteralLike(statement.moduleSpecifier)
          ) {
            const target = resolveBackendSpecifier(sourceRoot, file, statement.moduleSpecifier.text)
            if (target === null) continue
            const nextChain = [...chain, `${relative(sourceRoot, target)}#${imported}`]
            if (!reviewedPublicFiles.has(target)) findings.add(nextChain.join(' -> '))
            else traceExport(target, imported, nextChain, nextSeen)
          } else {
            traceLocal(imported, chain)
          }
        }
      }

      const exported =
        ts.canHaveModifiers(statement) &&
        (ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
          false)
      if (!exported || !ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === exportedName &&
          declaration.initializer !== undefined &&
          ts.isIdentifier(declaration.initializer)
        ) {
          traceLocal(declaration.initializer.text, chain)
        }
      }
    }
  }

  for (const statement of parsedSource(entry).statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) {
        if (
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(statement.moduleSpecifier)
        ) {
          const target = resolveBackendSpecifier(sourceRoot, entry, statement.moduleSpecifier.text)
          if (target !== null && !reviewedPublicFiles.has(target)) {
            findings.add(`${relative(sourceRoot, entry)}#* -> ${relative(sourceRoot, target)}#*`)
          }
        }
        continue
      }
      if (!ts.isNamedExports(statement.exportClause)) continue
      for (const element of statement.exportClause.elements) {
        traceExport(
          entry,
          element.name.text,
          [`${relative(sourceRoot, entry)}#${element.name.text}`],
          new Set(),
        )
      }
      continue
    }

    const exported =
      ts.canHaveModifiers(statement) &&
      (ts
        .getModifiers(statement)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
        false)
    if (!exported || !ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.initializer === undefined ||
        !ts.isIdentifier(declaration.initializer)
      )
        continue
      traceExport(
        entry,
        declaration.name.text,
        [`${relative(sourceRoot, entry)}#${declaration.name.text}`],
        new Set(),
      )
    }
  }
  return [...findings].sort()
}

test('resource ACL compatibility barrels retire only consumer-zero symbols', () => {
  const sourceRoot = resolve(import.meta.dir, '../src')
  const publicOperationsPath = resolve(sourceRoot, 'modules/resource-catalog/public/operations.ts')
  const publicOperations = readFileSync(publicOperationsPath, 'utf8')
  const packageCli = readFileSync(resolve(sourceRoot, 'cli/package.ts'), 'utf8')
  const packageComposition = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/composition/resourcePackageOperations.ts'),
    'utf8',
  )
  const postgresqlPackageComposition = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/composition/postgresqlResourcePackageCatalog.ts'),
    'utf8',
  )
  const packageProviderComposition = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/composition/resourcePackageProvider.ts'),
    'utf8',
  )

  for (const retiredSymbol of RETIRED_RESOURCE_ACL_SYMBOLS) {
    const exactSymbol = new RegExp(`\\b${retiredSymbol}\\b`)
    expect(exactSymbol.test(publicOperations), `${retiredSymbol} public export`).toBe(false)
  }

  expect(packageCli).toContain('catalog.transport.findOwnedResourceIdsByName')
  expect(packageComposition).toContain('readonly resources: ResourcePackageOwnedResourceLookupPort')
  // RFC-504: the transport (and its owned-resource lookup) moved to application with the one-shot staging.
  const packageStaging = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/application/package/stagedExecution.ts'),
    'utf8',
  )
  expect(packageStaging).toContain('return deps.resources.findOwnedIdsByName({')
  // RFC-359 W12: both provider wrappers delegate the lookup binding to one composition.
  // RFC-359（apply 引擎合一，plan §5dv/§5dw）：SQLite 专属的那个 wrapper
  // （`composeSqliteResourcePackageProvider`）零生产消费者后退役，只剩带写会话的那一条；
  // 读装配仍然是同一个 `composeResourcePackageProvider`。
  expect(packageComposition).not.toContain('composeSqliteResourcePackageProvider')
  expect(postgresqlPackageComposition).toContain('...composeResourcePackageProvider(input)')
  for (const consumer of [packageComposition, postgresqlPackageComposition]) {
    expect(consumer).toContain("from './resourcePackageProvider'")
    expect(consumer).not.toContain('createResourcePackageOwnedResourceLookup')
  }
  expect(packageProviderComposition).toContain("from '../infrastructure/packageResourceRows'")
  // RFC-667: the capability template lookup comes from the owner arm the provider is given.
  expect(packageProviderComposition).toContain(
    'resources: createResourcePackageOwnedResourceLookup(input.db, input.capabilityTemplates)',
  )

  expect(
    explicitRelativeReexports(publicOperationsPath),
    'public operations must not directly re-export relative barrels',
  ).toEqual([])
  expect(
    relativeExportOriginChains(sourceRoot, publicOperationsPath),
    'public operations must not disguise internal owners through relative import/export chains',
  ).toEqual([])
})

test('workflow ACL identity is application-owned and agents consume the exact public ACL seam', () => {
  const sourceRoot = resolve(import.meta.dir, '../src')
  const publicTypes = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
    'utf8',
  )
  const workflowPorts = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/application/workflows/ports.ts'),
    'utf8',
  )
  const workflowApplication = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/application/workflows/workflowApplication.ts'),
    'utf8',
  )
  // RFC-589: the agent HTTP binding moved into resource-catalog's inbound layer.
  const agentRoutes = readFileSync(
    resolve(sourceRoot, 'modules/resource-catalog/inbound/http/agentRoutes.ts'),
    'utf8',
  )

  expect(publicTypes).not.toMatch(/\bexport interface WorkflowAclIdentity\b/)
  expect(workflowPorts).toMatch(/\bexport interface WorkflowAclIdentity\b/)
  expect(workflowApplication).toContain('WorkflowAclIdentity,')
  expect(agentRoutes).toContain('queries.get(authority, { id: row.id })')
  expect(agentRoutes).not.toContain('filterVisibleRows')
})
