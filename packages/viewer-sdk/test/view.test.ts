// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  EmbeddedSessionHostBridge,
  EmbeddedSessionIframeLike,
  EmbeddedSessionTransport,
  EmbedHeadlessSessionHandle,
  EmbedMcpAppSessionHandle,
  EmbedSessionHandle,
  EmbedWebAppSessionHandle,
  McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import {
  bootViewer,
  subscribeViewerSessionUpdates,
  VIEWER_SESSION_UPDATED_NOTIFICATION,
  type ViewerEmbeddedSessionHostBridgeOptions,
  type ViewerRuntime,
  type ViewerSessionMeta,
  type ViewerSessionState,
  type ViewerViewMount,
} from "../src/view.js";
import * as viewEntry from "../src/view.js";

const testDir = dirname(fileURLToPath(import.meta.url));

interface SentMessage {
  readonly message: Record<string, unknown>;
}

function setupHostHarness() {
  const sent: SentMessage[] = [];
  vi.spyOn(window.parent, "postMessage").mockImplementation(
    (message: unknown) => {
      sent.push({ message: message as Record<string, unknown> });
    },
  );

  function sendFromHost(
    data: unknown,
    source: MessageEventSource | null = window.parent,
  ): void {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  }

  function lastSent(): Record<string, unknown> {
    const entry = sent[sent.length - 1];
    if (!entry) throw new Error("No messages sent");
    return entry.message;
  }

  return { sent, sendFromHost, lastSent };
}

function makeMeta(
  overrides: Partial<ViewerSessionMeta> = {},
): ViewerSessionMeta {
  return {
    revision: 1,
    confirmedCid: "bafy-confirmed-1",
    dirty: false,
    readOnly: true,
    status: "open",
    bundle: {
      cid: "bafy-bundle-1",
      typeCid: "bafy-type-doc",
      title: "Architecture Spec",
    },
    target: {
      uri: "ipab://swarm/doc",
      writable: true,
      baseCid: "bafy-base-1",
    },
    pendingDraft: null,
    ...overrides,
  };
}

function respondInit(
  harness: ReturnType<typeof setupHostHarness>,
  hostContext: Record<string, unknown> = { theme: "light" },
): void {
  const initReq = harness.lastSent();
  expect(initReq["method"]).toBe("ui/initialize");
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: initReq["id"],
    result: { hostContext, hostCapabilities: {} },
  });
}

