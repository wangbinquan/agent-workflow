// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-387: test-only legacy launch configuration fixture; production uses the daemon session bundle.
// RFC-103 T2 + RFC-108 T4 — single source for launch-time runtime config.
//
// Resolves the settings that must be threaded into `TaskContinuationDependencies` for EVERY
// scheduler-kicking entry point (JSON start / multipart start / resume / retry /
// repair-resume / parked clarify+review resume / fusion). Before this lived in
// routes/tasks.ts and only the task routes used it, so other production kicks
// (fusion, parked clarify/review resume) ran nodes with no commit&push, no
// concurrency cap, and — pre-RFC-108 — no hard-timeout floor (Codex impl gate
// P2). Hoisting it here lets all routes share one resolver.

import { createFileTaskLaunchConfigurationQueries } from '@/modules/task-execution/infrastructure/local/fileTaskLaunchConfiguration'
import {
  resolveTaskCommitPushFromReader,
  resolveTaskLaunchRuntimeFromReader,
} from '@/modules/task-execution/application/launchConfiguration'

export function resolveCommitPushConfig(configPath: string) {
  return resolveTaskCommitPushFromReader(createFileTaskLaunchConfigurationQueries(configPath).read)
}

export function resolveLaunchRuntimeConfig(configPath: string) {
  return resolveTaskLaunchRuntimeFromReader(
    createFileTaskLaunchConfigurationQueries(configPath).read,
  )
}
