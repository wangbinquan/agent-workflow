// RFC-254 T1 — platform-parameterized execution/path primitives.
//
// WHY THIS EXISTS
// ---------------
// The daemon shipped POSIX-only for its whole life, so a set of platform facts
// were spelled inline as literals: `/dev/null`, `':'`-joined PATH lists,
// `lastIndexOf('/')` to take a dirname, and `x.startsWith(`${root}/`)` to ask
// "is this path inside that root". Every one of those is wrong on Windows, and
// the last one is wrong in a way that does not throw — it silently answers
// `false` for every real path, which turns an allow-check into "deny everything"
// and a deny-check into "permit everything" depending on the caller.
//
// The RFC-254 design gate proved that a hand-maintained list of these sites is
// never complete (three separate reviews produced three different, all-wrong
// counts), so coverage is enforced by a whole-repo negative scan —
// `tests/rfc254-platform-surface-guard.test.ts` — rather than by anybody's
// memory. This module is the single destination that scan points call sites at.
//
// EVERY export takes `platform` explicitly. That is not ceremony: the win32
// branches have to be executable on the Linux/macOS CI legs, and a helper that
// reads `process.platform` internally can only ever exercise the host's own
// branch (RFC-254 design gate P2-1). Production call sites use the
// `*ForHost` wrappers at the bottom, which freeze the current platform once.

import { posix, win32 } from 'node:path'

