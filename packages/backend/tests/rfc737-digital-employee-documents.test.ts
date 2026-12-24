// RFC-737: what the digital employee's composition used to decide between its wires: how a type package and the platform's
// own tools are decoded, what the pages see of an authored row, who may be asked about one, and what a case command answers.
import { describe, expect, test } from 'bun:test'
import { createAuthoringAccessQueries } from '@/modules/digital-employee/application/authoringAccess'
import {
  createAuthoringCommands,
  createAuthoringQueries,
  jobView,
  toolView,
} from '@/modules/digital-employee/application/authoringViews'
import { createEmployeeCaseRuntime } from '@/modules/digital-employee/application/caseDocuments'
import { createInputUploadOperations } from '@/modules/digital-employee/application/inputUploads'
import { decodePlatformToolCatalog } from '@/modules/digital-employee/application/platformToolCatalog'
import { decodeTypePackage } from '@/modules/digital-employee/application/typePackageCodec'
import { graphEmployeeTypePackage } from '@/modules/development-automation/composition/graphDevelopment'

describe('a type package', () => {
  const registration = graphEmployeeTypePackage
  const having = (parts: object) => ({ ...registration, ...parts }) as typeof registration

  test('its descriptor is checked when it is registered', () => {
    expect(decodeTypePackage(registration).descriptor.typeRef).toEqual(
      JSON.parse(registration.descriptorJson).typeRef,
    )
    expect(() => decodeTypePackage(having({ descriptorJson: '{}' }))).toThrow()
  })

  test('its answers are checked before they become authoring state', () => {
    const asked: string[] = []
    const good = decodeTypePackage(
      having({
        parseWorkScopeJson: (json: string) => {
          asked.push(json)
          return '{"scope":1}'
        },
        validateContractFixtureJson: () => '[]',
      }),
    )
    expect(good.parseWorkScope({ given: 1 })).toEqual({ scope: 1 })
    expect(asked).toEqual(['{"given":1}'])
    expect(good.validateContractFixture({} as never)).toEqual([])
    const bad = decodeTypePackage(having({ validateContractFixtureJson: () => '[{"ok":"maybe"}]' }))
    expect(() => bad.validateContractFixture({} as never)).toThrow()
  })

  test('a package that cannot upgrade a program says so by not offering it', () => {
    const without = decodeTypePackage(having({ upgradeProgramSourceJson: undefined }))
    expect(Object.hasOwn(without, 'upgradeProgramSource')).toBe(false)
  })

  test("the upgrade keeps the package's own receiver, checks the answer, and may have none", () => {
    let contract: unknown
    JSON.parse(registration.descriptorJson, (_name, value: unknown) => {
      if (typeof value === 'object' && value !== null && 'fixtureSuiteRef' in value)
        contract ??= value
      return value
    })
    const upgrading = {
      ...registration,
      answers: [null, '{"runtimeKind":"bash","source":"echo new"}', '{"runtimeKind":"perl"}'],
      upgradeProgramSourceJson() {
        return this.answers.shift()!
      },
    }
    const { upgradeProgramSource } = decodeTypePackage(upgrading)
    const upgrade = () =>
      upgradeProgramSource!({
        sourceContract: contract,
        targetContract: contract,
        implementation: { kind: 'program' },
        source: 'echo old',
      } as never)
    expect(upgrade()).toBeNull()
    expect(upgrade()).toEqual({ runtimeKind: 'bash', source: 'echo new' })
    expect(upgrade).toThrow()
    expect(upgrading.answers).toEqual([])
  })
})

describe("the platform's own tools", () => {
  const participant = (parts: object) =>
    decodePlatformToolCatalog({
      listJson: () => '[]',
      getRevisionJson: () => null,
      resolveCompatibleRevisionJson: () => null,
      isPlatformTool: (id: string) => id.startsWith('platform:'),
      ...parts,
    } as Parameters<typeof decodePlatformToolCatalog>[0])

  test('nothing found is null; an answer that is no revision is refused', () => {
    const asked: unknown[] = []
    const none = participant({
      resolveCompatibleRevisionJson: (...given: unknown[]) => {
        asked.push(given)
        return null
      },
    })
    const ref = { id: 'platform:x', revision: 1 }
    const typeRef = { id: 'type', revision: 2 }
    expect(none.getRevision(ref as never)).toBeNull()
    expect(
      none.resolveCompatibleRevision!({
        sourceRef: ref,
        targetTypeRef: typeRef,
        workItemRef: 'plan',
      } as never),
    ).toBeNull()
    expect(asked).toEqual([[JSON.stringify(ref), JSON.stringify(typeRef), 'plan']])
    expect(() => participant({ getRevisionJson: () => '{}' }).getRevision(ref as never)).toThrow()
    expect(() => participant({ listJson: () => '[{}]' }).list(typeRef as never, 'plan')).toThrow()
    expect(none.isPlatformTool('platform:x')).toBe(true)
    expect(none.isPlatformTool('01K')).toBe(false)
  })

  test('a revision is taken with a digest of 64 hexadecimal digits only', () => {
    const contract = { contractId: 'plan-change', version: 1 }
    const revision = (contentDigest: string) =>
      participant({
        getRevisionJson: () =>
          JSON.stringify({
            ref: { id: 'platform:x', revision: 1 },
            content: {
              schemaVersion: 1,
              typeRef: { typeId: 'development', revision: 1 },
              workItemRef: 'plan',
              workContractRef: contract,
              roleRef: 'default',
              displayName: 'Plan',
              description: '',
              implementation: {
                kind: 'program',
                runtimeKind: 'bash',
                executableArtifactRef: 'artifact',
                executableDigest: 'b'.repeat(64),
                parameterValuesRef: null,
                runtimeProfileRef: { id: 'runtime', revision: 1 },
              },
            },
            contentDigest,
            validationReceipt: {
              schemaVersion: 1,
              status: 'valid',
              contractRef: contract,
              implementationDigest: 'b'.repeat(64),
              checks: [{ code: 'schema', ok: true, detail: '' }],
              checkedAt: 1,
              receiptDigest: 'c'.repeat(64),
            },
            state: 'published',
            publishedAt: 1,
            publishedBy: null,
          }),
      }).getRevision({ id: 'platform:x', revision: 1 } as never)
    expect(revision('0a'.repeat(32))).toMatchObject({ contentDigest: '0a'.repeat(32) })
    for (const digest of ['', 'sha256:1', '0A'.repeat(32), '0a'.repeat(33)])
      expect(() => revision(digest)).toThrow('contentDigest')
  })
})

