import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  IpabChannel,
  JsonRpcMessage,
  ShutdownDecision,
  ShutdownRequest,
  VfsNode,
} from "@ipab/app-sdk";
import { type BundleType } from "@ipab/bundle/data";
import { defineViewer } from "../src/declarations.js";
import {
  createHostStorage,
  readViewerFile,
  type ViewerHostContext,
} from "../src/host.js";
import {
  createCardPreviewPatch,
  pathsConflict,
  validateCardPreviewPath,
} from "../src/preview.js";
import { parseViewerInput, runViewer } from "../src/run.js";

const CID_A = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const CID_B = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const APP_CID = "bafyreid6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const NoteModel = z.object({ title: z.string() }).strict();
const noteType: BundleType = { contentType: "application/json" };

const MANIFEST_YAML = `title: Test Note\nentry: note.json\ntype: .bundle-type.yaml\n`;
const TYPE_YAML = `contentType: application/json\n`;

function streamOf(data: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMockChannel(sessionId = "sess-run"): {
  readonly channel: IpabChannel;
  readonly sent: JsonRpcMessage[];
  emitMessage(msg: JsonRpcMessage): void;
  emitClose(reason?: string): void;
} {
  const messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  const sent: JsonRpcMessage[] = [];
  let closed = false;

  const channel: IpabChannel = {
    sessionId,
    channelId: "ch-1",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      sent.push(message);
      return Promise.resolve();
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason) {
      if (!closed) {
        closed = true;
        for (const l of closeListeners) l(reason);
      }
      return Promise.resolve();
    },
  };

  return {
    channel,
    sent,
    emitMessage(msg) {
      for (const l of messageListeners) l(msg);
    },
    emitClose(reason) {
      if (!closed) {
        closed = true;
        for (const l of closeListeners) l(reason);
      }
    },
  };
}

function createMockHostContext(options: {
  readonly channel: IpabChannel;
  readonly bundles: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly onShutdownRegister?: (
    handler: (
      req: ShutdownRequest,
    ) => Promise<ShutdownDecision | void> | ShutdownDecision | void,
  ) => void;
}): {
  readonly context: ViewerHostContext;
  readonly submitted: string[];
  readonly cancelled: { count: number };
} {
  const submitted: string[] = [];
  const cancelled = { count: 0 };

  const context: ViewerHostContext = {
    abiVersion: 1,
    appCid: APP_CID,
    capabilities: new Set(["channels", "open-session", "shutdown-negotiation"]),
    put: () => Promise.resolve(CID_B),
    get(cid, path) {
      if (cid === APP_CID && path === "resources/mcp/view.html") {
        return Promise.resolve({
          type: "file",
          cid,
          content: streamOf("<html><body>View</body></html>"),
        } satisfies VfsNode);
      }
      const files = options.bundles[cid];
      if (!files) {
        return Promise.reject(new Error(`Unknown CID: ${cid}`));
      }
      if (path === undefined) {
        return Promise.resolve({
          type: "directory",
          cid,
          entries: Object.keys(files).map((name) => ({
            name,
            cid,
            type: "file" as const,
          })),
        } satisfies VfsNode);
      }
      const content = files[path];
      if (content === undefined) {
        return Promise.reject(new Error(`Missing path: ${path}`));
      }
      return Promise.resolve({
        type: "file",
        cid,
        content: streamOf(content),
      } satisfies VfsNode);
    },
    openChannel: () => Promise.resolve(options.channel),
    beginOpenSession: () => Promise.resolve(),
    deriveBundle: () => Promise.resolve(CID_B),
    submitBundleResult: (cid) => {
      submitted.push(cid);
      return Promise.resolve();
    },
    cancelOpenSession: () => {
      cancelled.count++;
      return Promise.resolve();
    },
    onShutdownRequest(handler) {
      options.onShutdownRegister?.(handler);
      return () => {};
    },
  };

  return { context, submitted, cancelled };
}

