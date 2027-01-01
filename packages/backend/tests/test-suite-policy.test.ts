// Repository-wide regression guard for silent test-suite weakening.
//
// A committed `.only`, `.todo`, focused alias, or a new `.skip` can make CI
// green while coverage quietly disappears. Parse test sources with the
// TypeScript AST (rather than grep, which confuses comments/strings and calls
// such as actionLabel.skip()) and keep every intentional environment-gated
// skip in one reviewed inventory.

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { posix, relative, resolve, sep } from 'node:path'
import { repositoryText } from './architecture/census'
import { sourcePathReads } from './architecture/sourcePathReads'
import ts from 'typescript'
import { toPortableRelativePath } from '@/platform/execution/local/platformExec'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const TEST_ROOTS = [
  resolve(REPO_ROOT, 'packages', 'backend', 'tests'),
  resolve(REPO_ROOT, 'packages', 'shared', 'tests'),
  resolve(REPO_ROOT, 'packages', 'frontend', 'tests'),
  // Frontend keeps focused component regressions beside the feature source.
  // They need the same no-only/no-silent-skip policy as tests/ and e2e/.
  resolve(REPO_ROOT, 'packages', 'frontend', 'src'),
  resolve(REPO_ROOT, 'e2e'),
]
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const TEST_APIS = new Set(['test', 'it', 'describe'])
const TRACKED_MODIFIERS = new Set([
  'only',
  'skip',
  'skipIf',
  'runIf',
  'if',
  'todo',
  'fixme',
  'fail',
])
const FORBIDDEN_MODIFIERS = new Set(['only', 'todo', 'fixme', 'fail'])
const CONDITIONAL_SKIP_MODIFIERS = new Set(['skip', 'skipIf', 'runIf', 'if'])
const FORBIDDEN_ALIASES = new Set(['fit', 'fdescribe', 'ftest', 'xit', 'xdescribe', 'xtest'])
/**
 * A text without a match cannot hold a modifier, an alias or a gate, so its file is not parsed: about 430 of 5,400 files
 * are. White space and comments may stand before a name; a name written with an escape always means parsing.
 */
const MODIFIER_HINT = (() => {
  const trivia = String.raw`(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*`
  const names = [...TRACKED_MODIFIERS].join('|')
  return new RegExp(
    [
      String.raw`\.${trivia}(?:${names})\b`,
      String.raw`\[${trivia}['"](?:(?:${names})['"]|[^'"\n]*\\)`,
      String.raw`\b(?:${[...FORBIDDEN_ALIASES].join('|')})\b`,
      'RUN_',
      String.raw`\\u`,
    ].join('|'),
  )
})()

