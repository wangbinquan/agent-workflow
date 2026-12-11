// RFC-626 T14 / RFC-690 P0-2: composite SQLite release-upgrade resolution suite covering all 8
// disjoint v0.19.2 overlays (content, set-aside, schedule, code-history, multi-repo-mount, skills,
// settled-tasks, cached-repos) against a single v0.19.2 build, automatic upgrade, validation,
// hand-written oracle check, and real HTTP daemon operation sequence.
import { setDefaultTimeout } from 'bun:test'
import { registerCompositeResolutionCase } from './helpers/releaseUpgrade/rfc626'
import {
  cachedReposOperation,
  codeHistoryOperation,
  contentOperation,
  multiRepoMountOperation,
  scheduleOperation,
  setAsideOperation,
  settledTasksOperation,
  skillsOperation,
} from './helpers/releaseUpgrade/rfc626Operations'

setDefaultTimeout(240_000)
registerCompositeResolutionCase('sqlite', [
  { scenario: 'content', operate: contentOperation },
  { scenario: 'set-aside', operate: setAsideOperation },
  { scenario: 'schedule', operate: scheduleOperation },
  { scenario: 'code-history', operate: codeHistoryOperation },
  { scenario: 'multi-repo-mount', operate: multiRepoMountOperation },
  { scenario: 'skills', operate: skillsOperation },
  { scenario: 'settled-tasks', operate: settledTasksOperation },
  { scenario: 'cached-repos', operate: cachedReposOperation },
])
