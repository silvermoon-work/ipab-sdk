import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ModuleKind, transpileModule } from "typescript";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createEmbeddedSessionHostBridge as createBridgeFromIndex,
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING as INDEX_DEFAULT_AUTO_HEIGHT,
  DEFAULT_EMBED_CONTROL_PARAMS as INDEX_DEFAULT_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG as INDEX_DEFAULT_LIMITS,
  EMBEDDED_VIEW_PROTOCOL as INDEX_LEGACY_PROTOCOL,
} from "../src/index.js";
import {
  connectMcpAppView,
  createEmbeddedSessionHostBridge,
  McpAppRpcError,
  type CreateEmbeddedSessionHostBridgeOptions,
  type McpAppViewClient,
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  DEFAULT_EMBED_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG,
  EMBEDDED_SESSION_HOST_INFO,
  EMBEDDED_VIEW_PROTOCOL as VIEW_LEGACY_PROTOCOL,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_EMBED_SHELL_PROTOCOL,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeEmbedSessionOpenRequest,
  resolveEmbedControlParams,
  resolveEmbedDetachRequest,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  resolveEmbedSizingPolicy,
  type EmbedDetachDirtyPolicy,
  type EmbedEventsResponse,
  type EmbedEventsSpec,
  type EmbedHeadlessSessionHandle,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionSnapshot,
  type EmbedWebAppSessionHandle,
  type EmbeddedSessionContainerLike,
  type EmbeddedSessionDocumentLike,
  type EmbeddedSessionFrameState,
  type EmbeddedSessionIframeLike,
  type EmbeddedSessionMediaQueryListLike,
  type EmbeddedSessionResizeObserverEntryLike,
  type EmbeddedSessionResizeObserverLike,
  type EmbeddedSessionSecurityPolicyViolationEventLike,
  type EmbeddedSessionTransport,
  type EmbeddedSessionWindowLike,
  type McpAppHostContext,
  type McpAppMessageEventLike,
} from "../src/view.js";

const packageRoot = resolve(import.meta.dirname, "..");

const FRAME_URL =
  "http://127.0.0.1:43210/ui/r/bafyreitestchildassetscid/index.html";
const EMBED_SHELL_URL =
  "http://127.0.0.1:43210/ui/sessions/s4/embed?embedToken=secret";
const WEB_URL = "http://127.0.0.1:43210/ui/sessions/s4";

