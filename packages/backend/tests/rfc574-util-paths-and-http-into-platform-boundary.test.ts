// RFC-574 — 安装目录与两条迁移链的位置（RFC-294 W9-D）。
//
// 迁移目录按 backend 包根解析：文件换了层级，解析就会落空，而编译与单测都看不出来。这里锁两条链都找得到、都有迁移日志，
// 安装目录与它下面的文件跟随 `AGENT_WORKFLOW_HOME`。搬迁本身由一般规则管（顶层名单、platform 不取模块、编译）。
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appHome, Paths } from '../src/platform/configuration/installationPaths'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const BACKEND = resolve(import.meta.dir, '..')

describe('RFC-574 —— 安装目录与两条迁移链的位置', () => {
  let previousHome: string | undefined

  beforeEach(() => {
    previousHome = process.env.AGENT_WORKFLOW_HOME
  })

  afterEach(() => {
    if (previousHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
    else scopedEnv.set('AGENT_WORKFLOW_HOME', previousHome)
  })

  test('两条迁移链解析到 backend 包根下的 db/，都有迁移日志', () => {
    expect(Paths.migrationsDir).toBe(join(BACKEND, 'db', 'migrations'))
    expect(Paths.postgresqlMigrationsDir).toBe(join(BACKEND, 'db', 'postgresql-migrations'))
    expect(existsSync(join(Paths.migrationsDir, 'meta', '_journal.json'))).toBe(true)
    expect(existsSync(join(Paths.postgresqlMigrationsDir, 'meta', '_journal.json'))).toBe(true)
  })

  test('安装目录与它下面的文件跟随 AGENT_WORKFLOW_HOME', () => {
    scopedEnv.set('AGENT_WORKFLOW_HOME', join(BACKEND, 'probe-home'))
    expect(appHome()).toBe(join(BACKEND, 'probe-home'))
    expect(Paths.root).toBe(join(BACKEND, 'probe-home'))
    expect(Paths.config).toBe(join(BACKEND, 'probe-home', 'config.json'))
    expect(Paths.daemonInfo).toBe(join(BACKEND, 'probe-home', '.daemon.info'))
    // The two migration chains are part of the source tree, not of the installation.
    expect(Paths.migrationsDir).toBe(join(BACKEND, 'db', 'migrations'))
  })
})
