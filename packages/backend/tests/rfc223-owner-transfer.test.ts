import { tablesOf } from '@/platform/persistence/sessionTables'
import { agentFixture, readAgentFixtures, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { first } from '@/platform/persistence/queryHelpers'
import { beforeEach, expect, test } from 'bun:test'
import type { AclResourceType } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createDigitalEmployeeResourceCatalogAclProviders } from '../src/modules/digital-employee/composition/resourceCatalogAcl'
import {
  composeForeignResourceAclFor,
  updateResourceAcl,
} from '../src/modules/resource-catalog/composition/resourceAcl'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import type { AclRow } from '../src/modules/resource-catalog/domain/resourceAccess'
import { ConflictError, ForbiddenError, NotFoundError } from '../src/platform/errors/domainErrors'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

// RFC-304 — the two capability template layers carry owner+name unique indexes
// exactly like the five above, so a transfer into an occupied name bucket must
// produce the same typed 409. They were absent from `OWNER_NAME_UNIQUE_TYPES`
// while the tables already had the constraint, which turns that transfer into a
// raw SQLite error instead — a 500 where a 409 was designed.
const OWNER_SCOPED_TYPES = [
  'agent',
  'skill',
  'mcp',
  'plugin',
  'workgroup',
  'capability_template',
] as const

function actor(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

async function seedUser(db: PersistenceDb, id: string, role: 'admin' | 'user'): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
}

async function seedResource(
  db: PersistenceDb,
  type: AclResourceType,
  id: string,
  name: string,
  ownerUserId: string,
): Promise<AclRow> {
  const acl = { ownerUserId, visibility: 'public' as const, aclRevision: 0 }
  const { mcps, plugins, workgroups, capabilityTemplates } = tablesOf(db)
  const { skills } = tablesOf(db)
  switch (type) {
    case 'agent':
      await agentFixture(db, { id, name, ...acl })
      break
    case 'skill':
      await insertOne(db, skills, { id, name, ...acl })
      break
    case 'mcp':
      await insertOne(db, mcps, { id, name, type: 'local', ...acl })
      break
    case 'plugin':
      await insertOne(db, plugins, {
        id,
        name,
        spec: 'pkg',
        sourceKind: 'npm',
        cachedPath: `/tmp/${id}`,
        installedAt: 1,
        ...acl,
      })
      break
    case 'workflow':
      await workflowFixture(db, { id, name, definition: '{}', ...acl })
      break
    case 'workgroup':
      await insertOne(db, workgroups, { id, name, ...acl })
      break
    case 'capability_template':
      await insertOne(db, capabilityTemplates, {
        id,
        name,
        capability: 'mr-review',
        createdAt: 1,
        updatedAt: 1,
        ...acl,
      })
      break
  }
  return { id, ownerUserId, visibility: 'public' }
}

