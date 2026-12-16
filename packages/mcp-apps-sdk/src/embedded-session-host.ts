import {
  EMBEDDED_SESSION_HOST_INFO,
  resolveEmbedControlParams,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  type EmbedAutoHeightSizingPolicy,
  type EmbedContainerDimensions,
  type EmbedControlParams,
  type EmbedControlParamsInput,
  type EmbedErrorCode,
  type EmbedEventsResponse,
  type EmbedEventsSpec,
  type EmbedDisplayMode,
  type EmbedHeadlessSessionHandle,
  type EmbedWebAppSessionHandle,
  type EmbedLimitsConfig,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionHandle,
  type EmbedSessionSnapshot,
  type EmbedSessionStatus,
  type EmbedSessionStatusReason,
  type EmbedSizingPolicy,
  type EmbeddedContainerDimensionsWire,
  type EmbeddedHostContextPayload,
  type EmbeddedSessionFrameState,
} from "./embedded-session-types.js";
import type {
  McpAppMessageEventLike,
  McpAppToolCallResult,
  McpAppViewClient,
} from "./view.js";
import type { LoggingLevel } from "@modelcontextprotocol/sdk/types.js";
import {
  isRecord,
  isText,
  McpAppRpcError,
  viewContexts,
} from "./view-context.js";
import {
  createToolNotifications,
  createTeardown,
} from "./embedded-lifecycle.js";

const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
const WIDTH_DEBOUNCE_MS = 60;
const SIZE_CHANGED_DEBOUNCE_MS = 50;
const RESIZE_DEADZONE_PX = 2;
const EVENT_POLL_RETRY_BACKOFF_MS = 500;
const DARK_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";