function respondTool(
  harness: ReturnType<typeof setupHostHarness>,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const req = harness.lastSent();
  expect(req["method"]).toBe("tools/call");
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: req["id"],
    result,
  });
  return req;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("@ipab/viewer-sdk/view browser purity", { tags: ["unit"] }, () => {
  it("contains zero node:* or server SDK imports across all browser modules", async () => {
    const browserFiles = [
      "../src/view.ts",
      "../src/selection.ts",
      "../src/selection-protocol.ts",
      "../src/shared-types.ts",
    ];
    for (const relPath of browserFiles) {
      const content = await readFile(resolve(testDir, relPath), "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
      expect(content).not.toMatch(/import\s+["']node:/);
      expect(content).not.toMatch(/@modelcontextprotocol\/sdk\/server/);
    }
  });
});

describe("@ipab/viewer-sdk/view & bootViewer", { tags: ["unit"] }, () => {
  it("exposes strictly read-only ViewerRuntime types and bound bridge types", () => {
    type Model = { readonly title: string };
    expectTypeOf<keyof ViewerRuntime<Model>>().toEqualTypeOf<
      | "current"
      | "hostContext"
      | "subscribe"
      | "subscribeHostContext"
      | "scheduleModelContext"
      | "sendMessage"
      | "createEmbeddedSessionHostBridge"
      | "query"
      | "setViewState"
      | "close"
    >();

    type Options = ViewerEmbeddedSessionHostBridgeOptions;
    type Mcp = {
      handle: EmbedMcpAppSessionHandle;
      iframe: EmbeddedSessionIframeLike;
      transport: EmbeddedSessionTransport;
    };
    type Web = { handle: EmbedWebAppSessionHandle };
    type None = { handle: EmbedHeadlessSessionHandle };
    type Inject = { parentView: McpAppViewClient };

    expectTypeOf<Mcp>().toExtend<Options>();
    expectTypeOf<Web>().toExtend<Options>();
    expectTypeOf<None>().toExtend<Options>();
    expectTypeOf<Mcp & Inject>().not.toExtend<Options>();
    expectTypeOf<
      ReturnType<ViewerRuntime<Model>["createEmbeddedSessionHostBridge"]>
    >().toEqualTypeOf<EmbeddedSessionHostBridge>();
    expectTypeOf<
      [
        viewEntry.EmbeddedSessionHostBridge,
        viewEntry.EmbeddedSessionTransport,
        viewEntry.EmbedSessionHandle,
      ]
    >().toEqualTypeOf<
      [EmbeddedSessionHostBridge, EmbeddedSessionTransport, EmbedSessionHandle]
    >();
    expect("createEmbeddedSessionHostBridge" in viewEntry).toBe(false);
    expect("mountViewerSelection" in viewEntry).toBe(true);
  });

  it("boots, handles queries, model context, sendMessage, live Agent edits, load_bundle, close, and dispose", async () => {
    type Model = { readonly title: string; readonly version: number };
    const harness = setupHostHarness();
    const container = { textContent: null as string | null };
    let runtime!: ViewerRuntime<Model>;
    const observed: ViewerSessionState<Model>[] = [];
    const observedContexts: Array<Record<string, unknown>> = [];
    const cleanup = vi.fn();

    const mount: ViewerViewMount<Model> = (el, rt) => {
      runtime = rt;
      el.textContent = `${rt.current.model.title}@${String(rt.current.meta.revision)}`;
      const unsub = rt.subscribe((next) => {
        observed.push(next);
        el.textContent = `${next.model.title}@${String(next.meta.revision)}:${next.meta.bundle.cid}`;
      });
      const unsubThrowing = rt.subscribe(() => {
        throw new Error("listener error should be isolated");
      });
      const unsubHost = rt.subscribeHostContext((ctx) => {
        observedContexts.push(ctx);
      });
      const unsubHostThrowing = rt.subscribeHostContext(() => {
        throw new Error("host listener error should be isolated");
      });
      return () => {
        unsub();
        unsubThrowing();
        unsubHost();
        unsubHostThrowing();
        cleanup();
      };
    };

    const booting = bootViewer<Model>({
      appInfo: { name: "doc-viewer", version: "1.0.0" },
      container,
      mount,
      debounceMs: 0,
    });

    respondInit(harness, { theme: "dark" });
    await flushMicrotasks();

    respondTool(harness, {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        model: { title: "Initial", version: 1 },
        meta: makeMeta({
          revision: 1,
          bundle: { cid: "bafy-b1", typeCid: "bafy-t" },
        }),
      },
    });

    const handle = await booting;
    expect(container.textContent).toBe("Initial@1");
    expect(runtime.hostContext).toEqual({ theme: "dark" });
    expect("apply" in runtime).toBe(false);
    expect("save" in runtime).toBe(false);

    // Host context change
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light", displayMode: "fullscreen" },
    });
    expect(observedContexts).toEqual([
      { theme: "light", displayMode: "fullscreen" },
    ]);

    // Query with valid args
    const queryPromise = runtime.query("search_sections", { q: "intro" });
    const queryReq = respondTool(harness, {
      content: [{ type: "text", text: "found" }],
      structuredContent: { hits: 2 },
    });
    expect(queryReq["params"]).toEqual({
      name: "search_sections",
      arguments: { q: "intro" },
    });
    expect((await queryPromise).structuredContent).toEqual({ hits: 2 });

    // Query argument validation
    await expect(
      runtime.query("bad", null as unknown as Record<string, unknown>),
    ).rejects.toThrow(/plain JSON object/);
    await expect(
      runtime.query("bad", [] as unknown as Record<string, unknown>),
    ).rejects.toThrow(/plain JSON object/);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    await expect(runtime.query("bad", cyclic)).rejects.toThrow(/acyclic/);
    await expect(runtime.query("bad", { [Symbol("x")]: 1 })).rejects.toThrow(
      /symbol/,
    );
    // eslint-disable-next-line no-sparse-arrays
    await expect(runtime.query("bad", { arr: [1, , 3] })).rejects.toThrow(
      /dense JSON arrays/,
    );
    const nonEnum: Record<string, unknown> = {};
    Object.defineProperty(nonEnum, "hidden", { value: 1, enumerable: false });
    await expect(runtime.query("bad", nonEnum)).rejects.toThrow(/enumerable/);
    await expect(runtime.query("bad", { n: Number.NaN })).rejects.toThrow(
      /acyclic/,
    );
    await expect(
      runtime.query("bad", { big: "a".repeat(800_000) }),
    ).rejects.toThrow(/768 KiB/);

    // scheduleModelContext
    const ctxPromise = runtime.scheduleModelContext(
      { content: [{ type: "text", text: "selected #1" }] },
      { debounceMs: 0 },
    );
    await new Promise((r) => setTimeout(r, 10));
    const ctxReq = harness.lastSent();
    expect(ctxReq["method"]).toBe("ui/update-model-context");
    harness.sendFromHost({ jsonrpc: "2.0", id: ctxReq["id"], result: {} });
    await ctxPromise;

    // sendMessage
    const msgPromise = runtime.sendMessage("Please update section 1");
    await flushMicrotasks();
    const msgReq = harness.lastSent();
    expect(msgReq["method"]).toBe("ui/message");
    harness.sendFromHost({ jsonrpc: "2.0", id: msgReq["id"], result: {} });
    await msgPromise;

    // Embedded bridge rejects injected parentView
    expect(() =>
      runtime.createEmbeddedSessionHostBridge({
        handle: {
          sessionId: "s1",
          uiKind: "none",
          status: "open",
        },
        parentView: {} as never,
      } as unknown as ViewerEmbeddedSessionHostBridgeOptions),
    ).toThrow(/Viewer runtime supplies parentView/);

    const headlessBridge = runtime.createEmbeddedSessionHostBridge({
      handle: {
        embedId: "e-headless",
        childSessionId: "s-headless",
        uiKind: "none",
        status: "active",
        attachMode: "attach",
        readOnly: true,
      },
    });
    expect(headlessBridge).toBeDefined();
    headlessBridge.dispose();

    // Live update from Agent operator edit (revision 2, dirty: true)
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "sess-1",
        eventSeq: 1,
        status: "open",
        revision: 2,
        targetBaseCid: "bafy-base-1",
        confirmedCid: "bafy-confirmed-1",
        dirty: true,
      },
    });
    await flushMicrotasks();
    respondTool(harness, {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        model: { title: "Agent Edited", version: 2 },
        meta: makeMeta({
          revision: 2,
          dirty: true,
          bundle: { cid: "bafy-b1", typeCid: "bafy-t" },
        }),
      },
    });
    await flushMicrotasks();
    expect(observed).toHaveLength(1);
    expect(container.textContent).toBe("Agent Edited@2:bafy-b1");

    // Live update from Agent load_bundle (revision 3, new bundle.cid + confirmedCid)
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "sess-1",
        eventSeq: 2,
        status: "open",
        revision: 3,
        targetBaseCid: "bafy-base-2",
        confirmedCid: "bafy-bundle-2",
        dirty: false,
      },
    });
    await flushMicrotasks();
    respondTool(harness, {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        model: { title: "Switched Bundle", version: 1 },
        meta: makeMeta({
          revision: 3,
          dirty: false,
          confirmedCid: "bafy-bundle-2",
          bundle: { cid: "bafy-bundle-2", typeCid: "bafy-t" },
          target: {
            uri: "ipab://swarm/doc2",
            writable: true,
            baseCid: "bafy-base-2",
          },
        }),
      },
    });
    await flushMicrotasks();
    expect(observed).toHaveLength(2);
    expect(container.textContent).toBe("Switched Bundle@3:bafy-bundle-2");

    // close()
    const closePromise = runtime.close();
    await flushMicrotasks();
    respondTool(harness, { content: [{ type: "text", text: "closed" }] });
    await closePromise;
    expect(runtime.current.meta.status).toBe("closed");

    // dispose()
    handle.dispose();
    handle.dispose(); // idempotent
    expect(cleanup).toHaveBeenCalledTimes(1);

    // Post-dispose behavior
    expect(runtime.subscribe(() => {})).toBeTypeOf("function");
    expect(runtime.subscribeHostContext(() => {})).toBeTypeOf("function");
    await expect(runtime.scheduleModelContext(null)).resolves.toBeUndefined();
    await expect(runtime.sendMessage("hi")).rejects.toThrow(/Viewer is closed/);
    expect(() =>
      runtime.createEmbeddedSessionHostBridge({
        handle: {
          embedId: "e-closed",
          childSessionId: "s",
          uiKind: "none",
          status: "active",
          attachMode: "attach",
          readOnly: true,
        },
      }),
    ).toThrow(/Viewer is closed/);
  });

  it("handles JSON text session_state fallback, terminal notifications, and close errors", async () => {
    const harness = setupHostHarness();
    const container = { textContent: null as string | null };
    let runtime!: ViewerRuntime<{ readonly text: string }>;

    const booting = bootViewer<{ readonly text: string }>({
      appInfo: { name: "viewer", version: "1.0.0" },
      container,
      mount(_el, rt) {
        runtime = rt;
      },
    });

    respondInit(harness);
    await flushMicrotasks();
    respondTool(harness, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            model: { text: "from-text" },
            meta: makeMeta({ revision: 1 }),
          }),
        },
      ],
    });

    const handle = await booting;
    expect(runtime.current.model.text).toBe("from-text");

    // close() error path
    const failingClose = runtime.close();
    await flushMicrotasks();
    respondTool(harness, {
      isError: true,
      content: [{ type: "text", text: "Cannot close yet" }],
    });
    await expect(failingClose).rejects.toThrow("Cannot close yet");

    // Terminal notification (crashed -> aborted)
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "sess-1",
        eventSeq: 5,
        status: "crashed",
        revision: 1,
        targetBaseCid: "bafy-base-1",
      },
    });
    expect(runtime.current.meta.status).toBe("aborted");

    // Refresh error paths (isError and invalid payload during live update)
    const harness2 = setupHostHarness();
    const booting2 = bootViewer<{ readonly text: string }>({
      appInfo: { name: "viewer2", version: "1.0.0" },
      container: { textContent: null },
      debounceMs: 0,
      mount: () => {},
    });
    respondInit(harness2);
    await flushMicrotasks();
    respondTool(harness2, {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        model: { text: "v1" },
        meta: makeMeta({ revision: 1 }),
      },
    });
    const h2 = await booting2;
    harness2.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s2",
        eventSeq: 1,
        status: "open",
        revision: 2,
        targetBaseCid: "bafy-base-1",
      },
    });
    await flushMicrotasks();
    respondTool(harness2, { isError: true, content: [] });
    await flushMicrotasks();
    harness2.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s2",
        eventSeq: 2,
        status: "open",
        revision: 3,
        targetBaseCid: "bafy-base-1",
      },
    });
    await flushMicrotasks();
    respondTool(harness2, { content: [{ type: "text", text: "not-json" }] });
    await flushMicrotasks();
    h2.dispose();

    handle.dispose();
  });

  it("rejects cleanly on initial session_state error, invalid payload, or mount error", async () => {
    // 1. session_state returns isError
    {
      const harness = setupHostHarness();
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        mount: () => {},
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        isError: true,
        content: [{ type: "text", text: "Session expired" }],
      });
      await expect(booting).rejects.toThrow("Session expired");
    }

    // 2. invalid payload (empty content)
    {
      const harness = setupHostHarness();
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        mount: () => {},
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        content: [],
      });
      await expect(booting).rejects.toThrow(/Invalid session_state payload/);
    }

    // 2b. isError with empty content uses fallback message
    {
      const harness = setupHostHarness();
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        mount: () => {},
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        isError: true,
        content: [],
      });
      await expect(booting).rejects.toThrow(
        /Failed to load initial session_state/,
      );
    }

    // 3. mount throws
    {
      const harness = setupHostHarness();
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        mount: () => {
          throw new Error("mount boom");
        },
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { model: {}, meta: makeMeta() },
      });
      await expect(booting).rejects.toThrow("mount boom");
    }
  });
});

