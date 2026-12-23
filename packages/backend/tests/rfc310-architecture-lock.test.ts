// RFC-310 T7 —— development-automation 不自己写 Git 提交身份（2026-08-18 裁决：数字员工零 Git identity 注入）。
//
// 提交身份只由 source-control 的提交一处决定（`application/repositoryCommit.ts`）；daemon 的环境照常继承。这里扫模块的代码行（注释不算），
// 见到 `GIT_AUTHOR_*`、`GIT_COMMITTER_*` 或任务的 `gitUserName` / `gitUserEmail` 就红。
//
// RFC-735：原来同在这里的模块结构、分层、装配入口的消费者与退役写者四组断言，已由对每个模块都成立的规则管：目录与分层是 RFC-376 的
// 结构门与 rfc317-module-boundary，冻结表的读者是 rfc395-v1-frozen-source，权限目录逐条列在 shared 的 permission 用例里。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { backendUnits } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const MODULE = 'packages/backend/src/modules/development-automation/'
const IDENTITY = /GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|gitUserName|gitUserEmail/

/** 一份源码里写提交身份的代码行（注释行不算）。 */
function identityLines(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && IDENTITY.test(line))
    .map((line) => line.trim())
}

describe('RFC-310 T7 —— development-automation 零 Git identity 注入', () => {
  test('模块的代码里没有提交身份', () => {
    const units = backendUnits(REPO_ROOT).filter((unit) => unit.path.startsWith(MODULE))
    expect(units.length).toBeGreaterThanOrEqual(200)
    expect(
      units.flatMap((unit) => identityLines(unit.text).map((line) => `${unit.path}: ${line}`)),
    ).toEqual([])
  })

  test('负对照：环境变量与任务字段都被认出，注释不算', () => {
    const fabricated = [
      "const env = { ...process.env, GIT_AUTHOR_NAME: 'bot', GIT_COMMITTER_EMAIL: 'bot@example.com' }",
      'await commit({ gitUserName: task.gitUserName })',
      '  // GIT_AUTHOR_NAME 由 daemon 的环境带入',
      ' * gitUserName',
    ].join('\n')
    expect(identityLines(fabricated)).toEqual(fabricated.split('\n').slice(0, 2))
  })
})