function makeMcpHandle(
  overrides?: Partial<EmbedMcpAppSessionHandle>,
): EmbedMcpAppSessionHandle {
  return {
    uiKind: "mcp-app",
    embedId: "emb_0123456789abcdef0123456789abcdef",
    childSessionId: "s4",
    attachMode: "attach",
    status: "active",
    readOnly: false,
    viewUri: "ui://note/main",
    frameUrl: FRAME_URL,
    embedShellUrl: EMBED_SHELL_URL,
    webUrl: WEB_URL,
    prefersBorder: false,
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<EmbedSessionSnapshot>,
): EmbedSessionSnapshot {
  return {
    sessionId: "s4",
    mode: "open",
    status: "active",
    target: "ipab://local/notes/demo",
    bundleCid: "bafybundle",
    appCid: "bafyapp",
    readOnly: false,
    confirmedCid: "bafyconfirmed",
    dirty: false,
    pendingDraft: null,
    webUrl: WEB_URL,
    viewUri: "ui://note/main",
    preferredViewUri: "ui://note/main",
    views: [{ uri: "ui://note/main", name: "Main" }],
    updatedAt: "2026-12-14T15:00:00.000Z",
    ...overrides,
  };
}

interface MockBridgeEnv {
  readonly win: EmbeddedSessionWindowLike;
  readonly doc: EmbeddedSessionDocumentLike;
  readonly container: EmbeddedSessionContainerLike;
  readonly iframe: EmbeddedSessionIframeLike;
  readonly childWindow: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  readonly otherWindow: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  readonly attributes: Record<string, string>;
  readonly postedToChild: Array<{
    readonly message: Record<string, unknown>;
    readonly targetOrigin: string;
  }>;
  readonly dispatchMessage: (source: unknown, data: unknown) => void;
  readonly dispatchChildMessage: (data: unknown) => void;
  readonly dispatchIframeLoad: () => void;
  readonly dispatchIframeError: () => void;
  readonly dispatchCspViolation: (
    event: EmbeddedSessionSecurityPolicyViolationEventLike,
  ) => void;
  readonly setSystemDark: (matches: boolean) => void;
  readonly triggerContainerResize: (width: number, height?: number) => void;
  readonly getListenerCounts: () => {
    readonly message: number;
    readonly csp: number;
    readonly load: number;
    readonly error: number;
    readonly media: number;
    readonly resizeObserversConnected: number;
  };
}

function createBridgeEnv(options?: {
  readonly initialDark?: boolean;
  readonly initialWidth?: number;
  readonly useClientWidthOnly?: boolean;
}): MockBridgeEnv {
  const messageListeners = new Set<(event: McpAppMessageEventLike) => void>();
  const cspListeners = new Set<
    (event: EmbeddedSessionSecurityPolicyViolationEventLike) => void
  >();
  const loadListeners = new Set<() => void>();
  const errorListeners = new Set<() => void>();
  const mediaListeners = new Set<
    (event: { readonly matches: boolean }) => void
  >();
  const resizeCallbacks = new Set<
    (entries: readonly EmbeddedSessionResizeObserverEntryLike[]) => void
  >();

  let darkMatches = options?.initialDark ?? true;
  let currentWidth = options?.initialWidth ?? 640;
  const attributes: Record<string, string> = {};
  const postedToChild: Array<{
    readonly message: Record<string, unknown>;
    readonly targetOrigin: string;
  }> = [];

  const childWindow = {
    postMessage(message: unknown, targetOrigin: string) {
      postedToChild.push({
        message: message as Record<string, unknown>,
        targetOrigin,
      });
    },
  };
  const otherWindow = {
    postMessage: vi.fn(),
  };

  const mediaQueryList: EmbeddedSessionMediaQueryListLike = {
    get matches() {
      return darkMatches;
    },
    addEventListener(_type, listener) {
      mediaListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      mediaListeners.delete(listener);
    },
  };

  class MockResizeObserver implements EmbeddedSessionResizeObserverLike {
    readonly #cb: (
      entries: readonly EmbeddedSessionResizeObserverEntryLike[],
    ) => void;
    #connected = false;

    constructor(
      callback: (
        entries: readonly EmbeddedSessionResizeObserverEntryLike[],
      ) => void,
    ) {
      this.#cb = callback;
    }

    observe(): void {
      this.#connected = true;
      resizeCallbacks.add(this.#cb);
    }

    disconnect(): void {
      if (this.#connected) {
        this.#connected = false;
        resizeCallbacks.delete(this.#cb);
      }
    }
  }

  const win: EmbeddedSessionWindowLike = {
    addEventListener(_type, listener) {
      messageListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      messageListeners.delete(listener);
    },
    matchMedia() {
      return mediaQueryList;
    },
    ResizeObserver: MockResizeObserver,
  };

  const doc: EmbeddedSessionDocumentLike = {
    addEventListener(_type, listener) {
      cspListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      cspListeners.delete(listener);
    },
  };

  const container: EmbeddedSessionContainerLike =
    options?.useClientWidthOnly === true
      ? {
          get clientWidth() {
            return currentWidth;
          },
        }
      : {
          get clientWidth() {
            return currentWidth;
          },
          getBoundingClientRect() {
            return { width: currentWidth, height: 480 };
          },
        };

  const iframe: EmbeddedSessionIframeLike = {
    contentWindow: childWindow,
    style: { width: "", height: "", border: "", display: "" },
    src: "",
    setAttribute(name, value) {
      attributes[name] = value;
    },
    getAttribute(name) {
      return attributes[name] ?? null;
    },
    addEventListener(type, listener) {
      if (type === "load") loadListeners.add(listener);
      else errorListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "load") loadListeners.delete(listener);
      else errorListeners.delete(listener);
    },
  };

  function dispatchMessage(source: unknown, data: unknown): void {
    for (const listener of [...messageListeners]) {
      listener({ source, data });
    }
  }

  return {
    win,
    doc,
    container,
    iframe,
    childWindow,
    otherWindow,
    attributes,
    postedToChild,
    dispatchMessage,
    dispatchChildMessage(data) {
      dispatchMessage(childWindow, data);
    },
    dispatchIframeLoad() {
      for (const listener of [...loadListeners]) {
        listener();
      }
    },
    dispatchIframeError() {
      for (const listener of [...errorListeners]) {
        listener();
      }
    },
    dispatchCspViolation(event) {
      for (const listener of [...cspListeners]) {
        listener(event);
      }
    },
    setSystemDark(matches) {
      darkMatches = matches;
      for (const listener of [...mediaListeners]) {
        listener({ matches });
      }
    },
    triggerContainerResize(width, height = 480) {
      currentWidth = width;
      for (const cb of [...resizeCallbacks]) {
        cb([{ contentRect: { width, height } }]);
      }
    },
    getListenerCounts() {
      return {
        message: messageListeners.size,
        csp: cspListeners.size,
        load: loadListeners.size,
        error: errorListeners.size,
        media: mediaListeners.size,
        resizeObserversConnected: resizeCallbacks.size,
      };
    },
  };
}

function createIdleTransport(): EmbeddedSessionTransport {
  return {
    rpc: vi.fn((req: EmbedRpcRequest) =>
      Promise.resolve<EmbedRpcResponse>({
        embedId: req.embedId,
        payload: {
          jsonrpc: "2.0",
          id: req.payload.id ?? null,
          result: {},
        },
      }),
    ),
    events: vi.fn(
      (_req: EmbedEventsSpec, options?: { readonly signal?: AbortSignal }) =>
        new Promise<EmbedEventsResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    ),
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

type Wire = Record<string, unknown>;
const views = new Set<McpAppViewClient>();
const context = (...texts: string[]) => ({
  content: texts.map((text) => ({ type: "text" as const, text })),
});
const chat = (text: string) => ({ role: "user", ...context(text) });
const update = "ui/update-model-context";
const message = "ui/message";
const teardown = "ui/resource-teardown";

async function connectOuter(frame?: MockBridgeEnv) {
  const env = createBridgeEnv();
  const sent: Wire[] = [];
  const receive = (data: unknown) => {
    env.dispatchMessage(parent, data);
  };
  const reply = (response: Wire = { result: {} }, request = sent.at(-1)) => {
    receive({ jsonrpc: "2.0", id: request?.["id"], ...response });
  };
  if (frame) {
    const post = frame.childWindow.postMessage.bind(frame.childWindow);
    vi.spyOn(frame.childWindow, "postMessage").mockImplementation(
      (data, origin) => {
        post(data, origin);
        queueMicrotask(() => {
          receive(data);
        });
      },
    );
  }
  const parent = {
    postMessage(data: unknown) {
      const request = data as Wire;
      sent.push(request);
      if (frame) frame.dispatchChildMessage(data);
      else if (request["method"] === "ui/initialize") {
        queueMicrotask(() => {
          reply(
            {
              result: {
                protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                hostCapabilities: {},
                hostContext: {},
              },
            },
            request,
          );
        });
      }
    },
  };
  const view = await connectMcpAppView({
    appInfo: { name: "outer", version: "1" },
    requestTimeoutMs: 100,
    window: { ...env.win, parent },
  });
  views.add(view);
  sent.length = 0;
  return { view, sent, receive, reply };
}

function mount(
  parentView: McpAppViewClient,
  embedId = "A",
  options: Partial<
    Extract<
      CreateEmbeddedSessionHostBridgeOptions,
      { handle: EmbedMcpAppSessionHandle }
    >
  > = {},
) {
  const env = createBridgeEnv();
  const transport = options.transport ?? createIdleTransport();
  const bridge = createEmbeddedSessionHostBridge({
    handle: makeMcpHandle({ embedId }),
    parentView,
    transport,
    window: env.win,
    document: env.doc,
    container: env.container,
    iframe: env.iframe,
    ...options,
  });
  const request = (id: unknown, method: string, params: unknown = {}) => {
    env.dispatchChildMessage({ jsonrpc: "2.0", id, method, params });
  };
  const response = (id: unknown) =>
    env.postedToChild.find(({ message: m }) => m["id"] === id)?.message;
  const notifications = (method: string) =>
    env.postedToChild
      .map(({ message: m }) => m)
      .filter((m) => m["method"] === method);
  const ready = () => {
    request("init", "ui/initialize");
  };
  return { env, bridge, transport, request, response, notifications, ready };
}

function released(env: MockBridgeEnv) {
  expect(env.getListenerCounts()).toEqual({
    message: 0,
    csp: 0,
    load: 0,
    error: 0,
    media: 0,
    resizeObserversConnected: 0,
  });
  const count = env.postedToChild.length;
  env.dispatchChildMessage({ jsonrpc: "2.0", id: 77, method: "ui/initialize" });
  expect(env.postedToChild).toHaveLength(count);
}

afterEach(() => {
  for (const view of views) view.close();
  views.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Embedded subtree wire", { tags: ["unit"] }, () => {
  it("never acknowledges an authorized chat on isError, malformed result or timeout", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view, "A", { allowMessages: true });
    a.ready();
    for (const [id, code] of [
      [1, -32000],
      [2, -32603],
      [3, -32603],
    ] as const) {
      a.request(id, message, chat("once"));
      await flushMicrotasks();
      expect(h.sent).toHaveLength(id);
      expect(h.sent.at(-1)).toMatchObject({
        method: message,
        params: chat("once"),
      });
      expect(a.response(id)).toBeUndefined();
      if (id === 3) await vi.advanceTimersByTimeAsync(101);
      else h.reply({ result: id === 1 ? { isError: true } : null });
      await flushMicrotasks(16);
      expect(a.response(id)).toMatchObject({ error: { code } });
    }
    expect(a.transport.rpc).not.toHaveBeenCalled();
  });
  it("builds a queued child write from confirmed slots, not rejected predecessors", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const b = mount(h.view, "B");
    b.ready();
    a.request(1, update, context("confirmed"));
    await flushMicrotasks();
    h.reply();
    await flushMicrotasks(16);
    a.request(2, update, context("denied"));
    b.request(3, update, context("next"));
    await flushMicrotasks();
    expect(h.sent).toHaveLength(2);
    h.reply({ error: { code: -32000, message: "denied" } });
    await flushMicrotasks(16);
    expect(h.sent[2]?.["params"]).toEqual(context("confirmed", "next"));
    h.reply();
    await flushMicrotasks(16);
    expect(b.response(3)).toMatchObject({ result: {} });
  });
  it("requires a live branded parent before any mount side effect", async () => {
    const env = createBridgeEnv();
    const transport = createIdleTransport();
    const params = {
      handle: makeMcpHandle(),
      window: env.win,
      iframe: env.iframe,
      transport,
    };
    expectTypeOf<
      typeof params
    >().not.toExtend<CreateEmbeddedSessionHostBridgeOptions>();
    const { view } = await connectOuter();
    const fake = { ...view };
    view.close();
    for (const parentView of [undefined, fake, view]) {
      expect(() =>
        createEmbeddedSessionHostBridge({
          ...params,
          parentView,
        } as CreateEmbeddedSessionHostBridgeOptions),
      ).toThrow(TypeError);
      expect(env.iframe.src).toBe("");
      expect(transport.events).not.toHaveBeenCalled();
      released(env);
    }
  });

  it("composes a real nested view in registration order, independently per client and embed", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    const b = mount(h.view, "B");
    const child = await connectOuter(a.env);
    const g = mount(child.view, "G");
    const other = await connectOuter();
    const separate = mount(other.view);
    separate.ready();
    b.ready();
    g.ready();
    const write = async (texts: string[]) => {
      await flushMicrotasks(20);
      expect(h.sent.at(-1)).toMatchObject({
        method: update,
        params: context(...texts),
      });
      h.reply();
      await flushMicrotasks(20);
    };
    const own = h.view.updateModelContext(context("H"));
    await write(["H"]);
    await own;
    b.request(1, update, context("B"));
    await write(["H", "B"]);
    const nested = child.view.updateModelContext(context("A"));
    await write(["H", "A", "B"]);
    await nested;
    g.request(1, update, context("G"));
    await write(["H", "A", "G", "B"]);
    expect(g.response(1)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const clear = h.view.updateModelContext(null);
    await write(["A", "G", "B"]);
    await clear;
    a.bridge.dispose();
    await write(["B"]);
    b.request(2, update, {});
    await write([]);
    expect(h.sent).toHaveLength(7);
    expect(other.sent).toEqual([]);
    separate.request(2, update, context("X"));
    await flushMicrotasks();
    expect(other.sent[0]?.["params"]).toEqual(context("X"));
    other.reply();
    for (const frame of [a, b, g, separate])
      expect(frame.transport.rpc).not.toHaveBeenCalled();
  });

  it("joins pending own writes with one child snapshot, rejects whole invalid inputs without flushing", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const p = h.view
      .scheduleModelContext(context("old"))
      .catch((err: unknown) => err);
    const q = h.view
      .scheduleModelContext(context("  "))
      .catch((err: unknown) => err);
    for (const [i, bad] of [
      {
        content: [...context("partial").content, { type: "image", data: "x" }],
      },
      { structuredContent: [] },
      { structuredContent: { n: NaN } },
      { structuredContent: { bad: undefined } },
      { content: [{ type: "text", text: 2 }] },
    ].entries()) {
      a.request(i, update, bad);
      await flushMicrotasks();
      expect(a.response(i)).toMatchObject({ error: { code: -32602 } });
    }
    expect(h.sent).toEqual([]);
    const data = { x: "```" };
    a.request(8, update, { ...context("  ", ""), structuredContent: data });
    data.x = "changed";
    await flushMicrotasks();
    expect(h.sent[0]?.["params"]).toEqual(
      context("  ", '  \n\n````json\n{\n  "x": "```"\n}\n````'),
    );
    expect(a.response(8)).toBeUndefined();
    h.reply();
    expect(await Promise.all([p, q])).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent).toHaveLength(1);
    expect(a.response(8)).toMatchObject({ result: {} });
    a.request(9, update, context("  "));
    await flushMicrotasks();
    expect(h.sent[1]?.["params"]).toEqual(context("  ", "  "));
    h.reply();
  });

  it("seals pending updates before chat and never lets later child writes pass an unacknowledged request", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view, "A", { allowMessages: true });
    a.ready();
    const pending = h.view
      .scheduleModelContext(context("first"))
      .catch((err: unknown) => err);
    a.request("chat", message, chat("  exactly  "));
    a.request("after", update, context("last"));
    await flushMicrotasks();
    expect(h.sent.map((m) => m["params"])).toEqual([context("first")]);
    h.reply();
    expect(await pending).toBeUndefined();
    await flushMicrotasks();
    expect(h.sent.map((m) => m["method"])).toEqual([update, message]);
    expect(h.sent[1]?.["params"]).toEqual(chat("  exactly  "));
    expect(a.response("chat")).toBeUndefined();
    h.reply();
    await flushMicrotasks(16);
    expect(a.response("chat")).toEqual({
      jsonrpc: "2.0",
      id: "chat",
      result: {},
    });
    expect(h.sent[2]?.["params"]).toEqual(context("first", "last"));
    h.reply();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sent).toHaveLength(3);
    expect(a.transport.rpc).not.toHaveBeenCalled();
  });

  it("requires explicit chat authorization and exactly one user text block; idless requests are inert", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const b = mount(h.view, "B", { allowMessages: true });
    b.ready();
    a.request(0, message, chat("blocked"));
    for (const [i, params] of [
      { role: "assistant", ...context("x") },
      { role: "user", ...context("a", "b") },
      { role: "user", content: [{ type: "image", data: "x" }] },
      { role: "user", content: [{ type: "text", text: {} }] },
      { role: "user", content: [] },
    ].entries()) {
      b.request(i, message, params);
      await flushMicrotasks();
      expect(b.response(i)).toMatchObject({ error: { code: -32602 } });
    }
    expect(a.response(0)).toMatchObject({ error: { code: -32000 } });
    for (const method of [
      message,
      update,
      "tools/call",
      "resources/read",
      "ui/open-link",
    ]) {
      b.env.dispatchChildMessage({
        jsonrpc: "2.0",
        method,
        params: {
          ...chat("ignored"),
          name: "tool",
          uri: "ui://a",
          url: "https://example.org",
        },
      });
    }
    await flushMicrotasks();
    expect(h.sent).toEqual([]);
    expect(b.transport.rpc).not.toHaveBeenCalled();
    expect(b.env.postedToChild).toHaveLength(6);
  });

  it.each(["rpc", "timeout", "isError", "malformed"])(
    "blocks chat after %s until a confirmed new snapshot, without replay",
    async (kind) => {
      vi.useFakeTimers();
      const h = await connectOuter();
      const a = mount(h.view, "A", { allowMessages: true });
      a.ready();
      const rejected = h.view
        .scheduleModelContext(context("unconfirmed"))
        .catch((err: unknown) => err);
      a.request(1, update, context("discard"));
      a.request(2, message, chat("queued"));
      await flushMicrotasks();
      expect(h.sent.map((m) => m["method"])).toEqual([update]);
      const error = {
        code: -32601,
        message: "unsupported",
        data: { detail: 42 },
      };
      if (kind === "timeout") await vi.advanceTimersByTimeAsync(101);
      else
        h.reply(
          kind === "rpc"
            ? { error }
            : kind === "isError"
              ? { result: { isError: true } }
              : { result: null },
        );
      expect(await rejected).toBeInstanceOf(Error);
      await flushMicrotasks(20);
      expect(a.response(1)).toMatchObject({
        error:
          kind === "rpc"
            ? error
            : { code: kind === "isError" ? -32000 : -32603 },
      });
      expect(a.response(2)).toHaveProperty("error");
      a.request(3, message, chat("also blocked"));
      await flushMicrotasks(10);
      expect(a.response(3)).toHaveProperty("error");
      expect(h.sent).toHaveLength(1);
      const recovered = h.view.updateModelContext(context("clean"));
      await flushMicrotasks();
      expect(h.sent.at(-1)?.["params"]).toEqual(context("clean"));
      h.reply();
      await recovered;
      a.request(4, message, chat("retry"));
      await flushMicrotasks();
      expect(h.sent.map((m) => m["method"])).toEqual([update, update, message]);
      h.reply({ error });
      await flushMicrotasks(16);
      expect(a.response(4)).toEqual({ jsonrpc: "2.0", id: 4, error });
      expect(a.transport.rpc).not.toHaveBeenCalled();
    },
  );

  it("drops an old generation's queue and compensates a late ack before writing its replacement", async () => {
    const h = await connectOuter();
    const old = mount(h.view, "A", { allowMessages: true });
    old.ready();
    old.request(1, update, context("old"));
    old.request(2, message, chat("stale"));
    old.request(3, update, context("stale"));
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);
    const next = mount(h.view);
    next.ready();
    released(old.env);
    next.request(1, update, context("new"));
    old.bridge.dispose();
    h.reply();
    await flushMicrotasks(16);
    expect(h.sent.map((m) => m["params"])).toEqual([context("old"), context()]);
    expect(old.response(1)).toBeUndefined();
    expect(next.response(1)).toBeUndefined();
    h.reply();
    await flushMicrotasks(16);
    expect(h.sent[2]?.["params"]).toEqual(context("new"));
    h.reply();
    await flushMicrotasks(16);
    expect(next.response(1)).toMatchObject({ result: {} });
    expect(h.sent).toHaveLength(3);
  });

  it("reports failed slot cleanup and keeps the message barrier closed", async () => {
    const h = await connectOuter();
    const onError = vi.fn();
    const a = mount(h.view, "A", { onError });
    a.ready();
    a.request(1, update, context("remove"));
    await flushMicrotasks();
    h.reply();
    await flushMicrotasks(16);
    a.bridge.dispose();
    await flushMicrotasks();
    expect(h.sent.at(-1)?.["params"]).toEqual(context());
    h.reply({ error: { code: -32000, message: "not removed" } });
    await flushMicrotasks(16);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "BRIDGE_RPC_ERROR" }),
    );
    await expect(h.view.sendMessage("blocked")).rejects.toBeInstanceOf(Error);
    expect(h.sent).toHaveLength(2);
  });
});

