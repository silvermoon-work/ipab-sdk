import { isDeepStrictEqual } from "node:util";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import {
  isOpenSavePatch,
  supportedTypes,
  type BundleCodec,
  type EditorDefinition,
  type OpenBundleReader,
  type OpenFilePatch,
  type OpenOperationOptions,
  type OpenSavePatch,
} from "./declarations.js";
import type { OpenStorage } from "./host.js";
import { pathsConflict, validateCardPreviewPath } from "./preview.js";
import {
  cloneToolArguments,
  cloneToolResult,
  operatorEnvelope,
} from "./tool-data.js";

export type OpenSessionStatus = "open" | "closing" | "closed" | "aborted";

export interface OpenDeriveContext {
  readonly baseCid: string;
  readonly patch: OpenSavePatch;
  readonly bundle: OpenBundleReader;
  readonly signal?: AbortSignal;
}

export type OpenDeriveHandler = (
  ctx: OpenDeriveContext,
) => Promise<{ readonly bundleCid: string }>;

export interface OpenSubmitContext {
  readonly baseCid: string;
  readonly bundleCid: string;
  readonly signal?: AbortSignal;
}

export type OpenSubmitResult =
  | {
      readonly status: "submitted";
      readonly bundleCid: string;
      readonly headCid?: string | null;
      readonly path?: string | null;
    }
  | {
      readonly status: "conflict";
      readonly baseCid: string;
      readonly bundleCid: string;
      readonly headCid?: string | null;
      readonly path?: string | null;
      readonly reason?: string;
    };

export type OpenSubmitHandler = (
  ctx: OpenSubmitContext,
) => Promise<OpenSubmitResult>;

export interface OpenApplyOptions extends OpenOperationOptions {
  /** Optional optimistic-concurrency guard against the current in-process model revision. */
  readonly expectedRevision?: number;
}

export type OpenDeriveResult =
  | {
      readonly status: "derived";
      readonly bundleCid: string;
      readonly baseCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly baseCid: string;
      readonly revision: number;
    };

export interface OpenSubmitOptions extends OpenOperationOptions {
  /** Optional guard verifying the derived Bundle CID being submitted. */
  readonly expectedBundleCid?: string;
}

export type OpenSubmitOutcome =
  | {
      readonly status: "submitted";
      readonly bundleCid: string;
      readonly baseCid: string;
      readonly revision: number;
      readonly headCid: string | null;
      readonly path: string | null;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly baseCid: string;
      readonly revision: number;
      readonly headCid: string | null;
      readonly path: string | null;
    }
  | {
      readonly status: "conflict";
      readonly baseCid: string;
      readonly bundleCid: string;
      readonly revision: number;
      readonly headCid: string | null;
      readonly path: string | null;
      readonly reason?: string;
    };

export type OpenSessionOutcome =
  | {
      readonly status: "closed";
      readonly baseCid: string;
      readonly derivedCid: string | null;
      readonly revision: number;
      readonly dirty: boolean;
    }
  | {
      readonly status: "aborted";
    };

export interface OpenSessionMeta {
  readonly baseCid: string;
  readonly revision: number;
  readonly dirty: boolean;
  readonly derivedCid: string | null;
  readonly readOnly: boolean;
  readonly canDerive: boolean;
  readonly canSubmit: boolean;
  readonly status: OpenSessionStatus;
}

export interface OpenSessionState<Model = unknown> {
  readonly model: Model;
  readonly meta: OpenSessionMeta;
}

export interface OpenSession<Model = unknown> {
  readonly model: Readonly<Model>;
  readonly meta: OpenSessionMeta;
  readonly state: OpenSessionState<Model>;
  readonly closed: Promise<OpenSessionOutcome>;
  subscribe(listener: (state: OpenSessionState<Model>) => void): () => void;
  query(
    name: string,
    input: unknown,
    options?: OpenOperationOptions,
  ): Promise<CallToolResult>;
  apply(
    name: string,
    input: unknown,
    options?: OpenApplyOptions,
  ): Promise<CallToolResult>;
  derive(options?: OpenOperationOptions): Promise<OpenDeriveResult>;
  submit(options?: OpenSubmitOptions): Promise<OpenSubmitOutcome>;
  close(): Promise<OpenSessionOutcome>;
  abort(): Promise<OpenSessionOutcome>;
}

export interface CreateOpenSessionOptions<Model> {
  readonly editor: EditorDefinition<Model>;
  readonly bundleCid: string;
  readonly storage: OpenStorage;
  /** Optional host-managed session identity surfaced in OpenQueryContext. */
  readonly sessionId?: string;
  /** Force read-only mode even when codec.save or derive/submit are supplied. */
  readonly readOnly?: boolean;
  /** Explicit Bundle derivation handler (CAR build + uploadCar). */
  readonly derive?: OpenDeriveHandler;
  /** Optional explicit namespace submit handler (CAS content.commit). */
  readonly submit?: OpenSubmitHandler;
  readonly signal?: AbortSignal;
}

