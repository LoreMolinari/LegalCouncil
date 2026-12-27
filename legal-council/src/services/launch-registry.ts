/**
 * Launch registry — in-process tracking of active simulation runs.
 *
 * Each process owner (the API server, or the CLI's `serve` subcommand) creates
 * one instance and passes it to the coordinator.  The CLI's normal commands
 * (without `serve`) create one for the duration of the command. Nothing here is module state.
 *
 * The `closing` flag resets after `stopAll`, so stopping all runs no longer
 * blocks every later launch in the same process.
 */

/** A launch executing in this process, as the registry keeps it. */
interface ActiveLaunch {
  /** Ask the launch to stop at its next turn boundary. */
  stopGracefully(): void;
  /** Settles when the launch has finished and its outcome is persisted. */
  done: Promise<unknown>;
}

export class LaunchRegistry {
  /** Launches executing in this process. */
  readonly launches = new Map<string, ActiveLaunch>();

  /** Set while we are shutting down: no new launches while existing ones finish. */
  private closing = false;

  /**
   * Register a launch so it can be stopped later.
   * Returns `true` when registered. Existing attempts cannot be replaced, and shutdown
   * refuses new launches.
   */
  register(runId: string, launch: ActiveLaunch): boolean {
    if (this.closing || this.launches.has(runId)) return false;
    this.launches.set(runId, launch);
    return true;
  }

  /** Forget only the attempt that settled; a late worker cannot remove a newer one. */
  unregister(runId: string, done: Promise<unknown>): void {
    if (this.launches.get(runId)?.done === done) this.launches.delete(runId);
  }

  /** Whether a run is active in this process. */
  has(runId: string): boolean {
    return this.launches.has(runId);
  }

  /** Get a running launch by ID, or undefined. */
  get(runId: string): ActiveLaunch | undefined {
    return this.launches.get(runId);
  }

  /** Stop a single active run by ID. */
  stop(runId: string): void {
    const launch = this.launches.get(runId);
    if (launch) {
      launch.stopGracefully();
    }
  }

  /**
   * Stop every active launch and wait for their `done` promises to settle,
   * up to `timeoutMs`.
   *
   * Race safety: sets `closing` before taking the snapshot, so any launch
   * that starts between the snapshot and the flag is still captured.
   * After a timeout, unfinished launches remain registered until they settle. This prevents
   * shutdown from making an executing worker invisible to recovery or subsequent launches.
   */
  async stopAll(timeoutMs = 30_000): Promise<void> {
    this.closing = true;
    const snapshot = [...this.launches.values()];

    const pending = snapshot.map((launch) => {
      launch.stopGracefully();
      return launch.done.catch(() => undefined);
    });

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });

    await Promise.race([Promise.all(pending), timeout]);
    clearTimeout(timer);

    // Reset so later launches in the same process can start.
    this.closing = false;
  }

  /**
   * Check whether this process is shutting down (new launches refused).
   */
  get isClosing(): boolean {
    return this.closing;
  }
}