/** The null sink: `NUL` is a reserved device name on Windows, not a path. */
export function nullDevice(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

/**
 * The `GIT_CONFIG_GLOBAL` value that means "no global config" for git — and,
 * unlike a host null-device redirect, it is ALWAYS the POSIX `/dev/null`.
 *
 * git-for-Windows is an MSYS2 build: it understands `/dev/null`, but chokes on
 * the Windows `NUL` device as a *config path* (`fatal: unable to access 'NUL':
 * Invalid argument`, observed on the RFC-254 ARM64 VM). Pointing
 * `GIT_CONFIG_GLOBAL` at `NUL` therefore makes EVERY git invocation fail — most
 * visibly, OpenCode's worktree detection can fall back to the "global" project
 * at `/`. `/dev/null` is correct on
 * POSIX too, so this is host-independent. (The `NUL` device is still right for
 * `git diff --no-index -- NUL`, which git special-cases — that stays
 * `nullDevice()`.)
 */
export const GIT_NULL_CONFIG_PATH = '/dev/null'

/**
 * Join directories into one PATH-style search list. Windows separates with `;`
 * because `:` is the drive-letter separator (`C:\bin` would split into two
 * meaningless entries).
 */
export function pathListJoin(dirs: readonly string[], platform: NodeJS.Platform): string {
  return dirs.join(platform === 'win32' ? ';' : ':')
}

/**
 * Split a PATH-style search list back into directories, dropping empties.
 * Callers that must extend an inherited PATH need the same separator rule.
 */
export function pathListSplit(list: string, platform: NodeJS.Platform): string[] {
  return list.split(platform === 'win32' ? ';' : ':').filter((entry) => entry.length > 0)
}

/**
 * Spawn options every production child needs on the host platform.
 *
 * `windowsHide` keeps a console-subsystem child from flashing (and, for a
 * long-running agent, *storming*) console windows in the user's face. The
 * multica reference implementation hit exactly this — a visible console per
 * grandchild — before hiding the window.
 */
export function platformSpawnOptions(platform: NodeJS.Platform): { windowsHide?: true } {
  return platform === 'win32' ? { windowsHide: true } : {}
}

/**
 * Case-fold + separator-fold a path for lexical comparison.
 *
 * Windows path comparison is case-INSENSITIVE (NTFS folds case) and accepts
 * both separators, so `C:/Foo` and `c:\foo` name the same directory. Comparing
 * them case-sensitively is a real defect in both directions: an allow-check
 * would reject a legitimate path, and a deny-check would miss a path it was
 * supposed to block (`docs/dev-gotchas.md` records the macOS instance of this
 * exact bug class, where a case-folding mismatch let a nested mount be treated
 * as a sibling).
 */
function foldForCompare(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.replaceAll('/', '\\').toLowerCase() : value
}

/**
 * True iff `candidate` IS `root` or lies lexically beneath it.
 *
 * LEXICAL ONLY — it does not touch the filesystem and does not resolve `..`,
 * symlinks or reparse points. Callers that need those guarantees must have
 * already canonicalized both operands. This replaces the
 * `x === root || x.startsWith(`${root}/`)` idiom and nothing more.
 *
 * An empty `root` is never "containing" anything — the old idiom would have
 * accepted every absolute path against `''` via the `/` prefix.
 */
export function isLexicallyInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  if (root.length === 0) return false
  const sep = platform === 'win32' ? win32.sep : posix.sep
  const foldedRoot = foldForCompare(root, platform)
  const foldedCandidate = foldForCompare(candidate, platform)
  if (foldedCandidate === foldedRoot) return true
  const prefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`
  return foldedCandidate.startsWith(prefix)
}

// --- host-frozen wrappers (production call sites use these) ------------------

/** The host's null sink. */
export const NULL_DEVICE_FOR_HOST = nullDevice(process.platform)

export function platformSpawnOptionsForHost(): { windowsHide?: true } {
  return platformSpawnOptions(process.platform)
}

export function isLexicallyInsideForHost(root: string, candidate: string): boolean {
  return isLexicallyInside(root, candidate, process.platform)
}

// --- explicit cross-platform PATH assembly utilities -------------------------

/**
 * Minimal system directories for callers that deliberately construct a PATH.
 *
 * POSIX base utilities normally live in `/usr/bin:/bin`; Windows spreads
 * the equivalents across four directories under `%SystemRoot%`, and omitting
 * `System32` alone leaves the child unable to start at all.
 *
 * `WindowsPowerShell\v1.0` is included because OpenCode's own shell selection
 * probes `pwsh` then `powershell` before falling back to `cmd`
 * (opencode `core/src/shell.ts:98-106`); without it the agent silently drops to
 * the weakest shell dialect on the list.
 */
export function controlledSystemPathEntries(
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
): string[] {
  if (platform !== 'win32') return ['/usr/bin', '/bin']
  const root = systemRoot !== undefined && systemRoot.length > 0 ? systemRoot : 'C:\\Windows'
  return [
    `${root}\\System32`,
    root,
    `${root}\\System32\\Wbem`,
    `${root}\\System32\\WindowsPowerShell\\v1.0`,
  ]
}

/**
 * RFC-254 T23 — the PATH a script node's interpreter runs with.
 *
 * The interpreter's own directory comes first, followed by platform base
 * directories. This keeps an explicitly resolved interpreter first.
 * POSIX keeps the historical five-entry list byte-for-byte.
 */
export function buildScriptPath(
  interpreterDir: string,
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
): string {
  const base =
    platform === 'win32'
      ? controlledSystemPathEntries('win32', systemRoot)
      : ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  return pathListJoin(
    [interpreterDir, ...base].filter((p) => p.length > 0),
    platform,
  )
}

/**
 * The user's home directory, from whichever variable this platform uses.
 *
 * Windows populates `USERPROFILE`; `HOME` is only present when some POSIX-ish
 * tool put it there. Reading `HOME` alone misses stock Windows installations.
 */
export function platformHomeEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') return env.HOME
  return env.USERPROFILE ?? env.HOME
}

/**
 * Normalize a repository- or worktree-RELATIVE path into its portable form.
 *
 * These paths are DATA, not OS paths: they are persisted in port values, fed to
 * agents inside prompts, matched against workflow definitions, and consumed by
 * downstream nodes. `node:path.relative` returns backslashes on Windows, so
 * without this the same workflow produced `docs\a.md` on one platform and
 * `docs/a.md` on another — a difference that reaches the model's input and the
 * stored output, not just a display string. (Found by the RFC-254 Windows e2e
 * survey: `output kinds` and `mcp-runtime-playground` both failed on exactly
 * this, and both are production behaviour rather than test formatting.)
 *
 * Forward slash is the portable spelling: Windows APIs accept it, and every
 * other consumer in this repo already assumes it.
 *
 * ONLY WINDOWS IS REWRITTEN, and that is not a shortcut — it is the correct
 * rule. `\` is a SEPARATOR only there; on POSIX it is a perfectly legal
 * character inside a filename, so rewriting it would not normalize the path,
 * it would silently name a DIFFERENT one (`a\b.md`, one file, becomes `a/b.md`,
 * a file in a directory). Gating costs nothing, because the case it protects
 * cannot arise on the platform being rewritten.
 */
export function toPortableRelativePath(
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return relativePath
  return relativePath.replaceAll('\\', '/')
}