describe("Embedded local host", { tags: ["unit"] }, () => {
  it("keeps chat authorization fixed when the owner reuses the options object", async () => {
    const h = await connectOuter();
    const env = createBridgeEnv();
    const options = {
      handle: makeMcpHandle(),
      iframe: env.iframe,
      transport: createIdleTransport(),
      window: env.win,
      parentView: h.view,
      allowMessages: false,
    };
    createEmbeddedSessionHostBridge(options);
    env.dispatchChildMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
    });
    options.allowMessages = true;
    env.dispatchChildMessage({
      jsonrpc: "2.0",
      id: 2,
      method: message,
      params: chat("still disabled"),
    });
    await flushMicrotasks();
    expect(h.sent).toEqual([]);
    expect(env.postedToChild.at(-1)?.message).toMatchObject({
      id: 2,
      error: { code: -32000 },
    });
  });

  it("keeps tool routing on the original embed when the caller reuses a mutable handle", async () => {
    const h = await connectOuter();
    const handle = { ...makeMcpHandle({ embedId: "A" }) };
    const a = mount(h.view, "A", { handle });
    a.ready();
    handle.embedId = "B";
    a.request(1, "tools/call", { name: "example" });
    await flushMicrotasks();
    expect(vi.mocked(a.transport.rpc).mock.calls[0]?.[0].embedId).toBe("A");
    expect(a.response(1)).toMatchObject({ result: {} });
  });

  it.each(["tools/call", "resources/read"])(
    "rejects missing required %s parameters before invoking child RPC",
    async (method) => {
      const h = await connectOuter();
      const a = mount(h.view);
      a.ready();
      a.request(1, method, {});
      await flushMicrotasks();
      expect(a.transport.rpc).not.toHaveBeenCalled();
      expect(a.response(1)).toMatchObject({ error: { code: -32602 } });
    },
  );

  it("advertises logging and link opening independently and ignores invalid request ids", async () => {
    const h = await connectOuter();
    const onLog = vi.fn();
    const openLink = vi.fn();
    const a = mount(h.view, "A", { onLog });
    a.ready();
    const b = mount(h.view, "B", { openLink });
    b.ready();
    const base = { serverTools: {}, serverResources: {} };
    expect(
      (a.response("init")?.["result"] as Wire)["hostCapabilities"],
    ).toEqual({ ...base, logging: {} });
    expect(
      (b.response("init")?.["result"] as Wire)["hostCapabilities"],
    ).toEqual({ ...base, openLinks: {} });
    for (const id of [false, {}, null])
      b.request(id, "ui/open-link", { url: "https://example.org" });
    await flushMicrotasks();
    expect(openLink).not.toHaveBeenCalled();
    expect(b.env.postedToChild).toHaveLength(1);
  });
  it("answers ping before ready, rejects early business, and never proxies optional or unknown methods", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    a.request(1, "ping");
    a.request(2, update, context("too early"));
    a.request(3, "tools/call", { name: "too early" });
    a.env.dispatchChildMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
    });
    await flushMicrotasks();
    expect(a.response(1)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(a.bridge.state.phase).not.toBe("ready");
    for (const id of [2, 3])
      expect(a.response(id)).toMatchObject({ error: { code: -32000 } });
    a.ready();
    a.request(4, "ui/open-link", { url: "https://example.org" });
    a.request(5, "ui/request-display-mode", { mode: "fullscreen" });
    for (const method of [
      "tools/list",
      "resources/list",
      "resources/subscribe",
      "ui/download-file",
      "ui/notifications/sandbox-proxy-ready",
    ]) {
      a.request(method, method);
      await flushMicrotasks();
      expect(a.response(method)).toMatchObject({ error: { code: -32601 } });
    }
    expect(a.response(4)).toMatchObject({ error: { code: -32000 } });
    expect(a.response(5)).toMatchObject({ result: { mode: "inline" } });
    expect(h.sent).toEqual([]);
    expect(a.transport.rpc).not.toHaveBeenCalled();
  });

  it("advertises only enabled handlers and checks every URL and logging level locally", async () => {
    const h = await connectOuter();
    const onLog = vi.fn();
    const onError = vi.fn();
    const openLink = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("failure"));
    const a = mount(h.view, "A", { onLog, onError, openLink });
    const log = (level: string) => {
      a.env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level, logger: "view", data: { a: 1 } },
      });
    };
    log("info");
    a.ready();
    const init = a.response("init")?.["result"] as Wire;
    expect(init["hostCapabilities"]).toEqual({
      serverTools: {},
      serverResources: {},
      logging: {},
      openLinks: {},
    });
    for (const level of [
      "debug",
      "info",
      "notice",
      "warning",
      "error",
      "critical",
      "alert",
      "emergency",
      "invalid",
    ])
      log(level);
    await flushMicrotasks();
    expect(onLog).toHaveBeenCalledTimes(8);
    expect(onLog).toHaveBeenCalledWith({
      level: "notice",
      logger: "view",
      data: { a: 1 },
    });
    onLog.mockRejectedValueOnce(new Error("log rejected"));
    log("info");
    await flushMicrotasks();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "BRIDGE_RPC_ERROR" }),
    );
    expect(a.env.postedToChild).toHaveLength(1);
    for (const url of [
      "javascript:void(0)",
      "file:///a",
      "/relative",
      "//host",
      "https://",
    ]) {
      a.request(url, "ui/open-link", { url });
      await flushMicrotasks();
      expect(a.response(url)).toMatchObject({ error: { code: -32602 } });
    }
    expect(openLink).not.toHaveBeenCalled();
    for (const id of [1, 2, 3])
      a.request(id, "ui/open-link", { url: "https://example.org/doc" });
    await flushMicrotasks();
    expect(openLink).toHaveBeenCalledTimes(3);
    expect(openLink).toHaveBeenCalledWith("https://example.org/doc");
    expect(a.response(1)).toMatchObject({ result: {} });
    expect(a.response(2)).toMatchObject({ error: { code: -32000 } });
    expect(a.response(3)).toMatchObject({ error: { code: -32603 } });
    expect(h.sent).toEqual([]);
    expect(a.transport.rpc).not.toHaveBeenCalled();
  });

  it("intersects display modes and discards stale decisions without leaking the outer context", async () => {
    const h = await connectOuter();
    let decide!: (mode: "pip") => void;
    const decision = new Promise<"pip">((resolve) => {
      decide = resolve;
    });
    const requestDisplayMode = vi
      .fn()
      .mockReturnValueOnce(decision)
      .mockReturnValueOnce("inline");
    const a = mount(h.view, "A", {
      availableDisplayModes: ["inline", "pip", "fullscreen"],
      requestDisplayMode,
    });
    a.request(1, "ui/initialize", {
      appCapabilities: { availableDisplayModes: ["pip"] },
    });
    expect(a.response(1)).toMatchObject({ error: { code: -32000 } });
    a.request(2, "ui/initialize", {
      appCapabilities: { availableDisplayModes: ["inline", "pip"] },
    });
    expect(a.response(2)).toMatchObject({
      result: { hostContext: { availableDisplayModes: ["inline", "pip"] } },
    });
    const changed = "ui/notifications/host-context-changed";
    h.receive({
      jsonrpc: "2.0",
      method: changed,
      params: { theme: "light", secret: 42 },
    });
    a.request(3, "ui/request-display-mode", { mode: "other" });
    a.request(4, "ui/request-display-mode", { mode: "fullscreen" });
    await flushMicrotasks();
    expect(a.response(3)).toMatchObject({ error: { code: -32602 } });
    expect(a.response(4)).toMatchObject({ result: { mode: "inline" } });
    expect(requestDisplayMode).not.toHaveBeenCalled();
    expect(a.notifications(changed)).toEqual([]);
    a.request(5, "ui/request-display-mode", { mode: "pip" });
    await flushMicrotasks();
    expect(requestDisplayMode).toHaveBeenCalledWith("pip");
    a.bridge.updateControlParams({ displayMode: "pip" });
    a.bridge.updateControlParams({ displayMode: "inline" });
    decide("pip");
    await flushMicrotasks();
    expect(a.response(5)).toMatchObject({ result: { mode: "inline" } });
    a.request(6, "ui/request-display-mode", { mode: "pip" });
    await flushMicrotasks();
    expect(a.response(6)).toMatchObject({ result: { mode: "inline" } });
    requestDisplayMode.mockReturnValueOnce("pip");
    a.request(7, "ui/request-display-mode", { mode: "pip" });
    await flushMicrotasks();
    expect(a.response(7)).toMatchObject({ result: { mode: "pip" } });
    expect(a.notifications(changed).map((m) => m["params"])).toEqual([
      { displayMode: "pip" },
      { displayMode: "inline" },
      { displayMode: "pip" },
    ]);
    expect(a.transport.rpc).not.toHaveBeenCalled();
  });

  it("does not deliver misaddressed child responses or infer tool events from RPC", async () => {
    const h = await connectOuter();
    const transport = createIdleTransport();
    const a = mount(h.view, "A", { transport });
    a.ready();
    for (const [id, embedId, returnedId] of [
      [1, "B", 1],
      [2, "A", 99],
    ] as const) {
      vi.mocked(transport.rpc).mockResolvedValueOnce({
        embedId,
        payload: {
          jsonrpc: "2.0",
          id: returnedId,
          result: { secret: "wrong" },
        },
      });
      a.request(id, "tools/call", { name: "same", arguments: {} });
      await flushMicrotasks();
    }
    expect(transport.rpc).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(a.env.postedToChild)).not.toContain("wrong");
    expect(a.response(99)).toBeUndefined();
    expect(a.notifications("ui/notifications/tool-result")).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("addresses exactly one initialized frame, with one ordered execution and lossless native result", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    const b = mount(h.view, "B");
    const input = { arguments: { x: 1 } };
    const result = {
      content: [{ type: "text" as const, text: "native" }],
      _meta: { trace: 42 },
    };
    expect(a.bridge.notifyToolInput(input)).toBe(false);
    a.ready();
    b.ready();
    h.receive({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: input,
    });
    expect(a.bridge.notifyToolResult(result)).toBe(false);
    expect(a.bridge.notifyToolInput({ arguments: { bad: 1n } })).toBe(false);
    expect(a.bridge.notifyToolInputPartial({ arguments: {} })).toBe(true);
    expect(a.bridge.notifyToolInputPartial(input)).toBe(true);
    expect(a.bridge.notifyToolInput(input)).toBe(true);
    expect(a.bridge.notifyToolInput(input)).toBe(false);
    expect(a.bridge.notifyToolInputPartial(input)).toBe(false);
    expect(a.bridge.notifyToolResult(result)).toBe(true);
    expect(a.bridge.notifyToolResult(result)).toBe(false);
    expect(a.bridge.notifyToolCancelled({})).toBe(false);
    expect(a.env.postedToChild.slice(1).map((e) => e.message)).toEqual([
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input-partial",
        params: { arguments: {} },
      },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input-partial",
        params: input,
      },
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: input },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: result,
      },
    ]);
    expect(b.env.postedToChild).toHaveLength(1);
    expect(b.bridge.notifyToolCancelled({ reason: "stop" })).toBe(true);
    expect(b.bridge.notifyToolInput(input)).toBe(false);
    expect(b.bridge.notifyToolCancelled({})).toBe(false);
    expect(b.env.postedToChild[1]?.message).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-cancelled",
      params: { reason: "stop" },
    });
  });
});

