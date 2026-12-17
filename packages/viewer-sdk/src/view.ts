import {
  connectMcpAppView,
  createEmbeddedSessionHostBridge,
  type CreateEmbeddedSessionHostBridgeOptions,
  type EmbeddedSessionHostBridge,
  type EmbedMcpAppSessionHandle,
  type McpAppDocumentLike,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppMessageEventLike,
  type McpAppModelContextParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerPendingDraft,
  ViewerSaveResult,
  ViewerSelectionRegion,
  ViewerSessionMeta,
  ViewerSessionOutcome,
  ViewerSessionState,
  ViewerSessionStatus,
  ViewerTargetInfo,
} from "./shared-types.js";

export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";

export {
  connectMcpAppView,
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  type ConnectMcpAppViewOptions,
  type EmbeddedSessionHostBridge,
  type EmbeddedSessionTransport,
  type EmbedSessionHandle,
  type McpAppDocumentLike,
  type McpAppHostCapabilities,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppMessageEventLike,
  type McpAppModelContextParams,
  type McpAppParentTargetLike,
  type McpAppPoller,
  type McpAppPollingOptions,
  type McpAppReadResourceResult,
  type McpAppSizeChangedParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";

export type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerPendingDraft,
  ViewerSaveResult,
  ViewerSelectionRegion,
  ViewerSessionMeta,
  ViewerSessionOutcome,
  ViewerSessionState,
  ViewerSessionStatus,
  ViewerTargetInfo,
};

export {
  DEFAULT_VIEWER_SELECTION_LABELS,
  extractDomSelectionTarget,
  formatCitationTag,
  formatSelectionModelContext,
  VIEWER_EXCERPT_ATTR,
  VIEWER_KIND_ATTR,
  VIEWER_LABEL_ATTR,
  VIEWER_TARGET_ATTR,
  type ViewerSelectionItem,
  type ViewerSelectionLabels,
  type ViewerSelectionPayload,
  type ViewerSelectionSnapshot,
  type ViewerSelectionTarget,
} from "./selection-protocol.js";

export {
  mountViewerSelection,
  type MountViewerSelectionOptions,
  type ViewerCustomSelectionStrategy,
  type ViewerDomSelectionStrategy,
  type ViewerSelectionController,
  type ViewerSelectionPosition,
  type ViewerSelectionRuntime,
  type ViewerSelectionStrategy,
  type ViewerSelectionTheme,
  type ViewerSelectionZIndex,
} from "./selection.js";

export const VIEWER_SESSION_UPDATED_NOTIFICATION =
  "ui/notifications/session-updated" as const;

export interface ViewerViewContainer {
  textContent: string | null;
}

type McpOptions = Extract<
  CreateEmbeddedSessionHostBridgeOptions,
  { handle: EmbedMcpAppSessionHandle }
>;
type BoundMcpOptions = Omit<McpOptions, "parentView"> & {
  readonly parentView?: never;
};
export type ViewerEmbeddedSessionHostBridgeOptions =
  BoundMcpOptions | Exclude<CreateEmbeddedSessionHostBridgeOptions, McpOptions>;

function isMcpEmbed(
  options: ViewerEmbeddedSessionHostBridgeOptions,
): options is BoundMcpOptions {
  return options.handle.uiKind === "mcp-app";
}

