// Bun child only: the files of a home as the release tools compare them, so that "nothing was changed" means the same here.
import { homeState } from '../../scripts/release-upgrade/lib/home-state'

const home = process.argv[2]
if (!home) throw new Error('home-state requires a home')
process.stdout.write(JSON.stringify(homeState(home)))