// These suites require an explicit external fixture, live runtime, network,
// or opt-in visual/chaos environment. Any addition/removal changes this exact
// inventory and therefore requires an intentional review of this policy.
const ALLOWED_SKIP_COUNTS: Record<string, number> = {
  // Q-1 binary/artifact parity is the explicit T18 rehearsal lane. Enabling it
  // requires all four external artifacts and fails if any is absent.
  'packages/backend/tests/rfc395-q1-dto-parity.test.ts#skipIf': 1,
  // RFC-319 R1/R2 —— 覆盖账本的**逐条对账**只在跑过全量 e2e、且拿得到 route journal
  // 时才有意义（`AW_E2E_ROUTE_JOURNAL` 由 e2e-full-nightly 提供）。PR 腿只跑 PR 档，
  // 它的命中集合天然小于全量，拿它比账本会把账本「修」成一个更宽松的值。
  // 同文件的结构检查（幽灵条目 / 排序去重 / 语料上下界）不带门，始终跑。
  // RFC-359 W6-T26 —— PostgreSQL 执行计划审计（EXPLAIN ANALYZE + buffers/loops 账本）
  // **必须有真库**才有意义：它读的是 PG 自己给出的计划节点与 buffers 计数，SQLite 上没有对应物。
  // 本地 `AW_TEST_PROVIDERS=sqlite` 时留一条**可见的** skip，而不是静默让整份账本变绿——
  // 静默通过会让「计划退化」这类回归在只跑 SQLite 的通道上永远发现不了。
  // 缺 `AW_TEST_POSTGRESQL_URL`（而不是显式只选 sqlite）时仍然**判红不 skip**，
  // 与 `describeEachProvider` 同一条硬判据。
  'packages/backend/tests/rfc359-w6-t26-postgresql-plan-audit.test.ts#skip': 1,
  // RFC-359 W8 —— schema 准备锁的**作用域**（按库隔离 / 同库互斥）同样是 PostgreSQL 专属机制：
  // SQLite 的迁移器根本没有锁，它的隔离天然是「一个文件一个库」。与上一条同一套门控——
  // 显式 `AW_TEST_PROVIDERS=sqlite` 时留一条**可见的** skip（macOS / Windows 原生 lane 就是这一档，
  // 它们没有 PG 服务容器）；选了 postgresql 却缺 URL 时仍然**判红不 skip**。
  // 这条性质有人依赖：audit-backlog 里「每文件一库」那条隔离路线整个建立在它上面。
  'packages/backend/tests/rfc359-w8-migration-lock-scope.test.ts#skip': 1,
  // RFC-370 M2：托管验证命令在任务卷里用 POSIX shell 跑真实脚本（任务镜像只有 Linux）；
  // Windows 原生 lane 没有这套 shell 语义，三条真实执行用例按平台显式跳过。
  'packages/backend/tests/rfc370-m2-verification.test.ts#skipIf': 3,
  // RFC-396: executable shebang/chmod fixtures exercise POSIX verification processes,
  // including the Linux hosted operation host. Native Windows cannot execute those
  // fixtures; Linux/macOS run the real scripts, while platform-neutral contracts run everywhere.
  'packages/backend/tests/rfc396-behavior-execution.test.ts#skipIf': 1,
  // The eight H5 limitation-review cases (2026-10-28) run on the same executable
  // verification fixture as the original seven.
  'packages/backend/tests/rfc396-verification.test.ts#skipIf': 15,
  'packages/backend/tests/rfc396-verification-environment.test.ts#skipIf': 1,
  'packages/backend/tests/architecture/rfc319-endpoint-coverage.test.ts#skipIf': 1,
  'packages/backend/tests/architecture/rfc319-route-coverage.test.ts#skipIf': 1,
  'packages/backend/tests/rfc238-mcp-runtime-test-real-e2e.test.ts#skipIf': 1,
  // RFC-356 —— 三条都是**平台能力**门控，不是「这条测不通就跳过」：
  //   · workspace-reclaim / iso-key-generations 用 `chmod 0500` 造「删不掉」的屏障来证
  //     `blocked` 与换代，而 Windows 上 chmod 是 no-op（RFC-254 实测），屏障立不起来；
  //     那一侧的等价覆盖由 windows-platform 腿上的注入式断言承担（design §11 证明力声明）。
  //   · process-tree-quiesce 是**双向**门控：POSIX 侧证进程组语义，win32 侧证「没有 job
  //     时立刻回 unknown、绝不空等预算」——两条各自只在对应平台有意义。
  'packages/backend/tests/rfc356-workspace-reclaim.test.ts#skipIf': 3,
  'packages/backend/tests/rfc356-iso-key-generations.test.ts#skipIf': 2,
  'packages/backend/tests/rfc356-process-tree-quiesce.test.ts#skipIf': 2,
  // A folder in which nothing can be made (`chmod 0500`) stands in for one that git has just lost; the bit means nothing
  // on Windows and to root. The retry after git's other wording, and the refusal that is final at once, run everywhere.
  'packages/backend/tests/git-ref-beside-a-finishing-run.test.ts#skipIf': 2,
  // The stand-in's late output starts from SIGTERM, which Windows cannot deliver. There the plan keeps
  // counting from the stand-in's own start, watched by the end-to-end case that uses it.
  'packages/backend/tests/e2e-runtime-scenario-stub.test.ts#skipIf': 1,
  // POSIX process-group semantics; the same file exercises Job Objects on Windows.
  'packages/backend/tests/rfc254-process-tree-ownership.test.ts#skipIf': 2,
  // Bun's detached `.cmd` pipe behaviour requires a real Windows kernel.
  'packages/backend/tests/rfc254-version-probe-cmd-wrapper.test.ts#skipIf': 1,
  // The activation-frame and compiled Bun target/output relay regressions require
  // a real Windows kernel; the latter also requires a compiled artifact. The other two are POSIX only:
  // a daemon killed by a signal, whose launcher keeps leading the target's process group; and a record of
  // the launcher behind half a line of its target, which share one stderr only there.
  'packages/backend/tests/rfc328-process-preactivation.test.ts#skipIf': 4,
  // RFC-625: GetProcessTimes/WaitForSingleObject need a real Windows kernel; windows-platform.yml
  // explicitly runs all four native cases in this suite. Its platform-neutral cases run everywhere.
  'packages/backend/tests/rfc625-daemon-process-identity.test.ts#skipIf': 1,
  // RFC-626: symbolic links and permission bits need a POSIX filesystem, and an entry cannot be
  // made unreadable for a privileged user; every other case of the suite runs everywhere.
  'packages/backend/tests/rfc626-content-inventory-walk.test.ts#skipIf': 3,
  // RFC-626: "no database file at the stored location" is a state of a file location only;
  // the PostgreSQL leg of the same suite has nothing of the kind to construct.
  'packages/backend/tests/rfc626-target-retire.test.ts#skipIf': 1,
  'packages/backend/tests/rfc135-runtimes-status.test.ts#skipIf': 2,
  'packages/backend/tests/rfc208-unbounded-git-and-permits.test.ts#skipIf': 1,
  'packages/backend/tests/rfc193-force-include.test.ts#skipIf': 1,
  'packages/backend/tests/rfc253-script-snippets.test.ts#skipIf': 5,
  'packages/backend/tests/rfc234-system-agent-run.test.ts#skipIf': 1,
  'packages/backend/tests/runtime-routes-registry.test.ts#skipIf': 1,
  'packages/backend/tests/rfc205-mirror-origin-sanitize.test.ts#skipIf': 1,
  'packages/backend/tests/claude-skill-injection-2026-08-09.test.ts#skipIf': 1,
  'packages/backend/tests/claude-dependency-injection-2026-08-09.test.ts#skipIf': 5,
  // RFC-370: coordinator migration runs in the shared PostgreSQL CI selection;
  // only an explicitly SQLite-only lane skips it. Missing selected PG URL fails.
  'packages/backend/tests/rfc349-database-migration-coordinator.integration.test.ts#skip': 1,
  // RFC-712: the real SQLite → PostgreSQL switch with a real source application, the same selection as above.
  'packages/backend/tests/rfc712-real-provider-switch.integration.test.ts#skip': 1,
  // RFC-714: instant rollback after a real switch on a real daemon, the same selection as above.
  'packages/backend/tests/rfc714-real-daemon-rollback.integration.test.ts#skip': 1,
  // RFC-715: the PostgreSQL restore kill matrix runs real processes against a disposable PostgreSQL target only.
  'packages/backend/tests/rfc715-restore-kill-matrix-postgresql.integration.test.ts#skip': 1,
  // RFC-716: the PostgreSQL backup kill matrix, the same disposable-target selection.
  'packages/backend/tests/rfc716-backup-kill-matrix-postgresql.integration.test.ts#skip': 1,
  // RFC-716: the downgrade rollback runs an operator-provided older checkout (AW_TEST_OLDER_BACKEND_MAIN).
  'packages/backend/tests/rfc716-downgrade-restore.integration.test.ts#skip': 1,
  // RFC-717: the PostgreSQL cases of the archive member oracle and of the member behaviour run only with a real server.
  'packages/backend/tests/rfc717-archive-member-oracle.test.ts#skip': 1,
  'packages/backend/tests/rfc717-archive-members.test.ts#skip': 1,
  // Remaining RFC-349 standalone evidence requires an explicit disposable PG target.
  'packages/backend/tests/rfc349-postgresql-logical-migration.integration.test.ts#skip': 1,
  'packages/backend/tests/rfc349-postgresql-target-faults.integration.test.ts#skip': 1,
  // 写矩阵要一台一次性外置 PostgreSQL（postgresql-evidence 提供），普通跑批跳过。
  'packages/backend/tests/rfc349-postgresql-write-matrix.integration.test.ts#skip': 1,
  // RFC-357：CI 的 `test-backend-postgresql` lane 起一台 postgres 服务容器后**必跑**这条
  // （lane 里有一道 grep，一旦它 skip 就 `::error::` 退出——skip 也算通过，绿着骗人是
  // 这类环境门控最容易掉进去的坑）。普通 backend 跑批没有 URL，因此在这里记一次。
  'packages/backend/tests/rfc357-postgresql-page.integration.test.ts#skip': 1,
  // RFC-359 W2-T11b：能力矩阵的真 PostgreSQL 半边按环境门控 skip（过渡形态，design §11.1 自认反面
  // 教材）；真库 lane 的 `(skip).*real PostgreSQL` grep 保证有库时必跑。T19e harness 落地后删除。
  'packages/backend/tests/rfc359-engine-capabilities.test.ts#skip': 1,
  'e2e/clarify.spec.ts#skip': 1,
  'e2e/focus-ring-clip.spec.ts#skip': 1,
  // RFC-319 REPO-42（2026-08-26）：这里曾是 2 —— 一条是 gitea 夹具未配置时的条件跳过
  // （合法，保留），另一条是文件底部一个**只有注释、没有断言**的 SSH 空壳
  // `describe.skip`。它记的理由（「要等 daemon 支持自定义 GIT_SSH_COMMAND」）本身
  // 就是错的：util/git.ts:43-49 早就把环境里的 GIT_SSH_COMMAND 层叠保留了。空壳已删，
  // 覆盖改由 packages/backend/tests/rfc319-ssh-repo-access.test.ts 用桩 ssh 真跑。
  'e2e/git-protocols.spec.ts#skip': 1,
  // Explicitly billed/provider-backed and activated only by the local
  // pre-release package script; ordinary CI must keep both drivers skipped.
  'e2e/release-runtime.spec.ts#skip': 2,
  'e2e/rfc250-visual-states.spec.ts#skip': 1,
  // RFC-319 B80（5e7e08f0f）WF-22：xyflow 的 Shift+click 多选在 Playwright webkit 上不稳，
  // 与 workflow-editor.spec.ts#skip 同一条上游问题；那笔的 CI run 被后续 push 取消，
  // 这条登记在下一笔的 run 上才补（2026-08-25）。
  'e2e/rfc319-canvas-editing-ops.spec.ts#skip': 1,
  'e2e/visual-regression.spec.ts#skip': 1,
  'e2e/workflow-editor.spec.ts#skip': 1,
  'packages/backend/tests/git-repo-cache-submodule.test.ts#skipIf': 2,
  'packages/backend/tests/integration-chaos/chaos-scenarios.integration.test.ts#skipIf': 1,
  'packages/backend/tests/integration-opencode/opencode-live.integration.test.ts#skipIf': 1,
  // RFC-281 T1 part3: LIVE workspace-boundary cases against the real opencode
  // binary. Same env gate as the sibling live suite (RUN_OPENCODE_INTEGRATION
  // + an opencode auth context); the always-on gate/assembly assertions in that
  // file are NOT skipped.
  'packages/backend/tests/integration-opencode/rfc281-boundary.integration.test.ts#skipIf': 1,
  'packages/backend/tests/mcp-probe-http-integration.test.ts#skipIf': 2,
  'packages/backend/tests/mcp-probe-stdio-integration.test.ts#skipIf': 1,
  // RFC-370: the task-image `mcp-probe` operation spawns the same real stdio
  // fixture as the suite above, under the same RUN_GIT_NETWORK gate; its
  // dispatch and contract cases always run.
  'packages/backend/tests/rfc370-hosted-mcp-probe.test.ts#skipIf': 1,
  'packages/backend/tests/opencode-models.test.ts#skipIf': 1,
  'packages/backend/tests/worktree-submodule-init.test.ts#skipIf': 1,
  // RFC-310 PR-0：symlink/mkfifo 攻击夹具依赖 POSIX 语义（Windows 造 symlink 需
  // 特权、无 mkfifo）；其余 sink/预算/traversal 拒绝用例三平台全跑。
  'packages/backend/tests/rfc310-pr0-evidence-sink-probe.test.ts#skipIf': 1,
  // RFC-748: a script without its permission to run, an interpreter that is missing and a symbolic link a tool leaves
  // behind are conditions of a POSIX file system. What a task container says about such a script, and every other round
  // of a repair, run everywhere.
  'packages/backend/tests/rfc748-repair-round.test.ts#skipIf': 1,
  'packages/backend/tests/rfc748-verification-script-start.test.ts#skipIf': 1,
  // RFC-310 T71：GB 级 soak 默认关（成本），由 evidence-soak-nightly 那格打开。
  // 它的 RUN_EVIDENCE_SOAK 已登记在 REQUIRED_GATE_ACTIVATIONS 里，不是无人执行的 skip。
  'packages/backend/tests/rfc310-evidence-soak.test.ts#skipIf': 1,
  // RFC-747: these cases hold or hide a directory with its permissions. Windows has no such permissions and the
  // superuser is not bound by them; the counting, the record of a failed run and its message are tested everywhere.
  'packages/backend/tests/rfc747-maintenance-pieces.test.ts#skipIf': 2,
}

