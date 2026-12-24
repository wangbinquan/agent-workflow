// RFC-737 — the files that put parts together: a module's `composition.ts`, its `composition/`, and the per-module files
// of the program (`bootstrap/daemonModules/`). The rest of `bootstrap/` is the program itself (the order of starting and
// stopping, failures, the switch of the database), whose structure the lifecycle tables describe.
export function isWiringFile(path: string): boolean {
  return /^packages\/backend\/src\/(?:modules\/[^/]+\/composition(?:\.ts$|\/.+\.ts$)|bootstrap\/daemonModules\/.+\.ts$)/.test(
    path,
  )
}
