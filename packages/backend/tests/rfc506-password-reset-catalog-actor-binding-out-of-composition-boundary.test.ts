// RFC-506 — 改密用例与意图目录的演员绑定（RFC-294 S10）。
//
// 行为：系统用户的改密被拒，且不哈希、不取时钟、不写、不撤销；普通用户先取一次时钟、哈希、写入，再以同一时刻撤销会话，`force` 缺省 false、
// 给 true 时透传，两次写的接收者仍是交入的认证运行时；演员绑定登记后取回、未登记的上下文抛 `intent-resource-catalog-context-not-bound`、
// 两个绑定互不串台。改密拒绝系统用户这一支此外只有 e2e（`e2e/identity-credentials.spec.ts` 经 HTTP）覆盖。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import type { Actor } from './helpers/auth/actor'
import { createResetUserPassword } from '@/modules/identity-access/application/commands/resetUserPassword'
import type { QueryContext } from '@/modules/identity-access/public/participants'
import { createIntentCatalogActorBinding } from '@/modules/intent/application/resourceCatalog'
import { ValidationError } from '@/platform/errors/domainErrors'

describe('RFC-506 ④ 迁出的用例与用例状态行为不变', () => {
  function recordingReset(systemUserId = '__system__') {
    const calls: string[] = []
    let clock = 100
    const reset = createResetUserPassword({
      systemUserId,
      credentials: {
        async writeLocalPasswordIfUnmanaged(input) {
          calls.push(`write ${JSON.stringify(input)}`)
        },
        async revokeAllSessionsForUser(userId, now) {
          calls.push(`revoke ${userId} ${now}`)
        },
      },
      hashPassword: async (plaintext) => {
        calls.push(`hash ${plaintext}`)
        return `hash(${plaintext})`
      },
      now: () => {
        clock += 1
        calls.push(`now ${clock}`)
        return clock
      },
    })
    return { calls, reset }
  }

  test('改密：系统用户被拒（ValidationError、码与文案不变），不哈希、不取时钟、不写、不撤销', async () => {
    const { calls, reset } = recordingReset()
    const error = await reset({ userId: '__system__', newPassword: 'pw', force: true }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ValidationError)
    expect(error).toMatchObject({
      code: 'system-user-immutable',
      message: 'cannot reset password for __system__',
      category: 'validation',
    })
    expect(calls).toEqual([])
    // The guard compares against the id handed in, not a constant of its own.
    const other = recordingReset('root-of-this-install')
    await expect(
      other.reset({ userId: 'root-of-this-install', newPassword: 'pw' }),
    ).rejects.toThrow('cannot reset password for __system__')
    await other.reset({ userId: '__system__', newPassword: 'pw' })
    expect(other.calls.map((call) => call.split(' ')[0])).toEqual([
      'now',
      'hash',
      'write',
      'revoke',
    ])
  })

  test('改密：先取一次时钟、哈希、写入，再以同一时刻撤销；force 缺省 false、给 true 时透传', async () => {
    const { calls, reset } = recordingReset()
    await reset({ userId: 'u1', newPassword: 'first' })
    await reset({ userId: 'u2', newPassword: 'second', force: true })
    expect(calls).toEqual([
      'now 101',
      'hash first',
      'write {"userId":"u1","passwordHash":"hash(first)","forcePasswordChange":false,"activate":true,"updatedAt":101}',
      'revoke u1 101',
      'now 102',
      'hash second',
      'write {"userId":"u2","passwordHash":"hash(second)","forcePasswordChange":true,"activate":true,"updatedAt":102}',
      'revoke u2 102',
    ])
  })

  test('改密：两次写的接收者仍是交入的认证运行时；写入失败时不撤销', async () => {
    class Runtime {
      readonly seen: string[] = []
      failWrites = false
      async writeLocalPasswordIfUnmanaged(input: { readonly userId: string }) {
        if (this.failWrites) throw new Error('write-failed')
        this.seen.push(`write ${input.userId}`)
      }
      async revokeAllSessionsForUser(userId: string, now: number) {
        this.seen.push(`revoke ${userId} ${now}`)
      }
    }
    const runtime = new Runtime()
    const reset = createResetUserPassword({
      systemUserId: '__system__',
      credentials: runtime,
      hashPassword: async (plaintext) => plaintext,
      now: () => 7,
    })
    await reset({ userId: 'u1', newPassword: 'pw' })
    expect(runtime.seen).toEqual(['write u1', 'revoke u1 7'])
    runtime.failWrites = true
    await expect(reset({ userId: 'u2', newPassword: 'pw' })).rejects.toThrow('write-failed')
    expect(runtime.seen).toEqual(['write u1', 'revoke u1 7'])
  })

  test('演员绑定：登记后取回；未登记的上下文抛同一错误；两个绑定互不串台；方法作为函数值交出后照常工作', () => {
    const first = createIntentCatalogActorBinding()
    const second = createIntentCatalogActorBinding()
    const context = { authority: 'a' } as unknown as QueryContext
    const stranger = { authority: 'b' } as unknown as QueryContext
    const actor = { id: 'u1' } as unknown as Actor
    first.bind(context, actor)
    expect(first.resolveActor(context)).toBe(actor)
    const rejected = (() => {
      try {
        first.resolveActor(stranger)
      } catch (caught) {
        return caught
      }
      return undefined
    })()
    // A plain Error with the unchanged code as its message (not a domain error with a status).
    expect(Object.getPrototypeOf(rejected)).toBe(Error.prototype)
    expect((rejected as Error).message).toBe('intent-resource-catalog-context-not-bound')
    expect(() => second.resolveActor(context)).toThrow('intent-resource-catalog-context-not-bound')
    const { bind, resolveActor } = second
    const other = { id: 'u2' } as unknown as Actor
    bind(stranger, other)
    expect(resolveActor(stranger)).toBe(other)
    expect(first.resolveActor(context)).toBe(actor)
    expect(() => first.resolveActor(stranger)).toThrow('intent-resource-catalog-context-not-bound')
    expect(Object.isFrozen(first)).toBe(true)
  })
})
