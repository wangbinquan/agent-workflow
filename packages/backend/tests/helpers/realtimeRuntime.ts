import { composeRealtimeResourceAcl } from '@/modules/resource-catalog/composition'
import { composeRealtimeTaskFacts } from '@/modules/task-execution/composition'
import { createLocalWebSocketAuthentication as composeLocalWebSocketAuthentication } from '../../src/modules/identity-access/infrastructure/local/webSocketAuthentication'
import type { WsCredentialWithExpiry } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import type { AuthenticatedAuthoritySnapshot } from '@/modules/identity-access/public/participants'
import { createAuthRuntimeFor } from '../../src/modules/identity-access/composition'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProviderApplicationBinding } from './eachProvider'
import type { IdentityAccessRuntime } from '../../src/modules/identity-access/composition'
import {
  composeRealtimeRuntimeFor,
  type RealtimeCompositionPolicy,
} from '../../src/modules/runtime-management/composition'
import type {
  RealtimeChannelAccess,
  RealtimeRuntime,
} from '../../src/modules/runtime-management/public/participants'
// RFC-650: runtime-management withdrew its two compatibility names; the credential shapes are Identity Access's.
import type {
  WebSocketCredential as RealtimeCredential,
  WebSocketAuthenticationParticipant as RealtimeCredentialAccess,
} from '../../src/modules/identity-access/public/participants'
import { composeResourceCatalogFor } from '../../src/modules/resource-catalog/composition/providerResourceCatalog'
import { redactEventPayload } from '../../src/modules/task-execution/domain/tokenReadRedaction'
import { memoryCatalogOf } from './memoryCatalog'
import { mintOpaqueIdentity } from '@/platform/contracts/opaqueIdentity'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { createMemoryScopeRows } from '@/modules/memory/composition/memoryScopeRows'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { hasMembership } from './taskMembershipFacts'
export const STUB_REALTIME_CHANNELS: RealtimeChannelAccess = Object.freeze({
  canViewTask: async () => false,
  canViewResource: async () => false,
  canViewMemory: async () => false,
  canViewStoredMemory: async () => false,
  replayTaskEvents: async () => [],
  repoImportOwnerUserId: () => null,
})

// RFC-647: the stub issues its own handles, like the local adapter it stands in for.
const stubCredentials = new WeakMap<RealtimeCredential, WsCredentialWithExpiry>()
/** A handle the stub reads back as `data` (a fixture's credential for STUB_REALTIME_CREDENTIALS). */
export function stubRealtimeCredential(data: WsCredentialWithExpiry): RealtimeCredential {
  const credential = mintOpaqueIdentity<'websocket-credential'>()
  stubCredentials.set(credential, data)
  return credential
}
function stubCredentialData(credential: RealtimeCredential): WsCredentialWithExpiry {
  const data = stubCredentials.get(credential)
  if (data === undefined) throw new Error('stub-realtime-credential-not-issued')
  return data
}
const STUB_DAEMON_CREDENTIAL: RealtimeCredential = stubRealtimeCredential({ kind: 'daemon' })

export const STUB_REALTIME_CREDENTIALS: RealtimeCredentialAccess = Object.freeze({
  revalidationKey(credential: RealtimeCredential) {
    const local = stubCredentialData(credential)
    return local.kind === 'daemon' ? 'daemon' : `${local.kind}\u0000${local.hash}`
  },
  expiresAt(credential: RealtimeCredential) {
    const local = stubCredentialData(credential)
    return local.kind === 'daemon' ? null : local.expiresAt
  },
  resolveUpgrade: async () => ({
    actor: null,
    authority: null,
    credential: STUB_DAEMON_CREDENTIAL,
  }),
  reresolve: async () => null,
})

export const STUB_REALTIME_RUNTIME: RealtimeRuntime = Object.freeze({
  channels: STUB_REALTIME_CHANNELS,
  credentials: STUB_REALTIME_CREDENTIALS,
})

