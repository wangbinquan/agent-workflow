// RFC-349 — authentication exposes one Promise application runtime while
// its historical SQLite-only fixtures live under tests/helpers/auth.
// Production persistence is shared by both database clients.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createAuthRuntimeFor } from '@/modules/identity-access/composition'
import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider(
  'RFC-349 auth provider contract',
  (harness) => {
    test('application and HTTP auth seams contain no provider handle', () => {
      // RFC-639: the auth family and its routes moved into identity-access (the PAT policy is domain now).
      const application = [
        'src/modules/identity-access/application/ports/authPersistence.ts',
        'src/modules/identity-access/application/authRuntime.ts',
        'src/modules/identity-access/domain/patPolicy.ts',
        'src/modules/identity-access/application/tokenCallAudit.ts',
      ]
      const routes = [
        'src/modules/identity-access/inbound/http/authRoutes.ts',
        'src/modules/identity-access/inbound/http/oidcAuthRoutes.ts',
        'src/modules/identity-access/inbound/http/userRoutes.ts',
      ]
      for (const relativePath of application) {
        const source = readFileSync(resolve(import.meta.dir, '..', relativePath), 'utf8')
        expect(source).not.toContain('DbClient')
        expect(source).not.toContain('PostgresqlDatabaseClient')
        expect(source).not.toContain("from '@/platform/persistence/sqlite/")
      }
      for (const relativePath of routes) {
        const source = readFileSync(resolve(import.meta.dir, '..', relativePath), 'utf8')
        expect(source).not.toContain('deps.db')
        expect(source).not.toContain("from '@/auth/sessionStore'")
        expect(source).not.toContain("from '@/auth/loginPolicy'")
      }
    })

    test('legacy auth fixtures stay in tests while middleware consumes the shared runtime', () => {
      const facades = [
        'tests/helpers/auth/loginPolicy.ts',
        'tests/helpers/auth/patStore.ts',
        'tests/helpers/auth/sessionStore.ts',
      ]
      for (const relativePath of facades) {
        const source = readFileSync(resolve(import.meta.dir, '..', relativePath), 'utf8')
        expect(source).not.toContain('DbClient')
        expect(source).not.toContain("from '@/db/schema'")
        expect(source).not.toContain("from '@/platform/persistence/sqlite/txSync'")
        expect(source).not.toContain('.select(')
        expect(source).not.toContain('.insert(')
      }

      const sqlitePolicy = readFileSync(
        resolve(import.meta.dir, '..', 'tests/helpers/auth/legacySqliteLoginPolicy.ts'),
        'utf8',
      )
      expect(sqlitePolicy).toContain('DbClient')
      // RFC-359：这份实现仍然是 SQLite 专属的（句柄类型 `DbClient` 不变），但它的事务边界改走
      // 中立原语——`dbTxSync` 是 bun:sqlite 独有的同步面，留着它等于把这条登录路径钉死在一个引擎上。
      expect(sqlitePolicy).toContain('databaseSessionFor(')
      expect(sqlitePolicy).not.toContain('dbTxSync')
    })

    test('bootstrap, password login and revocation share the Promise runtime', async () => {
      const db = harness.db
      const revalidations: string[] = []
      const auth = createAuthRuntimeFor({
        db,
        onCredentialRevoked: (reason) => revalidations.push(reason),
      })

      expect(auth.provider).toBe(harness.capabilities.provider)
      const bootstrap = auth.completeBootstrap(
        {
          id: 'auth-admin',
          username: 'auth-admin',
          displayName: 'Auth Admin',
          email: 'AUTH@example.test',
          passwordHash: 'verified-hash',
        },
        10,
      )
      expect(bootstrap).toBeInstanceOf(Promise)
      await bootstrap

      await expect(auth.findUserByUsername('auth-admin')).resolves.toMatchObject({
        id: 'auth-admin',
        email: 'auth@example.test',
        role: 'admin',
        status: 'active',
      })
      await expect(auth.getLoginPolicy()).resolves.toMatchObject({
        bootstrapCompletedAt: 10,
        passwordLoginEnabled: true,
      })

      const login = await auth.createPasswordLoginSession({
        userId: 'auth-admin',
        verifiedPasswordHash: 'verified-hash',
        userAgent: 'rfc349-test',
        now: 20,
        ttlMs: 1_000,
      })
      await expect(auth.lookupActiveSession(login.token, 21)).resolves.toMatchObject({
        user: { id: 'auth-admin', lastLoginAt: 20 },
        session: { userId: 'auth-admin', lastUsedAt: 21, expiresAt: 1_020 },
      })

      await auth.revokeSession((await auth.lookupActiveSession(login.token, 22))!.session.id, 23)
      await expect(auth.lookupActiveSession(login.token, 24)).resolves.toBeNull()
      expect(revalidations).toEqual(['bootstrap-completed', 'session-revoked'])
    })

    test('PAT resolution and password ownership fences stay provider-neutral', async () => {
      const db = harness.db
      const auth = createAuthRuntimeFor({ db, onCredentialRevoked: () => {} })
      await auth.completeBootstrap(
        {
          id: 'pat-admin',
          username: 'pat-admin',
          displayName: 'PAT Admin',
          passwordHash: 'old-hash',
        },
        1,
      )

      const created = await auth.createPat({
        userId: 'pat-admin',
        name: 'automation',
        scopes: ['tasks:execute'],
        purpose: 'general',
        now: 2,
      })
      await expect(auth.lookupActivePat(created.token, 3)).resolves.toMatchObject({
        user: { id: 'pat-admin' },
        scopes: ['tasks:execute'],
        purpose: 'general',
        patId: created.meta.id,
      })

      await auth.writeLocalPasswordIfUnmanaged({
        userId: 'pat-admin',
        passwordHash: 'new-hash',
        forcePasswordChange: false,
        activate: false,
        updatedAt: 4,
      })
      await expect(auth.findUserById('pat-admin')).resolves.toMatchObject({
        passwordHash: 'new-hash',
        updatedAt: 4,
      })
    })
  },
  { bootstrap: 'required' },
)
