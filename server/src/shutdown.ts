type HotRestartShutdownPreparation = {
  skipDrain: boolean;
};

type ShutdownLogger = {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};

export async function drainRunExecutionFinalizersForShutdown(input: {
  signal: "SIGINT" | "SIGTERM";
  drain: (() => Promise<void>) | null;
  timeoutMs?: number;
  log: ShutdownLogger;
}): Promise<"drained" | "timed_out" | "unavailable"> {
  if (!input.drain) return "unavailable";
  const timeoutMs = input.timeoutMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  try {
    const result = await Promise.race([
      input.drain().then(() => "drained" as const),
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => resolve("timed_out"), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (result === "timed_out") {
      input.log.info(
        { signal: input.signal, timeoutMs },
        "bounded heartbeat execution finalizer drain timed out",
      );
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type ShutdownStepRunner = <T>(name: string, run: () => Promise<T> | T) => Promise<T>;

/**
 * Names every awaited shutdown step, so a teardown that stops making progress
 * says where it stopped. A step that takes at least `slowMs` logs its duration
 * when it settles; a step still pending after `stallMs` logs once per interval
 * while it waits. Without this a stuck step is silent: the process only stops
 * writing logs and is SIGKILLed when the service manager's stop timeout ends.
 */
export function createShutdownProgress(input: {
  signal: "SIGINT" | "SIGTERM";
  log: ShutdownLogger;
  slowMs?: number;
  stallMs?: number;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const slowMs = input.slowMs ?? 1_000;
  const stallMs = input.stallMs ?? 10_000;
  const startedAt = now();
  const pending = new Map<number, { name: string; startedAt: number }>();
  let nextId = 0;
  const stallTimer = setInterval(() => {
    const at = now();
    for (const step of pending.values()) {
      if (at - step.startedAt < stallMs) continue;
      input.log.error(
        { signal: input.signal, step: step.name, waitingMs: at - step.startedAt, elapsedMs: at - startedAt },
        "shutdown step still pending",
      );
    }
  }, stallMs);
  stallTimer.unref?.();

  const step: ShutdownStepRunner = async (name, run) => {
    const id = nextId++;
    const stepStartedAt = now();
    pending.set(id, { name, startedAt: stepStartedAt });
    try {
      return await run();
    } finally {
      pending.delete(id);
      const durationMs = now() - stepStartedAt;
      if (durationMs >= slowMs) {
        input.log.info({ signal: input.signal, step: name, durationMs }, "shutdown step finished");
      }
    }
  };

  return {
    step,
    pendingSteps: () => [...pending.values()].map((entry) => entry.name),
    elapsedMs: () => now() - startedAt,
    dispose: () => clearInterval(stallTimer),
  };
}

const DEFAULT_SHUTDOWN_TEARDOWN_TIMEOUT_MS = 20_000;

/**
 * Budget for the post-drain service teardown. Every step in it is bounded or
 * quick when healthy (HTTP close 5s, database pools 5s), so 20s only trips on a
 * step that stopped making progress. `PAPERCLIP_SHUTDOWN_TEARDOWN_TIMEOUT_MS`
 * overrides it; a non-positive or unparsable value keeps the default.
 */
export function shutdownTeardownTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.PAPERCLIP_SHUTDOWN_TEARDOWN_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SHUTDOWN_TEARDOWN_TIMEOUT_MS;
}

/**
 * Bounds a teardown phase. When `run` has not settled after `timeoutMs`, logs
 * the steps that are still pending, runs `onTimeout` (for example: stop the
 * embedded database this process owns, so it never outlives the server), and
 * resolves "timed_out" so the caller can exit. The process then exits on its
 * own terms instead of hanging until the service manager SIGKILLs it, which
 * would also kill a still-running embedded PostgreSQL without a shutdown
 * checkpoint.
 */
export async function runShutdownPhaseWithDeadline(input: {
  signal: "SIGINT" | "SIGTERM";
  phase: string;
  timeoutMs: number;
  run: () => Promise<unknown>;
  pendingSteps: () => string[];
  onTimeout?: (() => Promise<unknown>) | null;
  onTimeoutBudgetMs?: number;
  log: ShutdownLogger;
}): Promise<"completed" | "timed_out"> {
  let timer: NodeJS.Timeout | null = null;
  const result = await Promise.race([
    input.run().then(
      () => "completed" as const,
      (err) => {
        input.log.error({ err, signal: input.signal, phase: input.phase }, "shutdown phase failed");
        return "completed" as const;
      },
    ),
    new Promise<"timed_out">((resolve) => {
      timer = setTimeout(() => resolve("timed_out"), input.timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (result === "completed") return result;

  input.log.error(
    {
      signal: input.signal,
      phase: input.phase,
      timeoutMs: input.timeoutMs,
      pendingSteps: input.pendingSteps(),
    },
    "shutdown phase deadline exceeded; abandoning the pending steps and exiting",
  );
  if (input.onTimeout) {
    let budgetTimer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        input.onTimeout(),
        new Promise<void>((resolve) => {
          budgetTimer = setTimeout(resolve, input.onTimeoutBudgetMs ?? 15_000);
          budgetTimer.unref?.();
        }),
      ]);
    } catch (err) {
      input.log.error({ err, signal: input.signal, phase: input.phase }, "shutdown deadline cleanup failed");
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer);
    }
  }
  return "timed_out";
}

type ShutdownHttpListener = {
  listening: boolean;
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
};

/**
 * Stops the HTTP listener from accepting new requests and waits, for at most
 * `timeoutMs`, for the open connections to finish. Idle keep-alive sockets
 * close at once; whatever is still open when the grace period ends is closed
 * forcibly, so the teardown never hangs on a long-lived client. Call this
 * before the database pool ends, so no request can reach a route after
 * `sql.end()` and fail with a connection-ended error.
 */
export async function closeHttpListenerForShutdown(input: {
  server: ShutdownHttpListener;
  signal: "SIGINT" | "SIGTERM";
  timeoutMs?: number;
  log: ShutdownLogger;
}): Promise<"closed" | "timed_out" | "not_listening"> {
  if (!input.server.listening) return "not_listening";
  const timeoutMs = input.timeoutMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      new Promise<"closed">((resolve) => {
        input.server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
            input.log.error({ err, signal: input.signal }, "HTTP listener close failed");
          }
          resolve("closed");
        });
        input.server.closeIdleConnections?.();
      }),
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => {
          input.log.info(
            { signal: input.signal, timeoutMs },
            "HTTP listener drain timed out; closing the remaining connections",
          );
          input.server.closeAllConnections?.();
          resolve("timed_out");
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs the final, ordered teardown of the server. It awaits the application
 * service cleanup first, so a live setup-token login session stops and releases
 * its sandbox lease before the database and the provider stop. The caller runs
 * `process.exit(0)` only after this helper resolves, so an orderly shutdown
 * never leaves a sandbox lease or confidential login state alive past the
 * process exit.
 *
 * A step that rejects does not stop the teardown. The helper logs the error and
 * continues to the next step. A failed setup-token lease release stays a
 * durable record for the startup reaper; the helper surfaces it in the log
 * instead of blocking the exit path.
 */
export async function finalizeServerShutdown(input: {
  signal: "SIGINT" | "SIGTERM";
  /** Names each step for shutdown progress logging (see `createShutdownProgress`). */
  step?: ShutdownStepRunner;
  shutdownAppServices: (() => Promise<void>) | undefined;
  /**
   * Stops the HTTP listener and drains its connections (see
   * `closeHttpListenerForShutdown`). Runs first, while every application
   * service is still available to the requests being drained, so no request
   * runs against a half-dismantled service or an ended pool.
   */
  closeHttpListener?: (() => Promise<unknown>) | null;
  /**
   * Waits for every run-failure Sentry report still in flight. Runs after the
   * application services and before the database pool ends, so a report that
   * started just before shutdown still gets its database read and reaches
   * Sentry before `shutdownSentry` flushes and closes the client.
   */
  drainPendingRunFailureReports?: (() => Promise<void>) | null;
  /**
   * Ends the server's PostgreSQL client pools. Runs after the application
   * services (which still need the database) and before the embedded
   * provider stops, so the backends close in order and none outlive the
   * process.
   */
  closeDatabase?: (() => Promise<void>) | null;
  stopEmbeddedPostgres: (() => Promise<void>) | null;
  shutdownInstrumentation: () => Promise<void>;
  shutdownSentry: () => Promise<void>;
  log: ShutdownLogger;
}): Promise<void> {
  const { signal } = input;
  const step: ShutdownStepRunner = input.step ?? ((_name, run) => Promise.resolve().then(run));

  // Stop accepting requests and drain the open ones before any service goes
  // away, so a request that is still in flight sees a fully working server.
  if (input.closeHttpListener) {
    try {
      await step("HTTP listener close", input.closeHttpListener);
    } catch (err) {
      input.log.error({ err, signal }, "HTTP listener shutdown failed");
    }
  }

  // Await the application service cleanup, so a live setup-token login session
  // releases its sandbox lease before the database and the provider stop. A
  // rejected cleanup stays durable for the reaper; it does not block the exit.
  try {
    if (input.shutdownAppServices) await step("application services", input.shutdownAppServices);
  } catch (err) {
    input.log.error({ err, signal }, "Application service shutdown failed");
  }

  // Wait for every in-flight run-failure Sentry report before the database
  // pool ends. `reportRunFailure` is fire-and-forget: without this wait, a
  // report that started just before shutdown can lose its database read to
  // the pool end below, or lose its Sentry call to the flush further down.
  if (input.drainPendingRunFailureReports) {
    try {
      await step("run-failure reports", input.drainPendingRunFailureReports);
    } catch (err) {
      input.log.error({ err, signal }, "run-failure report drain failed");
    }
  }

  // End the client pools once nothing needs them any more. Without this the
  // process exit leaves the pooled backends to PostgreSQL's own TCP keepalive
  // reaping, and a restart loop can pile up enough of them to hit
  // `max_connections` before the next boot gets a connection.
  if (input.closeDatabase) {
    try {
      await step("database pools", input.closeDatabase);
    } catch (err) {
      input.log.error({ err, signal }, "Database client shutdown failed");
    }
  }

  if (input.stopEmbeddedPostgres) {
    input.log.info({ signal }, "Stopping embedded PostgreSQL");
    try {
      await step("embedded PostgreSQL stop", input.stopEmbeddedPostgres);
    } catch (err) {
      input.log.error({ err }, "Failed to stop embedded PostgreSQL cleanly");
    }
  }

  // Flush buffered OTel spans before the process goes away; without this await
  // the exporter's final batch is dropped on exit.
  await step("instrumentation flush", input.shutdownInstrumentation);

  // Flush buffered Sentry events before the process goes away; without this
  // await the last events are dropped on exit.
  await step("Sentry flush", input.shutdownSentry);
}

const COORDINATED_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

type ShutdownSignalTarget = {
  rawListeners(eventName: string): Function[];
  removeListener(eventName: string, listener: (...args: any[]) => void): unknown;
};

/**
 * Some dependencies eagerly install process signal handlers as an import side
 * effect. Paperclip must remain the sole owner of SIGINT/SIGTERM ordering: its
 * handler first snapshots live heartbeat runs and only then stops embedded
 * infrastructure. Remove only listeners added by the supplied import, while
 * preserving every listener that was already registered.
 */
export async function loadWithoutCoordinatedShutdownSignalHooks<T>(
  load: () => Promise<T>,
  signalTarget: ShutdownSignalTarget = process,
) {
  const listenersBeforeLoad = new Map(
    COORDINATED_SHUTDOWN_SIGNALS.map((signal) => [
      signal,
      signalTarget.rawListeners(signal),
    ]),
  );

  let loaded: T;
  try {
    loaded = await load();
  } finally {
    for (const signal of COORDINATED_SHUTDOWN_SIGNALS) {
      const remainingBeforeLoad = [...(listenersBeforeLoad.get(signal) ?? [])];
      for (const listener of signalTarget.rawListeners(signal)) {
        const existingIndex = remainingBeforeLoad.indexOf(listener);
        if (existingIndex >= 0) {
          remainingBeforeLoad.splice(existingIndex, 1);
          continue;
        }
        signalTarget.removeListener(signal, listener as (...args: any[]) => void);
      }
    }
  }

  return loaded;
}

export async function coordinateHeartbeatSchedulerShutdown<
  TPreparation extends HotRestartShutdownPreparation,
>(input: {
  signal: "SIGINT" | "SIGTERM";
  prepareHotRestartShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<TPreparation>) | null;
  waitForHeartbeatSchedulerIdle: () => Promise<void>;
}): Promise<{
  hotRestart: TPreparation | null;
  preparationError: unknown;
  waitedForSchedulerIdle: boolean;
}> {
  let hotRestart: TPreparation | null = null;
  let preparationError: unknown = null;

  // The signal handler stops the scheduler before entering this coordinator.
  // Quiesce any callback that was already in flight before querying running
  // rows for the shutdown snapshot, otherwise a late queue claim can create a
  // run that is absent from both the snapshot and the selective drain set.
  await input.waitForHeartbeatSchedulerIdle();

  if (input.prepareHotRestartShutdown) {
    try {
      hotRestart = await input.prepareHotRestartShutdown(input.signal);
    } catch (err) {
      preparationError = err;
    }
  }

  return {
    hotRestart,
    preparationError,
    waitedForSchedulerIdle: true,
  };
}
