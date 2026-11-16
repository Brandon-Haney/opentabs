/** Receives a short status line at each stage of an operation, repeated while a stage is still running. */
export type StatusReporter = (status: string) => void;

/** A large search or export keeps the server busy for longer than a tool call may stay silent. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** Runs an operation after the ones queued before it, passing it a reporter for its stages. */
export type OperationQueue = <R>(
  operation: (report: StatusReporter) => Promise<R>,
  report: StatusReporter,
) => Promise<R>;

/**
 * Creates the queue of one background window. Its operations run one at a time, in the
 * order they arrive, because each request depends on the page state the previous one left
 * behind. While an operation waits or runs, its current stage — `waiting` until it starts —
 * is repeated every few seconds, so a long one is not taken for a stalled one.
 */
export const createOperationQueue = (waiting: string): OperationQueue => {
  let queue: Promise<unknown> = Promise.resolve();
  return <R>(operation: (report: StatusReporter) => Promise<R>, report: StatusReporter): Promise<R> => {
    let status = waiting;
    const reportStage: StatusReporter = stage => {
      status = stage;
      report(stage);
    };
    const heartbeat = setInterval(() => report(status), HEARTBEAT_INTERVAL_MS);

    const outcome = queue.then(() => operation(reportStage)).finally(() => clearInterval(heartbeat));
    queue = outcome.catch(() => undefined);
    return outcome;
  };
};
