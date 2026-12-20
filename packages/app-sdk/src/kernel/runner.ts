import { createWriteStream } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { KernelClient, type Id, type Payload } from "@ipab/kernel-client";
import {
  NdjsonLineSplitter,
  decodeDownFrame,
  encodeUpFrame,
  type DownFrame,
} from "./codec.js";

/** Local SDK overload limit: maximum concurrent active request/notify handlers. */
export const MAX_ACTIVE_HANDLERS = 64;

/** Local SDK overload limit: maximum outstanding output bytes queued for stdout. */
export const MAX_OUTSTANDING_OUTPUT_BYTES = 1_048_576;

/** Bounded local shutdown watchdog (4s, within Kernel's 5s grace window). */
export const SHUTDOWN_WATCHDOG_MS = 4_000;

/** Bounded stdout write completion deadline (1s from acceptance, including queue time). */
export const WRITE_TIMEOUT_MS = 1_000;

export interface KernelAppContext {
  readonly client: KernelClient;
  readonly argv: readonly string[];
  readonly signal: AbortSignal;
  readonly emit: (payload: Payload) => Promise<void>;
}

export interface KernelApp {
  request(ctx: KernelAppContext, payload: Payload): Payload | Promise<Payload>;
  notify?(ctx: KernelAppContext, payload: Payload): void | Promise<void>;
  stop?(ctx: KernelAppContext): void | Promise<void>;
}

export interface KernelRuntime {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly string[];
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly watchdogMs?: number;
  readonly writeTimeoutMs?: number;
  readonly setExitCode?: (code: number) => void;
  readonly forceExit?: (code: number) => void;
}

interface QueuedWrite {
  readonly frame: Buffer;
  readonly deadlineAt: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  return new Error(String(value));
}

function writeDiagnostic(stderr: Writable, message: string): void {
  try {
    if (!stderr.destroyed && !stderr.writableEnded) {
      stderr.write(`[ipab-app-sdk] ${message}\n`);
    }
  } catch {
    // Best-effort diagnostic output only.
  }
}

class SerializedFrameWriter {
  readonly #stream: Writable;
  readonly #onFatal: (error: Error) => void;
  readonly #writeTimeoutMs: number;
  readonly #queue: QueuedWrite[] = [];
  #queuedBytes = 0;
  #cancelWrite: ((reason: Error) => void) | undefined;
  #closed = false;
  #failure: Error | null = null;
  #flushWaiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];