describeEachProvider('RFC-223 owner transfer and fresh-ACL fences', (harness) => {
  let db: PersistenceDb
  let admin: Actor
  let ownerA: Actor

  beforeEach(async () => {
    db = harness.db
    await seedUser(db, 'owner-a', 'user')
    await seedUser(db, 'owner-b', 'user')
    await seedUser(db, 'admin', 'admin')
    ownerA = actor('owner-a', 'user')
    admin = actor('admin', 'admin')
  })

  test('every owner-scoped type rejects a transfer into the target owner name bucket', async () => {
    for (const type of OWNER_SCOPED_TYPES) {
      const source = await seedResource(db, type, `${type}-source`, 'shared-name', 'owner-a')
      await seedResource(db, type, `${type}-target`, 'shared-name', 'owner-b')

      // RFC-667: through the provider catalog bootstrap builds — capability templates' identity row (and its owner × name
      // probe) now comes from development-automation on the catalog's write transaction.
      await expect(
        composeResourceCatalogFor({
          db,
          accounts: createAccountDirectoryReads,
          aclContributions: composeResourceAclContributions(),
        }).acl.updateResourceAcl(admin, type, source, {
          ownerUserId: 'owner-b',
          expectedResourceId: source.id,
          expectedAclRevision: 0,
        }),
      ).rejects.toMatchObject({
        code: 'resource-name-conflict',
        category: 'conflict',
      })

      const { mcps, plugins, capabilityTemplates, workgroups, resourceGrants } = tablesOf(db)
      const { agents, skills } = tablesOf(db)
      const table = {
        agent: agents,
        skill: skills,
        mcp: mcps,
        plugin: plugins,
        capability_template: capabilityTemplates,
        workgroup: workgroups,
      }[type]
      expect(
        await first(
          db
            .select({
              ownerUserId: table.ownerUserId,
              aclRevision: table.aclRevision,
            })
            .from(table)
            .where(eq(table.id, source.id)),
        ),
      ).toEqual({ ownerUserId: 'owner-a', aclRevision: 0 })
      expect(
        await db.select().from(resourceGrants).where(eq(resourceGrants.resourceId, source.id)),
      ).toEqual([])
    }
  })

  test('workflow remains the explicit non-unique transfer exception', async () => {
    const source = await seedResource(db, 'workflow', 'workflow-source', 'shared-name', 'owner-a')
    await seedResource(db, 'workflow', 'workflow-target', 'shared-name', 'owner-b')

    const result = await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'workflow',
      source,
      {
        ownerUserId: 'owner-b',
        expectedResourceId: source.id,
        expectedAclRevision: 0,
      },
      { notice: QUIET_ACL_CHANGE_NOTICE },
    )
    expect(result.ownerUserId).toBe('owner-b')
    expect(result.aclRevision).toBe(1)
  })

  test('authorization is repeated from the transaction snapshot after ownership changes', async () => {
    const source = await seedResource(db, 'agent', 'agent-source', 'agent', 'owner-a')
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'agent',
      source,
      {
        ownerUserId: 'owner-b',
        expectedResourceId: source.id,
        expectedAclRevision: 0,
      },
      { notice: QUIET_ACL_CHANGE_NOTICE },
    )

    await expect(
      updateResourceAcl(
        db,
        createAccountDirectoryReads,
        ownerA,
        'agent',
        source,
        {
          visibility: 'private',
          expectedResourceId: source.id,
          expectedAclRevision: 1,
        },
        { notice: QUIET_ACL_CHANGE_NOTICE },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(
      (
        await readAgentFixtures(db, { id: source.id }).then((rows) =>
          rows.map((row) => ({
            ownerUserId: row.ownerUserId,
            visibility: row.visibility,
            aclRevision: row.aclRevision,
          })),
        )
      )[0],
    ).toEqual({ ownerUserId: 'owner-b', visibility: 'public', aclRevision: 1 })
  })

  test('a caller who lost visibility gets 404 before any stale-revision oracle', async () => {
    const source = await seedResource(db, 'agent', 'agent-hidden', 'agent-hidden', 'owner-a')
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'agent',
      source,
      {
        ownerUserId: 'owner-b',
        visibility: 'private',
        expectedResourceId: source.id,
        expectedAclRevision: 0,
      },
      { notice: QUIET_ACL_CHANGE_NOTICE },
    )
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'agent',
      { ...source, ownerUserId: 'owner-b', visibility: 'private' },
      {
        grants: [],
        expectedResourceId: source.id,
        expectedAclRevision: 1,
      },
      { notice: QUIET_ACL_CHANGE_NOTICE },
    )

    await expect(
      updateResourceAcl(
        db,
        createAccountDirectoryReads,
        ownerA,
        'agent',
        source,
        {
          visibility: 'public',
          expectedResourceId: source.id,
          expectedAclRevision: 0,
        },
        { notice: QUIET_ACL_CHANGE_NOTICE },
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test('two writes from one revision have exactly one winner', async () => {
    const source = await seedResource(db, 'agent', 'agent-cas', 'agent-cas', 'owner-a')
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      ownerA,
      'agent',
      source,
      {
        visibility: 'private',
        expectedResourceId: source.id,
        expectedAclRevision: 0,
      },
      { notice: QUIET_ACL_CHANGE_NOTICE },
    )
    await expect(
      updateResourceAcl(
        db,
        createAccountDirectoryReads,
        ownerA,
        'agent',
        source,
        {
          visibility: 'public',
          expectedResourceId: source.id,
          expectedAclRevision: 0,
        },
        { notice: QUIET_ACL_CHANGE_NOTICE },
      ),
    ).rejects.toBeInstanceOf(ConflictError)
  })
})

// RFC-330 D17' / D-① —— owner-name 唯一表长出分区列。
//
//   - 岗位模版的唯一索引是 (owner, type_id, type_revision, name)：转移到「只在**其它**
//     类型版本下有同名模版」的 owner 必须成功，同分区撞名才 409（分区列不参与判定的
//     话前者会被误拒——这正是 v1 设计里 (owner, name) 的问题）；
//   - `employee_definitions_owner_name_unique` 自 RFC-310 就在，但类型此前没登记进
//     唯一表：撞名转移是一次 raw UNIQUE 失败（500）而非 409。
describeEachProvider('RFC-330 —— 分区化的 owner-name 唯一转移预检', (harness) => {
  const NOW = 1_700_000_000_000
  let db: PersistenceDb
  let admin: Actor

  beforeEach(async () => {
    db = harness.db
    await seedUser(db, 'owner-a', 'user')
    await seedUser(db, 'owner-b', 'user')
    await seedUser(db, 'admin', 'admin')
    admin = actor('admin', 'admin')
  })

  const seedTemplate = async (
    id: string,
    ownerUserId: string,
    typeRevision: number,
    name: string,
  ): Promise<AclRow> => {
    const { employeeJobTemplates } = tablesOf(db)
    await insertOne(db, employeeJobTemplates, {
      id,
      typeId: 'design',
      typeRevision,
      name,
      draftJson: '{}',
      publishedRevision: null,
      ownerUserId,
      visibility: 'public',
      aclRevision: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    })
    return { id, ownerUserId, visibility: 'public' }
  }

  test('岗位模版：目标 owner 只在其它类型版本下有同名 ⇒ 转移成功；同分区撞名 ⇒ 409', async () => {
    const identityPersistence =
      createDigitalEmployeeResourceCatalogAclProviders(db).employeeJobTemplate
    const source = await seedTemplate('job-src', 'owner-a', 2, 'Reviewer')
    await seedTemplate('job-other-revision', 'owner-b', 1, 'Reviewer')
    const moved = await composeForeignResourceAclFor({
      accounts: createAccountDirectoryReads,
      aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
      db,
      identity: identityPersistence,
    }).updateResourceAcl(admin, 'employee_job_template', source, {
      ownerUserId: 'owner-b',
      expectedResourceId: source.id,
      expectedAclRevision: 0,
    })
    expect(moved.ownerUserId).toBe('owner-b')

    const second = await seedTemplate('job-src-2', 'owner-a', 2, 'Reviewer')
    await expect(
      composeForeignResourceAclFor({
        accounts: createAccountDirectoryReads,
        aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
        db,
        identity: identityPersistence,
      }).updateResourceAcl(admin, 'employee_job_template', second, {
        ownerUserId: 'owner-b',
        expectedResourceId: second.id,
        expectedAclRevision: 0,
      }),
    ).rejects.toMatchObject({ code: 'resource-name-conflict', category: 'conflict' })
    const { employeeJobTemplates } = tablesOf(db)
    expect(
      await first(
        db
          .select({ ownerUserId: employeeJobTemplates.ownerUserId })
          .from(employeeJobTemplates)
          .where(eq(employeeJobTemplates.id, second.id)),
      ),
    ).toEqual({ ownerUserId: 'owner-a' })
  })

  test('员工定义：撞名转移 ⇒ 409 resource-name-conflict（此前是 raw UNIQUE 500）', async () => {
    const identityPersistence =
      createDigitalEmployeeResourceCatalogAclProviders(db).employeeDefinition
    const seedDefinition = async (id: string, ownerUserId: string): Promise<AclRow> => {
      const { employeeDefinitions } = tablesOf(db)
      await insertOne(db, employeeDefinitions, {
        id,
        name: 'shared-employee',
        typeId: 'design',
        typeRevision: 1,
        configurationJson: '{}',
        currentRevision: null,
        ownerUserId,
        visibility: 'public',
        aclRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      })
      return { id, ownerUserId, visibility: 'public' }
    }
    const source = await seedDefinition('emp-src', 'owner-a')
    await seedDefinition('emp-target', 'owner-b')
    await expect(
      composeForeignResourceAclFor({
        accounts: createAccountDirectoryReads,
        aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
        db,
        identity: identityPersistence,
      }).updateResourceAcl(admin, 'employee_definition', source, {
        ownerUserId: 'owner-b',
        expectedResourceId: source.id,
        expectedAclRevision: 0,
      }),
    ).rejects.toMatchObject({ code: 'resource-name-conflict', category: 'conflict' })
  })
})
