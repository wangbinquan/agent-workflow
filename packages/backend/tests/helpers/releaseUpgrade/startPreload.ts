// Test-only preload in the isolated fixture home's bunfig.toml; the start entry is untouched.
// Decorates the real composition ONLY to stop the program AFTER its real database entry returns.
import { mock } from 'bun:test'
import { autoUpgradeTestCheckpoint } from '@/modules/system-operations/infrastructure/local/autoUpgradeTestHooks'
import { NATIVE_PREPARED } from './cliCommand'

if (process.argv.includes('start')) {
  const composition = await import('@/modules/system-operations/composition/daemonDatabase')
  const prepare = composition.prepareDaemonDatabaseProviderForBoot
  mock.module('@/modules/system-operations/composition/daemonDatabase', () => ({
    ...composition,
    prepareDaemonDatabaseProviderForBoot: async (...args: Parameters<typeof prepare>) => {
      const prepared = await prepare(...args)
      await autoUpgradeTestCheckpoint(NATIVE_PREPARED)
      return prepared
    },
  }))
}
