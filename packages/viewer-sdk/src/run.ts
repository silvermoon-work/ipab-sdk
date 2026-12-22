import { runKernelApp, type KernelApp } from "@ipab/app-sdk";
import {
  createMcpKernelApp,
  parseAppCidFromArgv,
  type McpKernelServerFactoryContext,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import type { ViewerDefinition } from "./declarations.js";
import {
  assertExactBundleCid,
  createKernelBundleLoader,
  type KernelBundleLoaderOptions,
  type ViewerBundleLoader,
} from "./host.js";
import { createViewerMcpServer } from "./mcp-apps.js";
import { createViewerSession } from "./session.js";

export interface RunViewerOptions<Model = unknown> {
  readonly viewer: ViewerDefinition<Model>;
  /** Exact content Bundle CID to view. Omit to parse from process/session argv. */
  readonly bundleCid?: string;
  /** Explicit CLI argv override (mutually exclusive with bundleCid). */
  readonly argv?: readonly string[];
  /** Explicit App Bundle CID for loading declared UI views. Defaults to --app-cid. */
  readonly appCid?: string;
  /** Optional custom asset reader for declared UI views (useful in tests). */
  readonly readAppAsset?: ReadAppAsset;
  /** Optional custom bundle loader (useful in tests). */
  readonly loader?: ViewerBundleLoader;
  /** Optional limits for the default KernelBundleLoader. */
  readonly loaderOptions?: KernelBundleLoaderOptions;
  /** Optional diagnostic callback. */
  readonly onDiagnostic?: (message: string) => void;
}

/**
 * Parse a single exact content Bundle CID from Viewer CLI arguments.
 * Ignores `--app-cid <cid>`, `--app-cid=<cid>`, and `--no-open`.
 *
 * When `explicitBundleCid` is provided, business argv (after stripping asset
 * and `--no-open` arguments) may either omit the target CID or repeat the exact
 * same CID; conflicting CIDs and extra arguments are rejected.
 */
export function parseViewerInput(
  argv: readonly string[],
  explicitBundleCid?: string,
): {
  readonly bundleCid: string;
} {
  const { restArgv } = parseAppCidFromArgv(argv);
  const business = restArgv.filter((arg) => arg !== "--no-open");

  if (explicitBundleCid !== undefined) {
    const validatedExplicit = assertExactBundleCid(explicitBundleCid);
    if (business.length === 0) {
      return { bundleCid: validatedExplicit };
    }
    if (business.length > 1) {
      throw new Error(
        `Unexpected extra arguments when bundleCid is explicitly provided (${String(business.length)} arguments)`,
      );
    }
    const argvCid = assertExactBundleCid(business[0]!);
    if (argvCid !== validatedExplicit) {
      throw new Error(
        `Conflicting content Bundle CID: explicit "${validatedExplicit}" does not match argv "${argvCid}"`,
      );
    }
    return { bundleCid: validatedExplicit };
  }

  if (business.length !== 1) {
    throw new Error("Expected exactly one content Bundle CID");
  }
  return { bundleCid: assertExactBundleCid(business[0]!) };
}

function buildViewerServerFactory<Model>(options: RunViewerOptions<Model>) {
  return async (ctx: McpKernelServerFactoryContext) => {
    const effectiveArgv = options.argv ?? ctx.argv;
    const { bundleCid } = parseViewerInput(effectiveArgv, options.bundleCid);

    const loader =
      options.loader ??
      createKernelBundleLoader(ctx.kernel.client, options.loaderOptions);

    const session = await createViewerSession({
      viewer: options.viewer,
      bundleCid,
      loader,
      signal: ctx.kernel.signal,
      ...(options.onDiagnostic !== undefined
        ? { onDiagnostic: options.onDiagnostic }
        : {}),
    });

    const onAbort = () => {
      void session.close().catch((error: unknown) => {
        options.onDiagnostic?.(
          error instanceof Error ? error.message : "Viewer close failed",
        );
      });
    };
    ctx.kernel.signal.addEventListener("abort", onAbort, { once: true });

    const readAppAsset = options.readAppAsset ?? ctx.readAppAsset;
    if (readAppAsset === undefined && (options.viewer.views?.length ?? 0) > 0) {
      ctx.kernel.signal.removeEventListener("abort", onAbort);
      await session.close();
      throw new Error(
        "Viewer declares UI views but no App Bundle CID was provided (pass --app-cid <cid>, options.appCid, or options.readAppAsset)",
      );
    }

    const server = createViewerMcpServer(options.viewer, session, {
      ...(readAppAsset !== undefined ? { readAppAsset } : {}),
    });

    const origClose = server.close.bind(server);
    server.close = async () => {
      ctx.kernel.signal.removeEventListener("abort", onAbort);
      await session.close();
      await origClose();
    };

    return server;
  };
}

/**
 * Create a Kernel ABI 1.0 `KernelApp` serving a read-only IPAB Viewer over Streamable HTTP MCP.
 */
export function createViewerKernelApp<Model>(
  options: RunViewerOptions<Model>,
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
    createServer: buildViewerServerFactory(options),
  });
}

/**
 * Standard read-only Viewer entry point on Kernel ABI 1.0 (`runKernelApp` + Streamable HTTP MCP).
 */
export async function runViewer<Model>(
  options: RunViewerOptions<Model>,
): Promise<void> {
  await runKernelApp(createViewerKernelApp(options));
}