describe("Embedded lifecycle", { tags: ["unit"] }, () => {
  it("rejects invalid timeout values and cancels retry on dispose", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    for (const teardownTimeoutMs of [0, -1, 1.2, Infinity, NaN]) {
      expect(() => mount(h.view, "A", { teardownTimeoutMs })).toThrow();
    }
    const transport = createIdleTransport();
    vi.mocked(transport.events).mockRejectedValueOnce(new Error("temporary"));
    const a = mount(h.view, "A", { transport });
    a.ready();
    await flushMicrotasks();
    expect(transport.events).toHaveBeenCalledTimes(1);
    a.bridge.dispose();
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.events).toHaveBeenCalledTimes(1);
    released(a.env);
  });
  it("stops business and aborts RPC immediately but waits for an exact ack before owner detach", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const transport = createIdleTransport();
    let resolveRpc!: (result: EmbedRpcResponse) => void;
    vi.mocked(transport.rpc).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const a = mount(h.view, "A", { transport });
    a.ready();
    a.request(1, "tools/call", { name: "pending" });
    a.request(2, update, context("pending"));
    await flushMicrotasks();
    const detach = vi.fn();
    const closing = a.bridge.teardown("tab closed").finally(detach);
    const repeated = a.bridge.teardown("again");
    const [td] = a.notifications(teardown);
    expect(td?.["id"]).toBeTypeOf("string");
    expect(a.notifications(teardown)).toEqual([
      {
        jsonrpc: "2.0",
        id: td?.["id"],
        method: teardown,
        params: { reason: "tab closed" },
      },
    ]);
    expect(vi.mocked(transport.rpc).mock.calls[0]?.[1]?.signal?.aborted).toBe(
      true,
    );
    expect(
      vi.mocked(transport.events).mock.calls[0]?.[1]?.signal?.aborted,
    ).toBe(true);
    expect(a.env.getListenerCounts()).toEqual({
      message: 1,
      csp: 0,
      load: 0,
      error: 0,
      media: 0,
      resizeObserversConnected: 0,
    });
    expect(a.bridge.notifyToolCancelled({})).toBe(false);
    resolveRpc({
      embedId: "A",
      payload: { jsonrpc: "2.0", id: 1, result: {} },
    });
    a.request(3, "ping");
    const ack = { jsonrpc: "2.0", id: td?.["id"], result: {} };
    a.env.dispatchMessage(a.env.otherWindow, ack);
    for (const wrong of [
      { id: "wrong" },
      { jsonrpc: "1.0" },
      { method: "ping" },
      { error: { code: -32000, message: "bad" } },
    ]) {
      a.env.dispatchChildMessage({ ...ack, ...wrong });
    }
    await flushMicrotasks();
    expect(detach).not.toHaveBeenCalled();
    expect(a.env.postedToChild).toHaveLength(2);
    a.env.dispatchChildMessage(ack);
    await Promise.all([closing, repeated, a.bridge.teardown()]);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(a.notifications(teardown)).toHaveLength(1);
    released(a.env);
    h.view.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares the 1000ms timeout outcome, releases listeners and still permits owner detach", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const detach = vi.fn();
    const wait = expect(
      a.bridge.teardown().finally(detach),
    ).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(999);
    expect(detach).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(detach).toHaveBeenCalledTimes(1);
    await expect(a.bridge.teardown()).rejects.toBeInstanceOf(Error);
    expect(a.notifications(teardown)).toHaveLength(1);
    released(a.env);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates child RPC errors and sending failures; no request before initialization or without a window", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const closing = a.bridge.teardown();
    const error = {
      code: -32001,
      message: "cannot close",
      data: { dirty: true },
    };
    a.env.dispatchChildMessage({
      jsonrpc: "2.0",
      id: a.notifications(teardown)[0]?.["id"],
      error,
    });
    await expect(closing).rejects.toBeInstanceOf(McpAppRpcError);
    await expect(closing).rejects.toMatchObject(error);
    released(a.env);
    const b = mount(h.view);
    b.ready();
    vi.spyOn(b.env.childWindow, "postMessage").mockImplementation(() => {
      throw new Error("unreachable");
    });
    expect(b.bridge.notifyToolCancelled({})).toBe(false);
    await expect(b.bridge.teardown()).rejects.toBeInstanceOf(Error);
    released(b.env);
    const c = mount(h.view);
    await c.bridge.teardown();
    expect(c.env.postedToChild).toEqual([]);
    released(c.env);
    const d = mount(h.view);
    d.ready();
    Object.defineProperty(d.env.iframe, "contentWindow", { value: null });
    expect(d.bridge.notifyToolInput({ arguments: {} })).toBe(false);
    await d.bridge.teardown();
    expect(d.notifications(teardown)).toEqual([]);
    released(d.env);
  });

  it("disposes synchronously, interrupts an existing wait once and keeps teardown ids unique across remounts", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const first = expect(a.bridge.teardown()).rejects.toBeInstanceOf(Error);
    a.bridge.dispose();
    a.bridge.dispose();
    released(a.env);
    await first;
    const b = mount(h.view);
    b.ready();
    b.bridge.dispose();
    b.bridge.dispose();
    released(b.env);
    await b.bridge.teardown();
    expect(a.notifications(teardown)).toHaveLength(1);
    expect(b.notifications(teardown)).toHaveLength(1);
    expect(a.notifications(teardown)[0]?.["id"]).not.toEqual(
      b.notifications(teardown)[0]?.["id"],
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let an old teardown acknowledgement remove a replacement", async () => {
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const closing = a.bridge.teardown().catch((err: unknown) => err);
    const b = mount(h.view);
    b.ready();
    a.env.dispatchChildMessage({
      jsonrpc: "2.0",
      id: a.notifications(teardown)[0]?.["id"],
      result: {},
    });
    await closing;
    released(a.env);
    b.request(1, update, context("replacement"));
    await flushMicrotasks();
    expect(h.sent.at(-1)?.["params"]).toEqual(context("replacement"));
    h.reply();
    await flushMicrotasks(16);
    expect(b.response(1)).toMatchObject({ result: {} });
  });

  it("cascades upstream teardown in parallel, freezes writes, then acknowledges even a child timeout", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const b = mount(h.view, "B", { teardownTimeoutMs: 25 });
    b.ready();
    h.receive({
      jsonrpc: "2.0",
      method: teardown,
      id: "up",
      params: { reason: "close" },
    });
    await flushMicrotasks();
    expect(a.notifications(teardown)).toHaveLength(1);
    expect(b.notifications(teardown)).toHaveLength(1);
    await expect(h.view.sendMessage("blocked")).rejects.toBeInstanceOf(Error);
    a.env.dispatchChildMessage({
      jsonrpc: "2.0",
      id: a.notifications(teardown)[0]?.["id"],
      result: {},
    });
    await vi.advanceTimersByTimeAsync(24);
    expect(h.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "up", result: {} }]);
    expect(h.view.closed).toBe(true);
    released(a.env);
    released(b.env);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("close aborts pending and queued work and synchronously releases every bound bridge", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const a = mount(h.view);
    a.ready();
    const b = mount(h.view, "B");
    b.ready();
    const waits = Promise.allSettled([
      h.view.updateModelContext(context("x")),
      h.view.sendMessage("never"),
      h.view.scheduleModelContext(context("queued")),
    ]);
    await flushMicrotasks();
    h.view.close();
    expect((await waits).map((r) => r.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(h.sent.map((m) => m["method"])).toEqual([update]);
    for (const frame of [a, b]) {
      released(frame.env);
      expect(frame.notifications(teardown)).toHaveLength(1);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps detached snapshots live but force-releases interrupted sessions exactly once", async () => {
    vi.useFakeTimers();
    const h = await connectOuter();
    const transport = createIdleTransport();
    const onClosed = vi.fn();
    for (const [seq, status] of [
      [1, "detached"],
      [2, "interrupted"],
    ] as const) {
      vi.mocked(transport.events).mockResolvedValueOnce({
        embedId: "A",
        seq,
        snapshot: makeSnapshot({ status }),
        events: [],
      });
    }
    const a = mount(h.view, "A", { transport, onClosed });
    a.ready();
    await flushMicrotasks(20);
    expect(transport.events).toHaveBeenCalledTimes(2);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(
      expect.objectContaining({ status: "interrupted" }),
    );
    expect(a.notifications(teardown)).toHaveLength(1);
    released(a.env);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe(
  "TC-E01: boundary request normalizers and default config expansion",
  { tags: ["unit"] },
  () => {
    it("exports aligned constants across index and view entrypoints", () => {
      expect(IPAB_EMBED_CHANNEL_NAME).toBe("ipab.embed/v1");
      expect(IPAB_EMBED_CAPABILITY).toBe("session.embed");
      expect(IPAB_EMBED_SHELL_PROTOCOL).toBe("ipab:embed/v1");
      expect(EMBEDDED_SESSION_HOST_INFO).toEqual({
        name: "ipab-embedded-session-host",
        version: "0.1.0",
      });
      expect(createBridgeFromIndex).toBe(createEmbeddedSessionHostBridge);
      expect(INDEX_DEFAULT_AUTO_HEIGHT).toBe(DEFAULT_EMBED_AUTO_HEIGHT_SIZING);
      expect(INDEX_DEFAULT_CONTROL_PARAMS).toBe(DEFAULT_EMBED_CONTROL_PARAMS);
      expect(INDEX_DEFAULT_LIMITS).toBe(DEFAULT_EMBED_LIMITS_CONFIG);
      expect(INDEX_LEGACY_PROTOCOL).toBe(VIEW_LEGACY_PROTOCOL);
    });

    it("normalizes session and target open requests with zero undefined fields", () => {
      const minimalSession = normalizeEmbedSessionOpenRequest({
        kind: "session",
        sessionId: "s1",
      });
      expect(minimalSession).toEqual({
        kind: "session",
        sessionId: "s1",
        viewUri: null,
        readOnly: false,
      });
      expect(Object.values(minimalSession)).not.toContain(undefined);

      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "session",
          sessionId: "s1",
          viewUri: "ui://note/main",
          readOnly: true,
        }),
      ).toEqual({
        kind: "session",
        sessionId: "s1",
        viewUri: "ui://note/main",
        readOnly: true,
      });

      const minimalTarget = normalizeEmbedSessionOpenRequest({
        kind: "target",
        target: "ipab://local/notes/a",
      });
      expect(minimalTarget).toEqual({
        kind: "target",
        target: "ipab://local/notes/a",
        swarm: null,
        appCid: null,
        newSession: false,
        viewUri: null,
        readOnly: false,
      });
      expect(Object.values(minimalTarget)).not.toContain(undefined);

      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "target",
          target: "bafy...",
          swarm: "team",
          appCid: "bafyapp",
          newSession: true,
          viewUri: "ui://app/v2",
          readOnly: true,
        }),
      ).toEqual({
        kind: "target",
        target: "bafy...",
        swarm: "team",
        appCid: "bafyapp",
        newSession: true,
        viewUri: "ui://app/v2",
        readOnly: true,
      });

      // Blank optional strings normalize to null; empty required keys reject.
      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "target",
          target: "  ipab://local/notes/a  ",
          swarm: "   ",
          appCid: null,
        }),
      ).toEqual({
        kind: "target",
        target: "ipab://local/notes/a",
        swarm: null,
        appCid: null,
        newSession: false,
        viewUri: null,
        readOnly: false,
      });
      expect(() =>
        normalizeEmbedSessionOpenRequest({ kind: "session", sessionId: "   " }),
      ).toThrow(RangeError);
      expect(() =>
        normalizeEmbedSessionOpenRequest({ kind: "target", target: "" }),
      ).toThrow(RangeError);
    });

    it("resolves control params and sizing policies and rejects invalid bounds", () => {
      expect(resolveEmbedControlParams()).toEqual(DEFAULT_EMBED_CONTROL_PARAMS);
      expect(resolveEmbedControlParams(undefined)).toEqual({
        sizing: {
          mode: "auto-height",
          width: { kind: "fill" },
          minHeight: 120,
          maxHeight: 4096,
          initialHeight: 320,
        },
        displayMode: "inline",
        theme: "system",
        readOnly: false,
      });

      expect(
        resolveEmbedControlParams({
          sizing: { mode: "auto-height", minHeight: 200 },
          theme: "dark",
        }),
      ).toEqual({
        sizing: {
          mode: "auto-height",
          width: { kind: "fill" },
          minHeight: 200,
          maxHeight: 4096,
          initialHeight: 320,
        },
        displayMode: "inline",
        theme: "dark",
        readOnly: false,
      });

      const fixedParams = resolveEmbedControlParams({
        sizing: {
          mode: "fixed",
          height: 520,
          width: { kind: "fixed", px: 640 },
        },
        displayMode: "fullscreen",
        readOnly: true,
      });
      expect(fixedParams).toEqual({
        sizing: {
          mode: "fixed",
          width: { kind: "fixed", px: 640 },
          height: 520,
        },
        displayMode: "fullscreen",
        theme: "system",
        readOnly: true,
      });
      expect("minHeight" in fixedParams.sizing).toBe(false);
      expect("maxHeight" in fixedParams.sizing).toBe(false);
      expect("initialHeight" in fixedParams.sizing).toBe(false);

      // Default initialHeight clamps into custom [minHeight, maxHeight].
      expect(
        resolveEmbedSizingPolicy({ mode: "auto-height", maxHeight: 200 }),
      ).toEqual({
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 120,
        maxHeight: 200,
        initialHeight: 200,
      });
      expect(
        resolveEmbedSizingPolicy({ mode: "auto-height", minHeight: 400 }),
      ).toEqual({
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 400,
        maxHeight: 4096,
        initialHeight: 400,
      });

      // Invalid sizing bounds reject deterministically.
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: Number.NaN }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: -10 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "auto-height",
          minHeight: 500,
          maxHeight: 200,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "auto-height",
          initialHeight: Number.POSITIVE_INFINITY,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "fixed",
          height: 300,
          width: { kind: "fixed", px: 0 },
        }),
      ).toThrow(RangeError);
    });

    it("resolves limits, detach, and events requests with exact defaults and overrides", () => {
      const defaults = resolveEmbedLimitsConfig();
      expect(defaults).toEqual({
        maxEmbedDepth: 1,
        maxEmbedsPerParent: 4,
        ephemeralCleanupGraceMs: 1_500,
        httpMountTimeoutMs: 3_000,
        initHandshakeTimeoutMs: 8_000,
        eventPollTimeoutMs: 20_000,
        maxDiscreteEventsPerEmbed: 32,
        surfaceTokenTtlMs: 900_000,
        maxAutoHeightPx: 8_192,
      });

      const customLimits = resolveEmbedLimitsConfig({
        ephemeralCleanupGraceMs: 2_500,
        eventPollTimeoutMs: 5_000,
      });
      expect(customLimits.ephemeralCleanupGraceMs).toBe(2_500);
      expect(customLimits.eventPollTimeoutMs).toBe(5_000);
      expect(customLimits.maxAutoHeightPx).toBe(8_192);

      expect(
        resolveEmbedDetachRequest({ embedId: "emb_01" }, customLimits),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 2_500,
      });
      expect(
        resolveEmbedDetachRequest(
          { embedId: "emb_01", dirtyPolicy: "keep-detached", graceMs: 0 },
          customLimits,
        ),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "keep-detached",
        graceMs: 0,
      });
      expect(resolveEmbedDetachRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 1_500,
      });

      expect(
        resolveEmbedEventsRequest({ embedId: "emb_01" }, customLimits),
      ).toEqual({
        embedId: "emb_01",
        afterSeq: 0,
        timeoutMs: 5_000,
      });
      expect(
        resolveEmbedEventsRequest(
          { embedId: "emb_01", afterSeq: 7, timeoutMs: 1_000 },
          customLimits,
        ),
      ).toEqual({
        embedId: "emb_01",
        afterSeq: 7,
        timeoutMs: 1_000,
      });
      expect(resolveEmbedEventsRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        afterSeq: 0,
        timeoutMs: 20_000,
      });

      // Invalid limits and negative values reject.
      expect(() => resolveEmbedLimitsConfig({ maxEmbedDepth: -1 })).toThrow(
        RangeError,
      );
      expect(() => resolveEmbedLimitsConfig({ maxEmbedsPerParent: 0 })).toThrow(
        RangeError,
      );
      expect(() =>
        resolveEmbedDetachRequest({ embedId: "emb_01", graceMs: -1 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedEventsRequest({ embedId: "emb_01", afterSeq: -1 }),
      ).toThrow(RangeError);
    });
  },
);

