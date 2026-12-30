// The floor this program applies, as the platform knows it: a schema version. It is the one of `UPGRADE_FLOOR`, always. Only
// the tests of the converter, which start the real program on homes of the previous format, take it away, with a file in the
// folder of their own hooks; without that folder nothing is read.
import { UPGRADE_FLOOR } from '../../domain/epochSwitch/upgradeFloor'
import { autoUpgradeTestFailure } from './autoUpgradeTestFailure'

export const upgradeFloorInForce = (): number | null =>
  autoUpgradeTestFailure('no-upgrade-floor') ? null : UPGRADE_FLOOR.schemaVersion
