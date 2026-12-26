import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  type KernelApp,
  type KernelAppContext,
  type KernelClient,
} from "@ipab/app-sdk";
import {
  createWebKernelApp,
  parseAppCidFromArgv,
  runWebApp,
  validateAppCid,
  type WebStartResponse,
} from "../src/index.js";

const VALID_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const OTHER_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const activeApps: KernelApp[] = [];

function createCtx(
  argv: readonly string[] = [],
  client: KernelClient = {} as unknown as KernelClient,
): KernelAppContext {
  return {
    argv,
    client,
    signal: new AbortController().signal,
    emit: () => Promise.resolve(),
  };
}

afterEach(async () => {
  const ctx = createCtx();
  for (const app of activeApps.splice(0)) {
    await Promise.resolve(app.stop?.(ctx)).catch(() => {});
  }
  vi.restoreAllMocks();
});

async function sendControl(
  app: KernelApp,
  ctx: KernelAppContext,
  payload: Uint8Array | string,
): Promise<WebStartResponse> {
  const bytes =
    typeof payload === "string" ? UTF8_ENCODER.encode(payload) : payload;
  const response = await app.request(ctx, encodePayloadBytes(bytes));
  return JSON.parse(
    UTF8_DECODER.decode(decodePayloadBytes(response)),
  ) as WebStartResponse;
}

