import { createConnection } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  type KernelApp,
  type KernelAppContext,
  type KernelClient,
} from "@ipab/app-sdk";
import {
  createWebKernelApp,
  defineWebAppMethod,
  type WebStartResponse,
} from "../src/index.js";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const activeApps: KernelApp[] = [];

afterEach(async () => {
  const ctx = createCtx();
  for (const app of activeApps.splice(0)) {
    await Promise.resolve(app.stop?.(ctx)).catch(() => {});
  }
});

function createCtx(): KernelAppContext {
  return {
    argv: [],
    client: {} as unknown as KernelClient,
    signal: new AbortController().signal,
    emit: () => Promise.resolve(),
  };
}

async function sendWebStart(
  app: KernelApp,
  ctx: KernelAppContext,
): Promise<WebStartResponse> {
  const raw = await app.request(
    ctx,
    encodePayloadBytes(
      UTF8_ENCODER.encode(JSON.stringify({ op: "web.start" })),
    ),
  );
  return JSON.parse(
    UTF8_DECODER.decode(decodePayloadBytes(raw)),
  ) as WebStartResponse;
}

describe("single-phase stop() lifecycle", { tags: ["unit"] }, () => {
  it("validates disconnectGraceMs and shutdownTimeoutMs bounds", () => {
    expect(() =>
      createWebKernelApp({
        frontendRoot: "web",
        readAsset: () => Promise.reject(new Error()),
        handlers: {},
        disconnectGraceMs: -1,
      }),
    ).toThrow("disconnectGraceMs");
    expect(() =>
      createWebKernelApp({
        frontendRoot: "web",
        readAsset: () => Promise.reject(new Error()),
        handlers: {},
        shutdownTimeoutMs: 3001,
      }),
    ).toThrow("shutdownTimeoutMs");
    expect(() =>
      createWebKernelApp({
        frontendRoot: "web",
        readAsset: () => Promise.reject(new Error()),
        handlers: {},
        shutdownTimeoutMs: 0,
      }),
    ).toThrow("shutdownTimeoutMs");
  });

  it("is a clean no-op when stop() is called before web.start", async () => {
    const ctx = createCtx();
    const app = createWebKernelApp({
      frontendRoot: "web",
      readAsset: () => Promise.reject(new Error()),
      handlers: {},
    });
    activeApps.push(app);
    await expect(app.stop!(ctx)).resolves.toBeUndefined();
    const afterStop = await sendWebStart(app, ctx);
    expect(afterStop.ok).toBe(false);
    if (!afterStop.ok) expect(afterStop.error.code).toBe("CLOSING");
  });

  it("aborts in-flight calls and destroys keep-alive sockets within shutdownTimeoutMs", async () => {
    let callAborted = false;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slow = defineWebAppMethod({
      request: { parse: (value) => value as null },
      response: { parse: (value) => value as null },
      handle: (_input, { signal }) => {
        entered();
        return new Promise<null>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              callAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    const ctx = createCtx();
    const app = createWebKernelApp({
      frontendRoot: "web",
      readAsset: () => Promise.reject(new Error()),
      handlers: { slow },
      shutdownTimeoutMs: 200,
    });
    activeApps.push(app);

    const started = await sendWebStart(app, ctx);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const parsed = new URL(started.url);
    const rawSocket = createConnection({
      host: parsed.hostname,
      port: Number(parsed.port),
    });
    await new Promise<void>((resolve) => rawSocket.once("connect", resolve));

    const page = await fetch(started.url).then((r) => r.text());
    const secret = page.match(/nonce="([^"]+)"/)![1]!;
    const sessionResponse = await fetch(new URL("/session", started.url), {
      method: "POST",
      headers: {
        Origin: parsed.origin,
        "X-IPAB-Web": secret,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const { session } = (await sessionResponse.json()) as { session: string };

    const pendingCall = fetch(new URL("/call", started.url), {
      method: "POST",
      headers: {
        Origin: parsed.origin,
        "X-IPAB-Web": secret,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        session,
        id: "c1",
        method: "slow",
        input: null,
      }),
    }).catch(() => undefined);

    await enteredPromise;

    const stopStart = Date.now();
    await app.stop!(ctx);
    const elapsed = Date.now() - stopStart;

    expect(callAborted).toBe(true);
    expect(elapsed).toBeLessThan(2000);
    await pendingCall;
    rawSocket.destroy();

    const afterStop = await sendWebStart(app, ctx);
    expect(afterStop.ok).toBe(false);
    if (!afterStop.ok) expect(afterStop.error.code).toBe("CLOSING");
  });

  it("closes cleanly when stop() is called while web.start is still launching", async () => {
    const ctx = createCtx();
    const app = createWebKernelApp({
      frontendRoot: "web",
      readAsset: () => Promise.reject(new Error()),
      handlers: {},
    });
    activeApps.push(app);
    const starting = sendWebStart(app, ctx);
    const stopping = app.stop!(ctx);
    const [startResult] = await Promise.all([starting, stopping]);
    expect(startResult.ok).toBe(false);
    if (!startResult.ok) {
      expect(startResult.error.code).toBe("CLOSING");
    }
  });
});
