import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import { EpochSwitchError } from '../../domain/epochSwitch/model'

/** RFC-398 §7.6: deterministic fault/barrier hooks are enabled ONLY by this test-only env var.
 * A release marker is durable across SIGKILL/restart. No test configuration means no I/O.
 */
export async function autoUpgradeTestCheckpoint(point: string): Promise<void> {
  const root = process.env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
  if (!root) return
  mkdirSync(root, { recursive: true })
  appendFileSync(
    join(root, 'events.jsonl'),
    JSON.stringify({ point, pid: process.pid, parent: process.ppid }) + '\n',
  )
  const settings = join(root, 'barriers.json')
  const barriers = existsSync(settings)
    ? (JSON.parse(readFileSync(settings, 'utf8')) as string[])
    : []
  if (!barriers.includes(point) && !barriers.includes(`${point}@${process.pid}`)) return
  writeFileSync(join(root, `${point}.${process.pid}.reached`), String(process.ppid))
  while (!existsSync(join(root, `${point}.release`))) await Bun.sleep(25)
}
export function autoUpgradeTestFailure(name: string): boolean {
  const root = process.env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
  return !!root && existsSync(join(root, name))
}

/** Test-only faults supplement the real acceptance probes and the real source; nothing of production is removed. */
export function addAutoUpgradeTestFaults(
  epoch: EpochSwitchDependencies,
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (!env.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE) return
  epoch.acceptanceProbes = [
    ...(epoch.acceptanceProbes ?? epoch.probes ?? []),
    {
      id: 'rfc398-test-acceptance',
      async run() {
        await autoUpgradeTestCheckpoint('verify-called')
        return {
          id: 'rfc398-test-acceptance',
          passed: !autoUpgradeTestFailure('negative-health'),
          detail: null,
        }
      },
    },
  ]
  const sourceFor = epoch.sourceFor!
  epoch.sourceFor = (journal) => {
    const source = sourceFor(journal)
    return {
      ...source,
      async freeze(request) {
        if (journal.payload.frozen && autoUpgradeTestFailure('source-changed'))
          throw new EpochSwitchError('v3-source-changed', { category: 'source-changed' })
        return source.freeze(request)
      },
    }
  }
}