function makeViewer() {
  return defineViewer({
    name: "run-test-viewer",
    version: "1.0.0",
    model: NoteModel,
    codecs: [
      {
        type: noteType,
        async load(bundle, ctx) {
          const bytes = await readViewerFile(
            await bundle.readFile(bundle.manifest.entry, ctx),
            64 * 1024,
            ctx.signal,
          );
          return JSON.parse(new TextDecoder().decode(bytes)) as {
            title: string;
          };
        },
        save(model, { bundle }) {
          return {
            [bundle.manifest.entry]: new TextEncoder().encode(
              JSON.stringify(model),
            ),
          };
        },
      },
    ],
    views: [
      {
        resourceUri: "ui://note/main",
        name: "Note View",
        entry: "resources/mcp/view.html",
      },
    ],
  });
}

describe("parseViewerInput", { tags: ["unit"] }, () => {
  it("parses exact CID and optional --no-open flag", () => {
    expect(parseViewerInput([CID_A])).toEqual({
      bundleCid: CID_A,
      openBrowser: true,
    });
    expect(parseViewerInput([CID_A, "--no-open"])).toEqual({
      bundleCid: CID_A,
      openBrowser: false,
    });
    expect(() => parseViewerInput([])).toThrow(/Expected exactly one/);
    expect(() => parseViewerInput([CID_A, CID_B])).toThrow(
      /Expected exactly one/,
    );
    expect(() => parseViewerInput(["b".repeat(257)])).toThrow(
      /valid content Bundle CID/,
    );
    expect(() => parseViewerInput(["invalid-cid"])).toThrow();
  });
});

describe("readViewerFile & preview helpers", { tags: ["unit"] }, () => {
  it("reads bounded streams and rejects oversized streams", async () => {
    const bytes = await readViewerFile(streamOf("hello"), 16);
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    await expect(
      readViewerFile(streamOf("too-long-data"), 4),
    ).rejects.toThrow();
  });

  it("validates card preview paths and builds patches", () => {
    expect(pathsConflict("a/b", "A")).toBe(true);
    expect(pathsConflict("a/b", "c")).toBe(false);
    expect(validateCardPreviewPath("preview.yaml")).toBe("preview.yaml");
    expect(() => validateCardPreviewPath(".bundle.yaml")).toThrow(/conflicts/);
    expect(() => validateCardPreviewPath(" ")).toThrow(/Explicit non-empty/);

    const patch = createCardPreviewPatch({
      previewPath: "preview.yaml",
      preview: {
        title: "Card Title",
        description: "Card Desc",
      },
    });
    const yaml = new TextDecoder().decode(patch["preview.yaml"]);
    expect(yaml).toContain('title: "Card Title"');
    expect(yaml).toContain('description: "Card Desc"');
  });
});

