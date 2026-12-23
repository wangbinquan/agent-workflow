import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-317 / RFC-383: reverses RFC-359 W12's deliberate separate SQLite OS instance.
// HTTP, work-start and the OS worker use one initialized employee bundle per session.
import { DAEMON_BACKGROUND_JOBS } from '../src/bootstrap/daemonLifecycleProgram'
import { propertyBodies } from './helpers/daemonProgramSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const source = (path: string) =>
  path === 'bootstrap/daemonStart.ts'
    ? readDaemonGraphSource()
    : readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')
describe('RFC-383 single employee and lexical work-start forwarding', () => {
  test('the integration composer has no mutable bind holder', () => {
    const integration = source('modules/integration/composition.ts')
    expect(integration).not.toContain('DeferredDigitalEmployeeWorkStart')
    expect(integration).not.toContain('DigitalEmployeeWorkStartPort | null')
  })
  for (const path of ['bootstrap/daemonStart.ts', 'bootstrap/daemonApplication.ts']) {
    test(`${path}: the integration forwarder resolves the one completed employee bundle`, () => {
      const root = source(path)
      const portAt = root.indexOf('const digitalEmployeeWorkStart = Object.freeze<')
      const integrationAt = root.indexOf(
        'const integrationModules = composeDaemonIntegrationModules(',
      )
      const employeeAt = root.indexOf(
        'const digitalEmployeeModules = composeDaemonDigitalEmployeeModules(',
      )
      const automationAt = root.indexOf(
        'const developmentAutomationModules = composeDaemonDevelopmentAutomationModules(',
      )
      expect(portAt).toBeGreaterThan(0)
      expect(integrationAt).toBeGreaterThan(portAt)
      expect(employeeAt).toBeGreaterThan(integrationAt)
      expect(automationAt).toBeGreaterThan(employeeAt)
      expect(root.slice(portAt, integrationAt)).toContain(
        'launch: (request) => digitalEmployeeModules.workStart.launch(request)',
      )
      expect(root).not.toContain('composeDigitalEmployee(')
      expect(root).not.toContain('digitalEmployeeWorkStart.bind(')
      expect(root).not.toContain('digitalEmployeeWorkStart.participant')
    })
  }
  test('application passes both bundles to HTTP and the session registers their OS worker', () => {
    const root = source('bootstrap/daemonApplication.ts')
    const session = source('bootstrap/daemonSession.ts')
    const bundleAt = root.indexOf(
      'const digitalEmployeeModules = composeDaemonDigitalEmployeeModules(',
    )
    const appAt = root.indexOf('const http = composeProviderAppComposition({')
    expect(appAt).toBeGreaterThan(bundleAt)
    expect(root.slice(appAt)).toContain('digitalEmployee: digitalEmployeeModules,')
    expect(root.slice(appAt)).toContain('developmentAutomation: developmentAutomationModules,')
    expect(
      session.indexOf('const employeeRuntime = runtime.digitalEmployee.runtime'),
    ).toBeGreaterThan(session.indexOf('const application = await composeDaemonApplication('))
    expect(session).toContain('runDigitalEmployeeOsCycle({ runtime: employeeRuntime.worker })')
    expect(DAEMON_BACKGROUND_JOBS.filter((j) => j.id === 'digital-employee-os')).toHaveLength(1)
    const records = propertyBodies(session, 'backgroundJobs')
    expect(records).toHaveLength(1)
    expect(records[0]).toContain("'digital-employee-os': digitalEmployeeRuntimeFactory")
  })
  test('HTTP and work-start consume the same module and its activity worker', () => {
    const server = source('bootstrap/httpRoutes.ts'),
      http = source('bootstrap/daemonHttpComposition.ts'),
      graph = source('bootstrap/daemonApplication.ts'),
      bundle = source('bootstrap/daemonModules/digitalEmployee.ts')
    expect(http).toContain('const digitalEmployee = digitalEmployeeModules.module')
    expect(graph).toContain('launch: (request) => digitalEmployeeModules.workStart.launch(request)')
    expect(http).toContain(
      'const developmentActivityOperations = digitalEmployeeModules.activityOperations',
    )
    // RFC-436: development-automation mounts the activity operation itself
    // (route group `developmentCases`), still fed by the same worker binding.
    expect(http).toContain('operations: developmentActivityOperations,')
    expect(server).toMatch(
      /mountDigitalEmployeeRoutes\(\s*app,\s*input.digitalDevelopment.digitalEmployees.persistence,\s*input.digitalDevelopment.digitalEmployees.module,/,
    )
    expect(bundle).toContain('await module.runtime.commands.launchWork({')
    expect(bundle).toContain('eventOrigin: request.origin')
    expect(bundle).toContain('return { caseId: result.caseRef.id }')
    expect(bundle).toContain('composeDevelopmentActivityOperations(module.runtime.worker)')
    expect(http).not.toContain('trackReady(digitalEmployee.maintenance.ready())')
  })
})

describe('RFC-344 —— MCP 不再拥有第二个进程级绑定入口', () => {
  test('旧 dispatch root 消失，server 只创建 direct bound operation invoker', async () => {
    const { existsSync, readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    expect(existsSync(resolve(import.meta.dir, '..', 'src', 'mcp', 'dispatch.ts'))).toBe(false)
    const server = readFileSync(
      resolve(import.meta.dir, '..', 'src', 'bootstrap', 'httpApplication.ts'),
      'utf8',
    )
    // RFC-640: the MCP door's operation authority is identity-access's binding method.
    expect(server).toContain(
      'deps.core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(',
    )
    expect(server).not.toContain('app.request(')
  })
})