describe(
  "TC-E21: createEmbeddedSessionHostBridge source verification, ui/initialize payload, and shallow diff",
  { tags: ["unit"] },
  () => {
    it("verifies event.source, responds to ui/initialize with full required hostContext, and diffs updates", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({ initialDark: true, initialWidth: 640 });
      const transport = createIdleTransport();
      const onReady = vi.fn();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle: makeMcpHandle({ prefersBorder: true }),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        controlParams: {
          theme: "system",
          displayMode: "inline",
          readOnly: true,
          sizing: { mode: "auto-height", maxHeight: 720 },
        },
        onReady,
      });

      expect(env.iframe.src).toBe(FRAME_URL);
      expect(env.attributes["sandbox"]).toBe("allow-scripts allow-forms");
      expect(env.attributes["referrerpolicy"]).toBe("no-referrer");
      expect(env.iframe.style.border).toBe("1px solid currentColor");
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();

      // Foreign iframe and malformed messages are strictly ignored.
      env.dispatchMessage(env.otherWindow, {
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      env.dispatchChildMessage(null);
      env.dispatchChildMessage({
        jsonrpc: "1.0",
        id: 2,
        method: "ui/initialize",
      });
      env.dispatchChildMessage({ jsonrpc: "2.0", id: 3 });
      expect(env.postedToChild).toHaveLength(0);
      expect(onReady).not.toHaveBeenCalled();

      // Unsupported protocolVersion receives -32602 JSON-RPC error.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: "bad-ver",
        method: "ui/initialize",
        params: { protocolVersion: "2024-01-01" },
      });
      expect(env.postedToChild).toHaveLength(1);
      expect(env.postedToChild[0]?.message).toMatchObject({
        jsonrpc: "2.0",
        id: "bad-ver",
        error: { code: -32602 },
      });

      // Valid ui/initialize receives full required EmbeddedHostContextPayload.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      expect(env.postedToChild).toHaveLength(2);
      const initReply = env.postedToChild[1]?.message as {
        jsonrpc: string;
        id: number;
        result: {
          protocolVersion: string;
          hostInfo: { name: string; version: string };
          hostContext: McpAppHostContext;
          hostCapabilities: Record<string, unknown>;
        };
      };
      expect(initReply).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: {
            name: "ipab-embedded-session-host",
            version: "0.1.0",
          },
          hostContext: {
            theme: "dark",
            displayMode: "inline",
            containerDimensions: { width: 640, maxHeight: 720 },
            ipab: { embedded: true, readOnly: true },
          },
          hostCapabilities: {
            serverTools: {},
            serverResources: {},
          },
        },
      });
      expect(
        "height" in (initReply.result.hostContext.containerDimensions ?? {}),
      ).toBe(false);
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(bridge.state.phase).toBe("ready");

      // Redundant ui/notifications/initialized does not duplicate onReady.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      expect(onReady).toHaveBeenCalledTimes(1);

      // Semantically identical update sends 0 host-context-changed notifications.
      const countBeforeNoop = env.postedToChild.length;
      bridge.updateControlParams({
        theme: "system",
        displayMode: "inline",
        readOnly: true,
        sizing: { mode: "auto-height", maxHeight: 720 },
      });
      expect(env.postedToChild).toHaveLength(countBeforeNoop);

      // Update displayMode + readOnly -> 1 notification.
      bridge.updateControlParams({
        displayMode: "fullscreen",
        readOnly: false,
      });
      expect(env.postedToChild).toHaveLength(countBeforeNoop + 1);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "dark",
          displayMode: "fullscreen",
          containerDimensions: { width: 640, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // System matchMedia switches to light -> 1 notification.
      env.setSystemDark(false);
      expect(env.postedToChild).toHaveLength(countBeforeNoop + 2);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "light",
          displayMode: "fullscreen",
          containerDimensions: { width: 640, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // ResizeObserver width change: <2px ignored; >=2px debounced 60ms.
      const countBeforeResize = env.postedToChild.length;
      env.triggerContainerResize(641);
      vi.advanceTimersByTime(100);
      expect(env.postedToChild).toHaveLength(countBeforeResize);

      env.triggerContainerResize(700);
      env.triggerContainerResize(760);
      vi.advanceTimersByTime(59);
      expect(env.postedToChild).toHaveLength(countBeforeResize);
      vi.advanceTimersByTime(1);
      expect(env.postedToChild).toHaveLength(countBeforeResize + 1);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "light",
          displayMode: "fullscreen",
          containerDimensions: { width: 760, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // Switch to fixed sizing -> containerDimensions uses { width, height } without maxHeight.
      bridge.updateControlParams({
        sizing: { mode: "fixed", height: 500 },
      });
      const fixedMsg = env.postedToChild.at(-1)?.message as {
        params: { containerDimensions: Record<string, unknown> };
      };
      expect(fixedMsg.params.containerDimensions).toEqual({
        width: 760,
        height: 500,
      });
      expect("maxHeight" in fixedMsg.params.containerDimensions).toBe(false);
      expect(env.iframe.style.height).toBe("500px");

      // Switch to fixed width -> uses fixed px width and ignores ResizeObserver updates.
      bridge.updateControlParams({
        sizing: {
          mode: "fixed",
          height: 500,
          width: { kind: "fixed", px: 480 },
        },
      });
      expect(bridge.controlParams.sizing).toEqual({
        mode: "fixed",
        height: 500,
        width: { kind: "fixed", px: 480 },
      });
      expect(bridge.hostContext.containerDimensions).toEqual({
        width: 480,
        height: 500,
      });
      expect(env.iframe.style.width).toBe("480px");
      const countAfterFixedWidth = env.postedToChild.length;
      env.triggerContainerResize(900);
      vi.advanceTimersByTime(100);
      expect(env.postedToChild).toHaveLength(countAfterFixedWidth);

      const beforeDispose = bridge.controlParams;
      bridge.dispose();
      const emergency = env.postedToChild.slice(countAfterFixedWidth);
      const emergencyId = emergency[0]?.message["id"];
      expect(emergencyId).toBeTypeOf("string");
      expect(emergency.map((entry) => entry.message)).toEqual([
        {
          jsonrpc: "2.0",
          id: emergencyId,
          method: "ui/resource-teardown",
          params: {},
        },
      ]);
      released(env);
      expect(vi.getTimerCount()).toBe(0);

      // Emergency disposal never waits for the ack or accepts more updates.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: emergencyId,
        result: {},
      });
      bridge.updateControlParams({ theme: "dark", displayMode: "pip" });
      env.triggerContainerResize(980);
      bridge.dispose();
      await vi.advanceTimersByTimeAsync(1000);
      expect(bridge.controlParams).toEqual(beforeDispose);
      expect(env.postedToChild.slice(countAfterFixedWidth)).toEqual(emergency);
      released(env);
    });

    it("captures pre-handshake ResizeObserver width and explicit theme without pushing premature notifications", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({ initialDark: true, initialWidth: 640 });
      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        controlParams: { theme: "light" },
      });

      // Pre-handshake width & param updates do not emit notifications before ui/initialize.
      env.triggerContainerResize(720);
      bridge.updateControlParams({ displayMode: "pip" });
      env.setSystemDark(false);
      expect(env.postedToChild).toHaveLength(0);

      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      });
      expect(env.postedToChild[0]?.message).toMatchObject({
        id: 1,
        result: {
          hostContext: {
            theme: "light",
            displayMode: "pip",
            containerDimensions: { width: 720, maxHeight: 4096 },
          },
        },
      });
      bridge.dispose();
    });
  },
);

