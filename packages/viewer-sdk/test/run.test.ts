import { Readable } from "node:stream";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  type KernelAppContext,
  type KernelClient,
} from "@ipab/app-sdk";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createKernelBundleLoader,
  createViewerKernelApp,
  defineViewer,
  parseViewerInput,
  readViewerFile,
  type ViewerDefinition,
} from "../src/index.js";

interface DocModel {
  title: string;
  body: string;
}

const VALID_BUNDLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const VALID_APP_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";

const DOC_TYPE: BundleType = {
  contentType: "application/json",
};

const DOC_TYPE_BYTES = new TextEncoder().encode(JSON.stringify(DOC_TYPE));
const DOC_TYPE_CID = (await encodeSchema(DOC_TYPE)).cid.toString();

interface MockEntry {
  kind: "file" | "dir";
  bytes?: Uint8Array;
}

function createMockKernelClient(
  trees: Record<string, Record<string, MockEntry>>,
): KernelClient {
  const toBytes = (s: string) => new TextEncoder().encode(s);

  return {
    content: {
      inspect(params: { target: { root: string; path: string } }) {
        const tree = trees[params.target.root];
        if (!tree) {
          return Promise.reject(
            new Error(`Unknown CID: ${params.target.root}`),
          );
        }
        return Promise.resolve({
          node: {
            kind: "bundle" as const,
            cid: params.target.root,
            tid: DOC_TYPE_CID,
          },
        });
      },
      list(params: {
        target: { root: string; path: string };
        after?: string | null;
        limit?: number;
      }) {
        const tree = trees[params.target.root];
        if (!tree) {
          return Promise.reject(
            new Error(`Unknown CID: ${params.target.root}`),
          );
        }
        const prefix =
          !params.target.path || params.target.path === "/"
            ? "/"
            : `${params.target.path.replace(/\/+$/, "")}/`;
        const directNames = new Map<string, "file" | "directory">();
        for (const [fullPath, entry] of Object.entries(tree)) {
          if (!fullPath.startsWith(prefix)) continue;
          const rest = fullPath.slice(prefix.length);
          if (!rest) continue;
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            directNames.set(rest, entry.kind === "dir" ? "directory" : "file");
          } else {
            directNames.set(rest.slice(0, slashIdx), "directory");
          }
        }
        const sorted = [...directNames.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        );
        const startIdx = params.after
          ? sorted.findIndex(([name]) => name > params.after!)
          : 0;
        const sliced = startIdx === -1 ? [] : sorted.slice(startIdx);
        const limit = params.limit ?? 100;
        const page = sliced.slice(0, limit);
        const hasMore = sliced.length > limit;
        return Promise.resolve({
          entries: page.map(([name, kind]) => {
            const fullPath = `${prefix}${name}`;
            const entry = tree[fullPath];
            return {
              name,
              kind,
              size: kind === "file" ? (entry?.bytes?.byteLength ?? 0) : 0,
            };
          }),
          next: hasMore ? (page[page.length - 1]?.[0] ?? null) : null,
        });
      },
    },
    downloadFile(params: { target: { root: string; path: string } }) {
      const tree = trees[params.target.root];
      const entry = tree?.[params.target.path];
      if (!entry || entry.kind !== "file") {
        return Promise.reject(
          new Error(
            `File not found: ${params.target.root}${params.target.path}`,
          ),
        );
      }
      const data = entry.bytes ?? toBytes("");
      return Promise.resolve({
        contentLength: data.byteLength,
        stream: Readable.from([data]),
      });
    },
  } as unknown as KernelClient;
}

function makeDefinition(): ViewerDefinition<DocModel> {
  return defineViewer({
    name: "doc-viewer",
    version: "1.0.0",
    model: z.object({ title: z.string(), body: z.string() }),
    codecs: [
      {
        type: DOC_TYPE,
        async load(bundle, ctx) {
          const stream = await bundle.readFile("nested/doc.json");
          const raw = await readViewerFile(stream, 65_536, ctx.signal);
          return JSON.parse(new TextDecoder().decode(raw)) as DocModel;
        },
      },
    ],
    queries: {
      get_title: {
        description: "Return document title",
        input: z.object({}),
        execute(model) {
          return {
            content: [{ type: "text", text: model.title }],
            structuredContent: { title: model.title },
          };
        },
      },
    },
    views: [
      {
        resourceUri: "ui://doc-viewer/main",
        name: "Main",
        entry: "resources/mcp/view.html",
      },
    ],
  });
}

