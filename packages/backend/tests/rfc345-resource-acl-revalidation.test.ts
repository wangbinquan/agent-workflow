// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-345 回归防护 —— 每一次 ACL 写入都必须唤醒在线连接。
//
// 为什么这条测试存在：这条 post-commit 通知原先挂在 `services/resourceAcl` 的兼容
// 包装上（它把 `afterCommit` 硬写成 `triggerRevalidation('resource-acl-changed')`）。
// RFC-345 把数字员工 / development-config / capability-template 三处 ACL 挂载点直接
// 切到 composition 的 `updateResourceAcl`，而 composition 只在调用方**自己传**
// `afterCommit` 时才通知——三处都没传。于是降档 / 升档后，已经打开页面的人一直停在
// 旧控件上，直到他自己刷新，而他没有任何理由去刷新（RFC-324 当初就是为了消灭这件事）。
// e2e `rfc330-digital-employee-acl` 的「不刷新页面即在卡片上收敛」死在这条上。
//
// 判据：通知归 composition 所有（谁调用都发），且调用方自己的 `afterCommit` 不被吞掉。

import { readAgentFixtures } from './helpers/model'
import { beforeEach, expect, test } from 'bun:test'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import {
  composeOwnedResourceAclEndpoints,
  updateResourceAcl,
} from '../src/modules/resource-catalog/composition/resourceAcl'
import { createUser } from './helpers/userFixture'
import { recordingAclChangeNotice } from './helpers/webSocketRevalidation'
import { createAgent } from './helpers/model/resourceWrites'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'

const AGENT_FIELDS = {
  description: '',
  outputs: [] as string[],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [] as string[],
  mcp: [] as string[],
  plugins: [] as string[],
  frontmatterExtra: {},
  bodyMd: 'do the thing',
}

describeEachProvider('RFC-345 resource ACL revalidation', (harness) => {
  let db: PersistenceDb
  let admin: Actor
  let bobId: string
  let notice: ReturnType<typeof recordingAclChangeNotice>

  beforeEach(async () => {
    db = harness.db
    // RFC-649: the composition announces through the notice it is handed (bootstrap binds it to the WebSocket
    // revalidation with reason `resource-acl-changed`).
    notice = recordingAclChangeNotice()
    const owner = await createUser(db, {
      username: 'acl_owner',
      email: 'acl-owner@example.test',
      displayName: 'acl owner',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    const bob = await createUser(db, {
      username: 'acl_bob',
      email: 'acl-bob@example.test',
      displayName: 'acl bob',
      role: 'user',
      password: 'longEnoughPassword',
    })
    bobId = bob.id
    admin = buildActor({
      user: {
        id: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: 'admin',
        status: 'active',
      },
      source: 'session',
    })
  })

  test('the composition notifies live sockets on every ACL write, whoever calls it', async () => {
    const agent = await createAgent(
      db,
      { ...AGENT_FIELDS, name: 'acl-fixture' },
      {
        ownerUserId: admin.user.id,
      },
    )
    const row = (await readAgentFixtures(db, { id: agent.id }, { limit: 1 }))[0]!
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'agent',
      row,
      {
        visibility: 'private',
        grants: [{ userId: bobId, level: 'read' }],
        expectedResourceId: agent.id,
        expectedAclRevision: row.aclRevision,
      },
      { notice },
    )
    expect(notice.count(), 'ACL 写入没有唤醒在线连接 ⇒ 被改档位的人要一直等到自己刷新页面').toBe(1)
  })

  test("a caller's own post-commit effect is still run, not replaced by the notification", async () => {
    const agent = await createAgent(
      db,
      { ...AGENT_FIELDS, name: 'acl-fixture-2' },
      {
        ownerUserId: admin.user.id,
      },
    )
    const row = (await readAgentFixtures(db, { id: agent.id }, { limit: 1 }))[0]!
    let ownEffect = 0
    await updateResourceAcl(
      db,
      createAccountDirectoryReads,
      admin,
      'agent',
      row,
      {
        visibility: 'private',
        grants: [{ userId: bobId, level: 'write' }],
        expectedResourceId: agent.id,
        expectedAclRevision: row.aclRevision,
      },
      { afterCommit: () => void (ownEffect += 1), notice },
    )
    expect(ownEffect).toBe(1)
    expect(notice.count()).toBe(1)
  })
  test('RFC-380 owned writer preserves the caller post-commit effect', async () => {
    const agent = await createAgent(
      db,
      { ...AGENT_FIELDS, name: 'acl-fixture-2' },
      {
        ownerUserId: admin.user.id,
      },
    )
    const row = (await readAgentFixtures(db, { id: agent.id }, { limit: 1 }))[0]!
    let ownEffect = 0
    await composeOwnedResourceAclEndpoints(
      composeResourceCatalogFor({
        aclContributions: composeResourceAclContributions(),
        accounts: createAccountDirectoryReads,
        db,
      }),
      notice,
    ).updateResourceAcl(
      admin,
      'agent',
      row,
      {
        visibility: 'private',
        grants: [{ userId: bobId, level: 'write' }],
        expectedResourceId: agent.id,
        expectedAclRevision: row.aclRevision,
      },
      { afterCommit: () => void (ownEffect += 1) },
    )
    expect(ownEffect).toBe(1)
    expect(notice.count()).toBe(1)
  })
})