export function composeTestSqliteRealtimeRuntime(input: {
  readonly daemonToken?: string
  readonly db: DbClient
  readonly identityAccess: IdentityAccessRuntime
  readonly repoImportOwnerUserId?: (batchId: string) => string | null
  readonly redactTaskEventPayload?: (
    payload: unknown,
    source: AuthenticatedAuthoritySnapshot['source'],
  ) => unknown
}): RealtimeRuntime {
  const resourceCatalog = composeResourceCatalogFor({
    aclContributions: composeResourceAclContributions(),
    accounts: createAccountDirectoryReads,
    db: input.db,
  })
  return composeRealtimeRuntimeFor({
    memoryScopes: createMemoryScopeRows,
    taskFacts: composeRealtimeTaskFacts(input.db, hasMembership),
    resources: composeRealtimeResourceAcl(input.db),
    db: input.db,
    credentials: composeLocalWebSocketAuthentication({
      auth: createAuthRuntimeFor({
        db: input.db,
        onCredentialRevoked: () => {},
        legacyDaemonTestAccess: true,
      }),
      identityAccess: input.identityAccess,
      daemonToken: input.daemonToken ?? '',
    }),
    policy: {
      resourceVisibility: resourceCatalog.authorization,
      memoryVisibility: {
        async canViewMemory(authority, actor, scope) {
          return await memoryCatalogOf(input.db).queries.canView({ authority, actor }, scope)
        },
      },
      // RFC-548: no batch imports of their own — a suite that seeds batches passes its own lookup.
      repoImportOwnerUserId: input.repoImportOwnerUserId ?? (() => null),
      redactTaskEventPayload: input.redactTaskEventPayload ?? redactEventPayload,
    },
  })
}

/**
 * RFC-359 AC-6 —— 按 provider 分派的实时运行时。WS 那一簇（11 个文件）的第一层拦路石。
 *
 * 底下本来就全是中立的：`DrizzleRealtimeStore` 的构造器收 `PersistenceDb`，
 * `composeRealtimeRuntimeFor` 与 `composeRealtimeRuntimeFor` 的函数体**逐字相同**
 * （差别只在导出包装声明的 `db` 类型），资源目录那边 `composeResourceCatalogFor` 本身就是
 * 导出的中立函数、根本不用分派。
 *
 * 所以这里只在**测试侧**按 harness 的 `applicationBinding` 判别式分派——那个联合本来就带着
 * 类型已对上的 `db`，与 `rfc359-w12-realtime-composition.test.ts` 已有的写法一致。
 *
 * **刻意不把那对孪生合成一个中立导出**：它是 RFC-349「provider-selected composition」有意留的
 * 形状，`rfc359-w12-realtime-composition` 正是钉它的；合不合并是那条线自己的决定，不该作为
 * 一次测试迁移的副作用。
 */
export function composeTestProviderRealtimeRuntime(input: {
  readonly daemonToken?: string
  readonly binding: ProviderApplicationBinding
  readonly neutralDb: PersistenceDb
  readonly identityAccess: IdentityAccessRuntime
  readonly repoImportOwnerUserId?: (batchId: string) => string | null
  readonly redactTaskEventPayload?: (
    payload: unknown,
    source: AuthenticatedAuthoritySnapshot['source'],
  ) => unknown
}): RealtimeRuntime {
  const { binding, neutralDb } = input
  const policy: RealtimeCompositionPolicy = {
    resourceVisibility: composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db: neutralDb,
    }).authorization,
    memoryVisibility: {
      async canViewMemory(authority, actor, scope) {
        return await memoryCatalogOf(neutralDb).queries.canView({ authority, actor }, scope)
      },
    },
    // RFC-548: no batch imports of their own — a suite that seeds batches passes its own lookup.
    repoImportOwnerUserId: input.repoImportOwnerUserId ?? (() => null),
    redactTaskEventPayload: input.redactTaskEventPayload ?? redactEventPayload,
  }
  if (binding.provider === 'sqlite') {
    return composeRealtimeRuntimeFor({
      memoryScopes: createMemoryScopeRows,
      taskFacts: composeRealtimeTaskFacts(binding.db, hasMembership),
      resources: composeRealtimeResourceAcl(binding.db),
      db: binding.db,
      credentials: composeLocalWebSocketAuthentication({
        auth: createAuthRuntimeFor({
          db: binding.db,
          onCredentialRevoked: () => {},
          // RFC-651: a hand-built binding without the flag is over `createInMemoryDb()` ('ready'); pass false for 'required'.
          legacyDaemonTestAccess: binding.legacyDaemonTestAccess ?? true,
        }),
        identityAccess: input.identityAccess,
        daemonToken: input.daemonToken ?? '',
      }),
      policy,
    })
  }
  return composeRealtimeRuntimeFor({
    memoryScopes: createMemoryScopeRows,
    taskFacts: composeRealtimeTaskFacts(binding.db, hasMembership),
    resources: composeRealtimeResourceAcl(binding.db),
    db: binding.db,
    credentials: composeLocalWebSocketAuthentication({
      auth: createAuthRuntimeFor({
        db: binding.db,
        onCredentialRevoked: () => {},
        legacyDaemonTestAccess: binding.legacyDaemonTestAccess ?? true,
      }),
      identityAccess: input.identityAccess,
      daemonToken: input.daemonToken ?? '',
    }),
    policy,
  })
}
