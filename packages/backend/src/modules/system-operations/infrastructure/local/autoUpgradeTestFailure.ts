import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Whether a test placed a file of this name in the folder of its hooks (`autoUpgradeTestHooks.ts`, the same test-only variable).
 * It reads and writes nothing, because the schema asks here as well (`upgradeFloor.ts`): what imports the schema stays read-only.
 */
export function autoUpgradeTestFailure(name: string): boolean {
  const root = process.env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
  return !!root && existsSync(join(root, name))
}
