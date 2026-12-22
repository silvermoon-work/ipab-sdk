import { runKernelApp, type KernelApp } from "@ipab/app-sdk";
import {
  createMcpKernelApp,
  type McpKernelServerFactoryContext,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import {
  createViewerKernelApp,
  parseViewerInput,
  runViewer,
  type RunViewerOptions,
} from "@ipab/viewer-sdk";
import type { EditorDefinition } from "./declarations.js";
import {
  createKernelOpenStorage,
  type KernelOpenStorageOptions,
  type OpenStorage,
} from "./host.js";
import { createEditorMcpServer } from "./mcp-apps/index.js";
import {
  createOpenSession,
  type OpenDeriveHandler,
  type OpenSession,
  type OpenSubmitHandler,
} from "./session.js";

export {
  createViewerKernelApp,
  parseViewerInput,
  runViewer,
  type RunViewerOptions,
};

export function parseOpenInput(argv: readonly string[]): {
  readonly bundleCid: string;
} {
  return parseViewerInput(argv);
}

export interface RunEditorOptions<Model = unknown> {
  readonly editor: EditorDefinition<Model>;
  /** Explicit Bundle CID; omit to parse from `ctx.argv` via `parseOpenInput`. */
  readonly bundleCid?: string;
  /** Explicit CLI argv override (mutually exclusive with `bundleCid`). */
  readonly argv?: readonly string[];
  /** Explicit App Bundle CID for loading declared UI views. Defaults to `--app-cid`. */
  readonly appCid?: string;
  /** Force read-only mode. */
  readonly readOnly?: boolean;
  /** Optional custom storage factory (defaults to `createKernelOpenStorage(ctx.kernel.client)`). */
  readonly createStorage?: (ctx: McpKernelServerFactoryContext) => OpenStorage;
  /** Options passed to `createKernelOpenStorage` when `createStorage` is omitted. */
  readonly storageOptions?: KernelOpenStorageOptions;
  /** Optional custom App asset reader (defaults to `ctx.readAppAsset`). */
  readonly readAppAsset?: ReadAppAsset;
  /** Explicit Bundle derivation handler factory (CAR build + uploadCar). */
  readonly createDerive?: (
    ctx: McpKernelServerFactoryContext,
  ) => OpenDeriveHandler | undefined;
  /** Explicit namespace submit handler factory (CAS content.commit). */
  readonly createSubmit?: (
    ctx: McpKernelServerFactoryContext,
  ) => OpenSubmitHandler | undefined;
  /** Optional diagnostic callback. */
  readonly onDiagnostic?: (message: string) => void;
  /** Lifecycle hook called once the Editor session is ready. */
  readonly onSessionReady?: (
    session: OpenSession<Model>,
    ctx: McpKernelServerFactoryContext,
  ) => void | Promise<void>;
}

/**
 * Create a Kernel ABI 1.0 `KernelApp` serving an Editor `OpenSession` over
 * Streamable HTTP MCP (`createMcpKernelApp`).
 *
 * On `session.stop`, closes the in-process `OpenSession` cleanly without
 * implicitly submitting unsaved changes or writing host drafts.
 */
export function createEditorKernelApp<Model = unknown>(
  options: RunEditorOptions<Model>,
): KernelApp {
  if (options.bundleCid !== undefined && options.argv !== undefined) {
    throw new Error("Provide bundleCid or argv, not both");
  }

  return createMcpKernelApp({
    ...(options.appCid !== undefined ? { appCid: options.appCid } : {}),
    ...(options.readAppAsset !== undefined
      ? { readAppAsset: options.readAppAsset }
      : {}),
    ...(options.onDiagnostic !== undefined
      ? { onDiagnostic: options.onDiagnostic }
      : {}),
    createServer: async (ctx) => {
      const effectiveArgv = options.argv ?? ctx.argv;
      const bundleCid =
        options.bundleCid !== undefined
          ? options.bundleCid
          : parseOpenInput(effectiveArgv).bundleCid;

      const storage = options.createStorage
        ? options.createStorage(ctx)
        : createKernelOpenStorage(ctx.kernel.client, options.storageOptions);

      const derive = options.createDerive?.(ctx);
      const submit = options.createSubmit?.(ctx);

      const session = await createOpenSession({
        editor: options.editor,
        bundleCid,
        storage,
        ...(options.readOnly !== undefined
          ? { readOnly: options.readOnly }
          : {}),
        ...(derive !== undefined ? { derive } : {}),
        ...(submit !== undefined ? { submit } : {}),
        signal: ctx.kernel.signal,
      });

      const onAbort = () => {
        void session.close().catch((error: unknown) => {
          options.onDiagnostic?.(
            error instanceof Error ? error.message : "Editor close failed",
          );
        });
      };
      ctx.kernel.signal.addEventListener("abort", onAbort, { once: true });

      const readAppAsset = options.readAppAsset ?? ctx.readAppAsset;
      if (
        readAppAsset === undefined &&
        (options.editor.views?.length ?? 0) > 0
      ) {
        ctx.kernel.signal.removeEventListener("abort", onAbort);
        await session.close();
        throw new Error(
          "Editor declares UI views but no App Bundle CID was provided (pass --app-cid <cid>, options.appCid, or options.readAppAsset)",
        );
      }

      const server = createEditorMcpServer(options.editor, session, {
        ...(readAppAsset !== undefined ? { readAppAsset } : {}),
      });

      const origClose = server.close.bind(server);
      server.close = async () => {
        ctx.kernel.signal.removeEventListener("abort", onAbort);
        await session.close();
        await origClose();
      };

      if (options.onSessionReady) {
        await options.onSessionReady(session, ctx);
      }

      return server;
    },
  });
}

/**
 * Convenience entrypoint that boots an Editor App on Kernel ABI 1.0 via `runKernelApp`.
 */
export async function runEditor<Model = unknown>(
  options: RunEditorOptions<Model>,
): Promise<void> {
  await runKernelApp(createEditorKernelApp(options));
}