describe(
  "TC-E22: auto-height validation, clamping, deadzone, debounce, zero oscillation, and fixed height lock",
  { tags: ["unit"] },
  () => {
    it("enforces auto-height bounds, deadzone, debounce, hard cap, and zero host-context feedback", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({
        initialWidth: 640,
        useClientWidthOnly: true,
      });
      const transport = createIdleTransport();
      const onSizeChanged = vi.fn();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        controlParams: {
          sizing: {
            mode: "auto-height",
            minHeight: 120,
            maxHeight: 1000,
            initialHeight: 320,
          },
        },
        onSizeChanged,
      });

      expect(env.iframe.style.height).toBe("320px");
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      });
      const countAfterInit = env.postedToChild.length;

      // Invalid heights are silently discarded.
      for (const badHeight of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -50,
        0,
        "400",
      ]) {
        env.dispatchChildMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { height: badHeight },
        });
      }
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("320px");
      expect(onSizeChanged).not.toHaveBeenCalled();

      // Below minHeight clamps to 120px.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 40 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("120px");
      expect(onSizeChanged).toHaveBeenLastCalledWith({
        width: 640,
        height: 120,
        applied: true,
      });

      // Above maxHeight clamps to 1000px.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/size-changed",
        params: { height: 5000, width: 640 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("1000px");

      // Rapid updates within 30ms coalesce into a single 50ms debounced write (480px).
      onSizeChanged.mockClear();
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 400 },
      });
      vi.advanceTimersByTime(15);
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 450 },
      });
      vi.advanceTimersByTime(15);
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 480 },
      });
      vi.advanceTimersByTime(49);
      expect(env.iframe.style.height).toBe("1000px");
      expect(onSizeChanged).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(env.iframe.style.height).toBe("480px");
      expect(onSizeChanged).toHaveBeenCalledTimes(1);
      expect(onSizeChanged).toHaveBeenCalledWith({
        width: 640,
        height: 480,
        applied: true,
      });

      // <2px deadzone (481.5px vs 480px) is ignored.
      onSizeChanged.mockClear();
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 481.5 },
      });
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("480px");
      expect(onSizeChanged).not.toHaveBeenCalled();

      // Zero oscillation: 0 host-context-changed messages sent during all auto-height updates.
      const hostContextNotifications = env.postedToChild
        .slice(countAfterInit)
        .filter(
          (entry) =>
            entry.message["method"] === "ui/notifications/host-context-changed",
        );
      expect(hostContextNotifications).toHaveLength(0);

      // Hard cap maxAutoHeightPx = 8192 enforced even if sizing.maxHeight > 8192.
      bridge.updateControlParams({
        sizing: { mode: "auto-height", maxHeight: 20_000 },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 15_000 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("8192px");
      bridge.dispose();
    });

    it("locks iframe height in fixed mode and reports diagnostic size-changed as applied:false", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const onSizeChanged = vi.fn();
      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        controlParams: {
          sizing: { mode: "fixed", height: 520 },
        },
        onSizeChanged,
      });

      expect(env.iframe.style.height).toBe("520px");
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 900 },
      });
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("520px");
      expect(onSizeChanged).toHaveBeenCalledWith({
        width: 640,
        height: 900,
        applied: false,
      });
      bridge.dispose();
    });
  },
);

