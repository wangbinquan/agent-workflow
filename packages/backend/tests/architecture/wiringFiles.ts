// RFC-737 / RFC-739 — the files that put parts together: a module's `composition.ts` and its `composition/`, and everything in
// `bootstrap/` except the program. RFC-737 had left out all of `bootstrap/` but `daemonModules/`, taking the rest for the
// program; most of it assembles, and business decisions, SQL and a whole upgrade program had settled there.
//
// The program is the daemon's life: in which order it starts, moves to another database and stops, and what happens when a step
// fails. Its files are named here one by one, each with what it decides. They follow rules of their own (`programRules.ts`);
// `rfc739-bootstrap-programs` holds them to those rules and this list to the directory: a file that decides nothing any more
// is an assembly file again and leaves the list.

const BOOTSTRAP = 'packages/backend/src/bootstrap/'

/** `<file>` → what it decides. */
export const PROGRAM_FILES: Readonly<Record<string, string>> = {
  'daemonStart.ts':
    'the start itself: the lock, the checks of the host, the database, the session, the listener, and where it ends when one of them refuses',
  'developmentReload.ts':
    'the reload of a daemon that is being developed: which generation runs, and where it listens',
  'daemonLifecycleProgram.ts':
    'the ordered program of boot steps and jobs, and what a failing step does to the start',
  'daemonProviderSession.ts':
    'the controller of the sessions: one runs, a candidate waits, and a failed move goes back to the source',
  'daemonProviderBootstrap.ts':
    'the session controller, the migration admission and the listener joined into one daemon, and how it stops',
  'daemonProviderMigrationAdmission.ts':
    'what of the daemon keeps running while its database is moved',
  'daemonProviderRuntimeRouter.ts':
    'which session answers a request or a socket while one is being replaced',
  'daemonProviderRuntimeSession.ts':
    'the life of one session: its jobs, its application work and what closes in which order',
  'daemonProviderRuntimeHandles.ts':
    'how each kind of job is started, paused, drained and closed by the session that owns it',
  'executionActivation.ts':
    'background jobs that wait for the execution authority, and leaving when it is lost',
  'executionInitialization.ts':
    'the recovery that runs between getting the execution authority and saying so',
}

export function isWiringFile(
  path: string,
  programs: Readonly<Record<string, string>> = PROGRAM_FILES,
): boolean {
  if (path.startsWith(BOOTSTRAP))
    return path.endsWith('.ts') && !Object.hasOwn(programs, path.slice(BOOTSTRAP.length))
  return /^packages\/backend\/src\/modules\/[^/]+\/composition(?:\.ts$|\/.+\.ts$)/.test(path)
}
