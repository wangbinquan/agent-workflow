// RFC-370: the plugin installer that the deployment selected is the one the HTTP roots call, and both a creation and an
// update check wait for its answer. RFC-746: a check is a trial installation compared with the installed identity, so the
// selected installer is asked for that identity first and then told which one not to keep.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expectDeploymentSelection } from './helpers/deploymentSelectionSource'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import type { PluginInstallerPort } from '@/modules/resource-catalog/composition/pluginOperations'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'

const load = (path: string) =>
  ts.createSourceFile(
    path,
    /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
      ? readDaemonGraphSource()
      : readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
function calls(source: ts.SourceFile, expression: string) {
  const result: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === expression)
      result.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result
}

test('the complete plugin installer receiver reaches the real startup and HTTP catalogs', () => {
  for (const [path, receiver] of [['bootstrap/daemonApplication.ts', 'input']] as const) {
    const source = load(path)
    const catalogs = calls(source, 'composeDaemonResourceCatalogModules')
    expect(catalogs).toHaveLength(1)
    const argument = catalogs[0]!.arguments[0]!
    expect(ts.isObjectLiteralExpression(argument)).toBe(true)
    if (!ts.isObjectLiteralExpression(argument)) throw new Error('catalog root is missing')
    const bindings = argument.properties.filter(
      (p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p) && p.name.getText(source) === 'pluginInstaller',
    )
    expect(bindings).toHaveLength(1)
    expect(bindings[0]!.initializer.getText(source)).toBe(`${receiver}.pluginInstaller`)
  }
  const bundle = load('bootstrap/daemonModules/resourceCatalog.ts')
  expect(calls(bundle, 'composePluginCatalog')).toHaveLength(1)
  expect(calls(bundle, 'composePluginCatalog')[0]!.getText(bundle)).toContain(
    'installer: input.pluginInstaller',
  )
  // RFC-525: the installer is a required selection — the composition passes the caller's on and builds no local default.
  const composition = load('modules/resource-catalog/composition/pluginOperations.ts')
  expect(calls(composition, 'createLocalPluginInstaller')).toHaveLength(0)
  const applications = calls(composition, 'createPluginApplication')
  expect(applications).toHaveLength(1)
  const applicationArgument = applications[0]!.arguments[0]!
  if (!ts.isObjectLiteralExpression(applicationArgument))
    throw new Error('plugin application root is missing')
  const installers = applicationArgument.properties.filter(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && p.name.getText(composition) === 'installer',
  )
  expect(installers).toHaveLength(1)
  expect(installers[0]!.initializer.getText(composition)).toBe('input.installer')
  expect(composition.text).toContain('  readonly installer: PluginInstallerPort\n')
  const start = load('bootstrap/daemonStart.ts')
  expectDeploymentSelection('pluginInstaller')
  for (const expression of ['composeDaemonResourceCatalogModules']) {
    const roots = calls(start, expression)
    expect(roots).toHaveLength(1)
    const argument = roots[0]!.arguments[0]!
    expect(ts.isObjectLiteralExpression(argument)).toBe(true)
    if (!ts.isObjectLiteralExpression(argument)) throw new Error('provider root is missing')
    const bindings = argument.properties.filter(
      (property): property is ts.PropertyAssignment =>
        ts.isPropertyAssignment(property) && property.name.getText(start) === 'pluginInstaller',
    )
    expect(bindings).toHaveLength(1)
    expect(bindings[0]!.initializer.getText(start)).toBe('input.pluginInstaller')
  }
  expectDeploymentSelection('pluginInstaller', 'PluginInstallerPort')
  expect(start.text).toContain('...sessionInput,')
})

class SelectedInstaller implements PluginInstallerPort {
  #installs = 0
  readonly entered = Promise.withResolvers<void>()
  readonly ready = Promise.withResolvers<void>()
  readonly checkEntered = Promise.withResolvers<void>()
  readonly checkReady = Promise.withResolvers<void>()
  readonly installed: Array<{ id: string; spec: string; unless?: string }> = []
  readonly identified: Array<{ id: string; spec: string; cachedPath: string }> = []
  cleanups = 0
  constructor(readonly outcome: 'installed' | 'failure') {}
  get installs() {
    return this.#installs
  }
  async installedIdentity(pluginId: string, spec: string, cachedPath: string) {
    this.identified.push({ id: pluginId, spec, cachedPath })
    return 'npm:selected-9.1.0'
  }
  async install(pluginId: string, spec: string, options: { readonly unless?: string } = {}) {
    this.#installs += 1
    this.installed.push({ id: pluginId, spec, ...options })
    if (options.unless === 'npm:selected-9.1.0') {
      this.checkEntered.resolve()
      await this.checkReady.promise
      return { kind: 'unchanged' as const, resolvedVersion: '9.1.0' }
    }
    this.entered.resolve()
    await this.ready.promise
    if (this.outcome === 'failure') throw new Error('selected-plugin-install-unavailable')
    return {
      sourceKind: 'npm' as const,
      cachedPath: `artifact:plugin/${pluginId}/g1`,
      resolvedVersion: '9.1.0',
      sourceIdentity: 'npm:selected-9.1.0',
      cleanup: async () => {
        this.cleanups += 1
      },
    }
  }
}