describe(
  "TC-E23: RPC forwarding, event polling sync, error isolation, and clean disposal",
  { tags: ["unit"] },
  () => {
    it("routes tools and resources to the child but waits for the outer context ack", async () => {
      const outer = await connectOuter();
      const env = createBridgeEnv();
      const rpcSpy = vi.fn(
        (req: EmbedRpcRequest): Promise<EmbedRpcResponse> => {
          if (req.payload.id === 13) {
            return Promise.resolve({
              embedId: req.embedId,
              payload: {
                jsonrpc: "2.0",
                id: 13,
                error: {
                  code: -32003,
                  message:
                    "Embedded session is attached in read-only mode; mutating tool 'save' is blocked.",
                  data: { code: "EMBED_READ_ONLY" },
                },
              },
            });
          }
          if (req.payload.id === 14) {
            return Promise.reject(new Error("RPC transport failure"));
          }
          if (req.payload.id === 16) {
            return Promise.reject(new Error(""));
          }
          return Promise.resolve({
            embedId: req.embedId,
            payload: {
              jsonrpc: "2.0",
              id: req.payload.id ?? null,
              result: { echoedMethod: req.payload.method },
            },
          });
        },
      );

      let resolveFirstPoll!: (res: EmbedEventsResponse) => void;
      let resolveSecondPoll!: (res: EmbedEventsResponse) => void;
      const pollCalls: EmbedEventsSpec[] = [];
      let abortedCount = 0;

      const eventsSpy = vi.fn(
        (
          req: EmbedEventsSpec,
          options?: { readonly signal?: AbortSignal },
        ): Promise<EmbedEventsResponse> => {
          pollCalls.push(req);
          options?.signal?.addEventListener("abort", () => {
            abortedCount += 1;
          });
          if (pollCalls.length === 1) {
            return new Promise<EmbedEventsResponse>((resolve) => {
              resolveFirstPoll = resolve;
            });
          }
          return new Promise<EmbedEventsResponse>((resolve) => {
            resolveSecondPoll = resolve;
          });
        },
      );

      const onStatusChanged = vi.fn();
      const onClosed = vi.fn();
      const onError = vi.fn();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: outer.view,
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: { rpc: rpcSpy, events: eventsSpy },
        window: env.win,
        document: env.doc,
        onStatusChanged,
        onClosed,
        onError,
      });

      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });

      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "note_read", arguments: { id: "1" } },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "ui://note/state" },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "ui/update-model-context",
        params: { content: [{ type: "text", text: "summary" }] },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "save", arguments: {} },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "boom", arguments: {} },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 15,
        method: "ui/unknown",
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "empty_err", arguments: {} },
      });
      // Request-only methods without an id must not reach either destination.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/update-model-context",
        params: { content: [] },
      });

      await flushMicrotasks();

      expect(rpcSpy).toHaveBeenCalledTimes(5);
      const outerId = outer.sent[0]?.["id"];
      expect(["number", "string"]).toContain(typeof outerId);
      expect(outer.sent).toEqual([
        {
          jsonrpc: "2.0",
          id: outerId,
          method: update,
          params: context("summary"),
        },
      ]);
      expect(env.postedToChild.some(({ message: m }) => m["id"] === 12)).toBe(
        false,
      );
      outer.reply();
      await flushMicrotasks(16);
      expect(outer.sent).toHaveLength(1);
      for (const call of rpcSpy.mock.calls) {
        expect(call[0].embedId).toBe(handle.embedId);
      }

      const byId = new Map(
        env.postedToChild
          .filter((entry) => "id" in entry.message)
          .map((entry) => [entry.message["id"], entry.message]),
      );
      expect(byId.get(10)).toEqual({
        jsonrpc: "2.0",
        id: 10,
        result: { echoedMethod: "tools/call" },
      });
      expect(byId.get(11)).toEqual({
        jsonrpc: "2.0",
        id: 11,
        result: { echoedMethod: "resources/read" },
      });
      expect(byId.get(12)).toEqual({
        jsonrpc: "2.0",
        id: 12,
        result: {},
      });
      expect(byId.get(13)).toMatchObject({
        jsonrpc: "2.0",
        id: 13,
        error: {
          code: -32003,
          data: { code: "EMBED_READ_ONLY" },
        },
      });
      expect(byId.get(14)).toEqual({
        jsonrpc: "2.0",
        id: 14,
        error: {
          code: -32603,
          message: "RPC transport failure",
        },
      });
      expect(byId.get(15)).toMatchObject({
        jsonrpc: "2.0",
        id: 15,
        error: { code: -32601 },
      });
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "BRIDGE_RPC_ERROR",
          message: "RPC transport failure",
        }),
      );

      // First events batch: seq 5, dirty: true -> updates status, advances afterSeq to 5, notifies child.
      const dirtySnap = makeSnapshot({
        status: "active",
        dirty: true,
        retainedBundleCid: "bafyretained",
      });
      resolveFirstPoll({
        embedId: handle.embedId,
        seq: 5,
        snapshot: dirtySnap,
        events: [{ kind: "session-state", seq: 5, status: "active" }],
      });
      await flushMicrotasks();

      expect(onStatusChanged).toHaveBeenCalledWith(dirtySnap);
      expect(pollCalls).toHaveLength(2);
      expect(pollCalls[0]?.afterSeq).toBe(0);
      expect(pollCalls[1]?.afterSeq).toBe(5);
      const syncMsg = env.postedToChild.find(
        (entry) =>
          entry.message["method"] === "ui/notifications/session-state-changed",
      );
      expect(syncMsg?.message).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/notifications/session-state-changed",
        params: {
          sessionId: "s4",
          status: "active",
          seq: 5,
          snapshot: { retainedBundleCid: "bafyretained" },
        },
      });

      // Second events batch: terminal finished -> triggers onClosed and stops polling.
      const finishedSnap = makeSnapshot({ status: "finished" });
      resolveSecondPoll({
        embedId: handle.embedId,
        seq: 6,
        snapshot: finishedSnap,
        events: [{ kind: "session-state", seq: 6, status: "finished" }],
      });
      await flushMicrotasks();

      expect(onClosed).toHaveBeenCalledWith({
        embedId: handle.embedId,
        childSessionId: "s4",
        status: "finished",
        reason: null,
      });
      expect(pollCalls).toHaveLength(2);

      released(env);
      expect(
        env.postedToChild.filter(({ message: m }) => m["method"] === teardown),
      ).toHaveLength(1);
      // Dispose cleans up all listeners and observers cleanly.
      bridge.dispose();
      bridge.dispose(); // idempotent
      expect(abortedCount).toBeGreaterThanOrEqual(1);
      expect(env.getListenerCounts()).toEqual({
        message: 0,
        csp: 0,
        load: 0,
        error: 0,
        media: 0,
        resizeObserversConnected: 0,
      });
    });

    it("handles embed-revoked events and backs off cleanly on transient event poll errors", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const onError = vi.fn();
      const onClosed = vi.fn();
      let callIndex = 0;

      const transport: EmbeddedSessionTransport = {
        rpc: vi.fn(),
        events: vi.fn((req: EmbedEventsSpec) => {
          callIndex += 1;
          if (callIndex === 1) {
            return Promise.reject(new Error("temporary poll error"));
          }
          return Promise.resolve<EmbedEventsResponse>({
            embedId: req.embedId,
            seq: 2,
            snapshot: makeSnapshot({ status: "active" }),
            events: [
              {
                kind: "embed-revoked",
                seq: 2,
                reason: "Parent detached embed",
              },
            ],
          });
        }),
      };

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        onError,
        onClosed,
      });

      await flushMicrotasks();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "BRIDGE_EVENTS_ERROR",
          message: "temporary poll error",
        }),
      );
      expect(callIndex).toBe(1);

      vi.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(callIndex).toBe(2);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "EMBED_REVOKED",
          message: "Parent detached embed",
        }),
      );
      expect(onClosed).toHaveBeenCalledTimes(1);

      released(env);
      bridge.dispose();
    });

    it("stops event polling immediately on terminal EMBED_REVOKED and EMBED_FORBIDDEN rejections", async () => {
      vi.useFakeTimers();

      for (const code of ["EMBED_REVOKED", "EMBED_FORBIDDEN"] as const) {
        const env = createBridgeEnv();
        const onError = vi.fn();
        const onClosed = vi.fn();
        const handle = makeMcpHandle();
        const terminalError = Object.assign(
          new Error(`Terminal embed error: ${code}`),
          { code },
        );

        const eventsSpy = vi.fn(() => Promise.reject(terminalError));
        const bridge = createEmbeddedSessionHostBridge({
          parentView: (await connectOuter()).view,
          handle,
          iframe: env.iframe,
          container: env.container,
          transport: {
            rpc: vi.fn(),
            events: eventsSpy,
          },
          window: env.win,
          document: env.doc,
          onError,
          onClosed,
        });

        await flushMicrotasks();

        expect(eventsSpy).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({
            code,
            message: `Terminal embed error: ${code}`,
            cause: terminalError,
          }),
        );
        expect(onClosed).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledWith({
          embedId: handle.embedId,
          childSessionId: handle.childSessionId,
          status: handle.status,
          reason: null,
        });

        // Verify zero retry calls after advancing timers by 5,000ms.
        vi.advanceTimersByTime(5_000);
        await flushMicrotasks();

        expect(eventsSpy).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledTimes(1);

        released(env);
        bridge.dispose();
      }
    });
  },
);

