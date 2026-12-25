import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const load = (path: string) =>
  ts.createSourceFile(
    path,
    /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
      ? readDaemonGraphSource()
      : readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )

function calls(source: ts.SourceFile, expression: string) {
  const result: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === expression)
      result.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result
}

test('the real startup root selects one lazy lease and encloses boot in its failure lifetime', () => {
  const start = load('bootstrap/daemonStart.ts')
  const selected = calls(start, 'composeDaemonStartupLease')
  expect(selected).toHaveLength(1)
  const argument = selected[0]!.arguments[0]!
  // RFC-428: no deployment selects a lease provider; the root hands only the local options.
  expect(argument.getText(start)).not.toContain('selected')
  expect(argument.getText(start)).toContain('local: () =>')
  const lifetime = calls(start, 'runDaemonStartupWithLease')
  expect(lifetime).toHaveLength(1)
  expect(lifetime[0]!.arguments[0]!.getText(start)).toBe('lock')
  const boot = lifetime[0]!.arguments[1]!.getText(start)
  expect(boot).toContain("log.info('lock acquired', lock.diagnostics)")
  // RFC-524: the development overlay's host, or the native one — chosen here, not by a composition helper.
  expect(boot.replace(/\s+/g, '')).toContain(
    'constdaemonHost=development?.daemonHost??createNativeDaemonHostLifecycle({',
  )
  // RFC-532: the deployment's database installation admits and prepares the database inside the lease.
  expect(boot).toContain('await databaseInstallation.admit(')
  expect(boot).toContain('databaseInstallation.prepare({')
  expect(boot).toContain('await initial.session.resume(lifecycle)')
  expect(boot).toContain('await serveDaemon({')
  const releases = calls(start, 'lock.release')
  // Installation classification now throws through runDaemonStartupWithLease; the explicit
  // process-exit paths must still await release. RFC-739: they are two, a host that is refused
  // and a database the operator has to look at (damage and schema drift end in one place).
  expect(releases).toHaveLength(2)
  for (const call of releases) expect(ts.isAwaitExpression(call.parent)).toBe(true)
  for (const native of [
    'acquireLock',
    'adoptCurrentProcessLock',
    'readControlFile',
    'requestShutdown',
  ]) {
    expect(calls(start, native)).toHaveLength(0)
  }
  expect(start.text).not.toContain('lock.pid')
  expect(start.text).not.toContain('lock.path')
})

test('a recomposed provider session keeps the acquired lease, and its recovery waits for the proof of it', () => {
  const start = load('bootstrap/daemonStart.ts')
  const application = load('bootstrap/daemonApplication.ts')
  expect(start.text).toContain('...sessionInput,')
  // RFC-739: the session answers for the lease it holds; the application only asks, when its recovery step runs.
  const composed = calls(start, 'composeDaemonApplication')[0]!.arguments[0]!.getText(start)
  expect(composed).toContain('recoveryProof: async () =>')
  const selected = calls(start, 'readDaemonStartupRecoveryAuthority')
  expect(selected).toHaveLength(1)
  expect(selected[0]!.arguments.map((node) => node.getText(start))).toEqual([
    'input.lock',
    'adapter.recoveryProofGeneration(input.provider)',
  ])
  expect(ts.isAwaitExpression(selected[0]!.parent)).toBe(true)
  expect(calls(application, 'input.recoveryProof')).toHaveLength(1)
  const adapters = load('bootstrap/daemonSessionAdapters.ts').text
  expect(adapters).toContain('recoveryProofGeneration: () => DAEMON_GENERATION')
  expect(adapters).toContain('recoveryProofGeneration: (provider) => provider.runtime.generationId')
  expect(calls(start, 'createDaemonRecoveryAuthorityProof')).toHaveLength(1)
  expect(calls(application, 'createDaemonRecoveryAuthorityProof')).toHaveLength(0)
})