/** Read-only Browser Viewer runtime (strictly excludes apply and save). */
export interface ViewerRuntime<Model> {
  readonly current: ViewerSessionState<Model>;
  readonly hostContext: McpAppHostContext;
  subscribe(listener: (state: ViewerSessionState<Model>) => void): () => void;
  subscribeHostContext(
    listener: (context: McpAppHostContext) => void,
  ): () => void;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  sendMessage(
    text: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
  createEmbeddedSessionHostBridge(
    options: ViewerEmbeddedSessionHostBridgeOptions,
  ): EmbeddedSessionHostBridge;
  query(name: string, input?: Record<string, unknown>): Promise<CallToolResult>;
  setViewState<ViewState = unknown>(
    state: ViewState,
  ): Promise<ViewerSessionState<Model>>;
  close(): Promise<void>;
}

export type ViewerViewMount<Model, Container = ViewerViewContainer> = (
  container: Container,
  runtime: ViewerRuntime<Model>,
) => void | (() => void);

export interface BootViewerOptions<Model, Container = ViewerViewContainer> {
  readonly appInfo: McpAppInfo;
  readonly container: Container;
  readonly mount: ViewerViewMount<Model, Container>;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export interface ViewerSessionUpdatedNotificationParams {
  readonly sessionId: string;
  readonly eventSeq: number;
  readonly status: string;
  readonly revision: number | null;
  readonly targetBaseCid: string | null;
  readonly confirmedCid?: string | null;
  readonly dirty?: boolean;
  readonly pendingDraft?: ViewerPendingDraft | null;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
}

export interface SubscribeViewerSessionUpdatesOptions<
  State = McpAppToolCallResult,
> {
  readonly stateToolName?: string;
  readonly stateToolArgs?: Record<string, unknown>;
  readonly fetchState?: () => Promise<State>;
  readonly initialRevision?: number | null;
  readonly initialTargetBaseCid?: string | null;
  readonly initialConfirmedCid?: string | null;
  readonly initialDirty?: boolean | null;
  readonly initialPendingDraftCid?: string | null;
  readonly initialBundleCid?: string | null;
  readonly initialCitationsSeq?: number | null;
  readonly initialViewStateSeq?: number | null;
  readonly initialEventSeq?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
  readonly window?: McpAppWindowLike;
  readonly onRemoteUpdate: (
    state: State,
    event: ViewerSessionUpdatedNotificationParams | null,
  ) => void;
  readonly onSessionEnded?: (
    event: ViewerSessionUpdatedNotificationParams,
  ) => void;
  readonly onError?: (error: unknown) => void;
}

export interface ViewerSessionUpdateSubscription {
  syncState(known: {
    readonly revision?: number | null;
    readonly targetBaseCid?: string | null;
    readonly confirmedCid?: string | null;
    readonly dirty?: boolean | null;
    readonly pendingDraftCid?: string | null;
    readonly bundleCid?: string | null;
    readonly citationsSeq?: number | null;
    readonly viewStateSeq?: number | null;
  }): void;
  refresh(): Promise<void>;
  unsubscribe(): void;
}

const DEFAULT_DEBOUNCE_MS = 50;
const MAX_QUERY_BYTES = 786_432;
const TERMINAL_STATUSES = new Set(["closed", "aborted", "finished", "crashed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function cloneJsonValue<T>(value: T): T {
  const ancestors = new Set<object>();
  const visit = (item: unknown): void => {
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    ) {
      return;
    }
    if (
      typeof item !== "object" ||
      (!Array.isArray(item) && !isPlainObject(item)) ||
      (Array.isArray(item) &&
        Object.getPrototypeOf(item) !== Array.prototype) ||
      ancestors.has(item)
    ) {
      throw new Error(
        "Tool arguments must contain only acyclic plain JSON data",
      );
    }
    if (Object.getOwnPropertySymbols(item).length > 0) {
      throw new Error("Tool arguments must not contain symbol keys");
    }
    ancestors.add(item);
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i += 1) {
        if (!(i in item)) {
          throw new Error("Tool arguments require dense JSON arrays");
        }
        visit(item[i]);
      }
    } else {
      for (const descriptor of Object.values(
        Object.getOwnPropertyDescriptors(item),
      )) {
        if (!descriptor.enumerable || !("value" in descriptor)) {
          throw new Error(
            "Tool arguments must contain enumerable data properties only",
          );
        }
        visit(descriptor.value);
      }
    }
    ancestors.delete(item);
  };
  visit(value);
  const serialized = JSON.stringify(value);
  if (new TextEncoder().encode(serialized).byteLength > MAX_QUERY_BYTES) {
    throw new Error("Tool arguments exceed 768 KiB");
  }
  return structuredClone(value);
}

function cloneQueryArguments(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error("Tool arguments must be a plain JSON object");
  }
  return cloneJsonValue(value);
}