function linkAbortSignals(...signals: readonly (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const source of signals) {
    if (!source) continue;
    if (source.aborted) {
      controller.abort(source.reason);
      return { signal: controller.signal, dispose: () => {} };
    }
    const onAbort = (): void => {
      controller.abort(source.reason);
    };
    source.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => {
      source.removeEventListener("abort", onAbort);
    });
  }
  return {
    signal: controller.signal,
    dispose(): void {
      for (const cleanup of cleanups) {
        cleanup();
      }
    },
  };
}

function normalizeSavePatch(
  raw: OpenFilePatch | OpenSavePatch,
  currentManifestPreview: string | undefined,
): OpenSavePatch {
  const files: OpenFilePatch = isOpenSavePatch(raw) ? raw.files : raw;
  const previewPath = isOpenSavePatch(raw) ? raw.previewPath : undefined;

  const normalizedFiles: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(files)) {
    if (!(value instanceof Uint8Array)) {
      throw new Error(`Save patch entry "${key}" must be a Uint8Array`);
    }
    const normalizedPath = safePath(key);
    if (
      pathsConflict(normalizedPath, ".bundle.yaml") ||
      pathsConflict(normalizedPath, ".bundle-ignore")
    ) {
      throw new Error(
        `Save patch cannot overwrite reserved bundle path "${normalizedPath}"`,
      );
    }
    if (Object.hasOwn(normalizedFiles, normalizedPath)) {
      throw new Error(
        `Duplicate normalized save patch path "${normalizedPath}"`,
      );
    }
    Object.defineProperty(normalizedFiles, normalizedPath, {
      value: new Uint8Array(value),
      enumerable: true,
      configurable: true,
    });
  }

  let normalizedPreviewPath: string | undefined;
  if (previewPath !== undefined) {
    normalizedPreviewPath = validateCardPreviewPath(previewPath);
    if (
      currentManifestPreview !== undefined &&
      currentManifestPreview !== normalizedPreviewPath
    ) {
      throw new Error(
        `Cannot change existing manifest.preview "${currentManifestPreview}" to "${normalizedPreviewPath}"`,
      );
    }
    if (!Object.hasOwn(normalizedFiles, normalizedPreviewPath)) {
      throw new Error(
        `Save patch declares previewPath "${normalizedPreviewPath}" without providing that file`,
      );
    }
  }

  return Object.freeze({
    files: Object.freeze(normalizedFiles),
    ...(normalizedPreviewPath !== undefined
      ? { previewPath: normalizedPreviewPath }
      : {}),
  });
}

async function findCodec<Model>(
  editor: EditorDefinition<Model>,
  typeCid: string,
): Promise<BundleCodec<Model, OpenFilePatch | OpenSavePatch> | undefined> {
  for (const codec of editor.codecs) {
    const encoded = await encodeSchema(codec.type);
    if (encoded.cid.toString() === typeCid) {
      return codec;
    }
  }
  return undefined;
}

/**
 * Create an in-process Editor session with serialized write execution and
 * explicit separation between `apply`, `derive`, and `submit`.
 */