interface TestModifierUse {
  file: string
  line: number
  modifier: string
}

interface OptInGateUse {
  file: string
  line: number
  gate: string
}

interface GateActivationCheck {
  file: string
  marker: string
}

// Every RUN_* switch referenced by a test must have a concrete automated
// activation path. This prevents a locally green, permanently skipped suite:
// adding a new switch makes the exact-name assertion fail until CI owns it.
const REQUIRED_GATE_ACTIVATIONS: Record<string, GateActivationCheck[]> = {
  RUN_CHAOS: [{ file: '.github/workflows/ci-work.yml', marker: "RUN_CHAOS: '1'" }],
  RUN_GIT_NETWORK: [{ file: '.github/workflows/ci-work.yml', marker: "RUN_GIT_NETWORK: '1'" }],
  // RFC-310 T71：GB 级证据落盘 soak。默认关是成本决定（2GB 下载 + 2GB 临时磁盘），
  // 不是可靠性存疑——所以它必须有一条真在跑的自动化路径，否则就是个永远不执行的
  // 断言。nightly 那格就是它的执行者。
  RUN_EVIDENCE_SOAK: [
    {
      file: '.github/workflows/evidence-soak-nightly.yml',
      marker: "RUN_EVIDENCE_SOAK: '1'",
    },
  ],
  RUN_GIT_PROTOCOLS: [
    { file: '.github/workflows/git-protocols-e2e.yml', marker: "RUN_GIT_PROTOCOLS: '1'" },
  ],
  RUN_LIVE_RUNTIME_E2E: [
    {
      file: 'package.json',
      marker:
        '"e2e:release-runtimes": "RUN_LIVE_RUNTIME_E2E=1 PLAYWRIGHT_JSON_OUTPUT_NAME=test-results/release-runtime-report.json playwright test e2e/release-runtime.spec.ts --project=chromium --workers=1 --reporter=list,json",',
    },
  ],
  RUN_OPENCODE_INTEGRATION: [
    {
      file: '.github/workflows/integration-opencode.yml',
      marker: "RUN_OPENCODE_INTEGRATION: '1'",
    },
  ],
  RUN_VISUAL_REGRESSION: [
    {
      file: 'package.json',
      marker:
        '"test:visual": "RUN_VISUAL_REGRESSION=1 playwright test e2e/visual-regression.spec.ts e2e/rfc250-visual-states.spec.ts --project=chromium",',
    },
    {
      file: '.github/workflows/visual-regression-nightly.yml',
      marker: 'run: bun run test:visual -- --retries=0 --workers=2',
    },
  ],
}

