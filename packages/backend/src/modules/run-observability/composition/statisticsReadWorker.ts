// RFC-633 D6, RFC-733 — what bootstrap's Worker entry runs. Separate from `runObservation.ts`: the Worker must not load
// the engine, the routes or the main thread's half of the reader.
export { runStatisticsReadWorker } from '../infrastructure/statistics/readWorker/statisticsReadWorker'
