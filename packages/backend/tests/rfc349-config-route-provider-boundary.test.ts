import { composeFileApplicationConfiguration } from '@/modules/system-operations/composition'
import { createConfigAppliedListeners } from '@/platform/configuration/configAppliedListeners'
import { createRuntimeProfileConfigurationCommands } from '@/modules/runtime-management/application/runtimeConfiguration'
import { composeRuntimeProbeConfigFence } from '@/modules/runtime-management/composition/runtimeManagement'
import { afterEach, describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { buildActor } from './helpers/auth/actor'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import {
  mountConfigRoutes,
  type ConfigRouteDependencies,
} from '@/modules/system-operations/inbound/http/configRoutes'
import type { ConfigConcurrencyHotApplyInput } from '@/modules/system-operations/public/commands'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function harness(): {
  app: Hono
  configPath: string
  calls: {
    runtimeNames: string[]
    invalidated: string[][]
    reconciled: number
    concurrency: ConfigConcurrencyHotApplyInput[]
  }
} {
  const root = mkdtempSync(join(tmpdir(), 'rfc349-config-route-'))
  roots.push(root)
  const configPath = join(root, 'config.json')
  loadConfig(configPath)
  const calls = {
    runtimeNames: [] as string[],
    invalidated: [] as string[][],
    reconciled: 0,
    concurrency: [] as ConfigConcurrencyHotApplyInput[],
  }
  const deps: ConfigRouteDependencies = {
    configuration: composeFileApplicationConfiguration({
      configPath,
      // RFC-536: the caller's own applied listeners (no process-level table keyed by the path).
      listeners: createConfigAppliedListeners(configPath),
      withRuntimeProbeConfigFence: composeRuntimeProbeConfigFence(configPath),
      runtimeRegistry: createRuntimeProfileConfigurationCommands({
        async getRuntime(name) {
          calls.runtimeNames.push(name)
          return null
        },
        async invalidateInheritedRuntimeProbeReceipts(protocols) {
          calls.invalidated.push([...protocols])
          return protocols.length
        },
      }),
      runtimeTests: {
        async reconcileDurableIntents() {
          calls.reconciled += 1
        },
      },
      concurrencyHotApply: {
        async apply(input) {
          calls.concurrency.push({ ...input })
        },
      },
    }),
  }
  const actor = buildActor({
    user: {
      id: 'rfc349-config-admin',
      username: 'rfc349-config-admin',
      displayName: 'RFC-349 Config Admin',
      role: 'admin',
      status: 'active',
    },
    source: 'session',
  })
  const app = new Hono()
  const injectActor: MiddlewareHandler = async (context, next) => {
    context.set('actor', actor)
    await next()
  }
  app.use('*', injectActor)
  mountConfigRoutes(app, deps)
  return { app, configPath, calls }
}

describe('RFC-349 config route provider boundary', () => {
  test('PUT delegates runtime invalidation, MCP reconciliation and concurrency hot apply', async () => {
    const h = harness()
    const response = await h.app.request('/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        defaultRuntime: 'rfc349-runtime',
        opencodePath: '/opt/rfc349-opencode',
        maxConcurrentNodes: 9,
        maxConcurrentScriptNodes: 3,
        maxConcurrentCodeHostCalls: 7,
        multiProcessSubprocessConcurrency: 5,
        maxActiveChildTasks: 11,
        maxInvocationDepth: 4,
      }),
    })

    expect(response.status).toBe(200)
    expect(h.calls.runtimeNames).toEqual(['rfc349-runtime'])
    expect(h.calls.invalidated).toEqual([['opencode']])
    expect(h.calls.reconciled).toBe(1)
    expect(h.calls.concurrency).toEqual([
      {
        maxConcurrentNodes: 9,
        maxConcurrentScriptNodes: 3,
        maxConcurrentCodeHostCalls: 7,
        multiProcessSubprocessConcurrency: 5,
        maxActiveChildTasks: 11,
        maxInvocationDepth: 4,
      },
    ])
    expect(loadConfig(h.configPath)).toMatchObject({
      defaultRuntime: 'rfc349-runtime',
      opencodePath: '/opt/rfc349-opencode',
      maxConcurrentNodes: 9,
      maxConcurrentScriptNodes: 3,
      maxConcurrentCodeHostCalls: 7,
      multiProcessSubprocessConcurrency: 5,
      maxActiveChildTasks: 11,
      maxInvocationDepth: 4,
    })
  })

  test('route source owns no provider client or service construction', () => {
    const source = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'system-operations',
        'inbound',
        'http',
        'configRoutes.ts',
      ),
      'utf8',
    )
    expect(source).not.toContain("from '@/bootstrap/")
    expect(source).not.toContain("from '@/platform/persistence/sqlite/databaseClient'")
    expect(source).not.toContain('deps.db')
    expect(source).not.toContain('getMcpRuntimeTestService(')
    expect(source).not.toContain('resizeAllNodePools(')
    expect(source).not.toContain('configPath')
    expect(source).toContain('deps.configuration.update(body)')
    const application = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'system-operations',
        'application',
        'applicationConfiguration.ts',
      ),
      'utf8',
    )
    expect(application).toContain('runtimeRegistry.validateDefaultChange(')
    expect(application).not.toContain('runtimeRegistry.getRuntime(')
    expect(application).toContain('runtimeRegistry.invalidateInheritedRuntimeProbeReceipts(')
    expect(application).toContain('runtimeTests.reconcileDurableIntents()')
    expect(application).toContain('concurrencyHotApply.apply({')
  })
})
