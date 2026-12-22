import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  AppProtocolError,
  MAX_ARGV_BYTES,
  MAX_ARGV_ITEMS,
  runKernelApp,
  type KernelApp,
  type Payload,
} from "../src/index.js";
import {
  MAX_ACTIVE_HANDLERS,
  SHUTDOWN_WATCHDOG_MS,
  runKernelAppWithRuntime,
  type KernelRuntime,
} from "../src/kernel/runner.js";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function unb64(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function makeHarness(overrides: Partial<KernelRuntime> = {}) {
  const stdin = new PassThrough();
  const stdoutChunks: Buffer[] = [];
  const stdout = new PassThrough();
  stdout.on("data", (chunk: Buffer) => {
    stdoutChunks.push(Buffer.from(chunk));
  });
  const stderrChunks: Buffer[] = [];
  const stderr = new PassThrough();
  stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(Buffer.from(chunk));
  });

  let exitCode: number | undefined;
  let forceExitCode: number | undefined;

  const runtime: KernelRuntime = {
    env: { IPAB_KERNEL_ENDPOINT: "/private/tmp/ipab-test/fake.sock" },
    argv: [],
    stdin,
    stdout,
    stderr,
    watchdogMs: 250,
    setExitCode: (code) => {
      exitCode = code;
    },
    forceExit: (code) => {
      forceExitCode = code;
    },
    ...overrides,
  };

  const getStdoutLines = (): Record<string, unknown>[] => {
    const raw = Buffer.concat(stdoutChunks).toString("utf8");
    if (raw.length === 0) return [];
    expect(raw.endsWith("\n")).toBe(true);
    return raw
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };

  const getStderrText = (): string =>
    Buffer.concat(stderrChunks).toString("utf8");

  return {
    stdin,
    stdout,
    stderr,
    runtime,
    getStdoutLines,
    getStdoutRaw: () => Buffer.concat(stdoutChunks),
    getStderrText,
    getExitCode: () => exitCode,
    getForceExitCode: () => forceExitCode,
  };
}

function writeFrame(stream: PassThrough, frame: unknown): void {
  stream.write(`${JSON.stringify(frame)}\n`);
}

