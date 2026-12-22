import type { KernelClient } from "@ipab/app-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  supportedTypes,
  type ViewerBundleReader,
  type ViewerCodec,
  type ViewerDefinition,
} from "./declarations.js";
import {
  assertExactBundleCid,
  createKernelBundleLoader,
  type KernelBundleLoaderOptions,
  type ViewerBundleLoader,
} from "./host.js";
import type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerSessionMeta,
  ViewerSessionState,
  ViewerSessionStatus,
} from "./shared-types.js";
import {
  cloneToolArguments,
  cloneToolResult,
  cloneToolValue,
} from "./tool-data.js";

export type {
  ViewerBundleInfo,
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerSessionMeta,
  ViewerSessionState,
  ViewerSessionStatus,
};

function combineSignals(signals: readonly (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  for (const sig of active) {
    if (sig.aborted) {
      controller.abort(sig.reason);
      return { signal: controller.signal, dispose() {} };
    }
  }
  const listeners: Array<readonly [AbortSignal, () => void]> = [];
  for (const sig of active) {
    const onAbort = () => {
      controller.abort(sig.reason);
    };
    sig.addEventListener("abort", onAbort, { once: true });
    listeners.push([sig, onAbort]);
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const [sig, onAbort] of listeners) {
        sig.removeEventListener("abort", onAbort);
      }
    },
  };
}

export interface SetCitationsInput {
  readonly citations?: readonly ViewerCitationDirectiveItem[];
  readonly panelOpen?: boolean;
  readonly picking?: boolean;
  readonly focus?: string | number;
  readonly scroll?: boolean;
}

export interface CreateViewerSessionOptions<Model> {
  readonly viewer: ViewerDefinition<Model>;
  readonly bundleCid: string;
  /** Custom read-only bundle loader (mutually exclusive with client). */
  readonly loader?: ViewerBundleLoader;
  /** KernelClient used to construct a default KernelBundleLoader when loader is omitted. */
  readonly client?: KernelClient;
  readonly loaderOptions?: KernelBundleLoaderOptions;
  readonly sessionId?: string | null;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

export interface ViewerSession<Model> {
  readonly viewer: ViewerDefinition<Model>;
  readonly bundleCid: string;
  readonly readOnly: true;
  readonly status: ViewerSessionStatus;
  readonly revision: number;
  readonly closed: Promise<void>;
  state(): ViewerSessionState<Model>;
  query(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
  setCitations(input: SetCitationsInput): ViewerSessionState<Model>;
  setViewState(nextState: unknown): ViewerSessionState<Model>;
  subscribe(listener: (state: ViewerSessionState<Model>) => void): () => void;
  close(): Promise<void>;
}

async function resolveCodec<Model>(
  viewer: ViewerDefinition<Model>,
  typeCid: string,
): Promise<ViewerCodec<Model>> {
  const supported = await supportedTypes(viewer);
  const index = supported.findIndex((entry) => entry.typeCid === typeCid);
  if (index === -1) {
    throw new Error(
      `Unsupported bundle type CID "${typeCid}" for viewer "${viewer.name}"`,
    );
  }
  return viewer.codecs[index]!;
}

function buildBundleInfo(bundle: ViewerBundleReader): ViewerBundleInfo {
  return {
    cid: bundle.cid,
    typeCid: bundle.typeCid,
    title: bundle.manifest.title,
    description: bundle.manifest.description,
  };
}

export async function createViewerSession<Model>(
  options: CreateViewerSessionOptions<Model>,
): Promise<ViewerSession<Model>> {
  if (options.loader !== undefined && options.client !== undefined) {
    throw new Error("Provide loader or client, not both");
  }
  const loader =
    options.loader ??
    (options.client
      ? createKernelBundleLoader(options.client, options.loaderOptions)
      : undefined);
  if (!loader) {
    throw new Error("createViewerSession requires either loader or client");
  }

  const normalizedCid = assertExactBundleCid(options.bundleCid);
  options.signal?.throwIfAborted();

  const bundle = await loader.open(
    normalizedCid,
    options.signal ? { signal: options.signal } : undefined,
  );
  const codec = await resolveCodec(options.viewer, bundle.typeCid);
  options.signal?.throwIfAborted();

  const rawModel = await codec.load(
    bundle,
    options.signal ? { signal: options.signal } : {},
  );
  const validatedModel: Model = options.viewer.model.parse(rawModel);
  const model = structuredClone(validatedModel);
  const bundleInfo = buildBundleInfo(bundle);

  let currentCitations: ViewerCitationsDirective | null = null;
  let citationsSeq = 0;

  let currentViewState: unknown = undefined;
  let viewStateSeq = 0;
  if (options.viewer.viewState !== undefined) {
    const initialRaw: unknown =
      typeof options.viewer.viewState.initial === "function"
        ? (
            options.viewer.viewState.initial as (
              m: Readonly<Model>,
              b: ViewerBundleReader,
            ) => unknown
          )(structuredClone(model), bundle)
        : structuredClone(options.viewer.viewState.initial);
    currentViewState = structuredClone(
      options.viewer.viewState.schema.parse(initialRaw),
    );
  }

  let status: ViewerSessionStatus = "open";
  const revision = 0;
  const sessionId = options.sessionId ?? null;
  const diagnostic = options.onDiagnostic ?? (() => {});
  const shutdownController = new AbortController();
  const inFlightQueries = new Set<Promise<unknown>>();
  const listeners = new Set<(state: ViewerSessionState<Model>) => void>();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function snapshot(): ViewerSessionState<Model> {
    const meta: ViewerSessionMeta = {
      revision,
      bundleCid: normalizedCid,
      readOnly: true,
      status,
      bundle: { ...bundleInfo },
      citations: currentCitations ? structuredClone(currentCitations) : null,
      ...(options.viewer.viewState !== undefined
        ? {
            viewState: structuredClone(currentViewState),
            viewStateSeq,
          }
        : {}),
    };
    return {
      model: structuredClone(model),
      meta,
    };
  }

  function notifyListeners(): void {
    const next = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(structuredClone(next));
      } catch (error) {
        diagnostic(
          error instanceof Error ? error.message : "Viewer subscriber failed",
        );
      }
    }
  }