describe("createHostStorage", { tags: ["unit"] }, () => {
  it("opens bundles, validates CID, and forwards save/submit", async () => {
    const mockCh = createMockChannel();
    const { context, submitted } = createMockHostContext({
      channel: mockCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Stored" }),
        },
      },
    });
    const storage = createHostStorage(context);
    await expect(storage.open("not-a-cid", {})).rejects.toThrow(
      /exact content Bundle CID/,
    );
    const reader = await storage.open(CID_A, {});
    expect(reader.cid).toBe(CID_A);
    expect(reader.manifest.title).toBe("Test Note");
    expect(reader.files).toEqual([
      ".bundle-type.yaml",
      ".bundle.yaml",
      "note.json",
    ]);

    const derived = await storage.save({
      baseCid: CID_A,
      files: { "note.json": new TextEncoder().encode('{"title":"Next"}') },
    });
    expect(derived).toBe(CID_B);
    await storage.submit(CID_B, {});
    expect(submitted).toEqual([CID_B]);
  });

  it("handles nested directories, non-directory/non-file errors, depth limits, and optional host extensions", async () => {
    const mockCh = createMockChannel();
    const calls: string[] = [];
    const extContext: ViewerHostContext = {
      abiVersion: 1,
      appCid: APP_CID,
      capabilities: new Set(["channels", "open-session"]),
      put: () => Promise.resolve(CID_B),
      get(cid, path) {
        if (cid === CID_B && path === undefined) {
          return Promise.resolve({
            type: "file",
            cid,
            content: streamOf("not-a-dir"),
          });
        }
        if (path === undefined) {
          return Promise.resolve({
            type: "directory",
            cid,
            entries: [
              { name: ".bundle.yaml", cid, type: "file" },
              { name: ".bundle-type.yaml", cid, type: "file" },
              { name: "sub", cid, type: "directory" },
            ],
          });
        }
        if (path === "sub") {
          return Promise.resolve({
            type: "directory",
            cid,
            entries: [{ name: "note.json", cid, type: "file" }],
          });
        }
        if (path === ".bundle.yaml") {
          return Promise.resolve({
            type: "file",
            cid,
            content: streamOf(MANIFEST_YAML),
          });
        }
        if (path === ".bundle-type.yaml") {
          return Promise.resolve({
            type: "file",
            cid,
            content: streamOf(TYPE_YAML),
          });
        }
        return Promise.resolve({
          type: "file",
          cid,
          content: streamOf('{"title":"Nested"}'),
        });
      },
      openChannel: () => Promise.resolve(mockCh.channel),
      beginOpenSession: () => Promise.resolve(),
      deriveBundle: (_base, _files, opts) => {
        calls.push(`derive:${opts?.previewPath ?? ""}`);
        return Promise.resolve(CID_B);
      },
      submitBundleResult: () => Promise.resolve(),
      cancelOpenSession: () => Promise.resolve(),
      reportOpenSession: () => {
        calls.push("report");
        return Promise.resolve();
      },
      getOpenTarget: () => {
        calls.push("getTarget");
        return Promise.resolve({
          uri: "ipab://swarm/doc",
          writable: true,
          baseCid: CID_A,
        });
      },
      saveOpenTarget: ({ cid, expectCid }) => {
        calls.push(`saveTarget:${cid}`);
        return Promise.resolve({
          status: "saved",
          uri: "ipab://swarm/doc",
          cid,
          previousCid: expectCid,
        });
      },
      saveOpenDraft: () => {
        calls.push("saveDraft");
        return Promise.resolve({ status: "saved", draftPath: "draft" });
      },
      getOpenDraft: () => {
        calls.push("getDraft");
        return Promise.resolve(null);
      },
      clearOpenDraft: () => {
        calls.push("clearDraft");
        return Promise.resolve();
      },
    };

    const storage = createHostStorage(extContext);
    const reader = await storage.open(CID_A, {});
    expect(reader.files).toEqual([
      ".bundle-type.yaml",
      ".bundle.yaml",
      "sub/note.json",
    ]);
    await expect(reader.readFile("sub")).rejects.toThrow(/expected a file/);
    await expect(storage.open(CID_B, {})).rejects.toThrow(
      /root must be a directory/,
    );

    const ac = new AbortController();
    await storage.save({
      baseCid: CID_A,
      files: {},
      previewPath: "preview.yaml",
      signal: ac.signal,
    });
    await storage.save({ baseCid: CID_A, files: {}, signal: ac.signal });
    await storage.reportOpenSession?.(
      {
        sequence: 1,
        revision: 0,
        status: "open",
        inputCid: CID_A,
        confirmedCid: CID_A,
        dirty: false,
        changedFromInput: false,
        targetBaseCid: null,
      },
      { signal: ac.signal },
    );
    await storage.getOpenTarget?.({ signal: ac.signal });
    await storage.saveOpenTarget?.({
      cid: CID_B,
      expectCid: CID_A,
      signal: ac.signal,
    });
    await storage.saveOpenDraft?.({
      baseCid: CID_A,
      draftCid: CID_B,
      revision: 1,
      signal: ac.signal,
    });
    await storage.getOpenDraft?.({ signal: ac.signal });
    await storage.clearOpenDraft?.({ signal: ac.signal });
    // Also exercise without signal
    await storage.open(CID_A, { signal: ac.signal });
    await reader.readFile(".bundle.yaml", { signal: ac.signal });
    await readViewerFile(streamOf("ok"), 16, ac.signal);
    await storage.save({ baseCid: CID_A, files: {} });
    await storage.getOpenTarget?.();
    await storage.saveOpenTarget?.({ cid: CID_B, expectCid: CID_A });
    await storage.saveOpenDraft?.({
      baseCid: CID_A,
      draftCid: CID_B,
      revision: 1,
    });
    await storage.getOpenDraft?.();
    await storage.clearOpenDraft?.();
    expect(calls).toContain("derive:preview.yaml");
    expect(calls).toContain("report");
    expect(calls).toContain("getTarget");
    expect(calls).toContain(`saveTarget:${CID_B}`);
    expect(calls).toContain("saveDraft");
    expect(calls).toContain("getDraft");
    expect(calls).toContain("clearDraft");

    // Directory depth > 32 triggers depth limit error
    const deepCtx: ViewerHostContext = {
      ...extContext,
      get(cid, path) {
        if (path === undefined) {
          return Promise.resolve({
            type: "directory",
            cid,
            entries: [{ name: "d", cid, type: "directory" }],
          });
        }
        return Promise.resolve({
          type: "directory",
          cid,
          entries: [{ name: "d", cid, type: "directory" }],
        });
      },
    };
    await expect(createHostStorage(deepCtx).open(CID_A, {})).rejects.toThrow(
      /depth exceeds limit/,
    );
  });
});