function createSampleTrees(): Record<string, Record<string, MockEntry>> {
  const enc = (s: string) => new TextEncoder().encode(s);
  return {
    [VALID_BUNDLE_CID]: {
      "/.bundle.yaml": {
        kind: "file",
        bytes: enc(
          "title: Kernel Spec\ndescription: Read-only spec\nentry: nested/doc.json\ntype: .bundle-type.json\n",
        ),
      },
      "/.bundle-type.json": {
        kind: "file",
        bytes: DOC_TYPE_BYTES,
      },
      "/nested/doc.json": {
        kind: "file",
        bytes: enc(JSON.stringify({ title: "Kernel Spec", body: "ABI 1.0" })),
      },
    },
    [VALID_APP_CID]: {
      "/resources/mcp/view.html": {
        kind: "file",
        bytes: enc("<!doctype html><html><body>App View</body></html>"),
      },
    },
  };
}

describe("parseViewerInput", () => {
  it("parses exact CID and skips known flags", () => {
    expect(parseViewerInput([VALID_BUNDLE_CID])).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(
      parseViewerInput([
        "--app-cid",
        VALID_APP_CID,
        "--no-open",
        VALID_BUNDLE_CID,
      ]),
    ).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(
      parseViewerInput([`--app-cid=${VALID_APP_CID}`, VALID_BUNDLE_CID]),
    ).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
  });

  it("rejects missing, multiple, or invalid CIDs", () => {
    expect(() => parseViewerInput([])).toThrow(/Expected exactly one/i);
    expect(() => parseViewerInput([VALID_BUNDLE_CID, VALID_APP_CID])).toThrow(
      /Expected exactly one/i,
    );
    expect(() => parseViewerInput(["not-a-cid"])).toThrow(
      /exact content Bundle CID/i,
    );
  });

  it("validates business argv against explicit bundleCid", () => {
    expect(parseViewerInput([], VALID_BUNDLE_CID)).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(
      parseViewerInput(
        ["--app-cid", VALID_APP_CID, "--no-open"],
        VALID_BUNDLE_CID,
      ),
    ).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(
      parseViewerInput(["--no-open", VALID_BUNDLE_CID], VALID_BUNDLE_CID),
    ).toEqual({
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(() => parseViewerInput([VALID_APP_CID], VALID_BUNDLE_CID)).toThrow(
      /Conflicting content Bundle CID/i,
    );
    expect(() =>
      parseViewerInput([VALID_BUNDLE_CID, "--extra"], VALID_BUNDLE_CID),
    ).toThrow(/Unexpected extra arguments/i);
    expect(() => parseViewerInput(["--extra"], VALID_BUNDLE_CID)).toThrow(
      /exact content Bundle CID/i,
    );
  });
});

describe("createKernelBundleLoader", () => {
  it("loads manifest, typeCid, and nested files through KernelClient.content", async () => {
    const client = createMockKernelClient(createSampleTrees());
    const loader = createKernelBundleLoader(client);
    const bundle = await loader.open(VALID_BUNDLE_CID);

    expect(bundle.cid).toBe(VALID_BUNDLE_CID);
    expect(bundle.typeCid).toBe(DOC_TYPE_CID);
    expect(bundle.manifest.title).toBe("Kernel Spec");
    expect(bundle.files).toEqual([
      ".bundle-type.json",
      ".bundle.yaml",
      "nested/doc.json",
    ]);

    const stream = await bundle.readFile("nested/doc.json");
    const raw = await readViewerFile(stream, 65_536);
    expect(JSON.parse(new TextDecoder().decode(raw))).toEqual({
      title: "Kernel Spec",
      body: "ABI 1.0",
    });
  });

  it("rejects invalid CIDs and missing /.bundle.yaml", async () => {
    const client = createMockKernelClient({
      [VALID_BUNDLE_CID]: {
        "/doc.json": { kind: "file", bytes: new Uint8Array([123, 125]) },
      },
    });
    const loader = createKernelBundleLoader(client);
    await expect(loader.open("bad-cid")).rejects.toThrow(
      /exact content Bundle CID/i,
    );
    await expect(loader.open(VALID_BUNDLE_CID)).rejects.toThrow();
  });
});

describe("createViewerKernelApp", () => {
  it("rejects passing both bundleCid and argv", () => {
    expect(() =>
      createViewerKernelApp({
        viewer: makeDefinition(),
        bundleCid: VALID_BUNDLE_CID,
        argv: [VALID_BUNDLE_CID],
      }),
    ).toThrow(/not both/i);
  });

  it("serves MCP JSON-RPC over KernelApp request/stop and reads UI view from appCid", async () => {
    const client = createMockKernelClient(createSampleTrees());
    const app = createViewerKernelApp({
      viewer: makeDefinition(),
      appCid: VALID_APP_CID,
    });
    const ac = new AbortController();
    const ctx: KernelAppContext = {
      client,
      argv: [VALID_BUNDLE_CID],
      signal: ac.signal,
      emit: async () => {},
    };

    const sendRpc = async (msg: Record<string, unknown>) => {
      const payload = encodePayloadBytes(
        new TextEncoder().encode(JSON.stringify(msg)),
      );
      const reply = await app.request(ctx, payload);
      return JSON.parse(
        new TextDecoder().decode(decodePayloadBytes(reply)),
      ) as Record<string, unknown>;
    };

    // Initialize MCP session
    const initReply = await sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "kernel-test", version: "1.0.0" },
      },
    });
    expect(initReply["error"]).toBeUndefined();

    // Call query tool
    const toolReply = await sendRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_title", arguments: {} },
    });
    expect(JSON.stringify(toolReply)).toContain("Kernel Spec");

    // Read ui:// resource loaded from appCid via KernelClient.content.open
    const uiReply = await sendRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "ui://doc-viewer/main" },
    });
    expect(JSON.stringify(uiReply)).toContain("App View");

    await app.stop?.(ctx);
  });

  it("enforces maxFileBytes, maxDepth, maxEntries, non-bundle, and tid mismatch", async () => {
    const client = createMockKernelClient(createSampleTrees());

    // maxFileBytes on contentLength
    const tinyLoader = createKernelBundleLoader(client, { maxFileBytes: 4 });
    await expect(tinyLoader.open(VALID_BUNDLE_CID)).rejects.toThrow(
      /exceeds maxFileBytes/i,
    );

    // maxEntries
    const entryLimitLoader = createKernelBundleLoader(client, {
      maxEntries: 1,
    });
    await expect(entryLimitLoader.open(VALID_BUNDLE_CID)).rejects.toThrow(
      /exceeds limit of 1 entries/i,
    );

    // maxDepth
    const depthLimitLoader = createKernelBundleLoader(client, { maxDepth: 0 });
    await expect(depthLimitLoader.open(VALID_BUNDLE_CID)).rejects.toThrow(
      /depth exceeds limit/i,
    );

    // non-bundle kind
    const nonBundleClient = {
      ...client,
      content: {
        ...client.content,
        inspect: () =>
          Promise.resolve({
            node: { kind: "file", cid: VALID_BUNDLE_CID },
          }),
      },
    } as unknown as KernelClient;
    await expect(
      createKernelBundleLoader(nonBundleClient).open(VALID_BUNDLE_CID),
    ).rejects.toThrow(/Expected a bundle/i);

    // type CID mismatch
    const wrongTidClient = {
      ...client,
      content: {
        ...client.content,
        inspect: () =>
          Promise.resolve({
            node: { kind: "bundle", cid: VALID_BUNDLE_CID, tid: VALID_APP_CID },
          }),
      },
    } as unknown as KernelClient;
    await expect(
      createKernelBundleLoader(wrongTidClient).open(VALID_BUNDLE_CID),
    ).rejects.toThrow(/type CID mismatch/i);

    // Missing file inside bundle
    const bundle =
      await createKernelBundleLoader(client).open(VALID_BUNDLE_CID);
    await expect(bundle.readFile("missing.txt")).rejects.toThrow(/not found/i);
  });

  it("rejects missing readAppAsset when views are declared", async () => {
    const app = createViewerKernelApp({
      viewer: makeDefinition(),
    });
    const client = createMockKernelClient(createSampleTrees());
    const controller = new AbortController();
    const ctx: KernelAppContext = {
      client,
      argv: [VALID_BUNDLE_CID],
      signal: controller.signal,
      emit: async () => {},
    };
    const raw = await app.request(
      ctx,
      encodePayloadBytes(
        new TextEncoder().encode(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }),
        ),
      ),
    );
    const reply = JSON.parse(
      new TextDecoder().decode(decodePayloadBytes(raw)),
    ) as Record<string, unknown>;
    expect(reply["error"]).toBeDefined();
  });

  it("validates ctx.argv against explicit bundleCid (allows omit/same, rejects conflict/extra)", async () => {
    const client = createMockKernelClient(createSampleTrees());
    const initPayload = encodePayloadBytes(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      ),
    );

    const runInit = async (argv: string[]) => {
      const app = createViewerKernelApp({
        viewer: makeDefinition(),
        bundleCid: VALID_BUNDLE_CID,
        appCid: VALID_APP_CID,
      });
      const ac = new AbortController();
      const ctx: KernelAppContext = {
        client,
        argv,
        signal: ac.signal,
        emit: async () => {},
      };
      const raw = await app.request(ctx, initPayload);
      const reply = JSON.parse(
        new TextDecoder().decode(decodePayloadBytes(raw)),
      ) as { result?: unknown; error?: { message?: string } };
      await app.stop?.(ctx);
      return reply;
    };

    // Omitted target or matching CID succeeds
    expect((await runInit([])).error).toBeUndefined();
    expect(
      (await runInit(["--no-open", VALID_BUNDLE_CID])).error,
    ).toBeUndefined();

    // Conflicting CID in ctx.argv is rejected
    const conflict = await runInit([VALID_APP_CID]);
    expect(conflict.error?.message).toMatch(/Conflicting content Bundle CID/i);

    // Extra argument in ctx.argv is rejected
    const extra = await runInit([VALID_BUNDLE_CID, "--extra"]);
    expect(extra.error?.message).toMatch(/Unexpected extra arguments/i);
  });
});