  readonly #onError = (error: Error): void => {
    this.#failChannel(error);
  };

  readonly #onClose = (): void => {
    if (!this.#closed) {
      this.#failChannel(new Error("stdout pipe closed unexpectedly"));
    }
  };

  constructor(
    stream: Writable,
    onFatal: (error: Error) => void,
    writeTimeoutMs: number = WRITE_TIMEOUT_MS,
  ) {
    this.#stream = stream;
    this.#onFatal = onFatal;
    this.#writeTimeoutMs = writeTimeoutMs;
    this.#stream.on("error", this.#onError);
    this.#stream.on("close", this.#onClose);
  }

  enqueue(frame: Buffer): Promise<void> {
    if (this.#failure) {
      return Promise.reject(this.#failure);
    }
    if (this.#closed) {
      return Promise.reject(new Error("stdout writer is closed"));
    }
    if (this.#queuedBytes + frame.length > MAX_OUTSTANDING_OUTPUT_BYTES) {
      const error = new Error(
        `Output buffer overload: ${this.#queuedBytes + frame.length} bytes exceeds ${MAX_OUTSTANDING_OUTPUT_BYTES} bytes`,
      );
      this.#failChannel(error);
      return Promise.reject(error);
    }

    const deadlineAt = performance.now() + this.#writeTimeoutMs;
    this.#queuedBytes += frame.length;
    return new Promise<void>((resolve, reject) => {
      this.#queue.push({ frame, deadlineAt, resolve, reject });
      this.#pump();
    });
  }

  flush(): Promise<void> {
    if (this.#failure) {
      return Promise.reject(this.#failure);
    }
    if (!this.#cancelWrite && this.#queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.#flushWaiters.push({ resolve, reject });
    });
  }

  abort(reason: Error): void {
    this.#closed = true;
    this.#failure ??= reason;
    this.#cancelWrite?.(reason);
    for (const item of this.#queue.splice(0)) {
      item.reject(reason);
    }
    this.#queuedBytes = 0;
    const waiters = this.#flushWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(reason);
    }
  }

  dispose(): void {
    this.#closed = true;
    this.#stream.off("error", this.#onError);
    this.#stream.off("close", this.#onClose);
  }

  #pump(): void {
    if (this.#cancelWrite || this.#failure) {
      return;
    }
    const next = this.#queue.shift();
    if (!next) {
      const waiters = this.#flushWaiters.splice(0);
      for (const waiter of waiters) {
        waiter.resolve();
      }
      return;
    }

    const remainingMs = next.deadlineAt - performance.now();
    if (remainingMs <= 0) {
      const error = new Error(
        `stdout write timed out after ${this.#writeTimeoutMs}ms`,
      );
      this.#cancelWrite = (reason) => {
        this.#cancelWrite = undefined;
        next.reject(reason);
      };
      this.#failChannel(error);
      return;
    }

    let writeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearWriteTimer = (): void => {
      if (writeTimer !== undefined) {
        clearTimeout(writeTimer);
        writeTimer = undefined;
      }
    };
    const isExpired = (): boolean => performance.now() >= next.deadlineAt;
    const failExpired = (): void => {
      this.#failChannel(
        new Error(`stdout write timed out after ${this.#writeTimeoutMs}ms`),
      );
    };

    let callbackDone = false;
    let writable = false;

    const maybeAdvance = (): void => {
      if (callbackDone && writable && !this.#failure) {
        if (isExpired()) {
          failExpired();
          return;
        }
        clearWriteTimer();
        this.#queuedBytes -= next.frame.length;
        this.#cancelWrite = undefined;
        next.resolve();
        this.#pump();
      }
    };

    const onDrain = (): void => {
      if (isExpired()) {
        failExpired();
        return;
      }
      writable = true;
      maybeAdvance();
    };
    this.#cancelWrite = (reason) => {
      clearWriteTimer();
      this.#stream.off("drain", onDrain);
      this.#cancelWrite = undefined;
      next.reject(reason);
    };
    writeTimer = setTimeout(() => {
      writeTimer = undefined;
      failExpired();
    }, remainingMs);

    try {
      writable = this.#stream.write(next.frame, (err) => {
        if (err) {
          this.#failChannel(err);
          return;
        }
        if (isExpired()) {
          failExpired();
          return;
        }
        callbackDone = true;
        maybeAdvance();
      });
      if (!writable && !this.#closed) {
        this.#stream.once("drain", onDrain);
      }
      maybeAdvance();
    } catch (err) {
      this.#failChannel(toError(err));
    }
  }

  #failChannel(error: Error): void {
    if (this.#failure) {
      return;
    }
    this.abort(error);
    this.#onFatal(error);
  }
}

let activeDefaultRunner = false;