describe('what the pages see', () => {
  const tool = {
    id: 'tool-1',
    typeRef: { id: 'type', revision: 1 },
    workItemRef: 'plan',
    content: { name: 'x' },
    validationReceipt: null,
    publishedRevision: null,
    retiredAt: null,
    ownerUserId: 'user-1',
    visibility: 'private',
    createdAt: 1,
    updatedAt: 2,
    contentJson: 'not for the page',
  }
  const view = (parts: object) => toolView({ ...tool, ...parts } as never)

  test("a person's tool: draft until it is published, retired for good", () => {
    expect(view({})).toMatchObject({
      state: 'draft',
      origin: 'custom',
      editable: true,
      selection: 'selectable',
      ownerUserId: 'user-1',
      visibility: 'private',
    })
    expect(view({ publishedRevision: 3 }).state).toBe('published')
    expect(view({ publishedRevision: 3, retiredAt: 9 }).state).toBe('retired')
    expect(Object.keys(view({}))).not.toContain('contentJson')
  })

  test("a platform tool is public, nobody's, and not to be edited", () => {
    expect(view({ origin: 'platform', selection: 'automatic' })).toMatchObject({
      origin: 'platform',
      editable: false,
      selection: 'automatic',
      ownerUserId: null,
      visibility: 'public',
    })
  })

  const job = {
    id: 'job-1',
    typeRef: tool.typeRef,
    name: 'Job',
    draft: {},
    publishedRevision: 1,
    ownerUserId: 'user-1',
    visibility: 'public',
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
  }

  test('a job template is shown without what only the store needs', () => {
    expect(Object.keys(jobView(job as never)).sort()).toEqual(
      Object.keys(job)
        .filter((name) => name !== 'archivedAt')
        .sort(),
    )
  })

  test('who creates a row owns it, and every answer is a view', async () => {
    const given: unknown[] = []
    const service = {
      createTool: async (input: unknown) => (given.push(input), tool),
      createJobTemplate: async (input: unknown) => (given.push(input), job),
      createEmployeeDefinition: async (input: unknown) => (given.push(input), { id: 'employee-1' }),
      publishTool: async () => ({ ref: { id: 'tool-1', revision: 1 }, contentDigest: 'x' }),
      getToolAuthoring: async () => ({ record: tool, body: { kind: 'agent' } }),
      listEmployeeDefinitions: async () => [{ id: 'employee-1' }, { id: 'employee-2' }],
    } as never
    const employeeView = (async (record: { id: string }) => ({ view: record.id })) as never
    const commands = createAuthoringCommands(service, employeeView)
    const queries = createAuthoringQueries(service, employeeView)
    const base = { typeRef: tool.typeRef, body: { b: 1 }, actorUserId: 'user-9' }
    const subject = { userId: 'user-9' }
    expect(await commands.createTool({ ...base, workItemRef: 'plan' } as never)).toEqual(view({}))
    await commands.createJobTemplate({ ...base, adapterVisibilitySubject: subject } as never)
    expect(
      (await commands.createEmployee({
        ...base,
        adapterVisibilitySubject: subject,
      } as never)) as unknown,
    ).toEqual({ view: 'employee-1' })
    expect(given).toEqual([
      { typeRef: tool.typeRef, workItemRef: 'plan', body: { b: 1 }, ownerUserId: 'user-9' },
      {
        typeRef: tool.typeRef,
        body: { b: 1 },
        ownerUserId: 'user-9',
        adapterVisibilitySubject: subject,
      },
      {
        typeRef: tool.typeRef,
        body: { b: 1 },
        ownerUserId: 'user-9',
        adapterVisibilitySubject: subject,
      },
    ])
    expect(await commands.publishTool({} as never)).toEqual({ id: 'tool-1', revision: 1 } as never)
    expect(await queries.getToolAuthoring({} as never)).toEqual({
      ...view({}),
      body: { kind: 'agent' },
    } as never)
    expect((await queries.listEmployees(tool.typeRef as never)) as readonly unknown[]).toEqual([
      { view: 'employee-1' },
      { view: 'employee-2' },
    ])
  })
})

