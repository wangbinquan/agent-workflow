// RFC-418: ports of the provider-session background control (application/providerBackground.ts).
import type { TaskAutoResumeCommand } from './taskAutoResumeCommand'
import type { TaskBackgroundConfigurationQuery } from './taskBackgroundConfiguration'

/** The execution module's admission freeze; its stop tickets stay opaque here. */
export interface ProviderBackgroundModule<
  TTicket extends { readonly token: { readonly taskId: string } },
> {
  pause(reason: string): Promise<readonly TTicket[]>
  resume(): void
  dispose(reason: string): Promise<readonly TTicket[]>
  awaitIdle(): Promise<void>
  readonly runtimeRegistry: { awaitStopped(ticket: TTicket): Promise<unknown> }
}

export interface TaskExecutionProviderBackgroundPorts<
  TTicket extends { readonly token: { readonly taskId: string } },
> {
  readonly module: ProviderBackgroundModule<TTicket>
  readonly autoResume: TaskAutoResumeCommand
  /**
   * RFC-711 (RFC-294 S20, task-execution): the application's driver lifecycle. Its owner heartbeats stop when each driver
   * releases; once the terminal stop (or close) has drained the drivers, its `stop` ends any heartbeat a driver left
   * behind; that terminal stop and close are its only production callers (RFC-294 design §10.4).
   */
  readonly driverLifecycle: { stop(): void }
}

export interface ProviderBackgroundControl {
  /** Goes on, once, with the tasks a restart interrupted, when the configuration says so. */
  start(configuration: TaskBackgroundConfigurationQuery): Promise<void>
  /** Reversible admission freeze; waits for the start's work and the task drivers to drain. */
  pause(reason?: 'provider-switch' | 'daemon-shutdown'): Promise<void>
  /** Admits drivers again. */
  resume(): Promise<void>
  /** One-way terminal stop. */
  stop(): Promise<void>
  /** Compatibility final-close face; equivalent to stop with an explicit reason. */
  close(reason: string): Promise<readonly string[]>
  awaitIdle(): Promise<void>
}