describe("runViewer", { tags: ["mock"] }, () => {
  it("runs full MCP lifecycle with load_bundle and draining close response", async () => {
    const mockCh = createMockChannel();
    const { context, submitted, cancelled } = createMockHostContext({
      channel: mockCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Initial" }),
        },
        [CID_B]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "LiveSynced" }),
        },
      },
    });

    const runPromise = runViewer({
      viewer: makeViewer(),
      bundleCid: CID_A,
      context,
      onDiagnostic: vi.fn(),
    });

    // Wait a tick for MCP server to connect to channel
    await new Promise((r) => setTimeout(r, 30));

    // Initialize MCP
    mockCh.emitMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "host", version: "1.0.0" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    mockCh.emitMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    // Call load_bundle over the channel
    mockCh.emitMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "load_bundle", arguments: { bundleCid: CID_B } },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Call close over the channel
    mockCh.emitMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "close", arguments: {} },
    });

    const outcome = await runPromise;
    expect(outcome).toEqual({
      status: "closed",
      bundleCid: CID_B,
      revision: 1,
    });
    expect(submitted).toEqual([CID_B]);
    expect(cancelled.count).toBe(0);

    // Ensure the close JSON-RPC response (id: 3) was drained before channel close
    const closeReply = mockCh.sent.find((m) => m["id"] === 3);
    expect(closeReply).toBeDefined();
  });

  it("handles graceful shutdown negotiation and signal abort", async () => {
    const mockCh = createMockChannel();
    let registeredShutdown:
      | ((
          req: ShutdownRequest,
        ) => Promise<ShutdownDecision | void> | ShutdownDecision | void)
      | undefined;

    const { context, submitted } = createMockHostContext({
      channel: mockCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Clean" }),
        },
      },
      onShutdownRegister: (handler) => {
        registeredShutdown = handler;
      },
    });

    const runPromise = runViewer({
      viewer: makeViewer(),
      bundleCid: CID_A,
      context,
      onDiagnostic: vi.fn(),
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(registeredShutdown).toBeDefined();

    const controller = new AbortController();
    const decision = await registeredShutdown!({
      requestId: "req-1",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: controller.signal,
    });
    expect(decision?.accepted).toBe(true);
    if (decision && decision.accepted) {
      await decision.finalize?.();
    }

    const outcome = await runPromise;
    expect(outcome).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 0,
    });
    expect(submitted).toEqual([CID_A]);

    // Now test abort via AbortSignal
    const mockCh2 = createMockChannel();
    const { context: ctx2, cancelled: cancelled2 } = createMockHostContext({
      channel: mockCh2.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Aborted" }),
        },
      },
    });
    const abortCtrl = new AbortController();
    const runPromise2 = runViewer({
      viewer: makeViewer(),
      bundleCid: CID_A,
      context: ctx2,
      signal: abortCtrl.signal,
      onDiagnostic: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 30));
    abortCtrl.abort(new Error("user-cancel"));
    const abortedOutcome = await runPromise2;
    expect(abortedOutcome).toEqual({ status: "aborted" });
    expect(cancelled2.count).toBeGreaterThanOrEqual(1);
  });

  it("handles validation errors, unexpected channel close, custom shutdown veto/finalize, and startup cleanup", async () => {
    const viewer = makeViewer();
    const mockCh = createMockChannel();
    const { context } = createMockHostContext({
      channel: mockCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Init" }),
        },
      },
    });

    // Both bundleCid and argv rejected
    await expect(
      runViewer({ viewer, bundleCid: CID_A, argv: [CID_A], context }),
    ).rejects.toThrow(/not both/);

    // abiVersion < 1 rejected
    await expect(
      runViewer({
        viewer,
        bundleCid: CID_A,
        context: { ...context, abiVersion: 0 },
      }),
    ).rejects.toThrow(/ABI version/);

    // Missing channels capability rejected
    await expect(
      runViewer({
        viewer,
        bundleCid: CID_A,
        context: { ...context, capabilities: new Set(["open-session"]) },
      }),
    ).rejects.toThrow(/channels/);

    // Startup failure triggers cancelOpenSession cleanup
    const failCh = createMockChannel();
    const { context: failCtx, cancelled: failCancelled } =
      createMockHostContext({
        channel: failCh.channel,
        bundles: {},
      });
    await expect(
      runViewer({
        viewer,
        bundleCid: CID_A,
        context: failCtx,
        onDiagnostic: vi.fn(),
      }),
    ).rejects.toThrow(/Unknown CID/);
    expect(failCancelled.count).toBe(1);

    // Unexpected channel close aborts session
    const dropCh = createMockChannel();
    const { context: dropCtx, cancelled: dropCancelled } =
      createMockHostContext({
        channel: dropCh.channel,
        bundles: {
          [CID_A]: {
            ".bundle.yaml": MANIFEST_YAML,
            ".bundle-type.yaml": TYPE_YAML,
            "note.json": JSON.stringify({ title: "Drop" }),
          },
        },
      });
    const dropRun = runViewer({
      viewer,
      argv: [CID_A, "--no-open"],
      metadata: { source: "test" },
      context: dropCtx,
      onDiagnostic: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 30));
    dropCh.emitClose("transport-lost");
    expect(await dropRun).toEqual({ status: "aborted" });
    expect(dropCancelled.count).toBe(1);

    // Custom onShutdownRequest veto then custom finalize + waitForShutdownResponseFlush
    const vetoCh = createMockChannel();
    let shutdownHandler:
      | ((
          req: ShutdownRequest,
        ) => Promise<ShutdownDecision | void> | ShutdownDecision | void)
      | undefined;
    const { context: vetoBaseCtx } = createMockHostContext({
      channel: vetoCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Veto" }),
        },
      },
      onShutdownRegister: (h) => {
        shutdownHandler = h;
      },
    });
    const flushSpy = vi.fn(() => Promise.resolve());
    const vetoCtx = Object.assign({}, vetoBaseCtx, {
      waitForShutdownResponseFlush: flushSpy,
    });

    let allowShutdown = false;
    const customFinalize = vi.fn();
    const vetoRun = runViewer({
      viewer,
      bundleCid: CID_A,
      context: vetoCtx,
      onDiagnostic: vi.fn(),
      onShutdownRequest: () => {
        if (!allowShutdown) {
          return {
            accepted: false,
            code: "BUSY",
            reason: "busy",
          };
        }
        return {
          accepted: true,
          code: "CUSTOM_OK",
          reason: "custom reason",
          finalize: customFinalize,
        };
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const req: ShutdownRequest = {
      requestId: "req-veto",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: new AbortController().signal,
    };
    const d1 = await shutdownHandler!(req);
    expect(d1?.accepted).toBe(false);

    allowShutdown = true;
    const d2 = await shutdownHandler!(req);
    expect(d2?.accepted).toBe(true);
    if (d2 && d2.accepted) {
      expect(d2.code).toBe("CUSTOM_OK");
      await d2.finalize?.();
    }
    expect(await vetoRun).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 0,
    });
    expect(customFinalize).toHaveBeenCalledTimes(1);
    expect(flushSpy).toHaveBeenCalledTimes(1);

    // Dirty session shutdown via runViewer: rejected without saveOpenDraft, accepted with DRAFT_SUSPENDED when supported
    const dirtyCh = createMockChannel();
    let dirtyShutdown:
      | ((
          req: ShutdownRequest,
        ) => Promise<ShutdownDecision | void> | ShutdownDecision | void)
      | undefined;
    const { context: dirtyCtx } = createMockHostContext({
      channel: dirtyCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "Clean" }),
        },
      },
      onShutdownRegister: (h) => {
        dirtyShutdown = h;
      },
    });
    const writableViewer = defineViewer({
      name: "dirty-run-viewer",
      version: "1.0.0",
      model: NoteModel,
      codecs: makeViewer().codecs,
      operators: {
        set_title: {
          description: "Set title",
          input: z.object({ title: z.string() }).strict(),
          apply: (_p, input) => ({ model: { title: input.title } }),
        },
      },
    });
    const dirtyRun = runViewer({
      viewer: writableViewer,
      bundleCid: CID_A,
      context: dirtyCtx,
      onDiagnostic: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 30));
    dirtyCh.emitMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "host", version: "1.0.0" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    dirtyCh.emitMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "set_title", arguments: { title: "DirtyNow" } },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Without saveOpenDraft, shutdown is rejected with UNSAVED_CHANGES
    const rejDec = await dirtyShutdown!({
      requestId: "req-dirty",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: new AbortController().signal,
    });
    expect(rejDec?.accepted).toBe(false);
    if (rejDec && !rejDec.accepted) {
      expect(rejDec.code).toBe("UNSAVED_CHANGES");
    }
    dirtyCh.emitClose("done");
    expect(await dirtyRun).toEqual({ status: "aborted" });

    // Dirty session shutdown WITH saveOpenDraft -> DRAFT_SUSPENDED & clean finalize
    const suspCh = createMockChannel();
    let suspShutdown:
      | ((
          req: ShutdownRequest,
        ) => Promise<ShutdownDecision | void> | ShutdownDecision | void)
      | undefined;
    const { context: suspBaseCtx, submitted: suspSubmitted } =
      createMockHostContext({
        channel: suspCh.channel,
        bundles: {
          [CID_A]: {
            ".bundle.yaml": MANIFEST_YAML,
            ".bundle-type.yaml": TYPE_YAML,
            "note.json": JSON.stringify({ title: "Clean" }),
          },
          [CID_B]: {
            ".bundle.yaml": MANIFEST_YAML,
            ".bundle-type.yaml": TYPE_YAML,
            "note.json": JSON.stringify({ title: "SuspendedDraft" }),
          },
        },
        onShutdownRegister: (h) => {
          suspShutdown = h;
        },
      });
    const suspCtx: ViewerHostContext = {
      ...suspBaseCtx,
      saveOpenDraft: () =>
        Promise.resolve({ status: "saved", draftPath: "draft.json" }),
    };
    const suspRun = runViewer({
      viewer: writableViewer,
      bundleCid: CID_A,
      context: suspCtx,
      onDiagnostic: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 30));
    suspCh.emitMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "host", version: "1.0.0" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    suspCh.emitMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "set_title", arguments: { title: "SuspendedDraft" } },
    });
    await new Promise((r) => setTimeout(r, 30));

    const suspDec = await suspShutdown!({
      requestId: "req-susp",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: new AbortController().signal,
    });
    expect(suspDec?.accepted).toBe(true);
    if (suspDec && suspDec.accepted) {
      expect(suspDec.code).toBe("DRAFT_SUSPENDED");
      expect(suspDec.reason).toContain("草稿");
      await suspDec.finalize?.();
    }
    expect(await suspRun).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 1,
    });
    expect(suspSubmitted).toEqual([CID_A]);

    // Pre-closed channel triggers immediate abort; startup failure + cancel failure throws AggregateError
    const preClosedCh = createMockChannel();
    preClosedCh.emitClose("already-closed");
    const { context: preClosedCtx } = createMockHostContext({
      channel: preClosedCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "PreClosed" }),
        },
      },
    });
    expect(
      await runViewer({
        viewer,
        bundleCid: CID_A,
        context: preClosedCtx,
        onDiagnostic: vi.fn(),
      }),
    ).toEqual({ status: "aborted" });

    const aggCh = createMockChannel();
    const { context: aggBaseCtx } = createMockHostContext({
      channel: aggCh.channel,
      bundles: {},
    });
    const aggCtx: ViewerHostContext = {
      ...aggBaseCtx,
      cancelOpenSession: () => Promise.reject(new Error("cancel failed")),
    };
    await expect(
      runViewer({
        viewer,
        bundleCid: CID_A,
        context: aggCtx,
        onDiagnostic: vi.fn(),
      }),
    ).rejects.toThrow(/startup and cleanup failed/);

    // Draining channel waits for delayed send and drops requests arriving during drain
    const slowCh = createMockChannel();
    let releaseSlowSend!: () => void;
    const rawSend = slowCh.channel.send.bind(slowCh.channel);
    slowCh.channel.send = (msg: JsonRpcMessage) => {
      if (msg["id"] === 99) {
        return new Promise<void>((resolve) => {
          releaseSlowSend = () => {
            void rawSend(msg).then(resolve);
          };
        });
      }
      return rawSend(msg);
    };
    const { context: slowCtx } = createMockHostContext({
      channel: slowCh.channel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "SlowDrain" }),
        },
      },
    });
    const slowRun = runViewer({
      viewer,
      bundleCid: CID_A,
      context: slowCtx,
      onDiagnostic: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 30));
    slowCh.emitMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "host", version: "1.0.0" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    slowCh.emitMessage({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "close", arguments: {} },
    });
    await new Promise((r) => setTimeout(r, 40));
    // Emit a new request while draining -> should be ignored
    slowCh.emitMessage({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/list",
      params: {},
    });
    releaseSlowSend();
    expect(await slowRun).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 0,
    });
    expect(slowCh.sent.some((m) => m["id"] === 99)).toBe(true);
    expect(slowCh.sent.some((m) => m["id"] === 100)).toBe(false);

    // Channel without sessionId + onShutdownRequest returning undefined + aborted finalize signal
    const noSidCh = createMockChannel("");
    const noSidChannel: IpabChannel = {
      channelId: noSidCh.channel.channelId,
      name: noSidCh.channel.name,
      get closed() {
        return noSidCh.channel.closed;
      },
      send: (m) => noSidCh.channel.send(m),
      onMessage: (l) => noSidCh.channel.onMessage(l),
      onClose: (l) => noSidCh.channel.onClose(l),
      close: (r) => noSidCh.channel.close(r),
    };
    let noSidShutdown:
      | ((
          req: ShutdownRequest,
        ) => Promise<ShutdownDecision | void> | ShutdownDecision | void)
      | undefined;
    const { context: noSidCtx } = createMockHostContext({
      channel: noSidChannel,
      bundles: {
        [CID_A]: {
          ".bundle.yaml": MANIFEST_YAML,
          ".bundle-type.yaml": TYPE_YAML,
          "note.json": JSON.stringify({ title: "NoSid" }),
        },
      },
      onShutdownRegister: (h) => {
        noSidShutdown = h;
      },
    });
    const noSidRun = runViewer({
      viewer,
      bundleCid: CID_A,
      context: noSidCtx,
      onDiagnostic: vi.fn(),
      onShutdownRequest: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 30));
    const finAc = new AbortController();
    const finDec = await noSidShutdown!({
      requestId: "req-fin-abort",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: finAc.signal,
    });
    expect(finDec?.accepted).toBe(true);
    finAc.abort(new Error("abort-before-finalize"));
    if (finDec && finDec.accepted) {
      await finDec.finalize?.();
    }
    noSidCh.emitClose("done");
    expect(await noSidRun).toEqual({ status: "aborted" });
  });
});