describe(
  "TC-E24: HTTP-only degraded state machine (CSP vs 3s mount timeout vs 8s init timeout, web-app/none, crash isolation)",
  { tags: ["unit"] },
  () => {
    it("Branch A: transitions to blocked-by-host-csp on matching securitypolicyviolation and ignores unrelated CSP", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const states: EmbeddedSessionFrameState[] = [];
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        generation: 3,
        onStateChange: (s) => states.push(s),
      });

      expect(bridge.state).toEqual({
        phase: "mounting-http",
        generation: 3,
        handle,
        frameUrl: FRAME_URL,
      });

      // Unrelated CSP violations (wrong directive, empty URI, or external non-loopback URI) are ignored.
      env.dispatchCspViolation({
        effectiveDirective: "img-src",
        blockedURI: FRAME_URL,
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "",
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "https://external.example.com/widget",
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "not-a-valid-uri",
      });
      expect(bridge.state.phase).toBe("mounting-http");

      // Matching frame-src + frameUrl at 500ms transitions directly to blocked-by-host-csp.
      vi.advanceTimersByTime(500);
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: FRAME_URL,
      });

      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 3,
        handle,
        reason: {
          kind: "blocked-by-host-csp",
          violatedDirective: "frame-src",
          blockedUri: FRAME_URL,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();

      // Advancing past 3000ms does not overwrite the CSP diagnosis with mount-timeout.
      vi.advanceTimersByTime(10_000);
      expect(bridge.state.phase).toBe("degraded");
      if (bridge.state.phase === "degraded") {
        expect(bridge.state.reason.kind).toBe("blocked-by-host-csp");
      }
      expect(states.map((s) => s.phase)).toEqual(["mounting-http", "degraded"]);
      released(env);
      bridge.dispose();

      // Also supports violatedDirective fallback + loopback localhost blockedURI.
      const env2 = createBridgeEnv();
      const bridge2 = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle,
        iframe: env2.iframe,
        container: env2.container,
        transport: createIdleTransport(),
        window: env2.win,
        document: env2.doc,
      });
      env2.dispatchCspViolation({
        violatedDirective: "child-src 'none'",
        blockedURI: "http://localhost:43210/ui/r/other",
      });
      expect(bridge2.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "blocked-by-host-csp",
          violatedDirective: "child-src 'none'",
          blockedUri: "http://localhost:43210/ui/r/other",
        },
      });
      bridge2.dispose();
    });

    it("Branch B: degrades to mount-timeout after 3000ms without claiming CSP block", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
      });

      vi.advanceTimersByTime(2_999);
      expect(bridge.state.phase).toBe("mounting-http");

      vi.advanceTimersByTime(1);
      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "mount-timeout",
          elapsedMs: 3_000,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      released(env);
      bridge.dispose();
    });

    it("Branch C: transitions to initializing on load and degrades to init-timeout after 8000ms", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
      });

      vi.advanceTimersByTime(200);
      env.dispatchIframeLoad();
      expect(bridge.state).toEqual({
        phase: "initializing",
        generation: 1,
        handle,
      });

      // 3000ms mount timer was cleared; at +7999ms still initializing.
      vi.advanceTimersByTime(7_999);
      expect(bridge.state.phase).toBe("initializing");

      // At +8000ms after load -> init-timeout.
      vi.advanceTimersByTime(1);
      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "init-timeout",
          elapsedMs: 8_000,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      released(env);
      bridge.dispose();
    });

    it("Branch D: transitions to child-crashed on crashed event and isolates iframe load errors", async () => {
      const env = createBridgeEnv();
      const handle = makeMcpHandle();
      const onError = vi.fn();
      const onClosed = vi.fn();
      const crashReason = {
        code: "app_exit_nonzero" as const,
        source: "app_exit" as const,
        observedAt: "2026-12-14T15:01:00.000Z",
        exitCode: 1,
        signal: null,
      };

      const transport: EmbeddedSessionTransport = {
        rpc: vi.fn(),
        events: vi.fn((req: EmbedEventsSpec) =>
          Promise.resolve<EmbedEventsResponse>({
            embedId: req.embedId,
            seq: 9,
            snapshot: makeSnapshot({
              status: "crashed",
              reason: crashReason,
            }),
            events: [{ kind: "session-state", seq: 9, status: "crashed" }],
          }),
        ),
      };

      const bridge = createEmbeddedSessionHostBridge({
        parentView: (await connectOuter()).view,
        handle,
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        onError,
        onClosed,
      });

      env.dispatchIframeError();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "IFRAME_LOAD_ERROR",
          message: "Embedded session iframe failed to load.",
        }),
      );

      await flushMicrotasks();

      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "child-crashed",
          status: "crashed",
          reason: crashReason,
        },
      });
      expect(onClosed).toHaveBeenCalledWith({
        embedId: handle.embedId,
        childSessionId: "s4",
        status: "crashed",
        reason: crashReason,
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      released(env);
      bridge.dispose();
    });

    it("degrades immediately without mounting iframe for web-app and none handles", async () => {
      const { view: parentView } = await connectOuter();
      const env = createBridgeEnv();
      const transport = createIdleTransport();

      const webHandle: EmbedWebAppSessionHandle = {
        uiKind: "web-app",
        embedId: "emb_web",
        childSessionId: "s8",
        attachMode: "attach",
        status: "active",
        readOnly: false,
        webUrl: WEB_URL,
      };
      const webStates: EmbeddedSessionFrameState[] = [];
      const webBridge = createEmbeddedSessionHostBridge({
        handle: webHandle,
        onStateChange: (s) => webStates.push(s),
      });

      expect(webBridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle: webHandle,
        reason: { kind: "web-app-only", webUrl: WEB_URL },
      });
      expect(webStates).toHaveLength(1);
      expect(env.iframe.src).toBe("");
      expect(transport.events).not.toHaveBeenCalled();
      webBridge.updateControlParams({ theme: "dark" });
      expect(webBridge.hostContext.theme).toBe("dark");
      expect(webBridge.notifyToolInput({ arguments: {} })).toBe(false);
      await webBridge.teardown();
      webBridge.dispose();

      const headlessHandle: EmbedHeadlessSessionHandle = {
        uiKind: "none",
        embedId: "emb_none",
        childSessionId: "s9",
        attachMode: "attach",
        status: "active",
        readOnly: true,
      };
      const noneBridge = createEmbeddedSessionHostBridge({
        handle: headlessHandle,
      });
      expect(noneBridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle: headlessHandle,
        reason: { kind: "no-ui" },
      });
      expect(noneBridge.controlParams.readOnly).toBe(true);
      await noneBridge.teardown();
      noneBridge.dispose();
      expectTypeOf<{
        handle: EmbedHeadlessSessionHandle;
        parentView: McpAppViewClient;
      }>().not.toExtend<CreateEmbeddedSessionHostBridgeOptions>();
      expectTypeOf<{
        handle: EmbedWebAppSessionHandle;
        allowMessages: true;
      }>().not.toExtend<CreateEmbeddedSessionHostBridgeOptions>();

      // Missing iframe or window for mcp-app throws a clear error.
      expect(() =>
        // @ts-expect-error MCP requires an iframe.
        createEmbeddedSessionHostBridge({
          parentView,
          handle: makeMcpHandle(),
          transport,
          window: env.win,
        }),
      ).toThrow(/requires an iframe/);
      expect(() =>
        createEmbeddedSessionHostBridge({
          parentView,
          handle: makeMcpHandle(),
          iframe: env.iframe,
          transport,
        }),
      ).toThrow(/requires a browser window/);
    });
  },
);

describe(
  "TC-E25: browser purity and legacy EmbeddedView @deprecated annotations",
  { tags: ["unit"] },
  () => {
    it("emits zero node:* or server SDK runtime imports from embedded-session modules", async () => {
      for (const relPath of [
        "src/embedded-session-types.ts",
        "src/embedded-session-host.ts",
        "src/view.ts",
      ]) {
        const source = await readFile(resolve(packageRoot, relPath), "utf8");
        const runtime = transpileModule(source, {
          compilerOptions: { module: ModuleKind.ESNext },
        }).outputText;
        expect(runtime).not.toMatch(/from\s+["']node:/);
        expect(runtime).not.toMatch(/from\s+["']@ipab\//);
        expect(runtime).not.toMatch(/from\s+["']@modelcontextprotocol\//);
        expect(runtime).not.toMatch(/from\s+["']zod["']/);
      }
      // Verify zero srcdoc references in embedded-session-host.ts or embedded-session-types.ts
      const hostSource = await readFile(
        resolve(packageRoot, "src/embedded-session-host.ts"),
        "utf8",
      );
      const typesSource = await readFile(
        resolve(packageRoot, "src/embedded-session-types.ts"),
        "utf8",
      );
      expect(hostSource).not.toMatch(/\bsrcdoc\b/i);
      expect(typesSource).not.toMatch(/\bsrcdoc\b/i);
      expect(typesSource).not.toMatch(/\bfetchHtml\b/i);
    });

    it("marks legacy single-file srcdoc EmbeddedView exports @deprecated in JSDoc", async () => {
      const serverSource = await readFile(
        resolve(packageRoot, "src/embedded-view.ts"),
        "utf8",
      );
      const hostSource = await readFile(
        resolve(packageRoot, "src/embedded-view-host.ts"),
        "utf8",
      );

      for (const symbol of [
        "EMBEDDED_VIEW_PROTOCOL",
        "createEmbeddedViewRegistry",
        "createEmbeddedViewTool",
        "injectEmbeddedViewCsp",
        "wrapEmbeddedViewModule",
      ]) {
        expect(serverSource).toMatch(
          new RegExp(
            `@deprecated[\\s\\S]{0,220}export\\s+(?:const|function)\\s+${symbol}\\b`,
          ),
        );
      }

      for (const symbol of [
        "EMBEDDED_VIEW_PROTOCOL",
        "detectEmbeddedViewSupport",
        "createEmbeddedViewHost",
        "connectEmbeddedView",
      ]) {
        expect(hostSource).toMatch(
          new RegExp(
            `@deprecated[\\s\\S]{0,220}export\\s+(?:const|function)\\s+${symbol}\\b`,
          ),
        );
      }
    });
  },
);

describe(
  "TC-12: EmbedDetachDirtyPolicy decoupling validation",
  { tags: ["unit"] },
  () => {
    it('restricts EmbedDetachDirtyPolicy to "negotiate-close" | "keep-detached" and rejects "save"/"discard"', () => {
      expectTypeOf<EmbedDetachDirtyPolicy>().toEqualTypeOf<
        "negotiate-close" | "keep-detached"
      >();

      expect(resolveEmbedDetachRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: DEFAULT_EMBED_LIMITS_CONFIG.ephemeralCleanupGraceMs,
      });

      expect(
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "negotiate-close",
          graceMs: 0,
        }),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 0,
      });

      expect(
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "keep-detached",
          graceMs: 0,
        }),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "keep-detached",
        graceMs: 0,
      });

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "save" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "save" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(/negotiate-close/);

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "discard" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "discard" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(/negotiate-close/);

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "invalid-policy" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
    });
  },
);