describe("ABI §5 kernel app runner", { tags: ["unit"] }, () => {
  it("rejects missing or invalid IPAB_KERNEL_ENDPOINT via AppProtocolError before touching streams", async () => {
    const cases: Array<{
      env: Record<string, string | undefined>;
      code: "MISSING_ENDPOINT" | "INVALID_ENDPOINT";
      secret?: string;
    }> = [
      { env: {}, code: "MISSING_ENDPOINT" },
      { env: { IPAB_KERNEL_ENDPOINT: undefined }, code: "MISSING_ENDPOINT" },
      { env: { IPAB_KERNEL_ENDPOINT: "" }, code: "INVALID_ENDPOINT" },
      { env: { IPAB_KERNEL_ENDPOINT: "   \t\n " }, code: "INVALID_ENDPOINT" },
      {
        env: { IPAB_KERNEL_ENDPOINT: "/tmp/secret-sock\0bad" },
        code: "INVALID_ENDPOINT",
        secret: "secret-sock",
      },
    ];
    for (const { env, code, secret } of cases) {
      const h = makeHarness({ env });
      let called = false;
      const app: KernelApp = {
        request: () => {
          called = true;
          return { data: "" };
        },
      };

      const err = await runKernelAppWithRuntime(app, h.runtime).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppProtocolError);
      expect((err as AppProtocolError).code).toBe(code);
      expect(called).toBe(false);
      expect(h.getStdoutRaw().length).toBe(0);
      expect(h.getExitCode()).toBe(1);
      expect(h.getStderrText()).toContain("[ipab-app-sdk]");
      if (secret) {
        expect(h.getStderrText()).not.toContain(secret);
      }
    }
  });

  it("rejects invalid argv via AppProtocolError before touching streams without leaking argv to stderr", async () => {
    const cases: Array<{
      argv: string[];
      code:
        | "INVALID_ARGV"
        | "ARGV_TOO_MANY"
        | "ARGV_TOO_LARGE"
        | "ARGV_JSON_TOO_LARGE";
      secret?: string;
    }> = [
      { argv: ["secret-nul\0arg"], code: "INVALID_ARGV", secret: "secret-nul" },
      {
        argv: ["secret-surrogate-\uD800"],
        code: "INVALID_ARGV",
        secret: "secret-surrogate",
      },
      {
        argv: Array.from({ length: MAX_ARGV_ITEMS + 1 }, () => "x"),
        code: "ARGV_TOO_MANY",
      },
      {
        argv: ["a".repeat(MAX_ARGV_BYTES + 1)],
        code: "ARGV_TOO_LARGE",
      },
      {
        // 200 items of "\"" (1 UTF-8 byte each, 6 JSON bytes each when escaped as "\u0001")
        // -> 1600 UTF-8 bytes <= 8192, but compact JSON > 9216 bytes
        argv: Array.from({ length: 200 }, () => "\u0001".repeat(8)),
        code: "ARGV_JSON_TOO_LARGE",
      },
    ];
    for (const { argv, code, secret } of cases) {
      const h = makeHarness({ argv });
      let called = false;
      const app: KernelApp = {
        request: () => {
          called = true;
          return { data: "" };
        },
      };

      const err = await runKernelAppWithRuntime(app, h.runtime).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppProtocolError);
      expect((err as AppProtocolError).code).toBe(code);
      expect(called).toBe(false);
      expect(h.getStdoutRaw().length).toBe(0);
      expect(h.getExitCode()).toBe(1);
      expect(h.getStderrText()).toContain("[ipab-app-sdk]");
      if (secret) {
        expect(h.getStderrText()).not.toContain(secret);
      }
    }
  });

  it("passes exact endpoint to KernelClient and frozen Unicode/empty/flag-like argv", async () => {
    const rawArgv = ["", "--flag", "-v", "--", "hello 世界 🌍"];
    const h = makeHarness({
      env: { IPAB_KERNEL_ENDPOINT: "/private/tmp/ipab-1000/exact.sock" },
      argv: rawArgv,
    });

    let observedEndpoint = "";
    let observedArgv: readonly string[] = [];
    let isFrozen = false;

    const app: KernelApp = {
      request: (ctx, payload) => {
        observedEndpoint = ctx.client.endpoint;
        observedArgv = ctx.argv;
        isFrozen = Object.isFrozen(ctx.argv);
        return payload;
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    writeFrame(h.stdin, {
      kind: "request",
      id: ID_A,
      payload: { data: b64("ping") },
    });
    writeFrame(h.stdin, { kind: "stop" });
    await done;

    expect(observedEndpoint).toBe("/private/tmp/ipab-1000/exact.sock");
    expect(observedArgv).toEqual(rawArgv);
    expect(isFrozen).toBe(true);
    expect(h.getExitCode()).toBeUndefined();
  });

  it("correlates concurrent out-of-order responses by id and supports notify + emit", async () => {
    const h = makeHarness();

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aStarted!: () => void;
    const aStartedPromise = new Promise<void>((resolve) => {
      aStarted = resolve;
    });
    let notifySeen!: (text: string) => void;
    const notifyPromise = new Promise<string>((resolve) => {
      notifySeen = resolve;
    });

    const app: KernelApp = {
      request: async (ctx, payload) => {
        const text = unb64(payload.data);
        if (text === "A") {
          aStarted();
          await ctx.emit({ data: b64("a-held") });
          await gateA;
          return { data: b64("reply-A") };
        }
        return { data: b64(`reply-${text}`) };
      },
      notify: async (ctx, payload) => {
        const text = unb64(payload.data);
        await ctx.emit({ data: b64(`notified-${text}`) });
        notifySeen(text);
        releaseA();
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);

    writeFrame(h.stdin, {
      kind: "request",
      id: ID_A,
      payload: { data: b64("A") },
    });
    await aStartedPromise;

    // Issue B while A is held; B must complete before A
    writeFrame(h.stdin, {
      kind: "request",
      id: ID_B,
      payload: { data: b64("B") },
    });

    // Wait until B's response is written
    await new Promise<void>((resolve) => {
      const check = () => {
        const lines = h.getStdoutLines();
        if (lines.some((l) => l.kind === "response" && l.id === ID_B)) {
          resolve();
        } else {
          setTimeout(check, 5);
        }
      };
      check();
    });

    // Send notify to release A
    writeFrame(h.stdin, {
      kind: "notify",
      payload: { data: b64("go") },
    });
    expect(await notifyPromise).toBe("go");

    // Wait until A's response is written before stopping
    await new Promise<void>((resolve) => {
      const check = () => {
        const lines = h.getStdoutLines();
        if (lines.some((l) => l.kind === "response" && l.id === ID_A)) {
          resolve();
        } else {
          setTimeout(check, 5);
        }
      };
      check();
    });

    writeFrame(h.stdin, { kind: "stop" });
    await done;

    const lines = h.getStdoutLines();
    const responses = lines.filter((l) => l.kind === "response");
    expect(responses).toEqual([
      { kind: "response", id: ID_B, payload: { data: b64("reply-B") } },
      { kind: "response", id: ID_A, payload: { data: b64("reply-A") } },
    ]);

    const messages = lines
      .filter((l) => l.kind === "message")
      .map((l) => unb64((l.payload as Payload).data));
    expect(messages).toContain("a-held");
    expect(messages).toContain("notified-go");
    expect(h.getStderrText()).toBe("");
  });

  it("ignores notify cleanly when app.notify is omitted", async () => {
    const h = makeHarness();
    const app: KernelApp = {
      request: (_ctx, payload) => payload,
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    writeFrame(h.stdin, { kind: "notify", payload: { data: b64("ignored") } });
    writeFrame(h.stdin, { kind: "stop" });
    await done;

    expect(h.getStdoutLines()).toEqual([]);
    expect(h.getStderrText()).toBe("");
  });

  it("fails closed on duplicate active request IDs", async () => {
    const h = makeHarness();
    let stopCount = 0;

    const app: KernelApp = {
      request: async (ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        return { data: "" };
      },
      stop: () => {
        stopCount++;
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });

    await expect(done).rejects.toThrow(/duplicate/i);
    expect(stopCount).toBe(1);
    expect(h.getExitCode()).toBe(1);
    expect(h.getStderrText()).toMatch(/duplicate/i);
  });

  it("fails closed on active handler overload (>64 concurrent handlers)", async () => {
    const h = makeHarness();
    const app: KernelApp = {
      request: async (ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        return { data: "" };
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    for (let i = 0; i <= MAX_ACTIVE_HANDLERS; i++) {
      const hex = i.toString(16).padStart(12, "0");
      writeFrame(h.stdin, {
        kind: "request",
        id: `00000000-0000-4000-8000-${hex}`,
        payload: { data: "" },
      });
    }

    await expect(done).rejects.toThrow(/overload|active handlers/i);
    expect(h.getExitCode()).toBe(1);
  });

  it("serializes concurrent emits under backpressure without interleaving", async () => {
    const written: Buffer[] = [];
    let pendingCallback: ((err?: Error | null) => void) | null = null;

    const slowStdout = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _enc, cb) {
        written.push(Buffer.from(chunk));
        if (!pendingCallback) {
          pendingCallback = cb;
          setTimeout(() => {
            const fn = pendingCallback;
            pendingCallback = null;
            fn?.();
          }, 5);
        } else {
          cb();
        }
      },
    });

    const h = makeHarness({ stdout: slowStdout });
    const app: KernelApp = {
      request: async (ctx) => {
        await Promise.all([
          ctx.emit({ data: b64("m1") }),
          ctx.emit({ data: b64("m2") }),
          ctx.emit({ data: b64("m3") }),
        ]);
        return { data: b64("done") };
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });

    await new Promise<void>((resolve) => {
      const check = () => {
        const text = Buffer.concat(written).toString("utf8");
        if (text.includes('"kind":"response"')) resolve();
        else setTimeout(check, 5);
      };
      check();
    });

    writeFrame(h.stdin, { kind: "stop" });
    await done;

    const raw = Buffer.concat(written).toString("utf8");
    const parsed = raw
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.filter((f) => f.kind === "message")).toHaveLength(3);
    expect(parsed.filter((f) => f.kind === "response")).toHaveLength(1);
  });

  it("handles stop alone, clean stdin EOF alone, stop + EOF, and repeated stop with single cleanup and no late writes", async () => {
    // 1. stop alone (stdin remains open)
    {
      const h = makeHarness();
      let stopCalls = 0;
      let emitAfterStopRejected = false;

      const app: KernelApp = {
        request: async (ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              {
                once: true,
              },
            );
          });
          // Returning after stop must NOT emit a late response
          return { data: b64("late") };
        },
        stop: async (ctx) => {
          stopCalls++;
          try {
            await ctx.emit({ data: b64("should-fail") });
          } catch {
            emitAfterStopRejected = true;
          }
        },
      };

      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      writeFrame(h.stdin, { kind: "stop" });
      writeFrame(h.stdin, { kind: "stop" }); // repeated stop ignored
      await done;

      expect(stopCalls).toBe(1);
      expect(emitAfterStopRejected).toBe(true);
      expect(h.getStdoutLines()).toEqual([]);
      expect(h.getExitCode()).toBeUndefined();
    }

    // 2. clean stdin EOF alone
    {
      const h = makeHarness();
      let stopCalls = 0;
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        stop: () => {
          stopCalls++;
        },
      };

      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdin.end();
      await done;

      expect(stopCalls).toBe(1);
      expect(h.getExitCode()).toBeUndefined();
    }

    // 3. stop followed by stdin EOF
    {
      const h = makeHarness();
      let stopCalls = 0;
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        stop: () => {
          stopCalls++;
        },
      };

      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "stop" });
      h.stdin.end();
      await done;

      expect(stopCalls).toBe(1);
      expect(h.getExitCode()).toBeUndefined();
    }
  });

  it("treats expected shutdown cancellation in handlers as clean exit 0, not a fault", async () => {
    const h = makeHarness();
    const app: KernelApp = {
      request: async (ctx) => {
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted cleanly"));
            },
            { once: true },
          );
        });
        return { data: "" };
      },
    };

    const done = runKernelAppWithRuntime(app, h.runtime);
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
    await new Promise((r) => setTimeout(r, 10));
    writeFrame(h.stdin, { kind: "stop" });
    await done;

    expect(h.getStdoutLines()).toEqual([]);
    expect(h.getExitCode()).toBeUndefined();
  });

  it("fails on unexpected handler rejection, invalid result, and broken stdout pipe with stderr-only diagnostics", async () => {
    // Handler rejection while running
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: () => Promise.reject(new Error("boom-handler")),
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await expect(done).rejects.toThrow(/boom-handler/);
      expect(h.getStdoutRaw().length).toBe(0);
      expect(h.getStderrText()).toContain("boom-handler");
      expect(h.getExitCode()).toBe(1);
    }

    // Invalid handler result writes no partial bytes to stdout
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: () => ({ data: "NOT==CANONICAL" }),
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await expect(done).rejects.toThrow();
      expect(h.getStdoutRaw().length).toBe(0);
      expect(h.getExitCode()).toBe(1);
    }

    // Broken stdout pipe
    {
      const brokenStdout = new Writable({
        write(_chunk, _enc, cb) {
          cb(new Error("EPIPE broken pipe"));
        },
      });
      const h = makeHarness({ stdout: brokenStdout });
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await expect(done).rejects.toThrow(/EPIPE/);
      expect(h.getExitCode()).toBe(1);
    }
  });

  it("rejects in-flight and queued emits on premature stdout close without waiting for the watchdog", async () => {
    const stdout = new Writable({
      highWaterMark: 1,
      write() {
        this.destroy();
      },
    });
    const h = makeHarness({ stdout });
    let failures: PromiseSettledResult<void>[] = [];
    const done = runKernelAppWithRuntime(
      {
        async request(ctx, payload) {
          failures = await Promise.allSettled([
            ctx.emit(payload),
            ctx.emit(payload),
          ]);
          return payload;
        },
      },
      h.runtime,
    );
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
    await expect(done).rejects.toThrow(/stdout pipe closed/);
    expect(failures.map((failure) => failure.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(h.getForceExitCode()).toBeUndefined();
  });

  it("fails on stdin close without EOF and does not abandon cleanup", async () => {
    const h = makeHarness();
    let stopped = 0;
    const done = runKernelAppWithRuntime(
      {
        request: (_ctx, payload) => payload,
        stop() {
          stopped++;
        },
      },
      h.runtime,
    );
    h.stdin.destroy();
    await expect(done).rejects.toThrow(/stdin pipe closed/);
    expect(stopped).toBe(1);
    expect(h.getExitCode()).toBe(1);
  });

  it("fails the stdout channel if write returns after the deadline even when the callback ran early", async () => {
    const slowReturnStdout = new Writable({
      write(_chunk, _enc, cb) {
        cb();
        const until = performance.now() + 15;
        while (performance.now() < until) {
          // Busy-wait past writeTimeoutMs after callback completed
        }
      },
    });
    const h = makeHarness({ stdout: slowReturnStdout, writeTimeoutMs: 5 });
    const done = runKernelAppWithRuntime(
      { request: (_ctx, payload) => payload },
      h.runtime,
    );
    writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
    await expect(done).rejects.toThrow(/stdout write timed out/);
    expect(h.getExitCode()).toBe(1);
  });

  it("enforces the single bounded shutdown watchdog on hanging cleanup and stalled drain", async () => {
    // Hanging stop()
    {
      const h = makeHarness({ watchdogMs: 80 });
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        stop: () => new Promise<void>(() => {}),
      };

      const start = Date.now();
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "stop" });
      await expect(done).rejects.toThrow(/watchdog|timed out/i);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(1000);
      expect(h.getExitCode()).toBe(1);
      expect(h.getForceExitCode()).toBe(1);
    }

    // Stalled stdout drain
    {
      const stalledStdout = new Writable({
        highWaterMark: 1,
        write() {
          // Never call cb -> stalled pipe
        },
      });
      const h = makeHarness({ stdout: stalledStdout, watchdogMs: 80 });
      const app: KernelApp = {
        request: (ctx) => {
          void ctx.emit({ data: b64("stalled") }).catch(() => {});
          return { data: "" };
        },
      };

      const start = Date.now();
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await new Promise((r) => setTimeout(r, 10));
      writeFrame(h.stdin, { kind: "stop" });
      await expect(done).rejects.toThrow(/watchdog|timed out/i);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(1000);
      expect(h.getExitCode()).toBe(1);
      expect(h.getForceExitCode()).toBe(1);
    }
  });

  it("fails closed on output buffer overload (>1 MiB), partial EOF, malformed stdin, notify error, and stop error", async () => {
    // 1. Output buffer overload (> 1 MiB queued)
    {
      const blockedStdout = new Writable({
        highWaterMark: 1,
        write() {
          // Never finishes, causing queue to build up past 1 MiB
        },
      });
      const h = makeHarness({ stdout: blockedStdout, watchdogMs: 80 });
      const bigData = Buffer.alloc(60_000, 0x41).toString("base64url");
      const app: KernelApp = {
        request: async (ctx) => {
          for (let i = 0; i < 20; i++) {
            void ctx.emit({ data: bigData }).catch(() => {});
          }
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              {
                once: true,
              },
            );
          });
          return { data: "" };
        },
      };

      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await expect(done).rejects.toThrow(/overload/i);
      expect(h.getExitCode()).toBe(1);
    }

    // 2. Unterminated partial line at stdin EOF
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdin.write('{"kind":"stop"');
      h.stdin.end();
      const err = await done.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppProtocolError);
      expect((err as AppProtocolError).code).toBe("INVALID_LINE");
      expect(h.getExitCode()).toBe(1);
    }

    // 3. Malformed JSON on stdin
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdin.write("{not-json}\n");
      await expect(done).rejects.toThrow();
      expect(h.getExitCode()).toBe(1);
    }

    // 4. Notify throwing while running
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        notify: () => Promise.reject(new Error("notify-boom")),
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "notify", payload: { data: "" } });
      await expect(done).rejects.toThrow(/notify-boom/);
      expect(h.getExitCode()).toBe(1);
    }

    // 5. stop() throwing during clean shutdown
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        stop: () => Promise.reject(new Error("stop-boom")),
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "stop" });
      await expect(done).rejects.toThrow(/stop-boom/);
      expect(h.getExitCode()).toBe(1);
    }

    // 6. stdin error event and stdout unexpected close
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdin.emit("error", new Error("stdin-io-error"));
      await expect(done).rejects.toThrow(/stdin-io-error/);
      expect(h.getExitCode()).toBe(1);
    }
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdout.destroy();
      await expect(done).rejects.toThrow(/closed unexpectedly/i);
      expect(h.getExitCode()).toBe(1);
    }

    // 7. Invalid emit payload rejects without writing partial stdout
    {
      const h = makeHarness();
      let emitRejected = false;
      const app: KernelApp = {
        request: async (ctx) => {
          try {
            await ctx.emit({ data: "BAD==" });
          } catch {
            emitRejected = true;
          }
          return { data: b64("recovered") };
        },
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await new Promise((r) => setTimeout(r, 15));
      writeFrame(h.stdin, { kind: "stop" });
      await done;
      expect(emitRejected).toBe(true);
      expect(h.getStdoutLines()).toEqual([
        { kind: "response", id: ID_A, payload: { data: b64("recovered") } },
      ]);
    }

    // 8. Invalid KernelApp handler shapes
    {
      const h = makeHarness();
      await expect(
        runKernelAppWithRuntime({} as unknown as KernelApp, h.runtime),
      ).rejects.toThrow(/request must be a function/);
      await expect(
        runKernelAppWithRuntime(
          {
            request: () => ({ data: "" }),
            notify: 123,
          } as unknown as KernelApp,
          h.runtime,
        ),
      ).rejects.toThrow(/notify must be a function/);
      await expect(
        runKernelAppWithRuntime(
          { request: () => ({ data: "" }), stop: 123 } as unknown as KernelApp,
          h.runtime,
        ),
      ).rejects.toThrow(/stop must be a function/);
    }

    // 9. notify cancellation during shutdown and stop + trailing frame in same chunk
    {
      const h = makeHarness();
      let requestCount = 0;
      const app: KernelApp = {
        request: (_ctx, payload) => {
          requestCount++;
          return payload;
        },
        notify: async (ctx) => {
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                reject(new Error("cancelled"));
              },
              {
                once: true,
              },
            );
          });
        },
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      h.stdin.write(
        `${JSON.stringify({ kind: "notify", payload: { data: "" } })}\n` +
          `${JSON.stringify({ kind: "stop" })}\n` +
          `${JSON.stringify({ kind: "request", id: ID_A, payload: { data: "" } })}\n`,
      );
      await done;
      expect(requestCount).toBe(0);
      expect(h.getExitCode()).toBeUndefined();
    }

    // 10. notify overload (>64 active handlers) & non-Error throw while running
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: (_ctx, payload) => payload,
        notify: async (ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              {
                once: true,
              },
            );
          });
        },
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      for (let i = 0; i <= MAX_ACTIVE_HANDLERS; i++) {
        writeFrame(h.stdin, { kind: "notify", payload: { data: "" } });
      }
      await expect(done).rejects.toThrow(/overload/i);
      expect(h.getExitCode()).toBe(1);
    }
    {
      const h = makeHarness();
      const app: KernelApp = {
        request: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw "string-error";
        },
      };
      const done = runKernelAppWithRuntime(app, h.runtime);
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await expect(done).rejects.toThrow(/string-error/);
      expect(h.getExitCode()).toBe(1);
    }
  });

  it("handles UTF-8 string stdin chunks, EOF partial lines, and post-shutdown send rejections", async () => {
    // 1. UTF-8 string-encoded stdin stream delivers frames and ignores chunks after stop
    {
      const h = makeHarness();
      h.stdin.setEncoding("utf8");
      const seen: Payload[] = [];
      const done = runKernelAppWithRuntime(
        {
          request: (_ctx, payload) => {
            seen.push(payload);
            return payload;
          },
        },
        h.runtime,
      );
      h.stdin.write(
        `${JSON.stringify({ kind: "request", id: ID_A, payload: { data: b64("str-chunk") } })}\n`,
      );
      await vi.waitFor(() => {
        expect(seen).toHaveLength(1);
      });
      h.stdin.write(`${JSON.stringify({ kind: "stop" })}\n`);
      h.stdin.emit("data", '{"kind":"stop"}\n');
      h.stdin.emit("end");
      await done;
      expect(seen).toHaveLength(1);
      expect(h.getExitCode()).toBeUndefined();
    }

    // 2. Unterminated partial line at stdin EOF fails with AppProtocolError(INVALID_LINE)
    {
      const h = makeHarness();
      const done = runKernelAppWithRuntime(
        { request: (_ctx, p) => p },
        h.runtime,
      );
      h.stdin.end('{"kind":"stop"}');
      const err = await done.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppProtocolError);
      expect((err as AppProtocolError).code).toBe("INVALID_LINE");
      expect(h.getExitCode()).toBe(1);
    }

    // 3. ctx.emit after runner shutdown or stdout error rejects cleanly
    {
      let capturedEmit: ((payload: Payload) => Promise<void>) | undefined;
      const h = makeHarness();
      const done = runKernelAppWithRuntime(
        {
          request: (ctx, payload) => {
            capturedEmit = ctx.emit;
            return payload;
          },
        },
        h.runtime,
      );
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await vi.waitFor(() => {
        expect(capturedEmit).toBeDefined();
      });
      writeFrame(h.stdin, { kind: "stop" });
      await done;
      await expect(capturedEmit?.({ data: "" })).rejects.toThrow(
        /stopping or exited/i,
      );
    }
    {
      let capturedEmit: ((payload: Payload) => Promise<void>) | undefined;
      const h = makeHarness();
      const done = runKernelAppWithRuntime(
        {
          request: (ctx, payload) => {
            capturedEmit = ctx.emit;
            return payload;
          },
        },
        h.runtime,
      );
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await vi.waitFor(() => {
        expect(capturedEmit).toBeDefined();
      });
      h.stdout.emit("error", new Error("broken pipe"));
      await expect(done).rejects.toThrow(/broken pipe/i);
      await expect(capturedEmit?.({ data: "" })).rejects.toThrow(
        /stopping or exited|broken pipe/i,
      );
    }
  });

  it("enforces single ownership and env validation on top-level runKernelApp", async () => {
    const prevEndpoint = process.env.IPAB_KERNEL_ENDPOINT;
    const prevExitCode = process.exitCode;
    try {
      delete process.env.IPAB_KERNEL_ENDPOINT;
      const err = await runKernelApp({ request: (_ctx, p) => p }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppProtocolError);
      expect((err as AppProtocolError).code).toBe("MISSING_ENDPOINT");
      expect(process.exitCode).toBe(1);
      await expect(runKernelApp({ request: (_ctx, p) => p })).rejects.toThrow(
        /only be invoked once/,
      );
    } finally {
      process.exitCode = prevExitCode;
      if (prevEndpoint === undefined) {
        delete process.env.IPAB_KERNEL_ENDPOINT;
      } else {
        process.env.IPAB_KERNEL_ENDPOINT = prevEndpoint;
      }
    }
    // 4. Destroyed stderr diagnostic does not throw, and default runtime options work
    {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stderr.destroy();
      const prevExitCode = process.exitCode;
      try {
        await expect(
          runKernelAppWithRuntime(
            { request: () => ({ data: "" }) },
            {
              env: {},
              argv: [],
              stdin,
              stdout,
              stderr,
            },
          ),
        ).rejects.toThrow(/Kernel endpoint environment variable is missing/i);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = prevExitCode;
      }
    }
    {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const done = runKernelAppWithRuntime(
        { request: (_ctx, payload) => payload },
        {
          env: { IPAB_KERNEL_ENDPOINT: "http://127.0.0.1:43123" },
          argv: [],
          stdin,
          stdout,
          stderr,
        },
      );
      // Single chunk with stop followed by another frame exercises post-stop line guard
      stdin.write(
        `${JSON.stringify({ kind: "stop" })}\n${JSON.stringify({ kind: "notify", payload: { data: "" } })}\n`,
      );
      await done;
    }

    // 5. stop() throwing after an existing fatal stdout error preserves the original error
    {
      const h = makeHarness();
      const done = runKernelAppWithRuntime(
        {
          request: (_ctx, payload) => payload,
          stop: () => {
            throw new Error("secondary stop failure");
          },
        },
        h.runtime,
      );
      h.stdout.emit("error", new Error("primary stdout failure"));
      await expect(done).rejects.toThrow(/primary stdout failure/i);
    }

    // 6. Request resolving after stdout failure exercises writer enqueue failure guard
    {
      let release!: () => void;
      const h = makeHarness();
      const done = runKernelAppWithRuntime(
        {
          request: async () => {
            await new Promise<void>((r) => {
              release = r;
            });
            return { data: "" };
          },
        },
        h.runtime,
      );
      writeFrame(h.stdin, { kind: "request", id: ID_A, payload: { data: "" } });
      await vi.waitFor(() => {
        expect(release).toBeDefined();
      });
      h.stdout.emit("error", new Error("pipe closed"));
      release();
      await expect(done).rejects.toThrow(/pipe closed/i);
    }
  });
});

