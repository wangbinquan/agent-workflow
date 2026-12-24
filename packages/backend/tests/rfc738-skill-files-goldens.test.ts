// RFC-738 — the skill use cases answer, write and leave behind what they did before they left `infrastructure/legacy/`:
// a standalone deployment, whose skills are files on disk.
//
// Why this file exists: none of the fourteen golden suites covered skills, and the behaviour suites assert answers and
// rows, not the order of the checks against the statements and the file effects, nor what is left after a fault, a crash
// or somebody else's write in between. The move of the use cases to `application/skills/` re-orders all of that if it
// goes wrong, on one engine or one of the content stores only — so this file replays the recordings of
// `tests/helpers/skillCatalogGoldens.ts` (which says what a call keeps) and fails on any difference: a statement added,
// dropped, re-bound or moved across a file effect, an id or clock draw moved, another answer, error, row, file or log
// line. `tests/helpers/skillGoldenSuite.ts` says how to record.
import { describeSkillGoldens } from './helpers/skillGoldenSuite'

describeSkillGoldens('RFC-738 skill goldens, files on disk', 'rfc738-skill-files-goldens.json', [
  'files',
  'upgraded',
])
