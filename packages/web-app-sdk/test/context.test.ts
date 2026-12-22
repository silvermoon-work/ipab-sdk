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
