// An operation writes down absolute paths, and the installation it worked on may have been moved or copied since. The daemon
// asks as well, before it replaces a pointer: nothing here may load the switch itself.
import { pathInMovedFolder } from '@/platform/content/locations/movedFolder'
import type { EpochSourceLocation } from '@/platform/persistence/migration/run/types'
import type { EpochSwitchJournal } from './model'

type Recorded = Pick<EpochSwitchJournal['payload'], 'operationId' | 'source' | 'inputs'>

/** The folder the installation had when an operation on this machine wrote its paths down. */
function installationThen({ operationId, source, inputs }: Recorded): string | undefined {
  if (source.location.kind !== 'backup') return inputs.contentRoot?.root
  // The content root of a restored backup is the backup, laid out below `<installation>/database-migrations/<operation>/`.
  const operation = new RegExp(`[\\\\/]database-migrations[\\\\/]${operationId}[\\\\/]`)
  const [installation, below] = source.location.root.split(operation)
  return below === undefined ? undefined : installation
}

/** Where a path is today that such an operation recorded; `installation` is the folder its installation has now. */
export function recordedPathToday(recorded: Recorded, path: string, installation: string): string {
  const then = installationThen(recorded)
  return then === undefined ? path : pathInMovedFolder(path, then, installation)
}

/** A recorded source with each of its paths where it is today. */
export function sourceToday(
  recorded: EpochSourceLocation,
  today: (path: string) => string,
): EpochSourceLocation {
  switch (recorded.kind) {
    case 'postgresql-database':
      return recorded
    case 'backup':
      return { ...recorded, root: today(recorded.root) }
    case 'sqlite-file':
      return { ...recorded, path: today(recorded.path), pointerPath: today(recorded.pointerPath) }
  }
}
