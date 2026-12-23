import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

/**
 * The agent run of production: its driver, its options and results, and the plugin-load judgment. RFC-735: until now the list
 * also named two test helpers (the native compatibility run and its options), so seven text locks were satisfied by the text of
 * a test helper alone and said nothing about production.
 */
export function readTaskAgentSources(): string {
  return [
    'modules/task-execution/application/taskAgentRun.ts',
    'modules/task-execution/application/ports/taskAgentRun.ts',
    // RFC-491: the plugin-load judgment belongs to runtime-management.
    'modules/runtime-management/infrastructure/local/pluginLoadDiagnostics.ts',
  ]
    .map((file) => readFileSync(resolve(import.meta.dir, '../../src', file), 'utf8'))
    .join('\n')
}

export function taskAgentSource(): ts.SourceFile {
  return ts.createSourceFile(
    'taskAgentRun.ts',
    readTaskAgentSources(),
    ts.ScriptTarget.Latest,
    true,
  )
}