export async function createOpenSession<Model>(
  options: CreateOpenSessionOptions<Model>,
): Promise<OpenSession<Model>> {
  const { editor, storage } = options;
  CID.parse(options.bundleCid);

  const initialBundle = await storage.openBundle(
    options.bundleCid,
    options.signal !== undefined ? { signal: options.signal } : undefined,
  );

  const codec = await findCodec(editor, initialBundle.typeCid);
  if (!codec) {
    const allowed = (await supportedTypes(editor))
      .map((entry) => entry.typeCid)
      .join(", ");
    throw new Error(
      `Unsupported Bundle Type CID "${initialBundle.typeCid}"; expected one of: ${allowed}`,
    );
  }

  const rawModel = await codec.load(initialBundle, {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  let currentModel: Model = structuredClone(editor.model.parse(rawModel));

  const sessionId = options.sessionId ?? null;
  const readOnly = options.readOnly === true;
  const canDerive =
    !readOnly &&
    typeof codec.save === "function" &&
    options.derive !== undefined;
  const canSubmit = !readOnly && canDerive && options.submit !== undefined;

  let currentBundle: OpenBundleReader = initialBundle;
  let derivedBundle: OpenBundleReader | null = null;
  let baseCid = initialBundle.cid;
  let revision = 0;
  let dirty = false;
  let derivedCid: string | null = null;
  let status: OpenSessionStatus = "open";

  const sessionAbort = new AbortController();
  const listeners = new Set<(state: OpenSessionState<Model>) => void>();

  let resolveClosed!: (outcome: OpenSessionOutcome) => void;
  let closedSettled = false;
  const closedPromise = new Promise<OpenSessionOutcome>((resolve) => {
    resolveClosed = resolve;
  });

  function settleClosed(outcome: OpenSessionOutcome): void {
    if (closedSettled) return;
    closedSettled = true;
    resolveClosed(outcome);
  }

  function snapshotMeta(): OpenSessionMeta {
    return Object.freeze({
      baseCid,
      revision,
      dirty,
      derivedCid,
      readOnly,
      canDerive,
      canSubmit,
      status,
    });
  }

  function snapshotState(): OpenSessionState<Model> {
    return Object.freeze({
      model: structuredClone(currentModel),
      meta: snapshotMeta(),
    });
  }

  function notify(): void {
    const state = snapshotState();
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // Isolate subscriber failures from session state transitions.
      }
    }
  }

  let writeTail: Promise<void> = Promise.resolve();
  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = writeTail.then(task, task);
    writeTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  function assertOpen(action: string): void {
    if (status !== "open") {
      throw new Error(
        `Cannot ${action}: session is "${status}" (must be "open")`,
      );
    }
  }

  const session: OpenSession<Model> = {
    get model(): Readonly<Model> {
      return structuredClone(currentModel);
    },
    get meta(): OpenSessionMeta {
      return snapshotMeta();
    },
    get state(): OpenSessionState<Model> {
      return snapshotState();
    },
    get closed(): Promise<OpenSessionOutcome> {
      return closedPromise;
    },

    subscribe(listener: (state: OpenSessionState<Model>) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async query(
      name: string,
      input: unknown,
      opOptions?: OpenOperationOptions,
    ): Promise<CallToolResult> {
      assertOpen(`execute query "${name}"`);
      const queryDef = editor.queries?.[name];
      if (!queryDef) {
        throw new Error(`Unknown query "${name}"`);
      }
      const clonedInput = cloneToolArguments(input ?? {});
      const parsedInput: unknown = queryDef.input.parse(clonedInput);
      const modelSnapshot = structuredClone(currentModel);
      const revSnapshot = revision;
      const linked = linkAbortSignals(
        options.signal,
        sessionAbort.signal,
        opOptions?.signal,
      );
      try {
        const result = await queryDef.execute(modelSnapshot, parsedInput, {
          signal: linked.signal,
          sessionId,
          revision: revSnapshot,
        });
        return cloneToolResult(result);
      } finally {
        linked.dispose();
      }
    },

    apply(
      name: string,
      input: unknown,
      opOptions?: OpenApplyOptions,
    ): Promise<CallToolResult> {
      return enqueueWrite(async () => {
        assertOpen(`apply operator "${name}"`);
        if (readOnly) {
          throw new Error(
            `Cannot apply operator "${name}": session is read-only`,
          );
        }
        const operatorDef = editor.operators?.[name];
        if (!operatorDef) {
          throw new Error(`Unknown operator "${name}"`);
        }
        if (
          opOptions?.expectedRevision !== undefined &&
          opOptions.expectedRevision !== revision
        ) {
          throw new Error(
            `Revision conflict applying "${name}": expected revision ${String(opOptions.expectedRevision)}, actual revision ${String(revision)}`,
          );
        }
        const clonedInput = cloneToolArguments(input ?? {});
        const parsedInput: unknown = operatorDef.input.parse(clonedInput);
        const linked = linkAbortSignals(
          options.signal,
          sessionAbort.signal,
          opOptions?.signal,
        );
        try {
          const rawOutcome = await operatorDef.apply(
            structuredClone(currentModel),
            parsedInput,
            { signal: linked.signal },
          );
          const envelope = operatorEnvelope(rawOutcome);
          const nextModel = structuredClone(editor.model.parse(envelope.model));
          const changed = !isDeepStrictEqual(currentModel, nextModel);
          const toolResult: CallToolResult =
            envelope.result !== undefined
              ? cloneToolResult(envelope.result)
              : {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        operator: name,
                        revision: changed ? revision + 1 : revision,
                        changed,
                      }),
                    },
                  ],
                };
          if (changed) {
            currentModel = nextModel;
            revision += 1;
            dirty = true;
            derivedCid = null;
            derivedBundle = null;
            notify();
          }
          return toolResult;
        } finally {
          linked.dispose();
        }
      });
    },

    derive(opOptions?: OpenOperationOptions): Promise<OpenDeriveResult> {
      return enqueueWrite(async () => {
        assertOpen("derive bundle");
        if (!canDerive || codec.save === undefined) {
          throw new Error(
            "Bundle derivation is unsupported in this session (requires writable mode, codec.save, and derive handler)",
          );
        }
        if (!dirty && derivedCid === null) {
          return {
            status: "unchanged",
            bundleCid: baseCid,
            baseCid,
            revision,
          };
        }
        if (derivedCid !== null) {
          return {
            status: "unchanged",
            bundleCid: derivedCid,
            baseCid,
            revision,
          };
        }
        const linked = linkAbortSignals(
          options.signal,
          sessionAbort.signal,
          opOptions?.signal,
        );
        try {
          const rawPatch = await codec.save(structuredClone(currentModel), {
            bundle: currentBundle,
            signal: linked.signal,
          });
          const patch = normalizeSavePatch(
            rawPatch,
            currentBundle.manifest.preview,
          );
          const deriveRes = await options.derive({
            baseCid,
            patch,
            bundle: currentBundle,
            signal: linked.signal,
          });
          if (
            typeof deriveRes.bundleCid !== "string" ||
            deriveRes.bundleCid.trim().length === 0
          ) {
            throw new Error("derive() handler must return a valid bundleCid");
          }
          CID.parse(deriveRes.bundleCid);
          const verifiedBundle = await storage.openBundle(deriveRes.bundleCid, {
            signal: linked.signal,
          });
          if (verifiedBundle.typeCid !== currentBundle.typeCid) {
            throw new Error(
              `Derived Bundle Type CID "${verifiedBundle.typeCid}" does not match expected "${currentBundle.typeCid}"`,
            );
          }
          derivedCid = verifiedBundle.cid;
          derivedBundle = verifiedBundle;
          notify();
          return {
            status: "derived",
            bundleCid: derivedCid,
            baseCid,
            revision,
          };
        } finally {
          linked.dispose();
        }
      });
    },

    submit(opOptions?: OpenSubmitOptions): Promise<OpenSubmitOutcome> {
      return enqueueWrite(async () => {
        assertOpen("submit bundle");
        if (!canSubmit) {
          throw new Error(
            "Bundle submission is unsupported in this session (requires writable mode, derive capability, and submit handler)",
          );
        }
        if (!dirty && derivedCid === null) {
          return {
            status: "unchanged",
            bundleCid: baseCid,
            baseCid,
            revision,
            headCid: null,
            path: null,
          };
        }
        if (derivedCid === null) {
          throw new Error(
            "No derived Bundle CID for current revision; call derive() before submit()",
          );
        }
        if (
          opOptions?.expectedBundleCid !== undefined &&
          opOptions.expectedBundleCid !== derivedCid
        ) {
          throw new Error(
            `Expected derived Bundle CID "${opOptions.expectedBundleCid}" does not match current derivedCid "${derivedCid}"`,
          );
        }
        const linked = linkAbortSignals(
          options.signal,
          sessionAbort.signal,
          opOptions?.signal,
        );
        try {
          const submittedCid = derivedCid;
          const result = await options.submit({
            baseCid,
            bundleCid: submittedCid,
            signal: linked.signal,
          });
          if (result.status === "conflict") {
            return {
              status: "conflict",
              baseCid,
              bundleCid: submittedCid,
              revision,
              headCid: result.headCid ?? null,
              path: result.path ?? null,
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            };
          }
          baseCid = submittedCid;
          if (derivedBundle !== null) {
            currentBundle = derivedBundle;
          }
          derivedCid = null;
          derivedBundle = null;
          dirty = false;
          notify();
          return {
            status: "submitted",
            bundleCid: baseCid,
            baseCid,
            revision,
            headCid: result.headCid ?? null,
            path: result.path ?? null,
          };
        } finally {
          linked.dispose();
        }
      });
    },

    close(): Promise<OpenSessionOutcome> {
      return enqueueWrite(async () => {
        if (status === "closed" || status === "aborted") {
          return closedPromise;
        }
        status = "closing";
        sessionAbort.abort(new Error("Session closed"));
        notify();
        status = "closed";
        notify();
        const outcome: OpenSessionOutcome = {
          status: "closed",
          baseCid,
          derivedCid,
          revision,
          dirty,
        };
        settleClosed(outcome);
        return outcome;
      });
    },

    abort(): Promise<OpenSessionOutcome> {
      if (status === "closed" || status === "aborted") {
        return closedPromise;
      }
      status = "aborted";
      sessionAbort.abort(new Error("Session aborted"));
      notify();
      const outcome: OpenSessionOutcome = { status: "aborted" };
      settleClosed(outcome);
      return Promise.resolve(outcome);
    },
  };

  if (options.signal) {
    if (options.signal.aborted) {
      void session.abort();
    } else {
      options.signal.addEventListener(
        "abort",
        () => {
          void session.abort();
        },
        { once: true },
      );
    }
  }

  return session;
}
