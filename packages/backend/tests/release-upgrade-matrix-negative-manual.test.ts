// RFC-398 T9 / §7.5 negative proof 3, RFC-749: with autoEpochMigration=false `start` used to ask for `db migration plan`. This
// version converts nothing, so a home from before the floor hears the same as with the automatic upgrade on.
import { setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  installationBelowFloor,
  UPGRADE_FLOOR,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { changedFiles, homeState } from '../../../scripts/release-upgrade/lib/home-state'
import { readRegistry } from '../../../scripts/release-upgrade/lib/io'
import { buildReleaseHome } from './helpers/releaseUpgrade/build'
import { sourceCli } from './helpers/releaseUpgrade/daemon'
import { equal, invariant } from './helpers/releaseUpgrade/data'

setDefaultTimeout(120_000)
test('with the automatic upgrade off a v0.19.2 home is told to go through v0.20.1, not to plan a conversion', async () => {
  const built = await buildReleaseHome(
    readRegistry().releases.find((r) => r.tag === 'v0.19.2')!,
    'sqlite',
  )
  const configPath = join(built.home, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      ...(JSON.parse(readFileSync(configPath, 'utf8')) as object),
      autoEpochMigration: false,
    }),
  )
  const before = homeState(built.home),
    child = sourceCli(built, ['start', '--host', '127.0.0.1', '--port', '0'])
  const timer = setTimeout(() => child.process.kill('SIGKILL'), 60_000)
  try {
    equal(await child.exited, 1, `manual refusal\n${child.output}`)
    invariant(
      child.output.includes(installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })),
      `manual refusal said something else\n${child.output}`,
    )
    invariant(!child.output.includes('db migration plan'), 'a command that refuses is taught')
    equal(changedFiles(before, homeState(built.home)), [], 'manual refusal changed the home')
  } finally {
    clearTimeout(timer)
    child.process.kill('SIGKILL')
    await child.exited
    await built.close()
  }
})