describe('whom a row belongs to', () => {
  const row = { id: 'r', name: 'R', ownerUserId: 'user-1', visibility: 'private' }
  const asked: string[] = []
  const access = createAuthoringAccessQueries({
    store: {
      getEmployeeDefinitionAcl: async (id: string) =>
        id === 'gone' ? null : { ...row, id, archivedAt: id === 'archived' ? 5 : null },
      getJobTemplateAcl: async (id: string) => ({ ...row, id, archivedAt: null }),
      getToolAcl: async (id: string) => {
        asked.push(id)
        return id === 'gone' ? null : { ...row, id, retiredAt: 7 }
      },
    } as never,
    platformTools: { isPlatformTool: (id) => id === 'platform:x' },
  })

  test('an archived employee is answered like one that never was', async () => {
    expect(await access.getEmployeeAcl('live')).toEqual({ ...row, id: 'live' } as never)
    expect(await access.getEmployeeAcl('archived')).toBeNull()
    expect(await access.getEmployeeAcl('gone')).toBeNull()
    expect(await access.getJobTemplateAcl('live')).toEqual({ ...row, id: 'live' } as never)
  })

  test('a platform tool belongs to nobody and has no row to look for', async () => {
    expect(await access.getToolAcl('platform:x')).toEqual({
      id: 'platform:x',
      name: 'platform:x',
      ownerUserId: null,
      visibility: 'public',
      builtin: true,
      retiredAt: null,
    })
    expect(asked).toEqual([])
    expect(await access.getToolAcl('mine')).toEqual({
      ...row,
      id: 'mine',
      retiredAt: 7,
      builtin: false,
    } as never)
    expect(await access.getToolAcl('gone')).toBeNull()
  })
})

describe('a file handed in for a case', () => {
  test('it is stored first and registered with what was stored', async () => {
    const steps: unknown[] = []
    const uploads = createInputUploadOperations({
      artifacts: {
        putFile: async (path: string) => {
          steps.push(['store', path])
          return { bytes: 3, sha256: 'abc', blobRef: 'blob:abc' }
        },
      } as never,
      uploads: {
        create: async (row: unknown) => {
          steps.push(['register', row])
          return { uploadRef: 'u-1' }
        },
        delete: async (...given: unknown[]) => {
          steps.push(['delete', ...given])
        },
      } as never,
      now: () => 42,
    })
    const request = {
      absolutePath: '/tmp/in.txt',
      actorUserId: 'user-1',
      originalName: 'in.txt',
      idempotencyKey: 'k',
    }
    expect((await uploads.create(request)) as unknown).toEqual({ uploadRef: 'u-1' })
    await uploads.delete('u-1', 'user-1')
    expect(steps).toEqual([
      ['store', '/tmp/in.txt'],
      [
        'register',
        {
          actorUserId: 'user-1',
          originalName: 'in.txt',
          bytes: 3,
          sha256: 'abc',
          blobRef: 'blob:abc',
          idempotencyKey: 'k',
          now: 42,
        },
      ],
      ['delete', 'u-1', 'user-1'],
    ])
  })
})

describe('a case command', () => {
  test('it answers with the case as it stands afterwards', async () => {
    let revision = 1
    const change = async () => {
      await Bun.sleep(1)
      revision += 1
      return { id: 'case-1' }
    }
    const service = {
      launchWork: change,
      applyPolicyUpgrade: change,
      terminate: change,
      resume: change,
      project: async (id: string) => ({
        case: { id, revision, state: 'running', currentWorkItemRef: 'plan' },
      }),
      planOneReaction: async () => (revision > 5 ? { id: 'round-1' } : null),
      listTerminalOutcomeGroups: async () => ({ groups: [] }),
    } as never
    const { commands, queries, worker } = createEmployeeCaseRuntime(service)
    const revisions = [
      (await commands.launchWork({} as never)).projectionRevision,
      (await commands.applyPolicyUpgrade('token')).projectionRevision,
      (await commands.terminate('case-1', 'canceled' as never)).projectionRevision,
    ]
    expect(revisions).toEqual([2, 3, 4])
    expect(await worker.planOneReaction()).toBeNull()
    expect(await commands.resume('case-1')).toEqual({
      caseRef: { id: 'case-1', revision: 5 },
      state: 'running',
      currentWorkItemRef: 'plan',
      projectionJson: JSON.stringify({
        case: { id: 'case-1', revision: 5, state: 'running', currentWorkItemRef: 'plan' },
      }),
      projectionRevision: 5,
    } as never)
    revision = 6
    expect(await worker.planOneReaction()).toBe('round-1')
    expect(await queries.listTerminalOutcomeGroups()).toBe('{"groups":[]}')
  })
})
