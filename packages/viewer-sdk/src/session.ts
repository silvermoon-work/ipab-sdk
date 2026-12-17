import { isDeepStrictEqual } from "node:util";
import { IpabAbiError } from "@ipab/app-sdk";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import {
  isViewerSavePatch,
  supportedTypes,
  type ViewerBundleReader,
  type ViewerCodec,
  type ViewerDefinition,
  type ViewerFilePatch,
  type ViewerOperationOptions,
  type ViewerSavePatch,
} from "./declarations.js";
import type {
  ViewerDraftSaveResult,
  ViewerTargetHostSaveResult,
} from "./host.js";
import { pathsConflict, validateCardPreviewPath } from "./preview.js";
import type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerPendingDraft,
  ViewerSaveResult,
  ViewerSessionMeta,
  ViewerSessionOutcome,
  ViewerSessionState,
  ViewerSessionStatus,
  ViewerTargetInfo,
} from "./shared-types.js";
import {
  registerPrepareViewerSessionShutdown,
  type ViewerSessionShutdownPrepareResult,
} from "./shutdown-internal.js";
import {
  cloneToolArguments,
  cloneToolResult,
  cloneToolValue,
  operatorEnvelope,
} from "./tool-data.js";

export type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerPendingDraft,
  ViewerSaveResult,
  ViewerSessionMeta,
  ViewerSessionOutcome,
  ViewerSessionState,
  ViewerSessionStatus,
  ViewerTargetInfo,
};

const SHUTDOWN_UNSAVED_CHANGES_REASON =
  "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。";
const SHUTDOWN_ABORTED_REASON = "协商退出已取消。";

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof IpabAbiError && error.code === "OPERATION_ABORTED") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function assertExactBundleCid(cid: string): void {
  if (typeof cid !== "string" || cid.length === 0 || cid.length > 256) {
    throw new Error("Expected an exact content Bundle CID");
  }
  try {
    CID.parse(cid);
  } catch (error) {
    throw new Error("Expected an exact content Bundle CID", { cause: error });
  }
}

function formatDraftSaveFailedReason(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";
  const summary = raw.length > 0 ? raw.slice(0, 512) : "未知错误";
  return `存在未保存修改且本机草稿暂存失败（${summary}），已取消关闭以防数据丢失；请回到应用内手动保存或处理。`;
}

function freezeBundleReader(source: ViewerBundleReader): ViewerBundleReader {
  return Object.freeze({
    cid: source.cid,
    typeCid: source.typeCid,
    get type() {
      return structuredClone(source.type);
    },
    manifest: Object.freeze({ ...source.manifest }),
    files: Object.freeze([...source.files]),
    readFile: (path: string, readOptions?: ViewerOperationOptions) =>
      source.readFile(path, readOptions),
  });
}

/** Result of queue-atomic graceful shutdown negotiation on a ViewerSession. */
export type ViewerSessionShutdownResult =
  | {
      readonly status: "closed";
      /** Authoritative outputCid: the last confirmed Checkpoint CID (or inputCid), never a draftCid. */
      readonly bundleCid: string;
      readonly revision: number;
      readonly draftSuspended: boolean;
    }
  | {
      readonly status: "rejected";
      readonly code: "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "ABORTED";
      readonly reason: string;
    };

export type ViewerShutdownNegotiationOutcome = ViewerSessionShutdownResult;

export interface ViewerSessionApplyResult<Model> {
  readonly state: ViewerSessionState<Model>;
  readonly result: CallToolResult;
}

export interface ViewerSessionReport {
  readonly sequence: number;
  readonly revision: number;
  readonly status: ViewerSessionStatus;
  readonly inputCid: string;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly targetBaseCid: string | null;
  readonly outcome?: ViewerSessionOutcome;
}

export interface ViewerSaveOptions extends ViewerOperationOptions {
  readonly expectCid?: string;
}

export interface ViewerLoadBundleOptions extends ViewerOperationOptions {
  /** Allow discarding unsaved edits or a pending local draft when loading a new Bundle CID. */
  readonly force?: boolean;
}

export interface SetViewerCitationsOptions {
  /** Omit to keep existing citations unchanged; pass [] to clear all. */
  readonly citations?: readonly ViewerCitationDirectiveItem[];
  /** Open or collapse the Citations panel; omit to leave unchanged. */
  readonly panelOpen?: boolean;
  /** Enable or disable interactive picking/inspect mode; omit to leave unchanged. */
  readonly picking?: boolean;
  /** Target locator string or 1-based citation ref number to highlight/focus in both page and panel. */
  readonly focus?: string | number;
  /** Whether focusing scrolls the page target into view (defaults to true; set false to suppress page scroll). */
  readonly scroll?: boolean;
}