const LOG_LEVELS: ReadonlySet<string> = new Set([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

function isDisplayMode(mode: unknown): mode is EmbedDisplayMode {
  return mode === "inline" || mode === "pip" || mode === "fullscreen";
}

export interface EmbeddedSessionTransport {
  rpc(
    this: void,
    request: EmbedRpcRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedRpcResponse>;
  events(
    this: void,
    request: EmbedEventsSpec,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedEventsResponse>;
}

export interface EmbeddedSessionIframeContentWindowLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface EmbeddedSessionIframeStyleLike {
  width: string;
  height: string;
  border: string;
  display: string;
}

export interface EmbeddedSessionIframeLike {
  readonly contentWindow: EmbeddedSessionIframeContentWindowLike | null;
  readonly style: EmbeddedSessionIframeStyleLike;
  src: string;
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  addEventListener(type: "load" | "error", listener: () => void): void;
  removeEventListener(type: "load" | "error", listener: () => void): void;
  remove?(): void;
}

export interface EmbeddedSessionContainerLike {
  readonly clientWidth?: number;
  getBoundingClientRect?(): {
    readonly width: number;
    readonly height?: number;
  };
}

export interface EmbeddedSessionMediaQueryListLike {
  readonly matches: boolean;
  addEventListener?(
    type: "change",
    listener: (event: { readonly matches: boolean }) => void,
  ): void;
  removeEventListener?(
    type: "change",
    listener: (event: { readonly matches: boolean }) => void,
  ): void;
}

export interface EmbeddedSessionResizeObserverEntryLike {
  readonly contentRect?: {
    readonly width: number;
    readonly height?: number;
  };
}

export interface EmbeddedSessionResizeObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

export type EmbeddedSessionResizeObserverConstructorLike = new (
  callback: (
    entries: readonly EmbeddedSessionResizeObserverEntryLike[],
  ) => void,
) => EmbeddedSessionResizeObserverLike;

export interface EmbeddedSessionSecurityPolicyViolationEventLike {
  readonly effectiveDirective?: string;
  readonly violatedDirective?: string;
  readonly blockedURI?: string;
}

export interface EmbeddedSessionWindowLike {
  addEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  readonly matchMedia?: (query: string) => EmbeddedSessionMediaQueryListLike;
  readonly ResizeObserver?: EmbeddedSessionResizeObserverConstructorLike;
}

export interface EmbeddedSessionDocumentLike {
  addEventListener(
    type: "securitypolicyviolation",
    listener: (event: EmbeddedSessionSecurityPolicyViolationEventLike) => void,
  ): void;
  removeEventListener(
    type: "securitypolicyviolation",
    listener: (event: EmbeddedSessionSecurityPolicyViolationEventLike) => void,
  ): void;
}

export interface EmbeddedSessionReadyEvent {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly viewUri: string;
}

export interface EmbeddedSessionSizeChangedEvent {
  readonly width: number;
  readonly height: number;
  readonly applied: boolean;
}

export interface EmbeddedSessionClosedEvent {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly status: EmbedSessionStatus;
  readonly reason: EmbedSessionStatusReason | null;
}

export type EmbeddedSessionBridgeErrorCode =
  | EmbedErrorCode
  | "BRIDGE_RPC_ERROR"
  | "BRIDGE_EVENTS_ERROR"
  | "IFRAME_LOAD_ERROR";

export interface EmbeddedSessionBridgeError {
  readonly code: EmbeddedSessionBridgeErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

type MaybePromise<T> = T | Promise<T>;

interface BridgeOptions {
  readonly container?: EmbeddedSessionContainerLike | null;
  readonly controlParams?: EmbedControlParamsInput;
  readonly limits?: Partial<EmbedLimitsConfig>;
  readonly generation?: number;
  readonly window?: EmbeddedSessionWindowLike;
  readonly document?: EmbeddedSessionDocumentLike;
  readonly ResizeObserver?: EmbeddedSessionResizeObserverConstructorLike;
  readonly onStateChange?: (state: EmbeddedSessionFrameState) => void;
  readonly onReady?: (event: EmbeddedSessionReadyEvent) => void;
  readonly onSizeChanged?: (event: EmbeddedSessionSizeChangedEvent) => void;
  readonly onStatusChanged?: (snapshot: EmbedSessionSnapshot) => void;
  readonly onClosed?: (event: EmbeddedSessionClosedEvent) => void;
  readonly onError?: (error: EmbeddedSessionBridgeError) => void;
}

interface McpBridgeOptions extends BridgeOptions {
  readonly handle: EmbedMcpAppSessionHandle;
  readonly iframe: EmbeddedSessionIframeLike;
  readonly transport: EmbeddedSessionTransport;
  readonly parentView: McpAppViewClient;
  readonly allowMessages?: boolean;
  readonly teardownTimeoutMs?: number;
  readonly onLog?: (params: {
    level: LoggingLevel;
    logger?: string;
    data: unknown;
  }) => MaybePromise<void>;
  readonly openLink?: (url: string) => MaybePromise<boolean>;
  readonly availableDisplayModes?: readonly EmbedDisplayMode[];
  readonly requestDisplayMode?: (
    mode: EmbedDisplayMode,
  ) => MaybePromise<EmbedDisplayMode>;
}

export type CreateEmbeddedSessionHostBridgeOptions =
  | McpBridgeOptions
  | (BridgeOptions & {
      readonly handle: EmbedWebAppSessionHandle | EmbedHeadlessSessionHandle;
      readonly parentView?: never;
      readonly allowMessages?: never;
    });

function isMcpBridge(
  options: CreateEmbeddedSessionHostBridgeOptions,
): options is McpBridgeOptions {
  return options.handle.uiKind === "mcp-app";
}

export interface EmbeddedSessionHostBridge {
  readonly state: EmbeddedSessionFrameState;
  readonly controlParams: EmbedControlParams;
  readonly hostContext: EmbeddedHostContextPayload;
  updateControlParams(input: EmbedControlParamsInput): void;
  notifyToolInputPartial(params: {
    arguments: Record<string, unknown>;
  }): boolean;
  notifyToolInput(params: { arguments: Record<string, unknown> }): boolean;
  notifyToolResult(result: McpAppToolCallResult): boolean;
  notifyToolCancelled(params: { reason?: string }): boolean;
  teardown(reason?: string): Promise<void>;
  dispose(): void;
}

type TerminalEventErrorCode = "EMBED_REVOKED" | "EMBED_FORBIDDEN";

function isTerminalEventErrorCode(
  value: unknown,
): value is TerminalEventErrorCode {
  return value === "EMBED_REVOKED" || value === "EMBED_FORBIDDEN";
}

function extractTerminalEventErrorCode(
  error: unknown,
): TerminalEventErrorCode | null {
  if (isRecord(error)) {
    if (isTerminalEventErrorCode(error["code"])) {
      return error["code"];
    }
    const data = error["data"];
    if (isRecord(data) && isTerminalEventErrorCode(data["code"])) {
      return data["code"];
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : isRecord(error) && typeof error["message"] === "string"
        ? error["message"]
        : typeof error === "string"
          ? error
          : "";
  if (message.includes("EMBED_REVOKED")) {
    return "EMBED_REVOKED";
  }
  if (message.includes("EMBED_FORBIDDEN")) {
    return "EMBED_FORBIDDEN";
  }
  return null;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (
    isRecord(error) &&
    typeof error["message"] === "string" &&
    error["message"].length > 0
  ) {
    return error["message"];
  }
  return "Embedded session bridge error";
}

function isTerminalStatus(status: EmbedSessionStatus): boolean {
  return (
    status === "finished" || status === "interrupted" || status === "crashed"
  );
}

function isLoopbackUri(uri: string): boolean {
  try {
    const host = new URL(uri).hostname.toLowerCase();
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

function matchesFrameCspDirective(directive: string): boolean {
  const token = directive.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return (
    token === "frame-src" || token === "child-src" || token === "default-src"
  );
}

function matchesFrameCspUri(blockedUri: string, frameUrl: string): boolean {
  const trimmed = blockedUri.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (
    trimmed === frameUrl ||
    frameUrl.startsWith(trimmed) ||
    trimmed.startsWith(frameUrl)
  ) {
    return true;
  }
  return isLoopbackUri(trimmed);
}

function clampAutoHeight(
  height: number,
  sizing: EmbedAutoHeightSizingPolicy,
  limits: EmbedLimitsConfig,
): number {
  const effectiveMax = Math.min(sizing.maxHeight, limits.maxAutoHeightPx);
  const effectiveMin = Math.min(sizing.minHeight, effectiveMax);
  return Math.min(effectiveMax, Math.max(effectiveMin, height));
}

function measureContainerWidth(
  container: EmbeddedSessionContainerLike | null | undefined,
): number | null {
  if (!container) return null;
  if (typeof container.getBoundingClientRect === "function") {
    const rectWidth = container.getBoundingClientRect().width;
    if (
      typeof rectWidth === "number" &&
      Number.isFinite(rectWidth) &&
      rectWidth > 0
    ) {
      return rectWidth;
    }
  }
  if (
    typeof container.clientWidth === "number" &&
    Number.isFinite(container.clientWidth) &&
    container.clientWidth > 0
  ) {
    return container.clientWidth;
  }
  return null;
}

function buildContainerDimensions(
  sizing: EmbedSizingPolicy,
  measuredWidth: number,
): EmbedContainerDimensions {
  const width = sizing.width.kind === "fixed" ? sizing.width.px : measuredWidth;
  if (sizing.mode === "fixed") {
    return {
      mode: "fixed",
      width,
      height: sizing.height,
    };
  }
  return {
    mode: "auto-height",
    width,
    maxHeight: sizing.maxHeight,
  };
}

function toWireContainerDimensions(
  dims: EmbedContainerDimensions,
): EmbeddedContainerDimensionsWire {
  if (dims.mode === "fixed") {
    return { width: dims.width, height: dims.height };
  }
  return { width: dims.width, maxHeight: dims.maxHeight };
}

function hostContextsEqual(
  a: EmbeddedHostContextPayload,
  b: EmbeddedHostContextPayload,
): boolean {
  if (
    a.theme !== b.theme ||
    a.displayMode !== b.displayMode ||
    a.ipab.readOnly !== b.ipab.readOnly
  ) {
    return false;
  }
  const ad = a.containerDimensions;
  const bd = b.containerDimensions;
  if (ad.width !== bd.width) {
    return false;
  }
  if ("height" in ad && "height" in bd) {
    return ad.height === bd.height;
  }
  if ("maxHeight" in ad && "maxHeight" in bd) {
    return ad.maxHeight === bd.maxHeight;
  }
  return false;
}

function resolveInitialControlParams(
  handle: EmbedSessionHandle,
  input?: EmbedControlParamsInput,
): EmbedControlParams {
  if (input === undefined) {
    return resolveEmbedControlParams({ readOnly: handle.readOnly });
  }
  return resolveEmbedControlParams({
    ...input,
    readOnly: input.readOnly ?? handle.readOnly,
  });
}

function mergeControlParams(
  current: EmbedControlParams,
  input: EmbedControlParamsInput,
): EmbedControlParams {
  return resolveEmbedControlParams({
    sizing: input.sizing ?? current.sizing,
    displayMode: input.displayMode ?? current.displayMode,
    theme: input.theme ?? current.theme,
    readOnly: input.readOnly ?? current.readOnly,
  });
}

export function createEmbeddedSessionHostBridge(
  input: CreateEmbeddedSessionHostBridgeOptions,
): EmbeddedSessionHostBridge {
  // The owner may reuse its options object for another attachment.
  const options = { ...input };
  let availableDisplayModes: readonly EmbedDisplayMode[] | undefined;
  const globals = globalThis as unknown as {
    readonly window?: EmbeddedSessionWindowLike;
    readonly document?: EmbeddedSessionDocumentLike;
    readonly ResizeObserver?: EmbeddedSessionResizeObserverConstructorLike;
  };
  const limits = resolveEmbedLimitsConfig(options.limits);
  const generation = options.generation ?? 1;
  let currentParams = resolveInitialControlParams(
    options.handle,
    options.controlParams,
  );
  const resolvedWin = options.window ?? globals.window;
  const resolvedDoc = options.document ?? globals.document;

  let systemPrefersDark = false;
  let mediaQueryList: EmbeddedSessionMediaQueryListLike | null = null;
  if (resolvedWin && typeof resolvedWin.matchMedia === "function") {
    mediaQueryList = resolvedWin.matchMedia(DARK_COLOR_SCHEME_QUERY);
    systemPrefersDark = mediaQueryList.matches;
  }

  let measuredWidth = measureContainerWidth(options.container) ?? 0;

  function computeHostContext(): EmbeddedHostContextPayload {
    const theme: "light" | "dark" =
      currentParams.theme === "system"
        ? systemPrefersDark
          ? "dark"
          : "light"
        : currentParams.theme;
    const dims = buildContainerDimensions(currentParams.sizing, measuredWidth);
    return {
      theme,
      displayMode: currentParams.displayMode,
      ...(availableDisplayModes && { availableDisplayModes }),
      containerDimensions: toWireContainerDimensions(dims),
      ipab: {
        embedded: true,
        readOnly: currentParams.readOnly,
      },
    };
  }

  let currentHostContext = computeHostContext();

  if (!isMcpBridge(options)) {
    const handle = Object.freeze({ ...options.handle });
    const degradedState: EmbeddedSessionFrameState =
      handle.uiKind === "web-app"
        ? {
            phase: "degraded",
            generation,
            handle,
            reason: {
              kind: "web-app-only",
              webUrl: handle.webUrl,
            },
          }
        : {
            phase: "degraded",
            generation,
            handle,
            reason: { kind: "no-ui" },
          };
    options.onStateChange?.(degradedState);
    return {
      get state() {
        return degradedState;
      },
      get controlParams() {
        return currentParams;
      },
      get hostContext() {
        return currentHostContext;
      },
      updateControlParams(input: EmbedControlParamsInput): void {
        currentParams = mergeControlParams(currentParams, input);
        currentHostContext = computeHostContext();
      },
      ...createToolNotifications(() => false),
      teardown: () => Promise.resolve(),
      dispose() {},
    };
  }

  const context = viewContexts.get(options.parentView);
  if (!context || options.parentView.closed)
    throw new TypeError("Embedded MCP sessions require a live parentView");
  if (!resolvedWin) {
    throw new Error(
      "Embedded session host bridge requires a browser window for mcp-app handles.",
    );
  }
  const win: EmbeddedSessionWindowLike = resolvedWin;
  const mcp = options;
  const { rpc, events } = mcp.transport;
  if (!isRecord(options.iframe)) {
    throw new Error(
      "Embedded session host bridge requires an iframe for mcp-app handles.",
    );
  }
  const iframe = options.iframe;
  const timeoutMs = mcp.teardownTimeoutMs ?? 1000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647
  )
    throw new RangeError("Invalid teardownTimeoutMs");
  const hostModes = mcp.availableDisplayModes?.slice();
  if (
    Boolean(hostModes) !== Boolean(mcp.requestDisplayMode) ||
    (hostModes &&
      (!hostModes.every(isDisplayMode) ||
        !hostModes.includes(currentParams.displayMode)))
  )
    throw new TypeError(
      "Display mode policy must include the current mode and a handler",
    );
  availableDisplayModes = hostModes;
  currentHostContext = computeHostContext();
  let modeRevision = 0;
  let appModes: EmbedDisplayMode[] | undefined;

  const mcpHandle = Object.freeze({ ...mcp.handle });
  const abortController = new AbortController();

  let disposed = false;
  let initialized = false;
  let initializedWindow: EmbeddedSessionIframeContentWindowLike | null = null;
  let readyEmitted = false;
  let closedEmitted = false;
  let eventLoopStopped = false;
  let lastSnapshot: EmbedSessionSnapshot | null = null;
  const isEventLoopStopped = (): boolean =>
    disposed || eventLoopStopped || abortController.signal.aborted;
  let lastSentHostContext: EmbeddedHostContextPayload | null = null;
  let appliedHeightPx =
    currentParams.sizing.mode === "fixed"
      ? currentParams.sizing.height
      : clampAutoHeight(
          currentParams.sizing.initialHeight,
          currentParams.sizing,
          limits,
        );

  let httpMountTimer: ReturnType<typeof setTimeout> | undefined;
  let initHandshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let sizeChangedTimer: ReturnType<typeof setTimeout> | undefined;
  let widthDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let eventRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveEventRetry: (() => void) | undefined;
  let pendingAutoHeight: number | null = null;
  let pendingAutoWidth: number | null = null;
  let pendingMeasuredWidth: number | null = null;
  let resizeObserver: EmbeddedSessionResizeObserverLike | null = null;

  let currentState: EmbeddedSessionFrameState = {
    phase: "mounting-http",
    generation,
    handle: mcpHandle,
    frameUrl: mcpHandle.frameUrl,
  };

  function setState(next: EmbeddedSessionFrameState): void {
    currentState = next;
    options.onStateChange?.(next);
  }

  function clearHttpMountTimer(): void {
    if (httpMountTimer !== undefined) {
      clearTimeout(httpMountTimer);
      httpMountTimer = undefined;
    }
  }

  function clearInitHandshakeTimer(): void {
    if (initHandshakeTimer !== undefined) {
      clearTimeout(initHandshakeTimer);
      initHandshakeTimer = undefined;
    }
  }

  function clearSizeChangedTimer(): void {
    if (sizeChangedTimer !== undefined) {
      clearTimeout(sizeChangedTimer);
      sizeChangedTimer = undefined;
    }
  }

  function clearWidthDebounceTimer(): void {
    if (widthDebounceTimer !== undefined) {
      clearTimeout(widthDebounceTimer);
      widthDebounceTimer = undefined;
    }
  }

  function clearEventRetryTimer(): void {
    if (eventRetryTimer !== undefined) {
      clearTimeout(eventRetryTimer);
      eventRetryTimer = undefined;
    }
    if (resolveEventRetry !== undefined) {
      const done = resolveEventRetry;
      resolveEventRetry = undefined;
      done();
    }
  }

  function stopEventLoop(): void {
    eventLoopStopped = true;
    clearEventRetryTimer();
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  }

  function postToChild(message: unknown): boolean {
    if (disposed) return false;
    const targetWindow = iframe.contentWindow;
    if (!targetWindow || (initialized && targetWindow !== initializedWindow))
      return false;
    try {
      targetWindow.postMessage(message, "*");
      return true;
    } catch {
      return false;
    }
  }

  function applyIframeSizingStyles(): void {
    if (currentParams.sizing.width.kind === "fixed") {
      iframe.style.width = `${String(currentParams.sizing.width.px)}px`;
    } else {
      iframe.style.width = "100%";
    }

    if (currentParams.sizing.mode === "fixed") {
      clearSizeChangedTimer();
      pendingAutoHeight = null;
      pendingAutoWidth = null;
      appliedHeightPx = currentParams.sizing.height;
      iframe.style.height = `${String(appliedHeightPx)}px`;
    } else {
      appliedHeightPx = clampAutoHeight(
        appliedHeightPx,
        currentParams.sizing,
        limits,
      );
      iframe.style.height = `${String(appliedHeightPx)}px`;
    }
  }

  function pushHostContextIfChanged(): void {
    currentHostContext = computeHostContext();
    if (!initialized || disposed) {
      return;
    }
    if (
      lastSentHostContext !== null &&
      hostContextsEqual(lastSentHostContext, currentHostContext)
    ) {
      return;
    }
    const modeOnly =
      lastSentHostContext &&
      lastSentHostContext.displayMode !== currentHostContext.displayMode &&
      hostContextsEqual(
        { ...lastSentHostContext, displayMode: currentHostContext.displayMode },
        currentHostContext,
      );
    lastSentHostContext = currentHostContext;
    postToChild({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: modeOnly
        ? { displayMode: currentHostContext.displayMode }
        : currentHostContext,
    });
  }

  function enterInitializingPhase(): void {
    if (disposed || currentState.phase !== "mounting-http") {
      return;
    }
    clearHttpMountTimer();
    setState({
      phase: "initializing",
      generation,
      handle: mcpHandle,
    });
    initHandshakeTimer = setTimeout(() => {
      initHandshakeTimer = undefined;
      if (disposed || currentState.phase !== "initializing") {
        return;
      }
      lifecycle.dispose();
      setState({
        phase: "degraded",
        generation,
        handle: mcpHandle,
        reason: {
          kind: "init-timeout",
          elapsedMs: limits.initHandshakeTimeoutMs,
        },
      });
    }, limits.initHandshakeTimeoutMs);
  }

  function enterReadyPhase(): void {
    clearHttpMountTimer();
    clearInitHandshakeTimer();
    if (currentState.phase !== "ready") {
      setState({
        phase: "ready",
        generation,
        handle: mcpHandle,
        appliedHeightPx,
      });
    }
    if (!readyEmitted) {
      readyEmitted = true;
      options.onReady?.({
        embedId: mcpHandle.embedId,
        childSessionId: mcpHandle.childSessionId,
        viewUri: mcpHandle.viewUri,
      });
    }
  }

  function handleChildSizeChanged(params: Record<string, unknown>): void {
    const rawHeight = params["height"];
    if (
      typeof rawHeight !== "number" ||
      !Number.isFinite(rawHeight) ||
      rawHeight <= 0
    ) {
      return;
    }
    const rawWidth = params["width"];
    const validWidth =
      typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0
        ? rawWidth
        : currentParams.sizing.width.kind === "fixed"
          ? currentParams.sizing.width.px
          : measuredWidth;

    if (currentParams.sizing.mode === "fixed") {
      options.onSizeChanged?.({
        width: validWidth,
        height: rawHeight,
        applied: false,
      });
      return;
    }

    pendingAutoHeight = clampAutoHeight(
      rawHeight,
      currentParams.sizing,
      limits,
    );
    pendingAutoWidth = validWidth;
    clearSizeChangedTimer();
    sizeChangedTimer = setTimeout(() => {
      sizeChangedTimer = undefined;
      if (
        disposed ||
        pendingAutoHeight === null ||
        currentParams.sizing.mode !== "auto-height"
      ) {
        return;
      }
      const nextHeight = clampAutoHeight(
        pendingAutoHeight,
        currentParams.sizing,
        limits,
      );
      const nextWidth = pendingAutoWidth ?? measuredWidth;
      pendingAutoHeight = null;
      pendingAutoWidth = null;
      if (Math.abs(nextHeight - appliedHeightPx) < RESIZE_DEADZONE_PX) {
        return;
      }
      appliedHeightPx = nextHeight;
      iframe.style.height = `${String(nextHeight)}px`;
      if (currentState.phase === "ready") {
        setState({
          phase: "ready",
          generation,
          handle: mcpHandle,
          appliedHeightPx: nextHeight,
        });
      }
      options.onSizeChanged?.({
        width: nextWidth,
        height: nextHeight,
        applied: true,
      });
    }, SIZE_CHANGED_DEBOUNCE_MS);
  }

  function handleInitializeRequest(
    id: string | number,
    params: Record<string, unknown>,
  ): void {
    const requestedVersion = params["protocolVersion"];
    if (
      requestedVersion !== undefined &&
      requestedVersion !== MCP_APPS_PROTOCOL_VERSION
    ) {
      const versionLabel =
        typeof requestedVersion === "string"
          ? requestedVersion
          : JSON.stringify(requestedVersion);
      postToChild({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message: `Unsupported MCP Apps protocolVersion "${versionLabel}"; expected "${MCP_APPS_PROTOCOL_VERSION}".`,
        },
      });
      return;
    }
    const capabilities = params["appCapabilities"];
    const modes = isRecord(capabilities)
      ? capabilities["availableDisplayModes"]
      : undefined;
    if (modes !== undefined) {
      if (!Array.isArray(modes) || !modes.every(isDisplayMode))
        throw invalidParams();
      if (!modes.includes(currentParams.displayMode))
        throw new McpAppRpcError(-32000, "Unsupported initial display mode");
      appModes = modes.slice();
      availableDisplayModes = hostModes?.filter((mode) => modes.includes(mode));
    }
    currentHostContext = computeHostContext();
    lastSentHostContext = currentHostContext;
    initializedWindow = iframe.contentWindow;
    initialized = postToChild({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: EMBEDDED_SESSION_HOST_INFO,
        hostContext: currentHostContext,
        hostCapabilities: {
          serverTools: {},
          serverResources: {},
          ...(mcp.onLog && { logging: {} }),
          ...(mcp.openLink && { openLinks: {} }),
        },
      },
    });
    if (initialized) enterReadyPhase();
  }

  function invalidParams() {
    return new McpAppRpcError(-32602, "Invalid request parameters");
  }

  function reportError(cause: unknown) {
    options.onError?.({
      code: "BRIDGE_RPC_ERROR",
      message: formatError(cause),
      cause,
    });
  }

  function updateControlParams(input: EmbedControlParamsInput) {
    if (disposed) return;
    if (input.displayMode !== undefined) {
      const modes = availableDisplayModes ?? appModes;
      if (modes && !modes.includes(input.displayMode))
        throw new RangeError("Display mode not available");
      modeRevision++;
    }
    currentParams = mergeControlParams(currentParams, input);
    applyIframeSizingStyles();
    pushHostContextIfChanged();
  }

  async function log(params: Record<string, unknown>) {
    const { level, logger, data } = params;
    if (
      typeof level !== "string" ||
      !LOG_LEVELS.has(level) ||
      !("data" in params) ||
      (logger !== undefined && typeof logger !== "string")
    )
      return;
    try {
      await mcp.onLog?.({
        level: level as LoggingLevel,
        ...(logger !== undefined && { logger }),
        data,
      });
    } catch (error) {
      if (!disposed) reportError(error);
    }
  }

  async function handleRequest(
    id: string | number,
    method: string,
    raw: unknown,
  ) {
    try {
      const params = raw === undefined ? {} : raw;
      if (!isRecord(params)) throw invalidParams();
      if (method === "ui/initialize") {
        if (initialized)
          throw new McpAppRpcError(-32000, "Already initialized");
        enterInitializingPhase();
        handleInitializeRequest(id, params);
        return;
      }
      if (!initialized && method !== "ping")
        throw new McpAppRpcError(-32000, "View not initialized");
      let result: Record<string, unknown> = {};
      switch (method) {
        case "ping":
          break;
        case "tools/call":
        case "resources/read": {
          const target = params[method === "tools/call" ? "name" : "uri"];
          if (typeof target !== "string" || !target.trim())
            throw invalidParams();
          const { embedId, payload } = await rpc(
            {
              embedId: mcpHandle.embedId,
              payload: { jsonrpc: "2.0", id, method, params },
            },
            { signal: abortController.signal },
          );
          if (embedId !== mcpHandle.embedId || payload.id !== id)
            throw new Error("Mismatched embedded RPC response");
          postToChild(payload);
          return;
        }
        case "ui/update-model-context":
          await binding.update(params);
          break;
        case "ui/message": {
          if (mcp.allowMessages !== true)
            throw new McpAppRpcError(-32000, "Messages disabled");
          const content = params["content"];
          if (
            params["role"] !== "user" ||
            !Array.isArray(content) ||
            content.length !== 1 ||
            !isText(content[0])
          )
            throw invalidParams();
          await binding.message(content[0].text);
          break;
        }
        case "ui/open-link": {
          const url = params["url"];
          if (
            typeof url !== "string" ||
            !/^https?:\/\//i.test(url) ||
            !URL.canParse(url)
          )
            throw invalidParams();
          if ((await mcp.openLink?.(url)) !== true)
            throw new McpAppRpcError(-32000, "Link opening denied");
          break;
        }
        case "ui/request-display-mode": {
          const mode = params["mode"];
          if (!isDisplayMode(mode)) throw invalidParams();
          if (mcp.requestDisplayMode && availableDisplayModes?.includes(mode)) {
            const revision = ++modeRevision;
            const actual = await mcp.requestDisplayMode(mode);
            if (
              revision === modeRevision &&
              availableDisplayModes.includes(actual)
            )
              updateControlParams({ displayMode: actual });
          }
          result = { mode: currentParams.displayMode };
          break;
        }
        default:
          throw new McpAppRpcError(
            -32601,
            "Unsupported embedded session host method",
          );
      }
      postToChild({ jsonrpc: "2.0", id, result });
    } catch (cause) {
      if (disposed) return;
      const error =
        cause instanceof McpAppRpcError
          ? {
              code: cause.code,
              message: cause.message,
              ...(cause.data !== undefined && { data: cause.data }),
            }
          : { code: -32603, message: formatError(cause) };
      postToChild({ jsonrpc: "2.0", id, error });
      if (!(cause instanceof McpAppRpcError)) reportError(cause);
    }
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (disposed) return;
    const childWindow = iframe.contentWindow;
    if (
      !childWindow ||
      event.source !== childWindow ||
      (initialized && childWindow !== initializedWindow)
    ) {
      return;
    }
    const data = event.data;
    if (!isRecord(data) || data["jsonrpc"] !== "2.0") {
      return;
    }
    const method = data["method"];
    if (typeof method !== "string") {
      return;
    }

    const rawId = data["id"];
    if (
      typeof rawId === "string" ||
      (typeof rawId === "number" && Number.isFinite(rawId))
    ) {
      void handleRequest(rawId, method, data["params"]);
      return;
    }
    if ("id" in data || !initialized) return;
    const params = isRecord(data["params"]) ? data["params"] : {};
    if (method === "notifications/message") void log(params);
    if (
      method === "ui/notifications/size-changed" ||
      method === "ui/size-changed"
    ) {
      handleChildSizeChanged(params);
      return;
    }
  }

  function onIframeLoad(): void {
    enterInitializingPhase();
  }

  function onIframeError(): void {
    if (disposed) return;
    options.onError?.({
      code: "IFRAME_LOAD_ERROR",
      message: "Embedded session iframe failed to load.",
    });
  }

  function onCspViolation(
    event: EmbeddedSessionSecurityPolicyViolationEventLike,
  ): void {
    if (disposed || currentState.phase !== "mounting-http") {
      return;
    }
    const rawDirective =
      typeof event.effectiveDirective === "string" &&
      event.effectiveDirective.trim().length > 0
        ? event.effectiveDirective.trim()
        : typeof event.violatedDirective === "string"
          ? event.violatedDirective.trim()
          : "";
    const blockedUri =
      typeof event.blockedURI === "string" ? event.blockedURI.trim() : "";

    if (
      !matchesFrameCspDirective(rawDirective) ||
      !matchesFrameCspUri(blockedUri, mcpHandle.frameUrl)
    ) {
      return;
    }

    clearHttpMountTimer();
    clearInitHandshakeTimer();
    lifecycle.dispose();
    setState({
      phase: "degraded",
      generation,
      handle: mcpHandle,
      reason: {
        kind: "blocked-by-host-csp",
        violatedDirective: rawDirective,
        blockedUri,
      },
    });
  }

  function onThemeMediaChange(event: { readonly matches: boolean }): void {
    if (disposed) return;
    systemPrefersDark = event.matches;
    if (currentParams.theme === "system") {
      pushHostContextIfChanged();
    }
  }

  function handleObservedWidth(nextWidth: number): void {
    if (disposed || !Number.isFinite(nextWidth) || nextWidth <= 0) {
      return;
    }
    if (!initialized) {
      measuredWidth = nextWidth;
      currentHostContext = computeHostContext();
      return;
    }
    if (currentParams.sizing.width.kind !== "fill") {
      measuredWidth = nextWidth;
      return;
    }
    if (Math.abs(nextWidth - measuredWidth) < RESIZE_DEADZONE_PX) {
      return;
    }
    pendingMeasuredWidth = nextWidth;
    clearWidthDebounceTimer();
    widthDebounceTimer = setTimeout(() => {
      widthDebounceTimer = undefined;
      if (disposed || pendingMeasuredWidth === null) {
        return;
      }
      const committedWidth = pendingMeasuredWidth;
      pendingMeasuredWidth = null;
      if (Math.abs(committedWidth - measuredWidth) < RESIZE_DEADZONE_PX) {
        return;
      }
      measuredWidth = committedWidth;
      pushHostContextIfChanged();
    }, WIDTH_DEBOUNCE_MS);
  }

  function emitClosed(
    status: EmbedSessionStatus,
    reason: EmbedSessionStatusReason | null,
  ): void {
    if (closedEmitted) {
      return;
    }
    closedEmitted = true;
    options.onClosed?.({
      embedId: mcpHandle.embedId,
      childSessionId: mcpHandle.childSessionId,
      status,
      reason,
    });
  }

  async function runEventLoop(): Promise<void> {
    let afterSeq = 0;
    while (!isEventLoopStopped()) {
      try {
        const req = resolveEmbedEventsRequest(
          { embedId: mcpHandle.embedId, afterSeq },
          limits,
        );
        const response = await events(req, {
          signal: abortController.signal,
        });
        if (isEventLoopStopped()) {
          break;
        }
        if (response.embedId !== mcpHandle.embedId)
          throw new Error("Mismatched embedded events response");
        if (response.seq > afterSeq) {
          afterSeq = response.seq;
        }
        lastSnapshot = response.snapshot;
        options.onStatusChanged?.(response.snapshot);

        const revokedEvent = response.events.find(
          (entry) => entry.kind === "embed-revoked",
        );
        if (revokedEvent !== undefined) {
          lifecycle.dispose();
          options.onError?.({
            code: "EMBED_REVOKED",
            message: revokedEvent.reason,
          });
          emitClosed(
            response.snapshot.status,
            response.snapshot.reason ?? null,
          );
          break;
        }

        if (isTerminalStatus(response.snapshot.status)) {
          lifecycle.dispose();
          if (response.snapshot.status === "crashed") {
            setState({
              phase: "degraded",
              generation,
              handle: mcpHandle,
              reason: {
                kind: "child-crashed",
                status: response.snapshot.status,
                reason: response.snapshot.reason ?? null,
              },
            });
          }
          emitClosed(
            response.snapshot.status,
            response.snapshot.reason ?? null,
          );
          break;
        }

        if (initialized && response.events.length > 0) {
          postToChild({
            jsonrpc: "2.0",
            method: "ui/notifications/session-state-changed",
            params: {
              sessionId: response.snapshot.sessionId,
              status: response.snapshot.status,
              seq: response.seq,
              snapshot: response.snapshot,
              events: response.events,
            },
          });
        }
      } catch (error) {
        if (isEventLoopStopped()) {
          break;
        }
        const terminalErrorCode = extractTerminalEventErrorCode(error);
        if (terminalErrorCode !== null) {
          lifecycle.dispose();
          options.onError?.({
            code: terminalErrorCode,
            message: formatError(error),
            cause: error,
          });
          emitClosed(
            lastSnapshot?.status ?? mcpHandle.status,
            lastSnapshot?.reason ?? null,
          );
          return;
        }
        options.onError?.({
          code: "BRIDGE_EVENTS_ERROR",
          message: formatError(error),
          cause: error,
        });
        if (isEventLoopStopped()) break;
        await new Promise<void>((resolve) => {
          resolveEventRetry = resolve;
          eventRetryTimer = setTimeout(() => {
            eventRetryTimer = undefined;
            resolveEventRetry = undefined;
            resolve();
          }, EVENT_POLL_RETRY_BACKOFF_MS);
        });
      }
    }
  }

  function stop() {
    disposed = true;
    clearHttpMountTimer();
    clearInitHandshakeTimer();
    clearSizeChangedTimer();
    clearWidthDebounceTimer();
    stopEventLoop();
    resizeObserver?.disconnect();
    resizeObserver = null;
    mediaQueryList?.removeEventListener?.("change", onThemeMediaChange);
    resolvedDoc?.removeEventListener("securitypolicyviolation", onCspViolation);
    iframe.removeEventListener("load", onIframeLoad);
    iframe.removeEventListener("error", onIframeError);
    win.removeEventListener("message", onMessage);
    binding.remove();
    return initialized && iframe.contentWindow === initializedWindow
      ? initializedWindow
      : null;
  }
  const lifecycle = createTeardown(win, timeoutMs, stop, () => {
    binding.release();
  });
  const binding = context.bind(mcpHandle.embedId, {
    ...lifecycle,
    onError: reportError,
  });

  iframe.setAttribute("sandbox", "allow-scripts allow-forms");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.style.display = "block";
  iframe.style.border = mcpHandle.prefersBorder
    ? "1px solid currentColor"
    : "0";
  applyIframeSizingStyles();

  win.addEventListener("message", onMessage);
  iframe.addEventListener("load", onIframeLoad);
  iframe.addEventListener("error", onIframeError);
  resolvedDoc?.addEventListener("securitypolicyviolation", onCspViolation);
  mediaQueryList?.addEventListener?.("change", onThemeMediaChange);

  const ResizeObserverCtor =
    options.ResizeObserver ?? win.ResizeObserver ?? globals.ResizeObserver;
  if (ResizeObserverCtor && options.container) {
    resizeObserver = new ResizeObserverCtor((entries) => {
      const lastEntry = entries[entries.length - 1];
      const observed =
        lastEntry?.contentRect?.width ??
        measureContainerWidth(options.container);
      if (observed !== null) {
        handleObservedWidth(observed);
      }
    });
    resizeObserver.observe(options.container);
  }

  iframe.src = mcpHandle.frameUrl;
  options.onStateChange?.(currentState);

  httpMountTimer = setTimeout(() => {
    httpMountTimer = undefined;
    if (disposed || currentState.phase !== "mounting-http") {
      return;
    }
    lifecycle.dispose();
    setState({
      phase: "degraded",
      generation,
      handle: mcpHandle,
      reason: {
        kind: "mount-timeout",
        elapsedMs: limits.httpMountTimeoutMs,
      },
    });
  }, limits.httpMountTimeoutMs);

  void runEventLoop();

  return {
    get state() {
      return currentState;
    },
    get controlParams() {
      return currentParams;
    },
    get hostContext() {
      return currentHostContext;
    },
    updateControlParams,
    ...createToolNotifications(
      (message) => initialized && postToChild(message),
    ),
    ...lifecycle,
  };
}
