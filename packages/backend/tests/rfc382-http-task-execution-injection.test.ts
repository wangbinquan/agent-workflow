// RFC-382: HTTP and the real MCP launch tool must consume the injected session graph and coordinator.
import * as collaborationComposition from '@/modules/collaboration/composition/collaborationRouteOperations'
import * as decisionCommands from '@/modules/collaboration/composition/decisionCommands'
import { createProviderHttpCompositionFixture } from './helpers/providerHttpComposition'

import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { actorOfDirectAuthority } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import { composeDaemonTaskExecutionModules } from '@/bootstrap/daemonModules/taskExecution'
// RFC-672: the tools and kinds moved to their owners; the test surface is the composition root's assembly.
import { ALL_TOOLS } from './helpers/mcpToolSurface'
import { createBoundOperationInvoker } from '@/platform/operations/boundOperationInvoker'
import { describeEachProvider } from './helpers/eachProvider'
import { taskBundleInput, seedBundleTask } from './helpers/daemonTaskExecutionBundle'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { operationHandlesForInvoker } from './helpers/mcpOperationRecording'
import { ownershipTokenKey } from '@/modules/task-execution/domain/ownership'

const scopedSpies = useScopedSpy()

describeEachProvider('RFC-382 task bundle HTTP injection', (harness) => {
  test('HTTP composition preserves member identity; HTTP and MCP launches submit to that exact coordinator', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rfc382-http-')),
      token = 'rfc382-daemon-token'
    writeFileSync(join(home, 'config.json'), '{}')
    const fixture = taskBundleInput(harness, home)
    const secretBox = createSecretBoxFromKey(Buffer.alloc(32, 38))
    const opened = await createProviderHttpCompositionFixture(harness, {
      appHome: home,
      token,
      dbVersion: 0,
      secretBox,
    })
    const core = opened.core
    const decision = scopedSpies.spy(decisionCommands, 'createClarifyDecisionCommand')
    const bundle = composeDaemonTaskExecutionModules({ ...fixture.input, core })
    // The bundle is this case's own, not the application's, so the fixture does not end its drives. A drive has reached the
    // stub before it gives its owner row back; `awaitReleasedSettled` returns at once for that stretch.
    const driveEnded = async (taskId: string) => {
      const registry = bundle.executionModule.runtimeRegistry
      const token = registry.tokenForTask(taskId)
      if (token !== null) await registry.awaitStopped({ token, tokenKey: ownershipTokenKey(token) })
      expect(registry.tokenForTask(taskId)).toBeNull()
    }
    const submit = scopedSpies.spy(bundle.coordinator, 'submit')
    const collaboration = scopedSpies.spy(
      collaborationComposition,
      'composeCollaborationRouteOperations',
    )
    const http = opened.compose({ taskExecution: bundle, resourceCatalog: fixture.resourceCatalog })
    try {
      expect(http.composition.taskExecution.tasks.operations).toBe(bundle.routes.tasks)
      expect(http.composition.resourceCatalog.agents.taskLaunch).toBe(bundle.routeLaunch.agent)
      expect(http.composition.resourceCatalog.workgroups.taskLaunch).toBe(
        bundle.routeLaunch.workgroup,
      )
      expect(bundle.readModels).toBe(bundle.persistence.reads)
      // RFC-453: the route's only read-model use (call targets) moved into workspace-insight's composed contract,
      // so the tasks route no longer takes the read models.
      expect('taskExecutionReadModels' in http.composition.taskExecution.tasks).toBe(false)
      expect(http.composition.taskExecution.tasks.workspaceInsight).toBeDefined()
      expect(collaboration.mock.calls[0]?.[0].context).toBe(bundle.collaboration)
      // RFC-697: the application's follow-up registry is the one the bundle built — the route operations (follow-up
      // generation and the control-channel seal) and the quick decision command get that same instance.
      expect(decision).toHaveBeenCalledTimes(1)
      expect(decision.mock.calls[0]?.[3].clarifyFollowups).toBe(bundle.clarifyFollowups)
      expect(collaboration.mock.calls[0]?.[0].clarifyFollowups).toBe(bundle.clarifyFollowups)
      const seeded = await seedBundleTask(harness, home, 'running', false)
      const response = await http.app.request('/api/tasks', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          workflowId: seeded.workflowId,
          name: 'http',
          scratch: true,
          inputs: {},
        }),
      })
      expect(response.status, await response.clone().text()).toBe(201)
      const first = (await response.json()) as { id: string }
      await fixture.waitForDrive(1)
      await driveEnded(first.id)
      const identity = await admitTestDirectAuthority(core.identityAccess.directAuthority, {
        source: 'daemon',
      })
      if (identity === null) throw new Error('missing daemon identity')
      const actor = actorOfDirectAuthority(identity)
      const tool = ALL_TOOLS.find((tool) => tool.name === 'launch_task')!
      const second = (await tool.handler(
        { workflowId: seeded.workflowId, name: 'mcp', scratch: true, inputs: {} },
        {
          actor,
          operations: operationHandlesForInvoker(
            'launch_task',
            createBoundOperationInvoker(http.app, actor),
          ),
          progress: async () => {},
          signal: new AbortController().signal,
        },
      )) as { id: string }
      await fixture.waitForDrive(2)
      await driveEnded(second.id)
      expect(submit).toHaveBeenCalledTimes(2)
      expect(submit.mock.calls.map(([request]) => request.taskId)).toEqual([first.id, second.id])
      expect(fixture.driven.map((request) => request.taskId)).toEqual([first.id, second.id])
    } finally {
      collaboration.mockRestore()
      decision.mockRestore()
      submit.mockRestore()
      await opened.dispose()
      fixture.identityAccess.shutdown()
      core.identityAccess.shutdown()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