type StallMode = "callback-hang" | "drain-hang";

class StallableWritable extends Writable {
  readonly chunks: Buffer[] = [];
  #writeCount = 0;
  readonly #mode: StallMode;
  readonly #passFirstN: number;
  #suppressDrain = false;
  #lateCallback: ((err?: Error | null) => void) | null = null;
  #stalledWriteCount = 0;
  #lastStalledFullLength = 0;
  #stallWaiters: Array<() => void> = [];

  constructor(mode: StallMode, passFirstN = 0) {
    super({ highWaterMark: 1 });
    this.#mode = mode;
    this.#passFirstN = passFirstN;
  }

  get writeCallCount(): number {
    return this.#writeCount;
  }

  get stalledWriteCount(): number {
    return this.#stalledWriteCount;
  }

  get lastStalledFullLength(): number {
    return this.#lastStalledFullLength;
  }

  waitForStall(): Promise<void> {
    if (this.#stalledWriteCount > 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#stallWaiters.push(resolve);
    });
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#writeCount++;
    if (this.#writeCount <= this.#passFirstN) {
      this.chunks.push(Buffer.from(chunk));
      callback();
      return;
    }
    // Retain only a strictly partial frame prefix (no trailing LF) on stalled writes.
    this.#lastStalledFullLength = chunk.length;
    const prefixLen = Math.max(1, Math.min(12, chunk.length - 1));
    this.chunks.push(Buffer.from(chunk.subarray(0, prefixLen)));
    this.#stalledWriteCount++;
    for (const wake of this.#stallWaiters.splice(0)) {
      wake();
    }
    if (this.#mode === "callback-hang") {
      this.#lateCallback = callback;
      return;
    }
    // drain-hang: write() returns false (highWaterMark: 1), callback completes asynchronously, but drain is suppressed.
    this.#suppressDrain = true;
    queueMicrotask(() => {
      callback();
    });
  }

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === "drain" && this.#suppressDrain) {
      return false;
    }
    return super.emit(event, ...args);
  }

  deliverLateCompletion(): void {
    if (this.#mode === "callback-hang") {
      const cb = this.#lateCallback;
      this.#lateCallback = null;
      cb?.();
      return;
    }
    this.#suppressDrain = false;
    super.emit("drain");
  }

  rawBytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