describe(
  "CID parsing and Kernel ABI 1.0.0 control protocol",
  { tags: ["unit"] },
  () => {
    it("validates and parses --app-cid across supported forms", () => {
      expect(validateAppCid(VALID_CID)).toBe(VALID_CID);
      expect(() => validateAppCid(` ${VALID_CID} `)).toThrow("Invalid app CID");
      expect(() => validateAppCid("")).toThrow("Invalid app CID");
      expect(() => validateAppCid("not-a-cid")).toThrow("Invalid app CID");

      expect(parseAppCidFromArgv([])).toEqual({
        appCid: undefined,
        restArgv: [],
      });
      expect(parseAppCidFromArgv(["--app-cid", VALID_CID])).toEqual({
        appCid: VALID_CID,
        restArgv: [],
      });
      expect(parseAppCidFromArgv([`--app-cid=${VALID_CID}`, "--foo"])).toEqual({
        appCid: VALID_CID,
        restArgv: ["--foo"],
      });
      expect(parseAppCidFromArgv(["--app-cid", VALID_CID], VALID_CID)).toEqual({
        appCid: VALID_CID,
        restArgv: [],
      });
      expect(parseAppCidFromArgv([], VALID_CID)).toEqual({
        appCid: VALID_CID,
        restArgv: [],
      });

      expect(() =>
        parseAppCidFromArgv(["--app-cid", VALID_CID, "--app-cid", VALID_CID]),
      ).toThrow("Duplicate --app-cid");
      expect(() =>
        parseAppCidFromArgv([
          `--app-cid=${VALID_CID}`,
          `--app-cid=${VALID_CID}`,
        ]),
      ).toThrow("Duplicate --app-cid");
      expect(() => parseAppCidFromArgv(["--app-cid"])).toThrow(
        "--app-cid requires a CID value",
      );
      expect(() => parseAppCidFromArgv(["--app-cid="])).toThrow(
        "--app-cid requires a CID value",
      );
      expect(() =>
        parseAppCidFromArgv(["--app-cid", OTHER_CID], VALID_CID),
      ).toThrow("Conflicting app CID");
    });

    it("streams assets via ctx.client.downloadFile for both Node Readable and Web ReadableStream", async () => {
      const calls: { root: string; path: string }[] = [];
      const client = {
        downloadFile: vi.fn(
          (request: { target: { root: string; path: string } }) => {
            calls.push(request.target);
            if (request.target.path.endsWith("index.html")) {
              return Promise.resolve({
                stream: Readable.from([Buffer.from("<h1>Node Readable</h1>")]),
              });
            }
            return Promise.resolve({
              stream: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    UTF8_ENCODER.encode("export const ok = 1;"),
                  );
                  controller.close();
                },
              }),
            });
          },
        ),
      } as unknown as KernelClient;

      const ctx = createCtx(["--app-cid", VALID_CID], client);
      const stdoutSpy = vi.spyOn(process.stdout, "write");
      const stderrSpy = vi.spyOn(process.stderr, "write");
      const diagnostics: string[] = [];

      const app = createWebKernelApp({
        frontendRoot: "resources/web",
        handlers: {},
        onDiagnostic: (message) => diagnostics.push(message),
      });
      activeApps.push(app);

      const first = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const second = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(second).toEqual(first);

      for (const [chunk] of stdoutSpy.mock.calls) {
        expect(String(chunk)).not.toContain(first.url);
      }
      for (const [chunk] of stderrSpy.mock.calls) {
        expect(String(chunk)).not.toContain(first.url);
      }
      for (const message of diagnostics) {
        expect(message).not.toContain(first.url);
      }

      const html = await fetch(new URL("frame/index.html", first.url));
      expect(html.status).toBe(200);
      expect(await html.text()).toBe("<h1>Node Readable</h1>");

      const script = await fetch(new URL("frame/app.js", first.url));
      expect(script.status).toBe(200);
      expect(await script.text()).toBe("export const ok = 1;");

      expect(calls).toEqual([
        { root: VALID_CID, path: "/resources/web/index.html" },
        { root: VALID_CID, path: "/resources/web/app.js" },
      ]);
    });

    it("keeps literal frontend paths distinct in default Bundle download targets", async () => {
      const cases = [
        ["C%23/a%2520b.js", "/web#/%20/100%/C#/a%20b.js", "literal percent"],
        ["C%23/a%20b.js", "/web#/%20/100%/C#/a b.js", "space"],
      ] as const;
      const files = new Map(
        cases.map(([, path, body]) => [`${VALID_CID}:${path}`, body]),
      );
      const downloadFile = vi.fn(
        ({ target }: Parameters<KernelClient["downloadFile"]>[0]) => {
          const body = files.get(`${target.root}:${target.path}`);
          if (body === undefined)
            throw new Error("Missing exact Bundle target");
          return Promise.resolve({
            stream: Readable.from([Buffer.from(body)]),
          });
        },
      );
      const ctx = createCtx(["--app-cid", VALID_CID], {
        downloadFile,
      } as unknown as KernelClient);
      const app = createWebKernelApp({
        frontendRoot: "web#/%20/100%",
        handlers: {},
      });
      activeApps.push(app);
      const result = await sendControl(app, ctx, '{"op":"web.start"}');
      if (!result.ok) throw new Error(result.error.message);
      for (const [suffix, , body] of cases) {
        const response = await fetch(new URL(`/frame/${suffix}`, result.url));
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          Buffer.from(body),
        );
      }
      expect(
        (await fetch(new URL("/frame/C%23%2Fa%2520b.js", result.url))).status,
      ).toBe(400);
      expect(
        downloadFile.mock.calls.map(([request]) => request.target),
      ).toEqual(cases.map(([, path]) => ({ root: VALID_CID, path })));
    });

    it("handles malformed, unknown, missing-source, and concurrent web.start control requests", async () => {
      const ctx = createCtx();
      const app = createWebKernelApp({
        frontendRoot: "web",
        readAsset: () => Promise.reject(new Error("Missing")),
        handlers: {},
      });
      activeApps.push(app);

      const malformed = await sendControl(app, ctx, "{not-json");
      expect(malformed.ok).toBe(false);
      if (!malformed.ok) expect(malformed.error.code).toBe("BAD_REQUEST");

      const nonObject = await sendControl(
        app,
        ctx,
        JSON.stringify(["web.start"]),
      );
      expect(nonObject.ok).toBe(false);
      if (!nonObject.ok) expect(nonObject.error.code).toBe("BAD_REQUEST");

      const unknownOp = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.unknown" }),
      );
      expect(unknownOp.ok).toBe(false);
      if (!unknownOp.ok) expect(unknownOp.error.code).toBe("UNSUPPORTED_OP");

      const [a, b] = await Promise.all([
        sendControl(app, ctx, JSON.stringify({ op: "web.start" })),
        sendControl(app, ctx, JSON.stringify({ op: "web.start" })),
      ]);
      expect(a.ok).toBe(true);
      expect(b).toEqual(a);
    });

    it("returns START_FAILED when neither readAsset nor --app-cid/appCid is provided", async () => {
      const ctx = createCtx();
      const app = createWebKernelApp({
        frontendRoot: "web",
        handlers: {},
      });
      const result = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("START_FAILED");
        expect(result.error.message).toContain("Missing app CID");
      }
    });

    it("returns START_FAILED on invalid --app-cid during web.start and invokes onListening on success", async () => {
      const invalidCtx = createCtx(["--app-cid", "not-a-valid-cid"]);
      const badApp = createWebKernelApp({
        frontendRoot: "web",
        handlers: {},
      });
      const badResult = await sendControl(
        badApp,
        invalidCtx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(badResult.ok).toBe(false);
      if (!badResult.ok) {
        expect(badResult.error.code).toBe("START_FAILED");
      }

      const listened: string[] = [];
      const okApp = createWebKernelApp({
        frontendRoot: "web",
        readAsset: () => Promise.reject(new Error("Missing")),
        handlers: {},
        onListening: (url) => listened.push(url),
      });
      activeApps.push(okApp);
      const okCtx = createCtx();
      const okResult = await sendControl(
        okApp,
        okCtx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(okResult.ok).toBe(true);
      if (okResult.ok) {
        expect(listened).toEqual([okResult.url]);
      }
    });

    it("does not exceed MAX_PAYLOAD_BYTES on oversized unknown op and serves subsequent web.start", async () => {
      const ctx = createCtx();
      const app = createWebKernelApp({
        frontendRoot: "web",
        readAsset: () =>
          Promise.resolve(Readable.from([Buffer.from("<h1>Recovered</h1>")])),
        handlers: {},
      });
      activeApps.push(app);

      // Near-64KiB op string would overflow MAX_PAYLOAD_BYTES if echoed verbatim
      const hugeOp = "x".repeat(65_480);
      const rawReply = await app.request(
        ctx,
        encodePayloadBytes(
          new TextEncoder().encode(JSON.stringify({ op: hugeOp })),
        ),
      );
      expect(
        Buffer.from(rawReply.data, "base64").byteLength,
      ).toBeLessThanOrEqual(65_536);
      const decoded = JSON.parse(
        Buffer.from(rawReply.data, "base64").toString("utf8"),
      ) as WebStartResponse;
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) {
        expect(decoded.error.code).toBe("UNSUPPORTED_OP");
      }

      // Subsequent normal web.start still succeeds on the same app
      const started = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(started.ok).toBe(true);
      if (started.ok) {
        const res = await fetch(new URL("frame/index.html", started.url));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("<h1>Recovered</h1>");
      }
    });

    it("releases port on onListening failure, returns consistent START_FAILED to concurrent callers, and allows clean retry", async () => {
      const ctx = createCtx();
      let shouldFail = true;
      const observedUrls: string[] = [];

      const app = createWebKernelApp({
        frontendRoot: "web",
        readAsset: () =>
          Promise.resolve(Readable.from([Buffer.from("<h1>Retry OK</h1>")])),
        handlers: {},
        onListening: (url) => {
          observedUrls.push(url);
          if (shouldFail) {
            throw new Error("onListening boom");
          }
        },
      });
      activeApps.push(app);

      // Concurrent web.start calls must all observe consistent START_FAILED
      const [first, second] = await Promise.all([
        sendControl(app, ctx, JSON.stringify({ op: "web.start" })),
        sendControl(app, ctx, JSON.stringify({ op: "web.start" })),
      ]);
      expect(first.ok).toBe(false);
      expect(second.ok).toBe(false);
      if (!first.ok && !second.ok) {
        expect(first.error.code).toBe("START_FAILED");
        expect(first.error.message).toContain("onListening boom");
        expect(second.error.code).toBe("START_FAILED");
        expect(second.error.message).toContain("onListening boom");
      }
      expect(observedUrls).toHaveLength(1);
      const leakedUrl = observedUrls[0]!;

      // The failed server's port must have been closed/released
      await expect(fetch(leakedUrl)).rejects.toThrow();

      // Retry after fixing onListening starts a fresh server and serves HTTP
      shouldFail = false;
      const retried = await sendControl(
        app,
        ctx,
        JSON.stringify({ op: "web.start" }),
      );
      expect(retried.ok).toBe(true);
      if (retried.ok) {
        expect(observedUrls).toHaveLength(2);
        const res = await fetch(new URL("frame/index.html", retried.url));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("<h1>Retry OK</h1>");
      }
    });

    it("runWebApp delegates to runKernelApp and rejects when IPAB_KERNEL_SOCKET is unset", async () => {
      const prev = process.env.IPAB_KERNEL_SOCKET;
      delete process.env.IPAB_KERNEL_SOCKET;
      try {
        await expect(
          runWebApp({
            frontendRoot: "web",
            handlers: {},
          }),
        ).rejects.toThrow(/Kernel endpoint/i);
      } finally {
        if (prev !== undefined) {
          process.env.IPAB_KERNEL_SOCKET = prev;
        }
      }
    });
  },
);