function optInGateName(node: ts.Node): string | null {
  let gate: string | null = null
  let receiver: ts.Expression | null = null

  if (ts.isPropertyAccessExpression(node)) {
    gate = node.name.text
    receiver = node.expression
  } else if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    gate = node.argumentExpression.text
    receiver = node.expression
  }

  if (
    !gate?.startsWith('RUN_') ||
    !receiver ||
    !ts.isPropertyAccessExpression(receiver) ||
    !ts.isIdentifier(receiver.expression) ||
    receiver.expression.text !== 'process' ||
    receiver.name.text !== 'env'
  ) {
    return null
  }
  return gate
}

function listTestFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) files.push(...listTestFiles(path))
    else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) files.push(path)
  }
  return files
}

function rootTestApi(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return TEST_APIS.has(expr.text) ? expr.text : null
  if (ts.isPropertyAccessExpression(expr)) return rootTestApi(expr.expression)
  if (ts.isElementAccessExpression(expr)) return rootTestApi(expr.expression)
  if (ts.isCallExpression(expr)) return rootTestApi(expr.expression)
  if (ts.isParenthesizedExpression(expr)) return rootTestApi(expr.expression)
  return null
}

function parseTestModifiers(
  file: string,
  sourceText: string,
): { modifiers: TestModifierUse[]; aliases: TestModifierUse[]; gates: OptInGateUse[] } {
  const modifiers: TestModifierUse[] = []
  const aliases: TestModifierUse[] = []
  const gates: OptInGateUse[] = []
  if (!MODIFIER_HINT.test(sourceText)) return { modifiers, aliases, gates }
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )

  const visit = (node: ts.Node): void => {
    const gate = optInGateName(node)
    if (gate) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      gates.push({ file, line, gate })
    }

    if (ts.isPropertyAccessExpression(node)) {
      const modifier = node.name.text
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      if (TRACKED_MODIFIERS.has(modifier) && rootTestApi(node.expression)) {
        modifiers.push({ file, line, modifier })
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      TRACKED_MODIFIERS.has(node.argumentExpression.text) &&
      rootTestApi(node.expression)
    ) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      modifiers.push({ file, line, modifier: node.argumentExpression.text })
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      FORBIDDEN_ALIASES.has(node.expression.text)
    ) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      aliases.push({ file, line, modifier: node.expression.text })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  return { modifiers, aliases, gates }
}

interface CachedTestFileEntry {
  readonly absolute: string
  readonly portableRel: string
  readonly text: string
}

let cachedTestFileInventory: readonly CachedTestFileEntry[] | null = null

function getTestFileInventory(): readonly CachedTestFileEntry[] {
  if (cachedTestFileInventory !== null) return cachedTestFileInventory
  const entries: CachedTestFileEntry[] = []
  for (const absolute of TEST_ROOTS.filter((root) => existsSync(root)).flatMap(listTestFiles)) {
    const portableRel = toPortableRelativePath(relative(REPO_ROOT, absolute))
    entries.push({ absolute, portableRel, text: repositoryText(absolute) })
  }
  cachedTestFileInventory = entries
  return entries
}

function collectTestModifiers(): {
  modifiers: TestModifierUse[]
  aliases: TestModifierUse[]
  gates: OptInGateUse[]
} {
  const modifiers: TestModifierUse[] = []
  const aliases: TestModifierUse[] = []
  const gates: OptInGateUse[] = []

  for (const entry of getTestFileInventory()) {
    // RFC-254 T32: the repo-relative path is this inventory's KEY, and the
    // inventory is checked in with `/`. `relative` returns the HOST spelling,
    // so on Windows every key came back as `packages\backend\tests\...` and not
    // one of them matched — the policy reported the entire reviewed inventory
    // as both missing and unexpected, which reads like a mass regression rather
    // than a separator. The counts were right all along; only the spelling was
    // not, so the path is normalized once, here, where it becomes a key.
    const parsed = parseTestModifiers(entry.portableRel, entry.text)
    modifiers.push(...parsed.modifiers)
    aliases.push(...parsed.aliases)
    gates.push(...parsed.gates)
  }

  return { modifiers, aliases, gates }
}

const MODULE_REPLACER =
  /^(?:mock\.module|vi\.(?:mock|doMock|unmock|doUnmock|importActual|importMock))$/