describe(
  "B-02: Running stdout write stall and shutdown race (SDK-B02-01..06)",
  { tags: ["unit"] },
  () => {
    it(
      "SDK-B02-01: fails within 1s write deadline when write callback never returns (no stop/EOF)",
      { timeout: 5_000 },
      async () => {
        const stdout = new StallableWritable("callback-hang");
        const h = makeHarness({ stdout, watchdogMs: 400 });
        let stopCalls = 0;
        let acceptedAt = 0;
        const settledAt: number[] = [];
        let results: PromiseSettledResult<void>[] = [];

        const app: KernelApp = {
          async request(ctx) {
            acceptedAt = performance.now();
            const writes = [
              ctx.emit({ data: b64("in-flight") }),
              ctx.emit({ data: b64("queued-1") }),
              ctx.emit({ data: b64("queued-2") }),
            ].map((p) =>
              p.finally(() => {
                settledAt.push(performance.now());
              }),
            );
            results = await Promise.allSettled(writes);
            return { data: b64("never-sent") };
          },
          stop() {
            stopCalls++;
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "request",
          id: ID_A,
          payload: { data: "" },
        });

        await expect(done).rejects.toThrow(/timed out|write/i);
        const exitAt = performance.now();

        expect(acceptedAt).toBeGreaterThan(0);
        expect(results.map((r) => r.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
        ]);
        for (const t of settledAt) {
          const elapsed = t - acceptedAt;
          expect(elapsed).toBeGreaterThanOrEqual(950);
          expect(elapsed).toBeLessThanOrEqual(1_200);
        }
        expect(exitAt - acceptedAt).toBeLessThanOrEqual(1_500);
        expect(stopCalls).toBe(1);
        expect(h.getExitCode()).toBe(1);
      },
    );

    it(
      "SDK-B02-02: fails within 1s write deadline when callback returns but drain never arrives (no stop/EOF)",
      { timeout: 5_000 },
      async () => {
        const stdout = new StallableWritable("drain-hang");
        const h = makeHarness({ stdout, watchdogMs: 400 });
        let stopCalls = 0;
        let acceptedAt = 0;
        const settledAt: number[] = [];
        let results: PromiseSettledResult<void>[] = [];

        const app: KernelApp = {
          async request(ctx) {
            acceptedAt = performance.now();
            const writes = [
              ctx.emit({ data: b64("in-flight-drain") }),
              ctx.emit({ data: b64("queued-drain-1") }),
              ctx.emit({ data: b64("queued-drain-2") }),
            ].map((p) =>
              p.finally(() => {
                settledAt.push(performance.now());
              }),
            );
            results = await Promise.allSettled(writes);
            return { data: b64("never-sent") };
          },
          stop() {
            stopCalls++;
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "request",
          id: ID_A,
          payload: { data: "" },
        });

        await expect(done).rejects.toThrow(/timed out|write/i);
        const exitAt = performance.now();

        expect(acceptedAt).toBeGreaterThan(0);
        expect(results.map((r) => r.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
        ]);
        for (const t of settledAt) {
          const elapsed = t - acceptedAt;
          expect(elapsed).toBeGreaterThanOrEqual(950);
          expect(elapsed).toBeLessThanOrEqual(1_200);
        }
        expect(exitAt - acceptedAt).toBeLessThanOrEqual(1_500);
        expect(stopCalls).toBe(1);
        expect(h.getExitCode()).toBe(1);
        expect(stdout.listenerCount("drain")).toBe(0);
      },
    );

    it.each<StallMode>(["callback-hang", "drain-hang"])(
      "SDK-B02-03: settles full write inventory within 100ms of failure without waiting for stalled cleanup (%s)",
      { timeout: 6_000 },
      async (mode) => {
        const stdout = new StallableWritable(mode, 1);
        const h = makeHarness({ stdout, watchdogMs: 500 });
        let stopStartedAt = 0;
        let stopFinishedAt = 0;
        const inventory: Array<{
          label: string;
          status: "fulfilled" | "rejected";
          settledAt: number;
          settlements: number;
        }> = [];
        let postFailureResult: PromiseSettledResult<void> | undefined;
        let postFailureElapsedMs = -1;
        let bytesAtFailure = 0;

        const record = (label: string, p: Promise<void>) => {
          const entry = {
            label,
            status: "rejected" as "fulfilled" | "rejected",
            settledAt: 0,
            settlements: 0,
          };
          inventory.push(entry);
          return p.then(
            () => {
              entry.status = "fulfilled";
              entry.settledAt = performance.now();
              entry.settlements++;
            },
            () => {
              entry.status = "rejected";
              entry.settledAt = performance.now();
              entry.settlements++;
            },
          );
        };

        const app: KernelApp = {
          async request(ctx) {
            await record(
              "completed-before-fault",
              ctx.emit({ data: b64("ok") }),
            );
            await Promise.all([
              record("in-flight", ctx.emit({ data: b64("w1") })),
              record("queued-1", ctx.emit({ data: b64("w2") })),
              record("queued-2", ctx.emit({ data: b64("w3") })),
            ]);
            bytesAtFailure = stdout.rawBytes().length;
            const postStart = performance.now();
            [postFailureResult] = await Promise.allSettled([
              ctx.emit({ data: b64("post-failure") }),
            ]);
            postFailureElapsedMs = performance.now() - postStart;
            return { data: b64("unused") };
          },
          async stop() {
            stopStartedAt = performance.now();
            await new Promise((r) => setTimeout(r, 300));
            stopFinishedAt = performance.now();
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "request",
          id: ID_A,
          payload: { data: "" },
        });

        await expect(done).rejects.toThrow(/timed out|write/i);

        expect(
          inventory.map((i) => [i.label, i.status, i.settlements]),
        ).toEqual([
          ["completed-before-fault", "fulfilled", 1],
          ["in-flight", "rejected", 1],
          ["queued-1", "rejected", 1],
          ["queued-2", "rejected", 1],
        ]);
        expect(stopStartedAt).toBeGreaterThan(0);
        expect(stopFinishedAt).toBeGreaterThan(stopStartedAt);
        // All uncompleted writes must settle within 100ms of failure, BEFORE stop() finishes!
        for (const item of inventory.slice(1)) {
          expect(item.settledAt - stopStartedAt).toBeLessThanOrEqual(100);
          expect(item.settledAt).toBeLessThan(stopFinishedAt);
        }
        expect(postFailureResult?.status).toBe("rejected");
        expect(postFailureElapsedMs).toBeLessThanOrEqual(100);
        expect(stdout.rawBytes().length).toBe(bytesAtFailure);
      },
    );

    it.each<StallMode>(["callback-hang", "drain-hang"])(
      "SDK-B02-04: never appends subsequent frames after partial/stalled frame even on late callback/drain (%s)",
      { timeout: 6_000 },
      async (mode) => {
        const stdout = new StallableWritable(mode);
        const h = makeHarness({ stdout, watchdogMs: 400 });
        let snapshotAfterFault: Buffer = Buffer.alloc(0);
        let lateEmitRejected = false;
        let queuedResults: PromiseSettledResult<void>[] = [];

        const app: KernelApp = {
          async request(ctx) {
            queuedResults = await Promise.allSettled([
              ctx.emit({ data: b64("partial-stalled-frame") }),
              ctx.emit({ data: b64("queued-must-not-append") }),
            ]);
            snapshotAfterFault = stdout.rawBytes();
            // Deliver late completion/drain and attempt another emit + response + stop
            stdout.deliverLateCompletion();
            writeFrame(h.stdin, { kind: "stop" });
            try {
              await ctx.emit({ data: b64("after-late-completion") });
            } catch {
              lateEmitRejected = true;
            }
            return { data: b64("response-must-not-append") };
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "request",
          id: ID_A,
          payload: { data: "" },
        });

        await expect(done).rejects.toThrow(/timed out|write/i);
        expect(queuedResults.map((r) => r.status)).toEqual([
          "rejected",
          "rejected",
        ]);
        expect(lateEmitRejected).toBe(true);
        // Strictly partial frame prefix (shorter than full frame and no trailing LF)
        expect(snapshotAfterFault.length).toBeGreaterThan(0);
        expect(snapshotAfterFault.length).toBeLessThan(
          stdout.lastStalledFullLength,
        );
        expect(snapshotAfterFault.toString("utf8").endsWith("\n")).toBe(false);
        // Zero bytes appended after the stalled partial prefix
        expect(stdout.rawBytes()).toEqual(snapshotAfterFault);
        expect(stdout.writeCallCount).toBe(1);
        const text = stdout.rawBytes().toString("utf8");
        expect(text).not.toContain(b64("queued-must-not-append"));
        expect(text).not.toContain(b64("after-late-completion"));
        expect(text).not.toContain(b64("response-must-not-append"));
      },
    );

    it.each<StallMode>(["callback-hang", "drain-hang"])(
      "B-02-1 regression: rejects expired in-flight and queued writes when late completion arrives before timer fires (%s)",
      { timeout: 5_000 },
      async (mode) => {
        let nowMs = 1_000;
        const nowSpy = vi
          .spyOn(performance, "now")
          .mockImplementation(() => nowMs);
        try {
          const stdout = new StallableWritable(mode);
          const h = makeHarness({
            stdout,
            watchdogMs: 400,
            writeTimeoutMs: 1_000,
          });
          let results: PromiseSettledResult<void>[] = [];

          const app: KernelApp = {
            async request(ctx) {
              results = await Promise.allSettled([
                ctx.emit({ data: b64("first-expired-before-timer") }),
                ctx.emit({ data: b64("second-must-not-start") }),
              ]);
              return { data: b64("never-sent") };
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });

          await stdout.waitForStall();
          // Let drain-hang microtask complete its write callback first
          await new Promise((r) => setTimeout(r, 10));
          // Advance monotonic clock past deadlineAt (2000ms) while the real 1s timer has NOT fired yet
          nowMs = 2_050;
          stdout.deliverLateCompletion();

          await expect(done).rejects.toThrow(/stdout write timed out/i);
          expect(results.map((r) => r.status)).toEqual([
            "rejected",
            "rejected",
          ]);
          expect(stdout.writeCallCount).toBe(1);
          expect(h.getExitCode()).toBe(1);
        } finally {
          nowSpy.mockRestore();
        }
      },
    );

    it(
      "B-02-1 regression: fails closed before calling stream.write when a queued write has already passed its absolute deadline",
      { timeout: 5_000 },
      async () => {
        const nowMs = 5_000;
        const nowSpy = vi
          .spyOn(performance, "now")
          .mockImplementation(() => nowMs);
        try {
          const callbacks: Array<(err?: Error | null) => void> = [];
          let writeCalls = 0;
          const stdout = new Writable({
            highWaterMark: 1024 * 1024,
            write(_chunk, _enc, cb) {
              writeCalls++;
              callbacks.push(cb);
            },
          });
          const h = makeHarness({
            stdout,
            watchdogMs: 400,
            writeTimeoutMs: 1_000,
          });
          let results: PromiseSettledResult<void>[] = [];

          const app: KernelApp = {
            async request(ctx) {
              // Both writes accepted at t=5000 -> deadlineAt=6000
              results = await Promise.allSettled([
                ctx.emit({ data: b64("first-just-in-time") }),
                ctx.emit({ data: b64("second-expired-in-queue") }),
              ]);
              return { data: b64("never-sent") };
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });

          await new Promise((r) => setTimeout(r, 15));
          expect(writeCalls).toBe(1);
          // First write completes at t=5999 (valid), then clock advances to 6001 before second write starts
          let calls = 0;
          nowSpy.mockImplementation(() => {
            calls++;
            // First check (in first write callback/maybeAdvance) is still < 6000; next check (second write dequeue) is >= 6000
            return calls <= 2 ? 5_999 : 6_001;
          });
          callbacks[0]?.();

          await expect(done).rejects.toThrow(/stdout write timed out/i);
          expect(results.map((r) => r.status)).toEqual([
            "fulfilled",
            "rejected",
          ]);
          // Second write must NEVER have called stream.write
          expect(writeCalls).toBe(1);
          expect(h.getExitCode()).toBe(1);
        } finally {
          nowSpy.mockRestore();
        }
      },
    );

    it.each<StallMode>(["callback-hang", "drain-hang"])(
      "B-02-2: rejects existing flush() waiters on write timeout without waiting for the 4s shutdown watchdog (%s)",
      { timeout: 6_000 },
      async (mode) => {
        const stdout = new StallableWritable(mode);
        // Official 4s shutdown watchdog — if flush() waiter were not rejected by write timeout, this would take 4s!
        const h = makeHarness({ stdout, watchdogMs: SHUTDOWN_WATCHDOG_MS });
        let acceptedAt = 0;
        let stopCalls = 0;
        let emitRejected = false;

        const app: KernelApp = {
          request: (_ctx, payload) => payload,
          notify(ctx) {
            acceptedAt = performance.now();
            // Fire-and-forget emit so notify task completes immediately (activeTasks becomes empty)
            // while the frame remains stalled in SerializedFrameWriter, forcing stop cleanup into writer.flush().
            void ctx.emit({ data: b64("stalled-before-stop") }).catch(() => {
              emitRejected = true;
            });
          },
          stop() {
            stopCalls++;
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "notify",
          payload: { data: "" },
        });
        await stdout.waitForStall();
        // Allow notify task to finish so activeTasks is empty before stop enters writer.flush()
        await new Promise((r) => setTimeout(r, 15));
        writeFrame(h.stdin, { kind: "stop" });

        await expect(done).rejects.toThrow(/stdout write timed out/i);
        const elapsedMs = performance.now() - acceptedAt;
        expect(stopCalls).toBe(1);
        expect(emitRejected).toBe(true);
        // Direct proof that cleanup() entered writer.flush() and its waiter rejected on write timeout
        expect(h.getStderrText()).toContain(
          "stdout flush failed: stdout write timed out",
        );
        // Must settle near 1s write deadline (not 4s watchdog!)
        expect(elapsedMs).toBeGreaterThanOrEqual(950);
        expect(elapsedMs).toBeLessThanOrEqual(1_250);
        expect(h.getExitCode()).toBe(1);
        expect(h.getForceExitCode()).toBeUndefined();
      },
    );

    it.each<StallMode>(["callback-hang", "drain-hang"])(
      "SDK-B02-05: shares one non-refreshable shutdown budget across stop-before-timeout, EOF-before-timeout, timeout-before-stop, and simultaneous race (%s)",
      { timeout: 20_000 },
      async (mode) => {
        expect(SHUTDOWN_WATCHDOG_MS).toBe(4_000);

        // Order 1: stop BEFORE write timeout (deterministic barrier on stall; write timeout must NOT refresh budget)
        {
          const stdout = new StallableWritable(mode);
          const watchdogMs = 1_500;
          const h = makeHarness({ stdout, watchdogMs });
          let stopCalls = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("stalled-1") }).catch(() => {
                writeRejected = true;
              });
              return { data: b64("unused") };
            },
            stop() {
              stopCalls++;
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });
          await stdout.waitForStall();
          const stopSentAt = performance.now();
          writeFrame(h.stdin, { kind: "stop" });
          writeFrame(h.stdin, { kind: "stop" });
          h.stdin.end();

          await expect(done).rejects.toThrow(/timed out|write/i);
          const exitElapsed = performance.now() - stopSentAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(exitElapsed).toBeGreaterThanOrEqual(watchdogMs - 50);
          expect(exitElapsed).toBeLessThanOrEqual(watchdogMs + 100);
          expect(h.getExitCode()).toBe(1);
          expect(h.getForceExitCode()).toBe(1);
        }

        // Order 1b: stdin EOF BEFORE write timeout (EOF starts budget; write timeout must NOT refresh it)
        {
          const stdout = new StallableWritable(mode);
          const watchdogMs = 1_400;
          const h = makeHarness({ stdout, watchdogMs });
          let stopCalls = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("stalled-eof") }).catch(() => {
                writeRejected = true;
              });
              return { data: b64("unused") };
            },
            stop() {
              stopCalls++;
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });
          await stdout.waitForStall();
          const eofSentAt = performance.now();
          h.stdin.end();

          await expect(done).rejects.toThrow(/timed out|write/i);
          const exitElapsed = performance.now() - eofSentAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(exitElapsed).toBeGreaterThanOrEqual(watchdogMs - 50);
          expect(exitElapsed).toBeLessThanOrEqual(watchdogMs + 100);
          expect(h.getExitCode()).toBe(1);
          expect(h.getForceExitCode()).toBe(1);
        }

        // Order 2: write timeout BEFORE stop (channel failure starts budget; subsequent stop/EOF must NOT refresh it)
        {
          const stdout = new StallableWritable(mode);
          const watchdogMs = 600;
          const h = makeHarness({ stdout, watchdogMs });
          let stopCalls = 0;
          let failureAt = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("stalled-2") }).catch(() => {
                writeRejected = true;
              });
              return { data: b64("unused") };
            },
            stop() {
              stopCalls++;
              failureAt = performance.now();
              // Deterministically inject late stop + repeated stop + EOF after failure started shutdown
              setTimeout(() => {
                writeFrame(h.stdin, { kind: "stop" });
                writeFrame(h.stdin, { kind: "stop" });
                h.stdin.end();
              }, 200);
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });

          await expect(done).rejects.toThrow(/timed out|write/i);
          const exitElapsed = performance.now() - failureAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(exitElapsed).toBeGreaterThanOrEqual(watchdogMs - 50);
          expect(exitElapsed).toBeLessThanOrEqual(watchdogMs + 100);
          expect(h.getExitCode()).toBe(1);
          expect(h.getForceExitCode()).toBe(1);
        }

        // Order 3: stop and write timeout compete at the same deadline
        {
          const stdout = new StallableWritable(mode);
          const watchdogMs = 500;
          const h = makeHarness({ stdout, watchdogMs });
          let stopCalls = 0;
          let firstTriggerAt = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("stalled-3") }).catch(() => {
                writeRejected = true;
              });
              return { data: b64("unused") };
            },
            stop() {
              stopCalls++;
              firstTriggerAt = performance.now();
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });
          await stdout.waitForStall();
          setTimeout(() => {
            writeFrame(h.stdin, { kind: "stop" });
          }, 1_000);

          await expect(done).rejects.toThrow(/timed out|write/i);
          const exitElapsed = performance.now() - firstTriggerAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(exitElapsed).toBeGreaterThanOrEqual(watchdogMs - 50);
          expect(exitElapsed).toBeLessThanOrEqual(watchdogMs + 100);
          expect(h.getExitCode()).toBe(1);
        }
      },
    );

    it(
      "B-02-2: enforces official 4s SHUTDOWN_WATCHDOG_MS budget within 100ms tolerance without refresh on stop-first and timeout-first",
      { timeout: 15_000 },
      async () => {
        // 1. Official 4s budget: stop before 1s write timeout
        {
          const stdout = new StallableWritable("callback-hang");
          const h = makeHarness({ stdout, watchdogMs: SHUTDOWN_WATCHDOG_MS });
          let stopCalls = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("official-4s-1") }).catch(() => {
                writeRejected = true;
              });
              return { data: "" };
            },
            stop() {
              stopCalls++;
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });
          await stdout.waitForStall();
          const stopSentAt = performance.now();
          writeFrame(h.stdin, { kind: "stop" });

          await expect(done).rejects.toThrow(/timed out|write/i);
          const elapsed = performance.now() - stopSentAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_WATCHDOG_MS - 50);
          expect(elapsed).toBeLessThanOrEqual(SHUTDOWN_WATCHDOG_MS + 100);
          expect(h.getExitCode()).toBe(1);
          expect(h.getForceExitCode()).toBe(1);
        }

        // 2. Official 4s budget: 1s write timeout before stop + EOF
        {
          const stdout = new StallableWritable("drain-hang");
          const h = makeHarness({ stdout, watchdogMs: SHUTDOWN_WATCHDOG_MS });
          let stopCalls = 0;
          let failureAt = 0;
          let writeRejected = false;

          const app: KernelApp = {
            async request(ctx) {
              await ctx.emit({ data: b64("official-4s-2") }).catch(() => {
                writeRejected = true;
              });
              return { data: "" };
            },
            stop() {
              stopCalls++;
              failureAt = performance.now();
              setTimeout(() => {
                writeFrame(h.stdin, { kind: "stop" });
                h.stdin.end();
              }, 300);
              return new Promise<void>(() => {});
            },
          };

          const done = runKernelAppWithRuntime(app, h.runtime);
          writeFrame(h.stdin, {
            kind: "request",
            id: ID_A,
            payload: { data: "" },
          });

          await expect(done).rejects.toThrow(/timed out|write/i);
          const elapsed = performance.now() - failureAt;
          expect(stopCalls).toBe(1);
          expect(writeRejected).toBe(true);
          expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_WATCHDOG_MS - 50);
          expect(elapsed).toBeLessThanOrEqual(SHUTDOWN_WATCHDOG_MS + 100);
          expect(h.getExitCode()).toBe(1);
          expect(h.getForceExitCode()).toBe(1);
        }
      },
    );

    it(
      "SDK-B02-06: allows healthy bounded backpressure (<1s) and idle > 4.1s without false kill",
      { timeout: 10_000 },
      async () => {
        const written: Buffer[] = [];
        const slowStdout = new Writable({
          highWaterMark: 1,
          write(chunk: Buffer, _enc, cb) {
            written.push(Buffer.from(chunk));
            setTimeout(() => {
              cb();
            }, 80);
          },
        });
        // Official 4s shutdown watchdog
        const h = makeHarness({
          stdout: slowStdout,
          watchdogMs: SHUTDOWN_WATCHDOG_MS,
        });
        let stopCalls = 0;

        const app: KernelApp = {
          async request(ctx) {
            await ctx.emit({ data: b64("bp-1") });
            await ctx.emit({ data: b64("bp-2") });
            return { data: b64("bp-ok") };
          },
          stop() {
            stopCalls++;
          },
        };

        const done = runKernelAppWithRuntime(app, h.runtime);
        writeFrame(h.stdin, {
          kind: "request",
          id: ID_A,
          payload: { data: "" },
        });

        // Wait for healthy backpressure writes + response, then remain idle > 4.1s (> official 4s watchdog)
        await new Promise((r) => setTimeout(r, 4_250));
        writeFrame(h.stdin, { kind: "stop" });
        await done;

        expect(stopCalls).toBe(1);
        expect(h.getExitCode()).toBeUndefined();
        expect(h.getForceExitCode()).toBeUndefined();
        const frames = Buffer.concat(written)
          .toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(frames.filter((f) => f.kind === "message")).toHaveLength(2);
        expect(frames.filter((f) => f.kind === "response")).toHaveLength(1);
      },
    );

    it("unrefs shutdown watchdog for process.stdin and invokes forceExit if handles linger past deadline", async () => {
      const h = makeHarness({ watchdogMs: 40 });
      const done = runKernelAppWithRuntime(
        { request: (_ctx, payload) => payload },
        {
          ...h.runtime,
          stdin: process.stdin,
        },
      );
      process.stdin.emit("data", Buffer.from('{"kind":"stop"}\n', "utf8"));
      await done;
      expect(h.getExitCode()).toBeUndefined();
      // Keep event loop alive briefly past watchdogMs to verify the unref'd post-exit guard fires
      await new Promise((r) => setTimeout(r, 80));
      expect(h.getForceExitCode()).toBe(1);
      expect(h.getStderrText()).toContain(
        "App handles still open after shutdown deadline",
      );
    });
  },
);