export async function runKernelAppWithRuntime(
  app: KernelApp,
  runtime: KernelRuntime,
): Promise<void> {
  const setExitCode =
    runtime.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });

  if (typeof app.request !== "function") {
    const error = new Error("KernelApp.request must be a function");
    writeDiagnostic(runtime.stderr, error.message);
    setExitCode(1);
    throw error;
  }
  if (app.notify !== undefined && typeof app.notify !== "function") {
    const error = new Error(
      "KernelApp.notify must be a function when provided",
    );
    writeDiagnostic(runtime.stderr, error.message);
    setExitCode(1);
    throw error;
  }
  if (app.stop !== undefined && typeof app.stop !== "function") {
    const error = new Error("KernelApp.stop must be a function when provided");
    writeDiagnostic(runtime.stderr, error.message);
    setExitCode(1);
    throw error;
  }

  const endpoint = runtime.env.IPAB_KERNEL_ENDPOINT;
  if (typeof endpoint !== "string" || endpoint.trim().length === 0) {
    const error = new Error(
      "Missing or blank IPAB_KERNEL_ENDPOINT environment variable",
    );
    writeDiagnostic(runtime.stderr, error.message);
    setExitCode(1);
    throw error;
  }

  const client = new KernelClient({ endpoint });
  const frozenArgv = Object.freeze([...runtime.argv]);
  const abortController = new AbortController();
  const watchdogMs = runtime.watchdogMs ?? SHUTDOWN_WATCHDOG_MS;

  const sessionState: {
    phase: "running" | "stopping" | "exited";
    fatalError: Error | null;
  } = {
    phase: "running",
    fatalError: null,
  };
  let shutdownStarted = false;
  let shutdownDoneResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownDoneResolve = resolve;
  });

  const activeRequestIds = new Set<Id>();
  const activeTasks = new Set<Promise<void>>();

  const triggerShutdown = (fatal: Error | null): void => {
    if (fatal && !sessionState.fatalError) {
      sessionState.fatalError = fatal;
      writer.abort(fatal);
      writeDiagnostic(runtime.stderr, fatal.message);
    }
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    sessionState.phase = "stopping";

    runtime.stdin.off("data", onStdinData);
    runtime.stdin.off("end", onStdinEnd);
    runtime.stdin.off("close", onStdinClose);
    runtime.stdin.pause();

    void runBoundedShutdown();
  };

  const writer = new SerializedFrameWriter(
    runtime.stdout,
    (error) => {
      triggerShutdown(error);
    },
    runtime.writeTimeoutMs ?? WRITE_TIMEOUT_MS,
  );

  const ctx: KernelAppContext = Object.freeze({
    client,
    argv: frozenArgv,
    signal: abortController.signal,
    emit: (payload: Payload): Promise<void> => {
      if (sessionState.phase !== "running") {
        return Promise.reject(
          new Error(
            "Cannot emit message while kernel app is stopping or exited",
          ),
        );
      }
      let frame: Buffer;
      try {
        frame = encodeUpFrame({ kind: "message", payload });
      } catch (err) {
        return Promise.reject(toError(err));
      }
      return writer.enqueue(frame);
    },
  });

  const runBoundedShutdown = async (): Promise<void> => {
    const watchdog = { fired: false };
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = async () => {
      abortController.abort(
        sessionState.fatalError ?? new Error("Kernel app stopping"),
      );
      if (app.stop) {
        try {
          await app.stop(ctx);
        } catch (err) {
          const stopError = toError(err);
          writer.abort(stopError);
          if (!sessionState.fatalError) {
            sessionState.fatalError = stopError;
            writeDiagnostic(
              runtime.stderr,
              `stop failed: ${stopError.message}`,
            );
          }
        }
      }

      if (activeTasks.size > 0) {
        await Promise.allSettled([...activeTasks]);
      }

      if (!sessionState.fatalError) {
        try {
          await writer.flush();
        } catch (err) {
          const flushError = toError(err);
          sessionState.fatalError = flushError;
          writeDiagnostic(
            runtime.stderr,
            `stdout flush failed: ${flushError.message}`,
          );
        }
      }
    };

    const watchdogPromise = new Promise<void>((resolve) => {
      watchdogTimer = setTimeout(() => {
        if (sessionState.phase === "exited") {
          writeDiagnostic(
            runtime.stderr,
            "App handles still open after shutdown deadline",
          );
          runtime.forceExit?.(1);
          return;
        }
        watchdog.fired = true;
        const timeoutError = new Error(
          `Kernel app shutdown watchdog timed out after ${watchdogMs}ms`,
        );
        if (!sessionState.fatalError) {
          sessionState.fatalError = timeoutError;
        }
        writeDiagnostic(runtime.stderr, timeoutError.message);
        writer.abort(timeoutError);
        writer.dispose();
        runtime.stdin.destroy();
        runtime.stdout.destroy();
        resolve();
      }, watchdogMs);
    });

    await Promise.race([cleanup(), watchdogPromise]);

    if (runtime.stdin === process.stdin && !watchdog.fired) {
      // Do not keep a clean process alive, but bound leaked app handles too.
      watchdogTimer?.unref();
    } else {
      clearTimeout(watchdogTimer);
    }

    sessionState.phase = "exited";
    // A paused pipe can keep Node alive if the sender hasn't closed stdin.
    runtime.stdin.destroy();
    runtime.stdin.off("error", onStdinError);
    if (sessionState.fatalError) {
      writer.abort(sessionState.fatalError);
      runtime.stdout.destroy();
    }
    writer.dispose();

    if (sessionState.fatalError) {
      setExitCode(1);
    }
    if (watchdog.fired && runtime.forceExit) {
      runtime.forceExit(1);
    }

    shutdownDoneResolve();
  };

  const trackTask = (task: Promise<void>): void => {
    activeTasks.add(task);
    void task.finally(() => {
      activeTasks.delete(task);
    });
  };

  const dispatchRequest = (id: Id, payload: Payload): void => {
    if (activeRequestIds.has(id)) {
      triggerShutdown(new Error(`Duplicate active request id: ${id}`));
      return;
    }
    if (activeTasks.size >= MAX_ACTIVE_HANDLERS) {
      triggerShutdown(
        new Error(
          `Active handler overload: exceeded ${MAX_ACTIVE_HANDLERS} concurrent handlers`,
        ),
      );
      return;
    }

    activeRequestIds.add(id);
    const task = (async () => {
      try {
        const result = await app.request(ctx, payload);
        if (sessionState.phase !== "running") {
          return;
        }
        const frame = encodeUpFrame({
          kind: "response",
          id,
          payload: result,
        });
        await writer.enqueue(frame);
      } catch (err) {
        if (
          sessionState.phase !== "running" &&
          abortController.signal.aborted
        ) {
          return;
        }
        triggerShutdown(toError(err));
      } finally {
        activeRequestIds.delete(id);
      }
    })();

    trackTask(task);
  };

  const dispatchNotify = (payload: Payload): void => {
    if (!app.notify) {
      return;
    }
    if (activeTasks.size >= MAX_ACTIVE_HANDLERS) {
      triggerShutdown(
        new Error(
          `Active handler overload: exceeded ${MAX_ACTIVE_HANDLERS} concurrent handlers`,
        ),
      );
      return;
    }

    const task = (async () => {
      try {
        await app.notify?.(ctx, payload);
      } catch (err) {
        if (
          sessionState.phase !== "running" &&
          abortController.signal.aborted
        ) {
          return;
        }
        triggerShutdown(toError(err));
      }
    })();

    trackTask(task);
  };

  const handleFrame = (frame: DownFrame): void => {
    if (sessionState.phase !== "running") {
      return;
    }
    switch (frame.kind) {
      case "request":
        dispatchRequest(frame.id, frame.payload);
        break;
      case "notify":
        dispatchNotify(frame.payload);
        break;
      case "stop":
        triggerShutdown(null);
        break;
    }
  };

  const splitter = new NdjsonLineSplitter((line) => {
    if (sessionState.phase !== "running") {
      return;
    }
    const frame = decodeDownFrame(line);
    handleFrame(frame);
  });

  const onStdinData = (chunk: Buffer | string): void => {
    if (sessionState.phase !== "running") {
      return;
    }
    try {
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      splitter.push(buf);
    } catch (err) {
      triggerShutdown(toError(err));
    }
  };

  const onStdinEnd = (): void => {
    if (sessionState.phase !== "running") {
      return;
    }
    try {
      splitter.end();
      triggerShutdown(null);
    } catch (err) {
      triggerShutdown(toError(err));
    }
  };

  const onStdinError = (error: Error): void => {
    triggerShutdown(error);
  };
  const onStdinClose = (): void => {
    triggerShutdown(new Error("stdin pipe closed unexpectedly before EOF"));
  };

  runtime.stdin.on("data", onStdinData);
  runtime.stdin.on("end", onStdinEnd);
  runtime.stdin.on("error", onStdinError);
  runtime.stdin.on("close", onStdinClose);
  runtime.stdin.resume();

  await shutdownDone;

  if (sessionState.fatalError) {
    throw sessionState.fatalError;
  }
}

