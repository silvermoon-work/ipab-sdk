import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Payload } from "@ipab/kernel-client";
import { runKernelApp, type KernelApp } from "../src/kernel/index.js";
import {
  MAX_ACTIVE_HANDLERS,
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
  it("rejects missing or blank IPAB_KERNEL_ENDPOINT before touching streams", async () => {
    for (const env of [
      {},
      { IPAB_KERNEL_ENDPOINT: "" },
      { IPAB_KERNEL_ENDPOINT: "   \t\n " },
    ]) {
      const h = makeHarness({ env });
      let called = false;
      const app: KernelApp = {
        request: () => {
          called = true;
          return { data: "" };
        },
      };

      await expect(runKernelAppWithRuntime(app, h.runtime)).rejects.toThrow(
        /IPAB_KERNEL_ENDPOINT/,
      );
      expect(called).toBe(false);
      expect(h.getStdoutRaw().length).toBe(0);
      expect(h.getExitCode()).toBe(1);
      expect(h.getStderrText()).toContain("IPAB_KERNEL_ENDPOINT");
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
      await expect(done).rejects.toThrow(/unterminated/i);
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

  it("enforces single ownership and env validation on top-level runKernelApp", async () => {
    const prevEndpoint = process.env.IPAB_KERNEL_ENDPOINT;
    const prevExitCode = process.exitCode;
    try {
      delete process.env.IPAB_KERNEL_ENDPOINT;
      await expect(runKernelApp({ request: (_ctx, p) => p })).rejects.toThrow(
        /IPAB_KERNEL_ENDPOINT/,
      );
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
  });
});
