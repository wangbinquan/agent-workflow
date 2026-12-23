// RFC-619 — 凭据助手的入口（RFC-294 W9-D）。
//
// git 凭据助手是另起的进程：单二进制里它是构建脚本登记的入口，源码运行时是 `src/main.ts` 的子命令。两处写的都是路径字符串，
// 写错了只有真的去推送才会发现。带负对照（命令解析）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gitCredentialHelperValue } from '@/platform/execution/local/gitCredentialLease'
import { binaryEntries } from './architecture/architectureReport'
import { BINARY_ENTRIES } from './architecture/rfc294Gates'

const BACKEND = resolve(import.meta.dir, '..')
const REPO = resolve(BACKEND, '..', '..')
const SRC = join(BACKEND, 'src')

/** The argv of a `!'a' 'b' …` git credential helper value, unquoted. */
function helperArgv(value: string): string[] {
  expect(value.startsWith('!')).toBe(true)
  return [...value.slice(1).matchAll(/'((?:[^']|'"'"')*)'/g)].map((match) =>
    match[1]!.replaceAll(`'"'"'`, "'"),
  )
}

describe('RFC-619 —— 凭据助手的入口', () => {
  test('单二进制带着凭据助手，架构门的入口清单与构建脚本一致', () => {
    const helper = 'packages/backend/src/platform/execution/local/gitCredentialHelper.ts'
    const built = binaryEntries(readFileSync(join(REPO, 'scripts', 'build-binary.ts'), 'utf8'))
    expect(built).toContain(helper)
    expect([...BINARY_ENTRIES]).toContain(helper)
  })

  test('源码运行时凭据助手命令里的入口就是存在的 src/main.ts', () => {
    const argv = helperArgv(gitCredentialHelperValue())
    expect(argv[1]).toBe('run')
    expect(argv[2]).toBe(join(SRC, 'main.ts'))
    expect(existsSync(argv[2]!)).toBe(true)
    expect(argv.at(-1)).toBe('__git-credential')
  })
})

describe('RFC-619 —— 负对照（伪造源码）', () => {
  test('命令解析认得出入口位置，包括带空格与单引号的路径', () => {
    expect(
      helperArgv(`!'/opt/bun' 'run' '/home/a b/it'"'"'s/src/main.ts' '__git-credential'`),
    ).toEqual(['/opt/bun', 'run', "/home/a b/it's/src/main.ts", '__git-credential'])
  })
})