export async function runKernelApp(app: KernelApp): Promise<void> {
  if (activeDefaultRunner) {
    throw new Error(
      "runKernelApp may only be invoked once per process (stdin/stdout already owned)",
    );
  }
  activeDefaultRunner = true;
  // On Windows, piped process.stdout uses a non-overlapped handle whose writes
  // block the main JS thread; fd 1 via fs.createWriteStream runs on libuv's
  // threadpool so write deadlines and shutdown watchdogs stay responsive.
  const useWin32AsyncStdout =
    process.platform === "win32" && !process.stdout.isTTY;
  const stdout: Writable = useWin32AsyncStdout
    ? createWriteStream("", { fd: 1, autoClose: false })
    : process.stdout;
  const exitNow = (code: number): void => {
    if (useWin32AsyncStdout && stdout.destroyed) {
      // On Windows, CRT exit() flushes fd 1 and deadlocks if a libuv worker
      // thread is blocked in WriteFile on a full stdout pipe.
      process.kill(process.pid, "SIGKILL");
    }
    process.exit(code);
  };
  try {
    await runKernelAppWithRuntime(app, {
      env: process.env,
      argv: process.argv.slice(2),
      stdin: process.stdin,
      stdout,
      stderr: process.stderr,
      setExitCode: (code) => {
        process.exitCode = code;
      },
      forceExit: exitNow,
    });
  } catch (err) {
    if (useWin32AsyncStdout && stdout.destroyed) {
      exitNow(1);
    }
    throw err;
  }
}