/** The relative and `@/` paths a file hands to `mock.module` / `vi.mock` and its relatives; a path inside a string is none. */
function replacedModules(file: string, text: string): string[] {
  if (!/\b(?:mock\.module|vi\.\w*(?:[mM]ock|importActual)\w*)\b/.test(text)) return []
  const found: string[] = []
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && MODULE_REPLACER.test(node.expression.getText(source))) {
      const [target] = node.arguments
      if (
        target !== undefined &&
        ts.isStringLiteralLike(target) &&
        /^(?:@|\.{1,2})\//.test(target.text)
      )
        found.push(target.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** Whether a file of `bun:test` runs cases side by side and also waits inside a matcher; what a comment or a string says is neither. */
function waitsInAMatcherBesideOthers(file: string, text: string): boolean {
  if (!text.includes("'bun:test'")) return false
  if (!/\.\s*concurrent\b/.test(text) || !/\.\s*(?:rejects|resolves)\b/.test(text)) return false
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  let areSideBySide = false
  let waits = false
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      const of = node.expression.getText(source)
      if (node.name.text === 'concurrent') areSideBySide ||= /^(?:test|it|describe)\b/.test(of)
      if (/^(?:rejects|resolves)$/.test(node.name.text)) waits ||= /^expect\s*\(/.test(of)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return areSideBySide && waits
}

/** `file: path` for every replaced module that is no file; `@/` is the `src/` of the file's own package. */
function missingReplacedModules(
  file: string,
  text: string,
  isFile: (repositoryPath: string) => boolean,
): string[] {
  const own = file.split('/').slice(0, 2).join('/')
  return replacedModules(file, text)
    .filter((path) => {
      const base = path.startsWith('@/')
        ? `${own}/src/${path.slice(2)}`
        : posix.join(posix.dirname(file), path)
      return !['', '.ts', '.tsx', '/index.ts', '/index.tsx'].some((end) => isFile(base + end))
    })
    .map((path) => `${file}: ${path}`)
}

describe('repository test-suite policy', () => {
  const inventory = collectTestModifiers()

  test('AST scanner catches test modifiers without grep false positives', () => {
    const probe = parseTestModifiers(
      'policy-probe.test.ts',
      `
        // test.skip('comment only', () => {})
        const text = "describe.only('string only')"
        actionLabel.skip()
        test.only.each([1])('focused parameterized', () => {})
        test.each([1]).skip('parameterized skip', () => {})
        test.runIf(false)('conditional run', () => {})
        test.describe
          .fixme('playwright fixme', () => {})
        describe['todo']('unfinished')
        test.fail('expected failure', () => {})
        fit('focused alias', () => {})
        const directGate = process.env.RUN_DIRECT_PROBE
        const bracketGate = process.env['RUN_BRACKET_PROBE']
      `,
    )

    expect(probe.modifiers.map(({ modifier }) => modifier).sort()).toEqual(
      ['only', 'skip', 'runIf', 'fixme', 'todo', 'fail'].sort(),
    )
    expect(probe.aliases.map(({ modifier }) => modifier)).toEqual(['fit'])
    expect(probe.gates.map(({ gate }) => gate)).toEqual(['RUN_DIRECT_PROBE', 'RUN_BRACKET_PROBE'])
  })

  // RFC-294 R50: files whose text has no hint of a modifier, alias or gate are not parsed. Each text below holds exactly
  // one of them, so a hint that is too narrow loses it.
  test('the text check before parsing misses no spelling of a modifier, an alias or a gate', () => {
    const found = (text: string) => {
      const { modifiers, aliases, gates } = parseTestModifiers('policy-probe.test.ts', text)
      return [
        ...modifiers.map(({ modifier }) => modifier),
        ...aliases.map(({ modifier }) => modifier),
        ...gates.map(({ gate }) => gate),
      ]
    }
    expect(found("test.skip('a', () => {})")).toEqual(['skip'])
    expect(found("test\n  // the reason\n  .only('a', () => {})")).toEqual(['only'])
    expect(found("describe./* a * b */todo('a')")).toEqual(['todo'])
    expect(found("test. // the reason\n  fixme('a')")).toEqual(['fixme'])
    expect(found("test['fail']('a', () => {})")).toEqual(['fail'])
    expect(found(`test[ /* a */ "runIf"](true)('a', () => {})`)).toEqual(['runIf'])
    expect(found("test['sk\\ip']('a', () => {})")).toEqual(['skip'])
    expect(found("test.\\u0073kip('a', () => {})")).toEqual(['skip'])
    expect(found("xit ('a', () => {})")).toEqual(['xit'])
    expect(found('const on = process.env.RUN_PROBE')).toEqual(['RUN_PROBE'])
    expect(found("const on = process.env['RUN\\x5fPROBE']")).toEqual(['RUN_PROBE'])
    expect(found("test('skip only', () => { if (todo) fail() })")).toEqual([])
  })

  test('focused and unresolved test declarations are forbidden', () => {
    const forbidden = inventory.modifiers.filter(({ modifier }) =>
      FORBIDDEN_MODIFIERS.has(modifier),
    )
    expect([...forbidden, ...inventory.aliases]).toEqual([])
  })

  // RFC-254 T32 regression guard. The reviewed inventory above is keyed by a
  // repo-relative path spelled with `/`, but the keys are DISCOVERED with
  // `path.relative`, which answers in the host spelling. On Windows that made
  // every single key miss, so the policy declared the whole reviewed inventory
  // simultaneously missing and unexpected — a diff that looks like a mass
  // regression and is really one separator.
  //
  // This guard is only capable of going red on a host whose separator is `\`,
  // which is exactly the host that had the bug; on POSIX it passes trivially
  // and simply costs nothing.
  test('discovered inventory keys are spelled portably, not host-natively', () => {
    const hostSpelled = [...inventory.modifiers, ...inventory.aliases, ...inventory.gates]
      .map(({ file }) => file)
      .filter((file) => file.includes('\\'))
    expect(hostSpelled).toEqual([])
  })

  test('every skip is an explicitly reviewed environment-gated exception', () => {
    const actual: Record<string, number> = {}
    for (const use of inventory.modifiers.filter(({ modifier }) =>
      CONDITIONAL_SKIP_MODIFIERS.has(modifier),
    )) {
      const key = `${use.file}#${use.modifier}`
      actual[key] = (actual[key] ?? 0) + 1
    }
    expect(actual).toEqual(ALLOWED_SKIP_COUNTS)
  })

  test('every opt-in RUN_* test gate is activated by automation', () => {
    const discovered = [...new Set(inventory.gates.map(({ gate }) => gate))].sort()
    expect(discovered).toEqual(Object.keys(REQUIRED_GATE_ACTIVATIONS).sort())

    const checks: Record<string, boolean> = {}
    for (const [gate, activations] of Object.entries(REQUIRED_GATE_ACTIVATIONS)) {
      for (const activation of activations) {
        const key = `${gate}#${activation.file}`
        const source = readFileSync(resolve(REPO_ROOT, activation.file), 'utf8')
        checks[key] = source.split(/\r?\n/).some((line) => line.trim() === activation.marker)
      }
    }
    expect(checks).toEqual(Object.fromEntries(Object.keys(checks).map((key) => [key, true])))
  })

  test('git-protocol workflow re-runs when its shared daemon harness changes', () => {
    const source = readFileSync(
      resolve(REPO_ROOT, '.github/workflows/git-protocols-e2e.yml'),
      'utf8',
    )
    expect(source.match(/^\s+- 'e2e\/harness\.ts'$/gm)).toHaveLength(2)
  })

  // 为什么存在：测试在**模块顶层**用 `readFileSync(resolve(<literal-rooted>, 'x.ts'))` 读源文件时，
  // 那条路径既不是 import（typecheck 看不见），也不长成一个完整的字面量（上面那条只认带引号的
  // 整条路径，捞不到 `resolve(base, 'x.ts')` 这种分段拼法）。2026-09-11 实撞：删
  // `sqliteNodeRunMintParticipant.ts` 后 `rfc359-w47-node-run-mint-program.test.ts` 在文件顶层读它，
  // 本机全量扫只在汇总行多一个 `1 error`（bun 印成 `# Unhandled error between tests`，既无
  // `(fail)` 也无 `error:` 前缀），推上去两个分片才红。
  //
  // 这里把 `resolve(...)` / `join(...)` 的**字面量拼接**静态求值（`import.meta.dir` 取文件所在目录，
  // 模块作用域里由字面量拼出来的 const 参与求值），再看 `readFileSync` 的第一参数落到哪个文件。
  // 只判**带扩展名、且在仓库内**的路径；运行时才生成的路径拼不出来（根不是字面量），自然不进判据。
  // 显式预算（2026-09-12 实撞）：这条判据要对**全部测试语料**（784 个含 `readFileSync(` 的
  // 文件）逐个跑 `ts.createSourceFile` 做完整 TS 解析——工作量随语料增长，而 bun 的默认超时是
  // 固定 5000ms。本机 0.81s，macOS 分片上实测 **5061ms** 正好撞线（run 里报
  // `this test timed out after 5000ms`，主干因此红了一格，而那一提只改了一个 markdown）。
  //
  // 这就是本轮反复遇到的「绝对预算 vs 相对工作量」：固定毫秒对着一个会变大的工作量，
  // 迟早在别人的提交上红。给一个宽裕的显式预算——它仍然抓得住真的挂死（那会是分钟级），
  // 但不会因为语料多了几个文件或 runner 忙了就翻车。
  test('every source path a test reads at module scope still exists', () => {
    const missing: string[] = []
    for (const { absolute: file, text } of getTestFileInventory()) {
      if (!text.includes('readFileSync(')) continue
      for (const target of sourcePathReads(file, text)) {
        if (target.startsWith(REPO_ROOT) && /\.[a-z0-9]{1,5}$/i.test(target) && !existsSync(target))
          missing.push(`${relative(REPO_ROOT, file)} reads ${relative(REPO_ROOT, target)}`)
      }
    }
    expect(missing.sort()).toEqual([])
  }, 60_000)

  // Why: a module replaced under a path that names no file replaces nothing — the test goes on against the real module and
  // stays green. A move leaves such paths behind (they are strings, no compiler looks at them); the guards of RFC-571…650
  // looked for the paths of the files each of them had moved. One was left when this rule was written (RFC-735): the tasks
  // page test replaced a component deleted long ago.
  test('every module a test replaces exists', () => {
    const isFile = (path: string): boolean => {
      const absolute = resolve(REPO_ROOT, path)
      return existsSync(absolute) && statSync(absolute).isFile()
    }
    const missing = TEST_ROOTS.filter((root) => existsSync(root)).flatMap((root) =>
      readdirSync(root, { recursive: true })
        .map(String)
        .filter((path) => /\.tsx?$/.test(path))
        .flatMap((path) => {
          const absolute = resolve(root, path)
          const file = toPortableRelativePath(relative(REPO_ROOT, absolute))
          return missingReplacedModules(file, repositoryText(absolute), isFile)
        }),
    )
    expect(missing.sort()).toEqual([])
  }, 60_000)

  test('negative control: replaced modules that are gone are named, for both runners and both path forms', () => {
    const files = new Set([
      'packages/frontend/src/components/Kept.tsx',
      'packages/backend/src/modules/orders/index.ts',
      'packages/backend/tests/helpers/orders.ts',
    ])
    const isFile = (path: string): boolean => files.has(path)
    expect(
      missingReplacedModules(
        'packages/frontend/tests/page.test.tsx',
        "vi.mock('@/components/Kept', () => ({}))\nvi.mock('@/components/Gone', () => ({ Gone: () => <i /> }))\n" +
          "vi.mock('react', () => ({}))\nconst real = await vi.importActual<object>('../src/gone')",
        isFile,
      ),
    ).toEqual([
      'packages/frontend/tests/page.test.tsx: @/components/Gone',
      'packages/frontend/tests/page.test.tsx: ../src/gone',
    ])
    expect(
      missingReplacedModules(
        'packages/backend/tests/helpers/goldens.ts',
        "mock.module('@/modules/orders', () => ({}))\nmock.module('./orders', () => ({}))\n" +
          "mock.module('@/services/orders', () => ({}))\nconst text = \"mock.module('@/services/other', x)\"",
        isFile,
      ),
    ).toEqual(['packages/backend/tests/helpers/goldens.ts: @/services/orders'])
  })

  // 为什么存在：workflow 的 `paths:` 触发器与 `scripts/**` 里硬写的源文件清单都是**纯字符串**，
  // 源文件被删或被搬走时没有任何编译期或本地测试会红。两种都实撞过——
  //   · `scripts/rfc359-p0-mutations.ts` 的指纹清单指着已删的
  //     `platform/persistence/sqliteCommittedEventStore.ts`，只在真 PostgreSQL 那条 lane 里以
  //     ENOENT 冒出来，main 已经红了才被发现（c16ff9f4e）；
  //   · `maintenance-soak-nightly.yml` 的 `paths:` 还指着合一前的
  //     `platform/persistence/sqlite/maintenanceRunStore.ts`，于是改了真正那份文件，夜跑
  //     **静默不触发**——没有红，只有覆盖面凭空消失。
  // 只看不含 glob 的字面路径；带 `*` 的通配段照旧由各自的 workflow 负责。
  test('every literal repository path in workflows and scripts still exists', () => {
    const sources: string[] = []
    for (const root of ['.github/workflows', 'scripts']) {
      const dir = resolve(REPO_ROOT, root)
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        if (!/\.(ya?ml|ts)$/.test(entry.name)) continue
        sources.push(readFileSync(resolve(dir, entry.name), 'utf8'))
      }
    }
    // 只认**带引号的字面量**（YAML 的 `- 'path'` 与 TS 的字符串）；注释散文里出现的同形路径
    // 不算（`scripts/depcheck.ts` 就在注释里写过一个「会去找但并不存在」的 tsconfig 路径）。
    const referenced = new Set<string>()
    for (const source of sources) {
      for (const match of source.matchAll(
        /(['"])((?:packages\/(?:backend|frontend|shared|system-mocks)|e2e|scripts)\/[A-Za-z0-9_./-]+\.(?:tsx?|sql|json|ya?ml))\1/g,
      )) {
        referenced.add(match[2]!)
      }
    }
    expect([...referenced].filter((path) => !existsSync(resolve(REPO_ROOT, path))).sort()).toEqual(
      [],
    )
  })

  // RFC-359 AC-6 —— 双引擎用例里不得残留 bun:sqlite 专有的同步终结符。
  //
  // 为什么这条测试存在：`.run()` / `.get()` / `.all()` 是 bun:sqlite 的**同步**终结符。同一条
  // 语句在 provider 中立面上返回的是一个 promise，写成 `db.insert(...).values(...).run()` 就是
  // 一次没人 await 的写——SQLite 上同步落库、看不出问题，PostgreSQL 上行还没落，后面的 HTTP
  // 请求先到，于是 409 / 外键 23503。它**不会稳定复现**：本机赢了这个竞态就是绿的，CI 上输了
  // 才红（commit 93b5c6409 的 `routes-memory-distill-jobs` 与 `rfc310-pr1b-config-routes-errors`
  // 就是这么把 main 推红的）。所以判据放在源代码层。
  //
  // 范围限定在**走共用 HTTP 作用域**（`describeEachProviderHttpApplication`）的用例上：那是
  // AC-6 正在批量迁入的那批，今天是干净的零，于是可以零容忍。更早那批直接用
  // `describeEachProvider` 的文件里仍有存量同步终结符（多数是 await 过的、不致命），它们
  // 归 `rfc359-w5-t19f` 那条只降不升的账本管，不在这里一次性摊开。
  // 这四条与上面那条同理：都要遍历**全部测试语料**做文本/AST 判据，工作量随语料增长，
  // 而 bun 的默认超时是固定 5000ms。它们目前本机只要 0.09–0.34s，但 macOS 分片上的时序放大
  // 实测约 6×（上面那条 0.81s 撞到了 5061ms），余量会随语料变大而消失。统一给显式预算——
  // 真挂死是分钟级，照样抓得住。
  test('provider HTTP tests carry no bun:sqlite-only sync terminals', () => {
    const offenders: string[] = []
    for (const { absolute: file, portableRel, text: source } of getTestFileInventory()) {
      // 守卫自身写着这些终结符的字面量（正则与提示文案里），不能把自己扫进去。
      if (file === import.meta.path) continue
      if (!source.includes('describeEachProviderHttpApplication')) continue
      const hits = source.match(/\.(?:run|get|all)\(\)/g) ?? []
      if (hits.length > 0) {
        offenders.push(`${portableRel}: ${hits.length}`)
      }
    }
    expect(
      offenders.sort(),
      '共用 HTTP 作用域的用例里出现了 bun:sqlite 专有的同步终结符（`.run()` / `.get()` / `.all()`）。' +
        '它们在中立面上返回 promise：不 await 就是一次悬空的写（PostgreSQL 上行还没落，' +
        '下一步就读不到），await 了也只是把 SQLite 的写法带进了中立面。改成 await 的语句：' +
        '写用 `await db.insert(...).values(...)`，读用 `const [row] = await db.select()...`。',
    ).toEqual([])
  }, 60_000)

  // RFC-359 —— 上一条的**姊妹坑**：把 `.all()` / `.get()` 去掉之后，原来靠它同步取值的那些
  // `expect(...)` 变成了在断言一个 **query builder 对象**。`toHaveLength(0)` 这种碰巧会红
  // （builder 没有 length），`toBeTruthy()` / `not.toBeNull()` 这类**会静静地绿**——
  // 用例还在跑，测的已经不是那回事了。rfc310-pr3-upload-security 迁移时实撞一次。
  test('provider HTTP tests never assert on an un-awaited query builder', () => {
    const offenders: string[] = []
    const pattern =
      /expect\(\s*(?!await\b)(?:[\w$]+\.)?(?:db|tx|transaction)\s*\.(?:select|insert|update|delete)\(/
    for (const { absolute: file, portableRel, text: source } of getTestFileInventory()) {
      if (file === import.meta.path) continue
      if (!source.includes('describeEachProviderHttpApplication')) continue
      source.split('\n').forEach((line, index) => {
        if (pattern.test(line)) {
          offenders.push(`${portableRel}:${String(index + 1)}`)
        }
      })
    }
    expect(
      offenders.sort(),
      '有 `expect(db.select()...)` 这样的断言少了 `await`：断言的是 builder 对象本身，不是行。' +
        '中立面上查询只有 await 之后才会执行——写成 `expect(await db.select()...)`。',
    ).toEqual([])
  }, 60_000)

  // 2026-09-12 —— `daemon-start` 里两条用例内部 `waitForReady(stdout, 10_000)`，自己却跑在
  // bun 的 **5s 默认预算**上：快机器「daemon 起得够快」就过，慢机器必红（macOS 分片实撞两条）。
  // 兄弟用例给的都是 15–30s。判据写死：**一条用例的预算必须大于它自己等待的上限**。
  test('a test that waits N ms declares a budget larger than N', () => {
    const offenders: string[] = []
    const testStart = /^(\s*)test\(/
    // 只扫 bun 的用例：`e2e/*.spec.ts` 是 Playwright，超时来自它自己的 config，
    // 不是 `test(fn, ms)` 的第三个实参，拿这条判据去套它只会得到噪声。
    for (const { absolute: file, portableRel, text } of getTestFileInventory()) {
      if (file === import.meta.path || file.includes(`${sep}e2e${sep}`)) continue
      if (!text.includes('waitFor')) continue
      const lines = text.split('\n')
      lines.forEach((line, index) => {
        if (!testStart.test(line)) return
        let depth = 0
        let started = false
        let end = index
        for (; end < lines.length; end += 1) {
          for (const character of lines[end]!) {
            if (character === '{') {
              depth += 1
              started = true
            } else if (character === '}') depth -= 1
          }
          if (started && depth <= 0) break
        }
        const body = lines.slice(index, end + 1).join('\n')
        // 第一个实参里不许出现换行 / 括号：贪婪跨行会把 `waitForFile(x)).toBe(true)` 后面
        // 某个无关数字也吃进来（本轮实撞的假阳性）。
        const waits = [...body.matchAll(/waitFor\w*\(\s*[^,()\n]*,\s*([0-9_]+)\s*\)/g)].map(
          (match) => Number(match[1]!.replaceAll('_', '')),
        )
        if (waits.length === 0) return
        const declared = /\},\s*([0-9_]+)\)/.exec(lines[end] ?? '')
        const budget = declared === null ? 5_000 : Number(declared[1]!.replaceAll('_', ''))
        if (budget <= Math.max(...waits)) {
          offenders.push(
            `${portableRel}:${String(index + 1)} ` +
              `budget=${String(budget)} wait=${String(Math.max(...waits))}`,
          )
        }
      })
    }
    expect(
      offenders.sort(),
      '有用例内部等待的上限 >= 它自己的超时预算：那样它只在「被等的东西刚好够快」时绿，' +
        '在慢机器 / 忙分片上必红。给它一个明显大于等待上限的预算（bun 的缺省只有 5s）。',
    ).toEqual([])
  }, 60_000)

  // 2026-09-12 —— `rfc247-token-audit` 的 AC-20 三条用例原来用
  // `await new Promise((r) => setTimeout(r, 50))` 当「让 fire-and-forget 落库」的手段。
  // 在 bun:sqlite 上够（同 tick 落盘），迁到双引擎之后 PostgreSQL 是真实往返——本机够、
  // 忙分片不够，CI 的 ubuntu shard 7/8 实红两条。**睡一觉不是同步手段**：
  // 正向用 `tests/helpers/eventually.ts` 读到为止，负向补因果屏障（再发一次已知会写的请求）。
  test('provider HTTP tests do not sleep to wait for a write', () => {
    const offenders: string[] = []
    const pattern = /new Promise\([^)]*\)\s*=>\s*setTimeout|Bun\.sleep\(/
    for (const { absolute: file, portableRel, text: source } of getTestFileInventory()) {
      if (file === import.meta.path) continue
      if (!source.includes('describeEachProviderHttpApplication')) continue
      const lines = source.split('\n')
      lines.forEach((line, index) => {
        if (!pattern.test(line)) return
        // 显式豁免：上一行写 `// sleep-ok: <理由>`。**不是所有睡眠都是「等写入」**——
        // 有的是刻意推进时钟（`plugins-http` 让 `installedAt` 严格递增），那种改成谓词
        // 等待反而不对。零容忍 + 带理由的豁免，比「判据自己猜意图」诚实。
        if (/^\s*\/\/\s*sleep-ok:/.test(lines[index - 1] ?? '')) return
        // **轮询不算，直线式才算。** 两者的区别不在「有没有上界」，而在**谁在做同步**：
        //   · 坏形态：睡一觉然后断言 —— 睡眠时长**就是**同步手段，慢机器上必然偶发红。
        //   · 好形态：`loop { 查一下; 满足就 break; sleep(退避) }` —— **那个检查**才是同步，
        //     睡眠只是退避。上界写成 deadline（`Date.now() + …`）还是计数（`attempt < 500`）
        //     都一样。
        // 判据因此是「循环里有条件驱动的出口（`break` / `return` / `throw`），或循环条件里
        // 有函数调用（在查什么）」，不是「有没有 deadline」。前三版各漏一种：把 deadline 当
        // 必要条件（漏了计数式上界，`review-state-machine`）、只认 `break`（漏了
        // `return session` / `throw new Error('timed out')` 这类，`rfc238` / `rfc300` /
        // `rfc349` 的 waitFor 辅助函数全是这么写的）。每一版都是**拿它跑真实数据**才发现的。
        // 这样 `for (let i = 0; i < 3; i++) await sleep(50)` 仍会被判坏：它既不 break
        // 也不查任何东西，等于一个拆成三段的睡眠。
        // `findLast` 要 es2023 的 lib，本仓 target 更低——手写倒着找。
        let head = 0
        for (let back = index - 1; back >= 0; back -= 1) {
          if (/^\s*(?:test|it)\(/.test(lines[back] ?? '')) {
            head = back
            break
          }
        }
        const body = lines.slice(head, index + 1).join('\n')
        const loop = /\b(?:for|while)\s*\(([^)]*)\)/.exec(body)
        const polling =
          loop !== null &&
          (/\b(?:break|return|throw)\b/.test(body) || /\w\s*\(/.test(loop[1] ?? ''))
        if (polling) return
        offenders.push(`${portableRel}:${String(index + 1)}`)
      })
    }
    expect(
      offenders.sort(),
      '共用 HTTP 作用域的用例里出现了直线式睡眠。逐条分三类处置：' +
        '①「等一个写入落库」⇒ 改用 helpers/eventually 的 `eventually` / `eventuallyAtLeast` ' +
        '读到为止；②「断言某件事没发生」⇒ 补**因果屏障**（再发一次已知会写的请求，' +
        '等它落库再断言「除它之外没有别的行」——时间不是屏障，因果才是）；' +
        '③ 确实与写入无关（刻意推进时钟之类）⇒ 在上一行写 `// sleep-ok: <理由>` 豁免。' +
        '前两类在 PostgreSQL 的真实往返上必然间歇性红，而且在本机永远是绿的。',
    ).toEqual([])
  }, 60_000)

  // 2026-12-31 —— `rfc398-rfc349-finalize` 在 CI 上四次、`rfc213-restore` 在 macOS 上多次挂满时限，子进程都早已做完退出。
  // Bun 1.4.3 的 `expect(promise).rejects` / `.resolves` 在匹配器里再转一圈事件循环，外面那一圈取回来、还没有派发的事件就
  // 丢了；管道可读与子进程退出只报一次，丢了就再也等不到。几条用例同时跑，丢的是旁边那条用例的。
  test('cases that run side by side do not wait inside a matcher', () => {
    const offenders = getTestFileInventory().filter(({ portableRel, text }) =>
      waitsInAMatcherBesideOthers(portableRel, text),
    )
    expect(
      offenders.map(({ portableRel }) => portableRel),
      '几条用例同时跑的文件里有 `await expect(promise).rejects` 或 `.resolves`：旁边那条用例的子进程会因此丢掉输出或' +
        '“已退出”，一直等到时限。先等出结果再断言：`expect(await rejectionOf(work)).toMatchObject(…)`' +
        '（tests/helpers/rejectionOf.ts）、`expect(await work)…`。见 docs/dev-gotchas.md“在匹配器里等”。',
    ).toEqual([])
  }, 60_000)

  test('negative control: a matcher that waits is seen beside concurrent cases only', () => {
    const waits = 'await expect(work()).rejects.toThrow()'
    const asked = (body: string, runner = 'bun:test') =>
      waitsInAMatcherBesideOthers('a.test.ts', `import { expect, test } from '${runner}'\n${body}`)
    expect(asked(`test.concurrent('a', async () => { ${waits} })`)).toBe(true)
    expect(asked(`describe.concurrent('a', () => { test('b', async () => { ${waits} }) })`)).toBe(
      true,
    )
    expect(
      asked(
        `test.concurrent.each([1])('a', async () => {})\n${waits.replace('rejects', 'resolves')}`,
      ),
    ).toBe(true)
    expect(asked(`test('a', async () => { ${waits} })`)).toBe(false)
    expect(asked(`// not test.concurrent(…)\ntest('a', async () => { ${waits} })`)).toBe(false)
    expect(
      asked(`test.concurrent('a', async () => { expect(await rejectionOf(work())).toBe(1) })`),
    ).toBe(false)
    expect(asked(`// ${waits}\ntest.concurrent('a', async () => {})`)).toBe(false)
    expect(asked(`test.concurrent('a', async () => { ${waits} })`, 'vitest')).toBe(false)
  })
})