/** Ports implemented by a host adapter; the session never accesses a CLI or Store directly. */
export interface ViewerStorage {
  open(
    bundleCid: string,
    options: ViewerOperationOptions,
  ): Promise<ViewerBundleReader>;
  /** Derive from baseCid, preserving every file absent from the patch; retain before resolving. */
  save(
    options: ViewerOperationOptions & {
      readonly baseCid: string;
      readonly files: ViewerFilePatch;
      readonly previewPath?: string;
    },
  ): Promise<string>;
  /** Authoritative host result submission. */
  submit(bundleCid: string, options: ViewerOperationOptions): Promise<void>;
  /** Optional typed session metadata reporting to the trusted host. */
  reportOpenSession?(
    report: ViewerSessionReport,
    options?: ViewerOperationOptions,
  ): Promise<void>;
  /** Optional target URI metadata for sessions opened from a Swarm path URI or local source. */
  getOpenTarget?(
    options?: ViewerOperationOptions,
  ): Promise<ViewerTargetInfo | null>;
  /** Optional atomic CAS write-back to the session's bound writable target URI. */
  saveOpenTarget?(
    options: ViewerOperationOptions & {
      readonly cid: string;
      readonly expectCid: string;
    },
  ): Promise<ViewerTargetHostSaveResult>;
  /** Optional internal draft persistence invoked only during host-initiated suspend. */
  saveOpenDraft?(
    options: ViewerOperationOptions & {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
  ): Promise<ViewerDraftSaveResult>;
  /** Optional pending draft lookup on session open. */
  getOpenDraft?(
    options?: ViewerOperationOptions,
  ): Promise<ViewerPendingDraft | null>;
  /** Optional pending draft removal. */
  clearOpenDraft?(options?: ViewerOperationOptions): Promise<void>;
}

export interface ViewerSession<Model = unknown> {
  readonly viewer: ViewerDefinition<Model>;
  readonly codec: ViewerCodec<Model, ViewerFilePatch | ViewerSavePatch>;
  readonly bundle: ViewerBundleReader;
  readonly target: ViewerTargetInfo | null;
  readonly pendingDraft: ViewerPendingDraft | null;
  readonly model: Model;
  readonly viewState: unknown;
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: ViewerSessionStatus;
  readonly closed: Promise<ViewerSessionOutcome>;
  state(): ViewerSessionState<Model>;
  query(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
  apply(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ViewerSessionApplyResult<Model>>;
  /** Live-sync in-place: loads a new Bundle CID, updates model/bundle/confirmedCid, increments revision, and notifies subscribers/host. */
  loadBundle(
    bundleCid: string,
    options?: ViewerLoadBundleOptions,
  ): Promise<ViewerSessionState<Model>>;
  /** Update the non-persistent view-level state without bumping revision, dirty state, or confirmedCid. */
  setViewState(next: unknown): ViewerSessionState<Model>;
  /** Push an Agent-driven citations/panel directive to the open View without bumping revision or dirty state. */
  setCitations(options: SetViewerCitationsOptions): ViewerSessionState<Model>;
  subscribe(listener: (state: ViewerSessionState<Model>) => void): () => void;
  save(options?: ViewerSaveOptions): Promise<ViewerSaveResult>;
  close(options?: ViewerOperationOptions): Promise<ViewerSessionOutcome>;
  /** Internal host-initiated passive suspend: persists dirty draft if supported, then submits confirmedCid. */
  suspendAndClose(
    options?: ViewerOperationOptions,
  ): Promise<ViewerSessionOutcome>;
  /** Queue-atomic graceful shutdown negotiation: preserves pendingDraft on clean close, hot-exits dirty edits when supported, or safely rejects. */
  negotiateShutdown(
    options?: ViewerOperationOptions,
  ): Promise<ViewerSessionShutdownResult>;
  /** Internal draft restore: loads pendingDraft.draftCid via codec.load without advancing confirmedCid. */
  restoreDraft(
    options?: ViewerOperationOptions,
  ): Promise<ViewerSessionState<Model>>;
  /** Internal draft discard: clears pendingDraft via host storage if supported. */
  discardDraft(
    options?: ViewerOperationOptions,
  ): Promise<ViewerSessionState<Model>>;
  abort(): Promise<ViewerSessionOutcome>;
}

export interface CreateViewerSessionOptions<Model> {
  readonly viewer: ViewerDefinition<Model>;
  readonly bundleCid: string;
  readonly storage: ViewerStorage;
  /** Trusted host-managed identity. Omit when unavailable; never synthesize an ID. */
  readonly sessionId?: string;
  readonly readOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

/** Stop waiting even when a queued snapshot or a running author callback cannot stop. */
async function waitForQuery(
  task: Promise<CallToolResult>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    cancel = () => {
      resolve();
    };
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await Promise.race([task, cancelled]);
    if (result === undefined) signal.throwIfAborted();
    return task;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Serialize writes and query snapshots, not asynchronous query handlers. */
export async function createViewerSession<Model>(
  options: CreateViewerSessionOptions<Model>,
): Promise<ViewerSession<Model>> {
  options.signal?.throwIfAborted();
  if (
    options.sessionId !== undefined &&
    (typeof options.sessionId !== "string" || !options.sessionId.trim())
  ) {
    throw new Error(
      "Viewer session identity must be a non-empty host session ID",
    );
  }
  const sessionId = options.sessionId ?? null;
  const { viewer } = options;
  const types = await supportedTypes(viewer);
  const source = await options.storage.open(options.bundleCid, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (source.cid !== options.bundleCid) {
    throw new Error("Storage returned a different input Bundle CID");
  }
  let currentActualType = (await encodeSchema(source.type)).cid.toString();
  if (currentActualType !== source.typeCid) {
    throw new Error("Bundle exact type CID does not match its full definition");
  }
  const selected = types.findIndex(
    (type) => type.typeCid === currentActualType,
  );
  if (selected < 0) {
    throw new Error(`Unsupported exact type: ${currentActualType}`);
  }
  let currentCodec: ViewerCodec<Model, ViewerFilePatch | ViewerSavePatch> =
    viewer.codecs[selected]!;
  let currentBundle = freezeBundleReader(source);

  let model: Model = structuredClone(
    viewer.model.parse(
      await currentCodec.load(currentBundle, {
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    ),
  );
  options.signal?.throwIfAborted();

  const initialTarget = options.storage.getOpenTarget
    ? await options.storage.getOpenTarget(
        options.signal ? { signal: options.signal } : {},
      )
    : null;
  options.signal?.throwIfAborted();

  const initialDraft = options.storage.getOpenDraft
    ? await options.storage.getOpenDraft(
        options.signal ? { signal: options.signal } : {},
      )
    : null;
  options.signal?.throwIfAborted();

  const targetUri = initialTarget?.uri ?? null;
  const targetWritable = initialTarget?.writable ?? false;
  let currentTargetBaseCid: string | null = initialTarget?.baseCid ?? null;
  let currentPendingDraft: ViewerPendingDraft | null = initialDraft
    ? Object.freeze({ ...initialDraft })
    : null;

  function computeInitialViewState(
    targetModel: Model,
    targetBundle: ViewerBundleReader,
  ): unknown {
    if (!viewer.viewState) return undefined;
    const rawInitial: unknown =
      typeof viewer.viewState.initial === "function"
        ? (
            viewer.viewState.initial as (
              m: Readonly<Model>,
              b: ViewerBundleReader,
            ) => unknown
          )(structuredClone(targetModel), targetBundle)
        : structuredClone(viewer.viewState.initial);
    return structuredClone(viewer.viewState.schema.parse(rawInitial));
  }

  const hasViewState = viewer.viewState !== undefined;
  let currentViewState: unknown = hasViewState
    ? computeInitialViewState(model, currentBundle)
    : undefined;
  let viewStateSeq = 0;

  let originalModel = structuredClone(model);
  let confirmedModel = structuredClone(model);
  let confirmedCid = currentBundle.cid;
  let revision = 0;
  let citationsSeq = 0;
  let currentCitations: ViewerCitationsDirective | null = null;
  let reportSequence = 0;
  let reportQueue: Promise<void> = Promise.resolve();
  let pendingReports = 0;
  const maxQueuedReports = 32;
  let status: ViewerSessionStatus = "open";
  let queue: Promise<void> = Promise.resolve();
  let closing: Promise<ViewerSessionOutcome> | undefined;
  let aborting: Promise<ViewerSessionOutcome> | undefined;
  let outcome: ViewerSessionOutcome | undefined;
  let lastDraftSuspended = false;
  let stagedDraft:
    { readonly revision: number; readonly confirmedCid: string } | undefined;
  const lifetime = new AbortController();
  let queryEpoch = new AbortController();
  const listeners = new Set<(value: ViewerSessionState<Model>) => void>();
  let resolveClosed!: (value: ViewerSessionOutcome) => void;
  const closed = new Promise<ViewerSessionOutcome>((resolve) => {
    resolveClosed = resolve;
  });

  function isReadOnly(): boolean {
    return Boolean(options.readOnly || !currentCodec.save);
  }

  function isDirty(): boolean {
    return !isDeepStrictEqual(model, confirmedModel);
  }

  function currentTarget(): ViewerTargetInfo | null {
    if (targetUri === null || currentTargetBaseCid === null) return null;
    return Object.freeze({
      uri: targetUri,
      writable: targetWritable,
      baseCid: currentTargetBaseCid,
    });
  }

  function currentBundleInfo(): ViewerBundleInfo {
    return Object.freeze({
      cid: currentBundle.cid,
      typeCid: currentBundle.typeCid,
      title: currentBundle.manifest.title,
      description: currentBundle.manifest.description,
    });
  }

  function cloneCitationsDirective(
    directive: ViewerCitationsDirective | null,
  ): ViewerCitationsDirective | null {
    if (directive === null) return null;
    const citations =
      directive.citations !== undefined
        ? Object.freeze(
            directive.citations.map((item) =>
              Object.freeze({
                locator: item.locator,
                ...(item.ref !== undefined ? { ref: item.ref } : {}),
                ...(item.label !== undefined ? { label: item.label } : {}),
                ...(item.kind !== undefined ? { kind: item.kind } : {}),
                ...(item.excerpt !== undefined
                  ? { excerpt: item.excerpt }
                  : {}),
                ...(item.region !== undefined
                  ? {
                      region: Object.freeze({
                        x: item.region.x,
                        y: item.region.y,
                        width: item.region.width,
                        height: item.region.height,
                        ...(item.region.unit !== undefined
                          ? { unit: item.region.unit }
                          : {}),
                      }),
                    }
                  : {}),
              }),
            ),
          )
        : undefined;
    return Object.freeze({
      seq: directive.seq,
      ...(citations !== undefined ? { citations } : {}),
      ...(directive.panelOpen !== undefined
        ? { panelOpen: directive.panelOpen }
        : {}),
      ...(directive.picking !== undefined
        ? { picking: directive.picking }
        : {}),
      ...(directive.focus !== undefined ? { focus: directive.focus } : {}),
      ...(directive.scroll !== undefined ? { scroll: directive.scroll } : {}),
    });
  }

  function currentMeta(): ViewerSessionMeta {
    return Object.freeze({
      revision,
      confirmedCid,
      dirty: isDirty(),
      readOnly: isReadOnly(),
      status,
      bundle: currentBundleInfo(),
      target: currentTarget(),
      pendingDraft: currentPendingDraft,
      citations: cloneCitationsDirective(currentCitations),
      ...(hasViewState
        ? { viewState: structuredClone(currentViewState), viewStateSeq }
        : {}),
    });
  }

  function state(): ViewerSessionState<Model> {
    return {
      model: structuredClone(model),
      meta: currentMeta(),
    };
  }

  function scheduleReport(extra?: {
    readonly outcome?: ViewerSessionOutcome;
  }): Promise<void> {
    if (!options.storage.reportOpenSession) return Promise.resolve();
    if (pendingReports >= maxQueuedReports && !extra?.outcome) {
      options.onDiagnostic?.(
        "Viewer session metadata report queue is full; dropping intermediate report.",
      );
      return reportQueue;
    }
    const payload: ViewerSessionReport = {
      sequence: ++reportSequence,
      revision,
      status,
      inputCid: currentBundle.cid,
      confirmedCid,
      dirty: isDirty(),
      changedFromInput: !isDeepStrictEqual(model, originalModel),
      targetBaseCid: currentTargetBaseCid,
      ...(extra?.outcome ? { outcome: extra.outcome } : {}),
    };
    pendingReports++;
    reportQueue = reportQueue.then(async () => {
      try {
        await options.storage.reportOpenSession!(payload, {
          signal: AbortSignal.timeout(2_000),
        });
      } catch (error) {
        options.onDiagnostic?.(
          `Viewer session metadata report failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        pendingReports = Math.max(0, pendingReports - 1);
      }
    });
    return reportQueue;
  }

  function drainReports(): Promise<void> {
    if (!options.storage.reportOpenSession) return Promise.resolve();
    return Promise.race([
      reportQueue,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        timer.unref();
      }),
    ]);
  }

  function enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const task = queue.then(operation);
    queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function operationSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([lifetime.signal, signal])
      : lifetime.signal;
  }

  function assertOpen(): void {
    if (status !== "open") {
      throw new Error(`Viewer session is ${status}`);
    }
  }

  function assertNotTerminated(): void {
    if (outcome) {
      throw new Error(`Viewer session is ${outcome.status}`);
    }
  }

  function publish(): void {
    for (const listener of listeners) {
      try {
        listener(state());
      } catch {
        /* Observer errors do not affect session operations. */
      }
    }
  }

  function complete(value: ViewerSessionOutcome): ViewerSessionOutcome {
    outcome = Object.freeze(value);
    status = value.status;
    stagedDraft = undefined;
    options.signal?.removeEventListener("abort", onExternalAbort);
    listeners.clear();
    void scheduleReport({ outcome });
    resolveClosed(outcome);
    return outcome;
  }

  async function deriveCurrentBundle(
    value: Model,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    if (isDeepStrictEqual(value, originalModel)) {
      return currentBundle.cid;
    }
    if (isDeepStrictEqual(value, confirmedModel)) {
      return confirmedCid;
    }
    if (!currentCodec.save) {
      throw new Error("Read-only codec has no save serializer");
    }
    const rawPatch: unknown = await currentCodec.save(structuredClone(value), {
      bundle: currentBundle,
      signal,
    });
    signal.throwIfAborted();
    if (
      rawPatch === null ||
      typeof rawPatch !== "object" ||
      Array.isArray(rawPatch)
    ) {
      throw new Error("Codec save must return byte file patches");
    }
    let patchFiles: ViewerFilePatch;
    let previewPath: string | undefined;
    if (isViewerSavePatch(rawPatch)) {
      patchFiles = rawPatch.files;
      if (rawPatch.previewPath !== undefined) {
        previewPath = validateCardPreviewPath(rawPatch.previewPath, [
          currentBundle.manifest.entry,
          currentBundle.manifest.type,
        ]);
      }
    } else {
      patchFiles = rawPatch as ViewerFilePatch;
    }
    const files: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(patchFiles)) {
      safePath(path);
      if (
        pathsConflict(path, ".bundle.yaml") ||
        pathsConflict(path, currentBundle.manifest.type)
      ) {
        throw new Error(
          "Codec save must not replace Bundle metadata or type definition",
        );
      }
      if (!(bytes instanceof Uint8Array)) {
        throw new Error("Codec save must return byte file patches");
      }
      Object.defineProperty(files, path, {
        value: new Uint8Array(bytes),
        enumerable: true,
      });
    }
    if (previewPath !== undefined && !Object.hasOwn(files, previewPath)) {
      throw new Error(
        `Codec save with previewPath "${previewPath}" must include "${previewPath}" in files`,
      );
    }
    const derivedCid = await options.storage.save({
      baseCid: currentBundle.cid,
      files,
      signal,
      ...(previewPath !== undefined ? { previewPath } : {}),
    });
    signal.throwIfAborted();
    const derived = await options.storage.open(derivedCid, { signal });
    if (
      derived.cid !== derivedCid ||
      derived.typeCid !== currentActualType ||
      (await encodeSchema(derived.type)).cid.toString() !== currentActualType
    ) {
      throw new Error("Saved Bundle must retain the original exact type");
    }
    const roundtrip = viewer.model.parse(
      await currentCodec.load(derived, { signal }),
    );
    signal.throwIfAborted();
    if (!isDeepStrictEqual(roundtrip, value)) {
      throw new Error(
        "Original codec cannot preserve the complete model; explicit migration is required",
      );
    }
    return derivedCid;
  }

  function abortSession(
    reason: unknown = new Error("Viewer session aborted"),
  ): Promise<ViewerSessionOutcome> {
    if (outcome) return Promise.resolve(outcome);
    if (aborting) return aborting;
    status = "aborted";
    aborting = enqueue(async () => {
      const done = complete({ status: "aborted" });
      await drainReports();
      return done;
    });
    lifetime.abort(reason);
    return aborting;
  }

  function onExternalAbort(): void {
    void abortSession(options.signal?.reason);
  }

  function beginClosing(): void {
    if (status === "closing") return;
    status = "closing";
    void scheduleReport();
    queryEpoch.abort(new Error("Viewer session is closing"));
  }

  function reopen(): void {
    if (outcome || closing || lifetime.signal.aborted) return;
    queryEpoch = new AbortController();
    status = "open";
    void scheduleReport();
  }

  function runClose(
    request: ViewerOperationOptions,
    optionsClose: { readonly suspendDraft: boolean },
  ): Promise<ViewerSessionOutcome> {
    if (outcome) {
      return outcome.status === "closed"
        ? Promise.resolve(outcome)
        : Promise.reject(new Error(`Viewer session is ${outcome.status}`));
    }
    if (closing) return closing;
    if (status !== "open" && status !== "closing") {
      return Promise.reject(new Error(`Viewer session is ${status}`));
    }
    closing = enqueue(async () => {
      if (outcome?.status === "closed") return outcome;
      const sig = operationSignal(request.signal);
      sig.throwIfAborted();
      let suspendedDraft = false;
      if (
        optionsClose.suspendDraft &&
        !isReadOnly() &&
        isDirty() &&
        currentCodec.save &&
        options.storage.saveOpenDraft
      ) {
        const value = structuredClone(
          viewer.model.parse(structuredClone(model)),
        );
        const draftCid = await deriveCurrentBundle(value, sig);
        sig.throwIfAborted();
        await options.storage.saveOpenDraft({
          baseCid: confirmedCid,
          draftCid,
          revision,
          signal: sig,
        });
        sig.throwIfAborted();
        suspendedDraft = true;
      } else if (!optionsClose.suspendDraft && options.storage.clearOpenDraft) {
        try {
          await options.storage.clearOpenDraft({ signal: sig });
          currentPendingDraft = null;
        } catch {
          // Best-effort draft cleanup must not block normal session close.
        }
        sig.throwIfAborted();
      }
      const finalCid = confirmedCid;
      const finalRevision = revision;
      await options.storage.submit(finalCid, { signal: sig });
      sig.throwIfAborted();
      lastDraftSuspended = suspendedDraft;
      const done = complete({
        status: "closed",
        bundleCid: finalCid,
        revision: finalRevision,
      });
      await drainReports();
      return done;
    }).catch((error: unknown) => {
      closing = undefined;
      reopen();
      throw error;
    });
    beginClosing();
    return closing;
  }

  function prepareShutdown(
    request: ViewerOperationOptions = {},
  ): Promise<ViewerSessionShutdownPrepareResult> {
    if (outcome) {
      return Promise.resolve(
        outcome.status === "closed"
          ? { status: "ready", draftSuspended: lastDraftSuspended }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            },
      );
    }
    if (request.signal?.aborted || lifetime.signal.aborted) {
      return Promise.resolve({
        status: "rejected",
        code: "ABORTED",
        reason: SHUTDOWN_ABORTED_REASON,
      });
    }
    return enqueue(async (): Promise<ViewerSessionShutdownPrepareResult> => {
      if (outcome) {
        return outcome.status === "closed"
          ? { status: "ready", draftSuspended: lastDraftSuspended }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            };
      }
      const sig = operationSignal(request.signal);
      if (isAborted(sig)) {
        return {
          status: "rejected",
          code: "ABORTED",
          reason: SHUTDOWN_ABORTED_REASON,
        };
      }
      const dirtyNow = !isReadOnly() && isDirty();
      if (!dirtyNow) {
        return { status: "ready", draftSuspended: false };
      }
      if (
        typeof currentCodec.save !== "function" ||
        typeof options.storage.saveOpenDraft !== "function"
      ) {
        return {
          status: "rejected",
          code: "UNSAVED_CHANGES",
          reason: SHUTDOWN_UNSAVED_CHANGES_REASON,
        };
      }
      if (
        stagedDraft !== undefined &&
        stagedDraft.revision === revision &&
        stagedDraft.confirmedCid === confirmedCid
      ) {
        return { status: "ready", draftSuspended: true };
      }
      try {
        const value = structuredClone(
          viewer.model.parse(structuredClone(model)),
        );
        const draftCid = await deriveCurrentBundle(value, sig);
        if (isAborted(sig)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        await options.storage.saveOpenDraft({
          baseCid: confirmedCid,
          draftCid,
          revision,
          signal: sig,
        });
        if (isAborted(sig)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        stagedDraft = { revision, confirmedCid };
        return { status: "ready", draftSuspended: true };
      } catch (error) {
        if (lifetime.signal.aborted) {
          void abortSession();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        if (isAborted(sig) || isAbortError(error)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        return {
          status: "rejected",
          code: "DRAFT_SAVE_FAILED",
          reason: formatDraftSaveFailedReason(error),
        };
      }
    });
  }

  function negotiateShutdown(
    request: ViewerOperationOptions = {},
  ): Promise<ViewerSessionShutdownResult> {
    if (outcome) {
      return Promise.resolve(
        outcome.status === "closed"
          ? {
              status: "closed",
              bundleCid: outcome.bundleCid,
              revision: outcome.revision,
              draftSuspended: lastDraftSuspended,
            }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            },
      );
    }
    if (request.signal?.aborted || lifetime.signal.aborted) {
      return Promise.resolve({
        status: "rejected",
        code: "ABORTED",
        reason: SHUTDOWN_ABORTED_REASON,
      });
    }
    return enqueue(async (): Promise<ViewerSessionShutdownResult> => {
      if (outcome) {
        return outcome.status === "closed"
          ? {
              status: "closed",
              bundleCid: outcome.bundleCid,
              revision: outcome.revision,
              draftSuspended: lastDraftSuspended,
            }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            };
      }
      const sig = operationSignal(request.signal);
      if (isAborted(sig)) {
        return {
          status: "rejected",
          code: "ABORTED",
          reason: SHUTDOWN_ABORTED_REASON,
        };
      }
      const dirtyNow = !isReadOnly() && isDirty();
      if (
        dirtyNow &&
        (typeof currentCodec.save !== "function" ||
          typeof options.storage.saveOpenDraft !== "function")
      ) {
        return {
          status: "rejected",
          code: "UNSAVED_CHANGES",
          reason: SHUTDOWN_UNSAVED_CHANGES_REASON,
        };
      }
      beginClosing();
      try {
        if (dirtyNow) {
          const alreadyStaged =
            stagedDraft !== undefined &&
            stagedDraft.revision === revision &&
            stagedDraft.confirmedCid === confirmedCid;
          if (!alreadyStaged) {
            const value = structuredClone(
              viewer.model.parse(structuredClone(model)),
            );
            const draftCid = await deriveCurrentBundle(value, sig);
            if (isAborted(sig)) {
              reopen();
              return {
                status: "rejected",
                code: "ABORTED",
                reason: SHUTDOWN_ABORTED_REASON,
              };
            }
            await options.storage.saveOpenDraft!({
              baseCid: confirmedCid,
              draftCid,
              revision,
              signal: sig,
            });
            if (!isAborted(sig)) {
              stagedDraft = { revision, confirmedCid };
            }
          }
        }
        if (isAborted(sig)) {
          reopen();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        const finalCid = confirmedCid;
        const finalRevision = revision;
        await options.storage.submit(finalCid, { signal: sig });
        lifetime.signal.throwIfAborted();
        lastDraftSuspended = dirtyNow;
        complete({
          status: "closed",
          bundleCid: finalCid,
          revision: finalRevision,
        });
        await drainReports();
        return {
          status: "closed",
          bundleCid: finalCid,
          revision: finalRevision,
          draftSuspended: dirtyNow,
        };
      } catch (error) {
        if (lifetime.signal.aborted) {
          void abortSession();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        reopen();
        if (isAborted(sig) || isAbortError(error)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        if (dirtyNow) {
          return {
            status: "rejected",
            code: "DRAFT_SAVE_FAILED",
            reason: formatDraftSaveFailedReason(error),
          };
        }
        throw error;
      }
    });
  }

  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) {
    onExternalAbort();
  } else {
    void scheduleReport();
  }

  const session: ViewerSession<Model> = {
    viewer,
    get codec() {
      return currentCodec;
    },
    get bundle() {
      return currentBundle;
    },
    get target() {
      return currentTarget();
    },
    get pendingDraft() {
      return currentPendingDraft;
    },
    get model() {
      return structuredClone(model);
    },
    get viewState() {
      return hasViewState ? structuredClone(currentViewState) : undefined;
    },
    get revision() {
      return revision;
    },
    get confirmedCid() {
      return confirmedCid;
    },
    get dirty() {
      return isDirty();
    },
    get readOnly() {
      return isReadOnly();
    },
    get status() {
      return status;
    },
    closed,
    state,
    async query(name, input, signal) {
      assertOpen();
      const queries = viewer.queries;
      if (!queries || !Object.hasOwn(queries, name)) {
        throw new Error(`Unknown query: ${name}`);
      }
      const queryDef = queries[name]!;
      const parsedInput: unknown = structuredClone(
        queryDef.input.parse(cloneToolArguments(input)),
      );
      const activeSignal = AbortSignal.any([
        lifetime.signal,
        queryEpoch.signal,
        ...(signal ? [signal] : []),
      ]);
      activeSignal.throwIfAborted();
      const snapshot = enqueue(() => {
        activeSignal.throwIfAborted();
        assertOpen();
        const copy = structuredClone(
          viewer.model.parse(structuredClone(model)),
        );
        const context = Object.freeze({
          signal: activeSignal,
          sessionId,
          revision,
        });
        return { copy, context };
      });
      const task = snapshot.then(async ({ copy, context }) => {
        activeSignal.throwIfAborted();
        const result: unknown = await queryDef.execute(
          copy,
          parsedInput,
          context,
        );
        activeSignal.throwIfAborted();
        return cloneToolResult(result);
      });
      return waitForQuery(task, activeSignal);
    },
    async apply(name, input, signal) {
      assertOpen();
      if (isReadOnly()) {
        throw new Error("Read-only session prohibits write operators");
      }
      const operators = viewer.operators;
      if (!operators || !Object.hasOwn(operators, name)) {
        throw new Error(`Unknown operator: ${name}`);
      }
      const operatorDef = operators[name]!;
      const parsedInput: unknown = structuredClone(
        operatorDef.input.parse(cloneToolArguments(input)),
      );
      const activeSignal = operationSignal(signal);
      activeSignal.throwIfAborted();
      return enqueue(async () => {
        assertNotTerminated();
        if (isReadOnly()) {
          throw new Error("Read-only session prohibits write operators");
        }
        activeSignal.throwIfAborted();
        const prev = structuredClone(
          viewer.model.parse(structuredClone(model)),
        );
        const rawNext = operatorEnvelope(
          await operatorDef.apply(prev, parsedInput, {
            signal: activeSignal,
          }),
        );
        const next = structuredClone(
          viewer.model.parse(structuredClone(rawNext.model)),
        );
        const result = cloneToolResult(
          Object.hasOwn(rawNext, "result") ? rawNext.result : { content: [] },
        );
        activeSignal.throwIfAborted();
        if (result.isError) return { state: state(), result };
        if (!isDeepStrictEqual(model, next)) {
          model = next;
          revision++;
          stagedDraft = undefined;
          publish();
          void scheduleReport();
        }
        return { state: state(), result };
      });
    },
    async loadBundle(bundleCid, request = {}) {
      assertOpen();
      assertExactBundleCid(bundleCid);
      const sig = operationSignal(request.signal);
      sig.throwIfAborted();
      return enqueue(async () => {
        assertNotTerminated();
        sig.throwIfAborted();
        if ((isDirty() || currentPendingDraft !== null) && !request.force) {
          throw new Error(
            "Cannot load_bundle while unsaved changes or a pending draft exist; save/discard first or pass force: true.",
          );
        }
        const nextSource = await options.storage.open(bundleCid, {
          signal: sig,
        });
        sig.throwIfAborted();
        if (nextSource.cid !== bundleCid) {
          throw new Error("Storage returned a different Bundle CID");
        }
        const nextActualType = (
          await encodeSchema(nextSource.type)
        ).cid.toString();
        if (nextActualType !== nextSource.typeCid) {
          throw new Error(
            "Bundle exact type CID does not match its full definition",
          );
        }
        const nextSelected = types.findIndex(
          (type) => type.typeCid === nextActualType,
        );
        if (nextSelected < 0) {
          throw new Error(`Unsupported exact type: ${nextActualType}`);
        }
        const nextCodec = viewer.codecs[nextSelected]!;
        const nextBundle = freezeBundleReader(nextSource);
        const nextModel = structuredClone(
          viewer.model.parse(await nextCodec.load(nextBundle, { signal: sig })),
        );
        sig.throwIfAborted();
        const nextViewState = hasViewState
          ? computeInitialViewState(nextModel, nextBundle)
          : undefined;

        currentBundle = nextBundle;
        currentActualType = nextActualType;
        currentCodec = nextCodec;
        model = nextModel;
        originalModel = structuredClone(nextModel);
        confirmedModel = structuredClone(nextModel);
        confirmedCid = bundleCid;
        currentPendingDraft = null;
        currentCitations = null;
        if (hasViewState) {
          currentViewState = nextViewState;
          viewStateSeq += 1;
        }
        stagedDraft = undefined;
        revision++;
        publish();
        void scheduleReport();
        return state();
      });
    },
    setViewState(next) {
      assertOpen();
      if (!viewer.viewState) {
        throw new Error("Viewer does not declare viewState");
      }
      const parsed: unknown = structuredClone(
        viewer.viewState.schema.parse(cloneToolValue(next)),
      );
      currentViewState = parsed;
      viewStateSeq += 1;
      publish();
      void scheduleReport();
      return state();
    },
    setCitations(request) {
      assertOpen();
      citationsSeq += 1;
      currentCitations = cloneCitationsDirective({
        seq: citationsSeq,
        ...(request.citations !== undefined
          ? { citations: request.citations }
          : {}),
        ...(request.panelOpen !== undefined
          ? { panelOpen: request.panelOpen }
          : {}),
        ...(request.picking !== undefined ? { picking: request.picking } : {}),
        ...(request.focus !== undefined ? { focus: request.focus } : {}),
        ...(request.scroll !== undefined ? { scroll: request.scroll } : {}),
      });
      publish();
      void scheduleReport();
      return state();
    },
    subscribe(listener) {
      assertOpen();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async save(request = {}) {
      assertOpen();
      if (isReadOnly()) {
        throw new Error("Read-only session prohibits saving");
      }
      return enqueue(async () => {
        assertNotTerminated();
        if (isReadOnly()) {
          throw new Error("Read-only session prohibits saving");
        }
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        const value = structuredClone(
          viewer.model.parse(structuredClone(model)),
        );
        const savedRevision = revision;

        if (
          targetUri !== null &&
          targetWritable &&
          currentTargetBaseCid !== null
        ) {
          if (!options.storage.saveOpenTarget) {
            throw new Error("Viewer storage does not support saving to target");
          }
          const effectiveExpectCid = request.expectCid ?? currentTargetBaseCid;
          if (
            isDeepStrictEqual(value, confirmedModel) &&
            confirmedCid === effectiveExpectCid &&
            request.expectCid === undefined
          ) {
            return {
              status: "unchanged",
              bundleCid: confirmedCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          const localCid = await deriveCurrentBundle(value, signal);
          if (
            localCid === effectiveExpectCid &&
            request.expectCid === undefined
          ) {
            return {
              status: "unchanged",
              bundleCid: localCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          const result = await options.storage.saveOpenTarget({
            cid: localCid,
            expectCid: effectiveExpectCid,
            signal,
          });
          if (result.status === "saved") {
            currentTargetBaseCid = localCid;
            confirmedCid = localCid;
            confirmedModel = value;
            currentPendingDraft = null;
            stagedDraft = undefined;
            publish();
            void scheduleReport();
            return {
              status: "saved",
              bundleCid: localCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          return {
            status: "conflict",
            uri: targetUri,
            baseCid: result.baseCid,
            localCid: result.localCid,
            remoteCid: result.remoteCid,
            revision: savedRevision,
          };
        }

        if (isDeepStrictEqual(value, confirmedModel)) {
          return {
            status: "unchanged",
            bundleCid: confirmedCid,
            revision: savedRevision,
            uri: null,
          };
        }
        const localCid = await deriveCurrentBundle(value, signal);
        if (localCid === confirmedCid) {
          return {
            status: "unchanged",
            bundleCid: localCid,
            revision: savedRevision,
            uri: null,
          };
        }
        confirmedCid = localCid;
        confirmedModel = value;
        currentPendingDraft = null;
        stagedDraft = undefined;
        publish();
        void scheduleReport();
        return {
          status: "saved",
          bundleCid: localCid,
          revision: savedRevision,
          uri: null,
        };
      });
    },
    close(request = {}) {
      return runClose(request, { suspendDraft: false });
    },
    suspendAndClose(request = {}) {
      return runClose(request, { suspendDraft: true });
    },
    negotiateShutdown,
    async restoreDraft(request = {}) {
      assertOpen();
      if (isReadOnly()) {
        throw new Error("Read-only session prohibits restoring drafts");
      }
      if (!currentPendingDraft) {
        throw new Error("No pending draft to restore");
      }
      return enqueue(async () => {
        assertNotTerminated();
        if (isReadOnly()) {
          throw new Error("Read-only session prohibits restoring drafts");
        }
        if (!currentPendingDraft) {
          throw new Error("No pending draft to restore");
        }
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        const draftCid = currentPendingDraft.draftCid;
        const draftBundle = await options.storage.open(draftCid, { signal });
        if (
          draftBundle.cid !== draftCid ||
          draftBundle.typeCid !== currentActualType ||
          (await encodeSchema(draftBundle.type)).cid.toString() !==
            currentActualType
        ) {
          throw new Error("Draft Bundle must match the original exact type");
        }
        const restored = structuredClone(
          viewer.model.parse(await currentCodec.load(draftBundle, { signal })),
        );
        signal.throwIfAborted();
        model = restored;
        revision++;
        currentPendingDraft = null;
        stagedDraft = undefined;
        publish();
        void scheduleReport();
        return state();
      });
    },
    async discardDraft(request = {}) {
      assertOpen();
      return enqueue(async () => {
        assertNotTerminated();
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        if (options.storage.clearOpenDraft) {
          await options.storage.clearOpenDraft({ signal });
        }
        currentPendingDraft = null;
        publish();
        void scheduleReport();
        return state();
      });
    },
    abort: () => abortSession(),
  };

  registerPrepareViewerSessionShutdown(session, prepareShutdown);
  return session;
}
