// RFC-304 §2.3 崩溃恢复 — this process, named once.
//
// A task's ownership row carries the GENERATION of the daemon that claimed it.
// After a restart, recovery takes over every claimed row whose generation is not
// the running one (`taskExecutionRecovery.ts`), because the process that held it
// is gone.
//
// That only works if the generation actually changes across a restart. Minted at
// module load, it is stable for the life of the process and different in the
// next one.

import { ulid } from 'ulid'

/** This daemon process's generation. Stable while it runs, new when it restarts. */
export const DAEMON_GENERATION = ulid()