describe("subscribeViewerSessionUpdates", { tags: ["unit", "mock"] }, () => {
  it("coalesces debounced notifications, deduplicates unchanged state, and supports fallback polling", async () => {
    vi.useFakeTimers();
    const harness = setupHostHarness();
    let remoteRevision = 1;
    let remoteBundleCid = "bafy-b1";
    let remoteCitationsSeq: number | null = null;
    const callTool = vi.fn(() =>
      Promise.resolve({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: {
          model: { rev: remoteRevision },
          meta: makeMeta({
            revision: remoteRevision,
            bundle: { cid: remoteBundleCid, typeCid: "bafy-t" },
            citations:
              remoteCitationsSeq !== null
                ? {
                    seq: remoteCitationsSeq,
                    citations: [{ locator: "p1", label: "Intro" }],
                    panelOpen: true,
                  }
                : null,
          }),
        },
      }),
    );

    const updates: unknown[] = [];
    const ended: unknown[] = [];
    const errors: unknown[] = [];

    const sub = subscribeViewerSessionUpdates(
      { callTool, closed: false },
      {
        initialRevision: 1,
        initialTargetBaseCid: "bafy-base-1",
        initialConfirmedCid: "bafy-confirmed-1",
        initialDirty: false,
        initialPendingDraftCid: null,
        initialBundleCid: "bafy-b1",
        initialCitationsSeq: null,
        debounceMs: 50,
        fallbackPollIntervalMs: 500,
        onRemoteUpdate: (state, event) => updates.push({ state, event }),
        onSessionEnded: (event) => ended.push(event),
        onError: (err) => errors.push(err),
      },
    );

    // Ignored: wrong source, non-notification, wrong method, invalid params
    harness.sendFromHost(
      {
        jsonrpc: "2.0",
        method: VIEWER_SESSION_UPDATED_NOTIFICATION,
        params: { sessionId: "s", eventSeq: 1, status: "open", revision: 2 },
      },
      null,
    );
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: 99,
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: { sessionId: "s", eventSeq: 1, status: "open", revision: 2 },
    });
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/other",
      params: {},
    });
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: { sessionId: "", eventSeq: 1, status: "open" },
    });
    expect(callTool).not.toHaveBeenCalled();

    // First notification (eventSeq: 1) with unchanged revision still triggers a debounced refresh
    // so metadata-only updates such as set_citations are delivered immediately
    remoteCitationsSeq = 1;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 1,
        status: "open",
        revision: 1,
        targetBaseCid: "bafy-base-1",
        confirmedCid: "bafy-confirmed-1",
        dirty: false,
        pendingDraft: null,
      },
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);

    // Two rapid notifications coalesce into one fetch
    remoteRevision = 3;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 2,
        status: "open",
        revision: 2,
        targetBaseCid: "bafy-base-1",
      },
    });
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 3,
        status: "open",
        revision: 3,
        targetBaseCid: "bafy-base-1",
        pendingDraft: {
          baseCid: "bafy-base-1",
          draftCid: "bafy-draft-1",
          remoteCid: "bafy-remote-1",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(2);

    // Stale eventSeq ignored
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 2,
        status: "open",
        revision: 4,
        targetBaseCid: "bafy-base-1",
      },
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(callTool).toHaveBeenCalledTimes(2);

    // Fallback poll when unchanged does not deliver
    await vi.advanceTimersByTimeAsync(500);
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(updates).toHaveLength(2);

    // Fallback poll when bundleCid changed delivers update
    remoteBundleCid = "bafy-b2";
    await vi.advanceTimersByTimeAsync(500);
    expect(callTool).toHaveBeenCalledTimes(4);
    expect(updates).toHaveLength(3);

    // syncState + manual refresh + error handling
    sub.syncState({
      revision: 3,
      targetBaseCid: "bafy-base-1",
      confirmedCid: "bafy-confirmed-1",
      dirty: false,
      pendingDraftCid: null,
      bundleCid: "bafy-b2",
    });
    callTool.mockRejectedValueOnce(new Error("network blip"));
    await sub.refresh();
    expect(errors).toHaveLength(1);

    // Terminal event
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 10,
        status: "closed",
        revision: 3,
        targetBaseCid: "bafy-base-1",
      },
    });
    expect(ended).toHaveLength(1);

    sub.unsubscribe();
    sub.unsubscribe(); // idempotent
  });

  it("queues a refetch when a second notification arrives during an in-flight fetch", async () => {
    const harness = setupHostHarness();
    let resolveFirst!: (val: unknown) => void;
    let calls = 0;
    const callTool = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: {
          model: { rev: 3 },
          meta: makeMeta({ revision: 3, target: null, pendingDraft: null }),
        },
      });
    });

    const updates: unknown[] = [];
    const sub = subscribeViewerSessionUpdates(
      { callTool: callTool as never, closed: false },
      {
        initialRevision: 1,
        debounceMs: 0,
        onRemoteUpdate: (state) => updates.push(state),
      },
    );

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 1,
        status: "open",
        revision: 2,
        targetBaseCid: null,
      },
    });
    // Second notification arrives while first fetch is still pending
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 2,
        status: "open",
        revision: 3,
        targetBaseCid: null,
      },
    });

    resolveFirst({
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        model: { rev: 2 },
        meta: makeMeta({ revision: 2, target: null }),
      },
    });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(2);
    sub.unsubscribe();
  });

  it("handles ui/resource-teardown, initial RPC failure, and mcp-app embedded bridge", async () => {
    // 1. Initial session_state RPC error
    {
      const harness = setupHostHarness();
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        window,
        document,
        targetOrigin: "*",
        requestTimeoutMs: 5000,
        fallbackPollIntervalMs: 1000,
        mount: () => {},
      });
      respondInit(harness);
      await flushMicrotasks();
      const req = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: req["id"],
        error: { code: -32000, message: "rpc fail" },
      });
      await expect(booting).rejects.toThrow(/rpc fail/);
    }

    // 2. Teardown stops updates & mcp-app bridge binds parentView
    {
      const harness = setupHostHarness();
      let runtime!: ViewerRuntime<unknown>;
      const booting = bootViewer({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: null },
        mount: (_c, rt) => {
          runtime = rt;
        },
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { model: {}, meta: makeMeta({ target: null }) },
      });
      const handle = await booting;

      const iframe = document.createElement("iframe");
      const transport: EmbeddedSessionTransport = {
        rpc: vi.fn<EmbeddedSessionTransport["rpc"]>(),
        events: vi.fn<EmbeddedSessionTransport["events"]>(
          () => new Promise(() => {}),
        ),
      };
      const mcpBridge = runtime.createEmbeddedSessionHostBridge({
        handle: {
          embedId: "e-child-1",
          childSessionId: "child-1",
          uiKind: "mcp-app",
          status: "active",
          attachMode: "attach",
          readOnly: true,
          frameUrl: "https://example.invalid/frame",
          embedShellUrl: "https://example.invalid/embed",
          webUrl: "https://example.invalid/view",
          viewUri: "ui://child/index.html",
          prefersBorder: false,
        },
        iframe: iframe as unknown as EmbeddedSessionIframeLike,
        transport,
      });
      expect(mcpBridge).toBeDefined();
      mcpBridge.dispose();

      // Host sends ui/resource-teardown
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: 777,
        method: "ui/resource-teardown",
        params: { reason: "closing" },
      });
      await flushMicrotasks();
      handle.dispose();
    }
  });

  it("covers fallback event metadata, optional notification fields, and refresh errors", async () => {
    const harness = setupHostHarness();
    const updates: unknown[] = [];
    const errors: unknown[] = [];
    let nextState: unknown = "non-record-state";

    const sub = subscribeViewerSessionUpdates(
      {
        callTool: vi.fn(),
        closed: false,
      },
      {
        fetchState: () => Promise.resolve(nextState),
        debounceMs: 0,
        onRemoteUpdate: (state, event) => updates.push({ state, event }),
        onError: (err) => errors.push(err),
      },
    );

    // Notification with optional fields (saved, outputCid, error, confirmedCid, dirty, pendingDraft)
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 1,
        status: "open",
        revision: null,
        targetBaseCid: null,
        confirmedCid: "bafy-c1",
        dirty: true,
        pendingDraft: { draftCid: "bafy-d1" },
        saved: true,
        outputCid: "bafy-out",
        error: null,
      },
    });
    await flushMicrotasks();
    expect(updates).toHaveLength(1);

    // Invalid pendingDraft object & non-finite eventSeq ignored
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 2,
        status: "open",
        revision: 2,
        targetBaseCid: null,
        pendingDraft: {},
      },
    });
    await flushMicrotasks();
    expect(updates).toHaveLength(2);

    // State with pendingDraft object in meta
    nextState = {
      meta: {
        revision: 4,
        confirmedCid: "bafy-c2",
        dirty: false,
        target: null,
        pendingDraft: {
          baseCid: "b",
          draftCid: "bafy-d2",
          remoteCid: "r",
          updatedAt: "now",
        },
        bundle: { cid: "bafy-b4", typeCid: "t" },
      },
    };
    await sub.refresh();
    expect(updates).toHaveLength(3);
    expect(errors).toHaveLength(0);
    sub.unsubscribe();

    // Closed client skips fallback poll & refresh
    const closedSub = subscribeViewerSessionUpdates(
      { callTool: vi.fn(), closed: true },
      { fallbackPollIntervalMs: 100, onRemoteUpdate: vi.fn() },
    );
    await closedSub.refresh();
    closedSub.unsubscribe();
  });

  it("refreshes live session_state on first and subsequent eventSeq when revision is unchanged and citationsSeq advances", async () => {
    vi.useFakeTimers();
    const harness = setupHostHarness();
    let citationsSeq: number | null = 1;
    const callTool = vi.fn(() =>
      Promise.resolve({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: {
          model: { rev: 1 },
          meta: makeMeta({
            revision: 1,
            citations:
              citationsSeq !== null
                ? {
                    seq: citationsSeq,
                    citations: [{ locator: "p1", label: "Intro" }],
                    panelOpen: true,
                  }
                : null,
          }),
        },
      }),
    );

    const updates: unknown[] = [];
    const sub = subscribeViewerSessionUpdates(
      { callTool, closed: false },
      {
        initialRevision: 1,
        initialTargetBaseCid: "bafy-base-1",
        initialConfirmedCid: "bafy-confirmed-1",
        initialDirty: false,
        initialPendingDraftCid: null,
        initialBundleCid: "bafy-bundle-1",
        initialCitationsSeq: null,
        debounceMs: 0,
        fallbackPollIntervalMs: 500,
        onRemoteUpdate: (state) => updates.push(state),
      },
    );

    // First notification (knownEventSeq === -1) with unchanged revision/dirty triggers fetch for citations directive
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 1,
        status: "open",
        revision: 1,
        targetBaseCid: "bafy-base-1",
        confirmedCid: "bafy-confirmed-1",
        dirty: false,
        pendingDraft: null,
      },
    });
    await flushMicrotasks();
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);

    // Subsequent eventSeq (> knownEventSeq) with unchanged revision/dirty triggers fetch for citations directive
    citationsSeq = 2;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: VIEWER_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s",
        eventSeq: 2,
        status: "open",
        revision: 1,
        targetBaseCid: "bafy-base-1",
        confirmedCid: "bafy-confirmed-1",
        dirty: false,
        pendingDraft: null,
      },
    });
    await flushMicrotasks();
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(2);

    // Fallback poll delivers when citationsSeq changes even if revision is unchanged
    citationsSeq = 3;
    await vi.advanceTimersByTimeAsync(500);
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(updates).toHaveLength(3);

    // Fallback poll skips when citationsSeq is unchanged
    await vi.advanceTimersByTimeAsync(500);
    expect(callTool).toHaveBeenCalledTimes(4);
    expect(updates).toHaveLength(3);

    // syncState updates known citationsSeq
    sub.syncState({ citationsSeq: 4 });
    citationsSeq = 4;
    await vi.advanceTimersByTimeAsync(500);
    expect(updates).toHaveLength(3);

    sub.unsubscribe();
  });

  it("supports runtime.setViewState and tracks viewStateSeq across live updates and fallback polling", async () => {
    // 1. bootViewer + runtime.setViewState
    {
      const harness = setupHostHarness();
      let runtime!: ViewerRuntime<{ readonly title: string }>;
      const observed: ViewerSessionState<{ readonly title: string }>[] = [];
      const booting = bootViewer<{ readonly title: string }>({
        appInfo: { name: "vs-view", version: "1.0.0" },
        container: { textContent: null },
        mount: (_c, rt) => {
          runtime = rt;
          return rt.subscribe((s) => observed.push(s));
        },
      });
      respondInit(harness);
      await flushMicrotasks();
      respondTool(harness, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          model: { title: "Wiki" },
          meta: makeMeta({ viewState: { page: "home" }, viewStateSeq: 0 }),
        },
      });
      const handle = await booting;

      // Rejects non-JSON values immediately
      await expect(runtime.setViewState({ bad: Number.NaN })).rejects.toThrow(
        /acyclic plain JSON data/,
      );

      // Calls set_view_state then refreshes session_state
      const updating = runtime.setViewState({ page: "guide" });
      await flushMicrotasks();
      const setReq = respondTool(harness, {
        isError: false,
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          viewState: { page: "guide" },
          viewStateSeq: 1,
          revision: 1,
          bundleCid: "bafy-bundle-1",
        },
      });
      expect(
        (
          setReq["params"] as {
            readonly name: string;
            readonly arguments: unknown;
          }
        ).name,
      ).toBe("set_view_state");
      expect(
        (setReq["params"] as { readonly arguments: unknown }).arguments,
      ).toEqual({ state: { page: "guide" } });

      await flushMicrotasks();
      respondTool(harness, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          model: { title: "Wiki" },
          meta: makeMeta({ viewState: { page: "guide" }, viewStateSeq: 1 }),
        },
      });

      const nextState = await updating;
      expect(nextState.meta.viewState).toEqual({ page: "guide" });
      expect(nextState.meta.viewStateSeq).toBe(1);
      expect(runtime.current.meta.viewState).toEqual({ page: "guide" });
      expect(observed).toHaveLength(1);

      // Error from set_view_state tool throws
      const failing = runtime.setViewState({ page: "" });
      await flushMicrotasks();
      respondTool(harness, {
        isError: true,
        content: [{ type: "text", text: "Invalid viewState" }],
      });
      await expect(failing).rejects.toThrow("Invalid viewState");

      handle.dispose();
    }

    // 2. subscribeViewerSessionUpdates tracks viewStateSeq
    {
      vi.useFakeTimers();
      let viewStateSeq = 0;
      const callTool = vi.fn(() =>
        Promise.resolve({
          content: [{ type: "text" as const, text: "ok" }],
          structuredContent: {
            model: { rev: 1 },
            meta: makeMeta({
              revision: 1,
              viewState: { page: `p-${String(viewStateSeq)}` },
              viewStateSeq,
            }),
          },
        }),
      );
      const updates: unknown[] = [];
      const sub = subscribeViewerSessionUpdates(
        { callTool, closed: false },
        {
          initialRevision: 1,
          initialTargetBaseCid: "bafy-base-1",
          initialConfirmedCid: "bafy-confirmed-1",
          initialDirty: false,
          initialPendingDraftCid: null,
          initialBundleCid: "bafy-bundle-1",
          initialCitationsSeq: null,
          initialViewStateSeq: 0,
          fallbackPollIntervalMs: 500,
          onRemoteUpdate: (state) => updates.push(state),
        },
      );

      // Unchanged viewStateSeq skips fallback poll delivery
      await vi.advanceTimersByTimeAsync(500);
      expect(updates).toHaveLength(0);

      // Advancing viewStateSeq delivers on fallback poll even with unchanged revision
      viewStateSeq = 1;
      await vi.advanceTimersByTimeAsync(500);
      expect(updates).toHaveLength(1);

      // syncState updates known viewStateSeq
      sub.syncState({ viewStateSeq: 2 });
      viewStateSeq = 2;
      await vi.advanceTimersByTimeAsync(500);
      expect(updates).toHaveLength(1);

      sub.unsubscribe();
    }
  });
});
