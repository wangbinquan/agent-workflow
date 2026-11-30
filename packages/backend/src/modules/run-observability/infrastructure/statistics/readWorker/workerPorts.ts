// RFC-633 D6 — `StatisticsReadPorts` answered by a statistics read Worker. Each method of each port
// sends its arguments to the Worker by port and method name and answers with what the Worker's own
// ports answered there (or with the error they threw), so a caller cannot tell these ports from
// the in-process ones. Which methods exist comes from the ports `buildStatisticsReadPorts` builds
// (`statisticsReadPortShape`), the same list the Worker serves.

import type { StatisticsReadPortShape } from './protocol'
import type { StatisticsReadPorts } from './readPorts'
import type { StatisticsReadSupervisor } from './statisticsReadSupervisor'

type ProxyMethod = (...args: unknown[]) => Promise<unknown>

export function createWorkerStatisticsReadPorts(
  reader: Pick<StatisticsReadSupervisor, 'call'>,
  shape: StatisticsReadPortShape,
): StatisticsReadPorts {
  const ports: Record<string, Readonly<Record<string, ProxyMethod>>> = {}
  for (const [port, methods] of Object.entries(shape)) {
    const proxy: Record<string, ProxyMethod> = {}
    for (const method of methods) proxy[method] = (...args) => reader.call(port, method, args)
    ports[port] = Object.freeze(proxy)
  }
  return Object.freeze(ports) as unknown as StatisticsReadPorts
}