function parsePendingDraft(
  raw: unknown,
): ViewerPendingDraft | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw["draftCid"] !== "string") {
    return undefined;
  }
  return {
    baseCid: typeof raw["baseCid"] === "string" ? raw["baseCid"] : "",
    draftCid: raw["draftCid"],
    remoteCid: typeof raw["remoteCid"] === "string" ? raw["remoteCid"] : "",
    updatedAt: typeof raw["updatedAt"] === "string" ? raw["updatedAt"] : "",
  };
}

function optionalStringOrNull(value: unknown): string | null | undefined {
  return typeof value === "string" || value === null ? value : undefined;
}

function parseSessionUpdatedParams(
  raw: unknown,
): ViewerSessionUpdatedNotificationParams | null {
  if (!isRecord(raw)) return null;
  const sessionId = raw["sessionId"];
  const eventSeq = raw["eventSeq"];
  const status = raw["status"];
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof eventSeq !== "number" ||
    !Number.isFinite(eventSeq) ||
    typeof status !== "string" ||
    status.length === 0
  ) {
    return null;
  }
  const rawRevision = raw["revision"];
  const revision =
    typeof rawRevision === "number" && Number.isFinite(rawRevision)
      ? rawRevision
      : null;
  const targetBaseCid =
    typeof raw["targetBaseCid"] === "string" ? raw["targetBaseCid"] : null;
  const pendingDraft = parsePendingDraft(raw["pendingDraft"]);
  const confirmedCid = optionalStringOrNull(raw["confirmedCid"]);
  const outputCid = optionalStringOrNull(raw["outputCid"]);
  const error = optionalStringOrNull(raw["error"]);

  return {
    sessionId,
    eventSeq,
    status,
    revision,
    targetBaseCid,
    ...(confirmedCid !== undefined ? { confirmedCid } : {}),
    ...(typeof raw["dirty"] === "boolean" ? { dirty: raw["dirty"] } : {}),
    ...(pendingDraft !== undefined ? { pendingDraft } : {}),
    ...(typeof raw["saved"] === "boolean" ? { saved: raw["saved"] } : {}),
    ...(outputCid !== undefined ? { outputCid } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function extractStateMeta(state: unknown): {
  readonly revision?: number;
  readonly targetBaseCid?: string | null;
  readonly confirmedCid?: string | null;
  readonly dirty?: boolean;
  readonly pendingDraftCid?: string | null;
  readonly bundleCid?: string | null;
  readonly citationsSeq?: number | null;
  readonly viewStateSeq?: number | null;
} {
  if (!isRecord(state)) return {};
  const root = isRecord(state["structuredContent"])
    ? state["structuredContent"]
    : state;
  const container = isRecord(root["meta"]) ? root["meta"] : root;
  const revision =
    typeof container["revision"] === "number" &&
    Number.isFinite(container["revision"])
      ? container["revision"]
      : undefined;
  const target = container["target"];
  const targetBaseCid =
    target === null
      ? null
      : isRecord(target) && typeof target["baseCid"] === "string"
        ? target["baseCid"]
        : undefined;
  const confirmedCid = optionalStringOrNull(container["confirmedCid"]);
  const dirty =
    typeof container["dirty"] === "boolean" ? container["dirty"] : undefined;
  const pendingDraft = container["pendingDraft"];
  const pendingDraftCid =
    pendingDraft === null
      ? null
      : isRecord(pendingDraft) && typeof pendingDraft["draftCid"] === "string"
        ? pendingDraft["draftCid"]
        : undefined;
  const bundle = container["bundle"];
  const bundleCid =
    isRecord(bundle) && typeof bundle["cid"] === "string"
      ? bundle["cid"]
      : undefined;
  const citations = container["citations"];
  const citationsSeq =
    citations === null
      ? null
      : isRecord(citations) &&
          typeof citations["seq"] === "number" &&
          Number.isFinite(citations["seq"])
        ? citations["seq"]
        : undefined;
  const viewStateSeq =
    typeof container["viewStateSeq"] === "number" &&
    Number.isFinite(container["viewStateSeq"])
      ? container["viewStateSeq"]
      : undefined;
  return {
    ...(revision !== undefined ? { revision } : {}),
    ...(targetBaseCid !== undefined ? { targetBaseCid } : {}),
    ...(confirmedCid !== undefined ? { confirmedCid } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
    ...(pendingDraftCid !== undefined ? { pendingDraftCid } : {}),
    ...(bundleCid !== undefined ? { bundleCid } : {}),
    ...(citationsSeq !== undefined ? { citationsSeq } : {}),
    ...(viewStateSeq !== undefined ? { viewStateSeq } : {}),
  };
}

function extractToolErrorMessage(
  result: McpAppToolCallResult,
  fallback: string,
): string {
  const first = result.content[0];
  if (first?.type === "text" && first.text.length > 0) {
    return first.text;
  }
  return fallback;
}

function parseToolPayload(result: McpAppToolCallResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const first = result.content[0];
  if (first?.type === "text") {
    try {
      return JSON.parse(first.text) as unknown;
    } catch {
      return first.text;
    }
  }
  return undefined;
}

function parseSessionState<Model>(
  result: McpAppToolCallResult,
): ViewerSessionState<Model> | null {
  const payload = parseToolPayload(result);
  if (
    !isRecord(payload) ||
    !("model" in payload) ||
    !isRecord(payload["meta"])
  ) {
    return null;
  }
  return {
    model: payload["model"] as Model,
    meta: payload["meta"] as unknown as ViewerSessionMeta,
  };
}

export function subscribeViewerSessionUpdates<State = McpAppToolCallResult>(
  client: Pick<McpAppViewClient, "callTool"> & { readonly closed?: boolean },
  options: SubscribeViewerSessionUpdatesOptions<State>,
): ViewerSessionUpdateSubscription {
  const globals = globalThis as unknown as {
    readonly window?: McpAppWindowLike;
  };
  const win = options.window ?? globals.window;
  const stateToolName = options.stateToolName ?? "session_state";
  const stateToolArgs = options.stateToolArgs ?? {};
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const fallbackPollIntervalMs = options.fallbackPollIntervalMs ?? 0;

  let knownRevision: number | null = options.initialRevision ?? null;
  let knownTargetBaseCid: string | null = options.initialTargetBaseCid ?? null;
  let knownConfirmedCid: string | null = options.initialConfirmedCid ?? null;
  let knownDirty: boolean | null = options.initialDirty ?? null;
  let knownPendingDraftCid: string | null =
    options.initialPendingDraftCid ?? null;
  let knownBundleCid: string | null = options.initialBundleCid ?? null;
  let knownCitationsSeq: number | null = options.initialCitationsSeq ?? null;
  let knownViewStateSeq: number | null = options.initialViewStateSeq ?? null;
  let knownEventSeq: number = options.initialEventSeq ?? -1;
  let unsubscribed = false;
  let ended = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let pendingEvent: ViewerSessionUpdatedNotificationParams | null = null;
  let needsRefetch = false;

  const loadState: () => Promise<State> =
    options.fetchState ??
    (() => client.callTool(stateToolName, stateToolArgs) as Promise<State>);

  function clearDebounceTimer(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function clearFallbackTimer(): void {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
  }

  function scheduleFallbackPoll(): void {
    clearFallbackTimer();
    if (unsubscribed || ended || client.closed || fallbackPollIntervalMs <= 0) {
      return;
    }
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      void runFetch(null, true).finally(() => {
        scheduleFallbackPoll();
      });
    }, fallbackPollIntervalMs);
  }

  function deliverState(
    state: State,
    event: ViewerSessionUpdatedNotificationParams | null,
    fromFallbackPoll: boolean,
  ): void {
    if (unsubscribed || ended) return;
    const meta = extractStateMeta(state);
    const nextRevision = meta.revision ?? event?.revision ?? knownRevision;
    const nextTargetBaseCid =
      meta.targetBaseCid !== undefined
        ? meta.targetBaseCid
        : event !== null
          ? event.targetBaseCid
          : knownTargetBaseCid;
    const nextConfirmedCid =
      meta.confirmedCid !== undefined
        ? meta.confirmedCid
        : event?.confirmedCid !== undefined
          ? event.confirmedCid
          : knownConfirmedCid;
    const nextDirty = meta.dirty ?? event?.dirty ?? knownDirty;
    const nextPendingDraftCid =
      meta.pendingDraftCid !== undefined
        ? meta.pendingDraftCid
        : event?.pendingDraft !== undefined
          ? (event.pendingDraft?.draftCid ?? null)
          : knownPendingDraftCid;
    const nextBundleCid = meta.bundleCid ?? knownBundleCid;
    const nextCitationsSeq =
      meta.citationsSeq !== undefined ? meta.citationsSeq : knownCitationsSeq;
    const nextViewStateSeq =
      meta.viewStateSeq !== undefined ? meta.viewStateSeq : knownViewStateSeq;

    const changed =
      nextRevision !== knownRevision ||
      nextTargetBaseCid !== knownTargetBaseCid ||
      nextConfirmedCid !== knownConfirmedCid ||
      nextDirty !== knownDirty ||
      nextPendingDraftCid !== knownPendingDraftCid ||
      nextBundleCid !== knownBundleCid ||
      nextCitationsSeq !== knownCitationsSeq ||
      nextViewStateSeq !== knownViewStateSeq;

    if (event !== null && event.eventSeq > knownEventSeq) {
      knownEventSeq = event.eventSeq;
    }
    knownRevision = nextRevision;
    knownTargetBaseCid = nextTargetBaseCid;
    knownConfirmedCid = nextConfirmedCid;
    knownDirty = nextDirty;
    knownPendingDraftCid = nextPendingDraftCid;
    knownBundleCid = nextBundleCid;
    knownCitationsSeq = nextCitationsSeq;
    knownViewStateSeq = nextViewStateSeq;

    if (fromFallbackPoll && !changed) {
      return;
    }

    options.onRemoteUpdate(state, event);
  }

  function runFetch(
    event: ViewerSessionUpdatedNotificationParams | null,
    fromFallbackPoll = false,
  ): Promise<void> {
    if (unsubscribed || ended || client.closed) {
      return Promise.resolve();
    }
    if (inFlight) {
      if (event !== null) {
        pendingEvent = event;
      }
      needsRefetch = true;
      return inFlight;
    }

    const activeEvent = event;
    const task = loadState()
      .then(
        (state) => {
          deliverState(state, activeEvent, fromFallbackPoll);
        },
        (error: unknown) => {
          if (!unsubscribed && !ended) {
            options.onError?.(error);
          }
        },
      )
      .finally(() => {
        inFlight = undefined;
        if (needsRefetch && !unsubscribed && !ended && !client.closed) {
          const nextEvent = pendingEvent;
          pendingEvent = null;
          needsRefetch = false;
          void runFetch(nextEvent, false);
        }
      });

    inFlight = task;
    return task;
  }

  function scheduleDebouncedFetch(
    event: ViewerSessionUpdatedNotificationParams,
  ): void {
    pendingEvent = event;
    clearDebounceTimer();
    if (debounceMs === 0) {
      const next = pendingEvent;
      pendingEvent = null;
      void runFetch(next, false);
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      const next = pendingEvent;
      pendingEvent = null;
      if (next !== null) {
        void runFetch(next, false);
      }
    }, debounceMs);
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (unsubscribed || ended) return;
    if (win && event.source !== win.parent) return;
    const data = event.data;
    if (!isRecord(data) || data["jsonrpc"] !== "2.0") return;
    if ("id" in data && data["id"] !== undefined) return;
    if (data["method"] !== VIEWER_SESSION_UPDATED_NOTIFICATION) return;

    const params = parseSessionUpdatedParams(data["params"]);
    if (!params) return;
    if (knownEventSeq >= 0 && params.eventSeq <= knownEventSeq) return;

    if (TERMINAL_STATUSES.has(params.status)) {
      knownEventSeq = params.eventSeq;
      ended = true;
      clearDebounceTimer();
      clearFallbackTimer();
      pendingEvent = null;
      needsRefetch = false;
      options.onSessionEnded?.(params);
      return;
    }

    scheduleDebouncedFetch(params);
  }

  win?.addEventListener("message", onMessage);
  scheduleFallbackPoll();

  return {
    syncState(known) {
      if (known.revision !== undefined) {
        knownRevision = known.revision;
      }
      if (known.targetBaseCid !== undefined) {
        knownTargetBaseCid = known.targetBaseCid;
      }
      if (known.confirmedCid !== undefined) {
        knownConfirmedCid = known.confirmedCid;
      }
      if (known.dirty !== undefined) {
        knownDirty = known.dirty;
      }
      if (known.pendingDraftCid !== undefined) {
        knownPendingDraftCid = known.pendingDraftCid;
      }
      if (known.bundleCid !== undefined) {
        knownBundleCid = known.bundleCid;
      }
      if (known.citationsSeq !== undefined) {
        knownCitationsSeq = known.citationsSeq;
      }
      if (known.viewStateSeq !== undefined) {
        knownViewStateSeq = known.viewStateSeq;
      }
    },
    refresh() {
      clearDebounceTimer();
      const next = pendingEvent;
      pendingEvent = null;
      return runFetch(next, false);
    },
    unsubscribe() {
      if (unsubscribed) return;
      unsubscribed = true;
      clearDebounceTimer();
      clearFallbackTimer();
      pendingEvent = null;
      needsRefetch = false;
      win?.removeEventListener("message", onMessage);
    },
  };
}

/**
 * Browser entrypoint: completes the MCP Apps handshake, loads initial `session_state`,
 * subscribes to live session updates (including Agent edits, save, and load_bundle),
 * and mounts the View with a read-only `ViewerRuntime`.
 */
export async function bootViewer<Model, Container = ViewerViewContainer>(
  options: BootViewerOptions<Model, Container>,
): Promise<{ dispose(): void }> {
  const hostContextListeners = new Set<(context: McpAppHostContext) => void>();
  const listeners = new Set<(state: ViewerSessionState<Model>) => void>();
  let subscription: ViewerSessionUpdateSubscription | undefined;
  let currentHostContext: McpAppHostContext = {};
  let stopped = false;
  let disposed = false;

  function stopUpdates(): void {
    stopped = true;
    subscription?.unsubscribe();
    subscription = undefined;
    listeners.clear();
    hostContextListeners.clear();
  }

  const client = await connectMcpAppView({
    appInfo: options.appInfo,
    ...(options.window ? { window: options.window } : {}),
    ...(options.document ? { document: options.document } : {}),
    ...(options.targetOrigin !== undefined
      ? { targetOrigin: options.targetOrigin }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    onTeardown: stopUpdates,
    onHostContextChanged(context) {
      currentHostContext = { ...currentHostContext, ...context };
      if (stopped) return;
      for (const listener of [...hostContextListeners]) {
        try {
          listener(currentHostContext);
        } catch {
          /* View listener errors must not break host context updates. */
        }
      }
    },
  });
  currentHostContext = { ...client.hostContext };

  let initialResult: McpAppToolCallResult;
  try {
    initialResult = await client.callTool("session_state", {});
  } catch (error) {
    client.close();
    throw error;
  }

  if (initialResult.isError) {
    client.close();
    throw new Error(
      extractToolErrorMessage(
        initialResult,
        "Failed to load initial session_state",
      ),
    );
  }

  const initialState = parseSessionState<Model>(initialResult);
  if (!initialState) {
    client.close();
    throw new Error("Invalid session_state payload returned by host");
  }

  if (client.closed) {
    throw new Error("Viewer closed during initialization");
  }

  let currentState: ViewerSessionState<Model> = initialState;
  let operationQueue: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = operationQueue.then(operation);
    operationQueue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      try {
        listener(currentState);
      } catch {
        /* View listener errors must not break runtime updates. */
      }
    }
  }

  function setState(next: ViewerSessionState<Model>): void {
    if (stopped) return;
    if (
      TERMINAL_STATUSES.has(currentState.meta.status) &&
      !TERMINAL_STATUSES.has(next.meta.status)
    ) {
      return;
    }
    currentState = next;
    subscription?.syncState({
      revision: next.meta.revision,
      targetBaseCid: next.meta.target?.baseCid ?? null,
      confirmedCid: next.meta.confirmedCid,
      dirty: next.meta.dirty,
      pendingDraftCid: next.meta.pendingDraft?.draftCid ?? null,
      bundleCid: next.meta.bundle.cid,
      citationsSeq: next.meta.citations?.seq ?? null,
      viewStateSeq: next.meta.viewStateSeq ?? null,
    });
    notifyListeners();
  }

  async function fetchViewState(): Promise<ViewerSessionState<Model>> {
    const result = await client.callTool("session_state", {});
    if (result.isError) {
      throw new Error("Failed to refresh session_state");
    }
    const next = parseSessionState<Model>(result);
    if (!next) {
      throw new Error("Invalid session_state payload returned by host");
    }
    return next;
  }

  subscription = subscribeViewerSessionUpdates<ViewerSessionState<Model>>(
    client,
    {
      initialRevision: initialState.meta.revision,
      initialTargetBaseCid: initialState.meta.target?.baseCid ?? null,
      initialConfirmedCid: initialState.meta.confirmedCid,
      initialDirty: initialState.meta.dirty,
      initialPendingDraftCid: initialState.meta.pendingDraft?.draftCid ?? null,
      initialBundleCid: initialState.meta.bundle.cid,
      initialCitationsSeq: initialState.meta.citations?.seq ?? null,
      initialViewStateSeq: initialState.meta.viewStateSeq ?? null,
      ...(options.window ? { window: options.window } : {}),
      ...(options.debounceMs !== undefined
        ? { debounceMs: options.debounceMs }
        : {}),
      ...(options.fallbackPollIntervalMs !== undefined
        ? { fallbackPollIntervalMs: options.fallbackPollIntervalMs }
        : {}),
      fetchState: () => enqueue(fetchViewState),
      onRemoteUpdate(next) {
        setState(next);
      },
      onSessionEnded(event) {
        if (stopped) return;
        const nextStatus: ViewerSessionStatus =
          event.status === "aborted" || event.status === "crashed"
            ? "aborted"
            : "closed";
        setState({
          model: currentState.model,
          meta: {
            ...currentState.meta,
            status: nextStatus,
          },
        });
      },
    },
  );

  const runtime: ViewerRuntime<Model> = {
    get current() {
      return currentState;
    },
    get hostContext() {
      return currentHostContext;
    },
    subscribe(listener) {
      if (stopped) {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeHostContext(listener) {
      if (stopped) {
        return () => {};
      }
      hostContextListeners.add(listener);
      return () => {
        hostContextListeners.delete(listener);
      };
    },
    scheduleModelContext(params, scheduleOptions) {
      if (stopped || client.closed) {
        return Promise.resolve();
      }
      return client.scheduleModelContext(params, scheduleOptions);
    },
    sendMessage(text, sendOptions) {
      if (stopped || client.closed) {
        return Promise.reject(new Error("Viewer is closed"));
      }
      return client.sendMessage(text, sendOptions);
    },
    createEmbeddedSessionHostBridge(input) {
      if (stopped || client.closed) {
        throw new TypeError("Viewer is closed");
      }
      if ("parentView" in input) {
        throw new TypeError("Viewer runtime supplies parentView");
      }
      return createEmbeddedSessionHostBridge(
        isMcpEmbed(input) ? { ...input, parentView: client } : input,
      );
    },
    async query(name, input = {}) {
      return client.callTool(name, cloneQueryArguments(input));
    },
    async setViewState<ViewState = unknown>(
      state: ViewState,
    ): Promise<ViewerSessionState<Model>> {
      const cloned = cloneJsonValue(state);
      return enqueue(async () => {
        const result = await client.callTool("set_view_state", {
          state: cloned,
        });
        if (result.isError) {
          throw new Error(
            extractToolErrorMessage(result, "set_view_state failed"),
          );
        }
        const next = await fetchViewState();
        setState(next);
        return next;
      });
    },
    async close() {
      return enqueue(async () => {
        const result = await client.callTool("close", {});
        if (result.isError) {
          throw new Error(extractToolErrorMessage(result, "Close failed"));
        }
        setState({
          model: currentState.model,
          meta: {
            ...currentState.meta,
            status: "closed",
          },
        });
      });
    },
  };

  let unmount: void | (() => void);
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopUpdates();
    client.close();
    unmount?.();
  }

  try {
    unmount = options.mount(options.container, runtime);
  } catch (error) {
    dispose();
    throw error;
  }

  return { dispose };
}