  function assertOpen(): void {
    if (status !== "open") {
      throw new Error(`Viewer session is ${status}`);
    }
  }

  let closePromise: Promise<void> | undefined;

  async function close(): Promise<void> {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      if (status === "closed") {
        return;
      }
      status = "closing";
      shutdownController.abort(new Error("Viewer session is closing"));
      notifyListeners();
      if (inFlightQueries.size > 0) {
        await Promise.allSettled([...inFlightQueries]);
      }
      status = "closed";
      notifyListeners();
      listeners.clear();
      resolveClosed();
    })();
    return closePromise;
  }

  return {
    viewer: options.viewer,
    bundleCid: normalizedCid,
    readOnly: true,
    get status() {
      return status;
    },
    get revision() {
      return revision;
    },
    closed,
    state: snapshot,

    async query(
      name: string,
      input: unknown,
      signal?: AbortSignal,
    ): Promise<CallToolResult> {
      assertOpen();
      const queryDef = options.viewer.queries?.[name];
      if (!queryDef) {
        throw new Error(`Unknown viewer query "${name}"`);
      }
      const clonedInput = cloneToolArguments(input ?? {});
      const parsedInput: unknown = queryDef.input.parse(clonedInput);
      const combined = combineSignals([shutdownController.signal, signal]);
      combined.signal.throwIfAborted();

      const run = (async (): Promise<CallToolResult> => {
        try {
          const rawResult = await queryDef.execute(
            structuredClone(model),
            parsedInput,
            {
              signal: combined.signal,
              sessionId,
              revision,
            },
          );
          combined.signal.throwIfAborted();
          return cloneToolResult(rawResult);
        } finally {
          combined.dispose();
        }
      })();

      inFlightQueries.add(run);
      try {
        return await run;
      } finally {
        inFlightQueries.delete(run);
      }
    },

    setCitations(input: SetCitationsInput): ViewerSessionState<Model> {
      assertOpen();
      const cloned = cloneToolValue(input) as SetCitationsInput;
      citationsSeq += 1;
      currentCitations = {
        seq: citationsSeq,
        ...(cloned.citations !== undefined
          ? { citations: cloned.citations }
          : {}),
        ...(cloned.panelOpen !== undefined
          ? { panelOpen: cloned.panelOpen }
          : {}),
        ...(cloned.picking !== undefined ? { picking: cloned.picking } : {}),
        ...(cloned.focus !== undefined ? { focus: cloned.focus } : {}),
        ...(cloned.scroll !== undefined ? { scroll: cloned.scroll } : {}),
      };
      notifyListeners();
      return snapshot();
    },

    setViewState(nextState: unknown): ViewerSessionState<Model> {
      assertOpen();
      if (options.viewer.viewState === undefined) {
        throw new Error("Viewer does not declare viewState");
      }
      const cloned = cloneToolValue(nextState);
      const validated: unknown = options.viewer.viewState.schema.parse(cloned);
      currentViewState = structuredClone(validated);
      viewStateSeq += 1;
      notifyListeners();
      return snapshot();
    },

    subscribe(
      listener: (state: ViewerSessionState<Model>) => void,
    ): () => void {
      if (status === "closed") {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    close,
  };
}