describeEachProviderHttpApplication(
  'RFC-370 selected plugin installer at actual HTTP roots',
  {
    token: 'f'.repeat(64),
    dbVersion: 17,
    opencodeVersion: null,
    tempPrefix: 'aw-rfc370-plugin-root-',
  },
  (scope) => {
    for (const outcome of ['installed', 'failure'] as const) {
      test(`catalog waits for selected prototype install ACK and preserves ${outcome} publication`, async () => {
        const selected = new SelectedInstaller(outcome)
        expect(Object.hasOwn(selected, 'install')).toBe(false)
        expect(Object.hasOwn(selected, 'installedIdentity')).toBe(false)
        const { app, appHome } = await scope.open({ pluginInstaller: selected })
        const { plugins } = tablesOf(scope.harness.db)
        const before = await scope.harness.db.select().from(plugins)
        const headers = {
          Authorization: `Bearer ${'f'.repeat(64)}`,
          'content-type': 'application/json',
        }
        let settled = false
        const pending = Promise.resolve(
          app.request('/api/plugins', {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: `selected-${outcome}`, spec: 'pkg@9.1.0' }),
          }),
        ).finally(() => {
          settled = true
        })
        try {
          await Promise.race([
            selected.entered.promise,
            pending.then(async (response) => {
              throw new Error(
                `selected install ACK missed: ${response.status} ${await response.clone().text()}`,
              )
            }),
          ])
          expect(settled).toBe(false)
          expect(selected.installs).toBe(1)
          expect(await scope.harness.db.select().from(plugins)).toEqual(before)
          selected.ready.resolve()
          const response = await pending
          if (outcome === 'installed') {
            expect(response.status).toBe(201)
            const created = (await response.json()) as {
              id: string
              operationConfigHash: string
              name: string
              resolvedVersion: string | null
            }
            expect(created).toMatchObject({ name: 'selected-installed', resolvedVersion: '9.1.0' })
            const rows = await scope.harness.db.select().from(plugins)
            const published = rows.filter((row) => !before.some((old) => old.id === row.id))
            expect(published).toHaveLength(1)
            const cachedPath = `artifact:plugin/${created.id}/g1`
            expect(published[0]).toMatchObject({
              id: created.id,
              spec: 'pkg@9.1.0',
              cachedPath,
              sourceKind: 'npm',
              resolvedVersion: '9.1.0',
            })
            expect(selected.installed).toEqual([{ id: created.id, spec: 'pkg@9.1.0' }])
            let checked = false
            const checking = Promise.resolve(
              app.request(`/api/plugins/${created.id}/check-update`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ expectedConfigHash: created.operationConfigHash }),
              }),
            ).finally(() => {
              checked = true
            })
            try {
              await Promise.race([
                selected.checkEntered.promise,
                checking.then(async (result) => {
                  throw new Error(
                    `selected update ACK missed: ${result.status} ${await result.clone().text()}`,
                  )
                }),
              ])
              expect(checked).toBe(false)
              expect(selected.identified).toEqual([
                { id: created.id, spec: 'pkg@9.1.0', cachedPath },
              ])
              expect(selected.installed.slice(1)).toEqual([
                { id: created.id, spec: 'pkg@9.1.0', unless: 'npm:selected-9.1.0' },
              ])
              selected.checkReady.resolve()
              const result = await checking
              expect(result.status).toBe(200)
              expect(await result.json()).toMatchObject({
                available: false,
                current: '9.1.0',
                latest: '9.1.0',
                identityStatus: 'known',
                configHashUsed: created.operationConfigHash,
              })
            } finally {
              selected.checkReady.resolve()
              await checking
            }
          } else {
            expect(response.status).toBe(500)
            expect(await scope.harness.db.select().from(plugins)).toEqual(before)
          }
          expect(selected.cleanups).toBe(0)
          expect(existsSync(join(appHome, 'plugins'))).toBe(false)
        } finally {
          selected.ready.resolve()
          selected.checkReady.resolve()
          await pending
        }
      }, 20_000)
    }
  },
)
