import {
  encodeSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle/data";
import { normalizeAssetPath, normalizeAssetRoot } from "@ipab/mcp-apps-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
export { ImageContentSchema } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";

/** Alias for exact Bundle Type definition from @ipab/bundle/data. */
export type BundleTypeDefinition = BundleType;

/** A synchronous runtime validator; Zod schemas satisfy this contract. */
export interface SchemaParser<T> {
  parse(value: unknown): T;
}

export interface ViewerBundleReader {
  readonly cid: string;
  readonly typeCid: string;
  readonly type: BundleType;
  readonly manifest: BundleManifest;
  readonly files: readonly string[];
  readFile(
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}

export interface ViewerOperationOptions {
  readonly signal?: AbortSignal;
}

export interface ViewerCodecContext {
  readonly signal?: AbortSignal;
}

/** Read-only Codec: decodes an exact DAG Bundle to an in-memory Model. */
export interface ViewerCodec<Model> {
  /** Exact Bundle Type Schema definition (used for exact matching and supportedTypes). */
  readonly type: BundleTypeDefinition;
  load(
    bundle: ViewerBundleReader,
    ctx: ViewerCodecContext,
  ): Promise<Model> | Model;
}

/** Captured with the isolated model before the query executes. */
export interface ViewerQueryContext {
  /** Aborted by caller cancellation or session shutdown. */
  readonly signal: AbortSignal;
  /** Host-managed session identity; null for hosts that do not supply it. */
  readonly sessionId: string | null;
  /** Authoritative model revision. */
  readonly revision: number;
}

/** Read-only content slice / projection (never mutates Model; exposed to both model and app). */
export interface ViewerQuery<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  /** Optional interactive view URI to open in an MCP Host. */
  readonly viewUri?: `ui://${string}`;
  execute(
    model: Readonly<Model>,
    input: Input,
    ctx: ViewerQueryContext,
  ): Promise<CallToolResult> | CallToolResult;
}

/** View declaration (Node side): declares an offline self-contained frontend entry asset. */
export interface ViewerViewDeclaration {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  /** Optional static asset root subdirectory under "resources/" (defaults to "resources/mcp"). */
  readonly assetRoot?: string;
  /** Path inside the App Bundle to the self-contained HTML entry (e.g. "resources/mcp/viewer.html"). */
  readonly entry: string;
}

/** Optional bidirectional, non-persistent view-level state declaration (does not affect document revision). */
export interface ViewerViewStateDeclaration<Model, ViewState = unknown> {
  /** Runtime validator (and JSON Schema source when using Zod) for the view-level state. */
  readonly schema: SchemaParser<ViewState>;
  /** Initial view state value or factory derived from the loaded model/bundle. */
  readonly initial:
    | ViewState
    | ((model: Readonly<Model>, bundle: ViewerBundleReader) => ViewState);
  /** Optional human/Agent description of what this viewState controls (appended to MCP tool descriptions). */
  readonly description?: string;
}

/** Strictly read-only Viewer definition for viewing, pointing/selection feedback, and read-only queries. */
export interface ViewerDefinition<Model> {
  readonly name: string;
  readonly version: string;
  /** Optional default static asset root subdirectory under "resources/" for views. */
  readonly assetRoot?: string;
  /** In-memory model runtime validator. */
  readonly model: SchemaParser<Model>;
  /** One or more exact read-only Bundle codecs sharing the same in-memory Model. */
  readonly codecs: readonly [ViewerCodec<Model>, ...ViewerCodec<Model>[]];
  /** Read-only queries / projections (registered with readOnlyHint: true, visibility: ["model", "app"]). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queries?: Readonly<Record<string, ViewerQuery<Model, any>>>;
  /** Optional interactive views (omit for headless / agent-only viewers). */
  readonly views?: readonly ViewerViewDeclaration[];
  /** Optional bidirectional, non-persistent view-level state synchronized between Agent and Views. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly viewState?: ViewerViewStateDeclaration<Model, any>;
}

const RESERVED_TOOL_NAMES = new Set([
  "session_state",
  "set_citations",
  "get_view_state",
  "set_view_state",
]);

function validateUiResourceUri(uri: string): void {
  if (!uri.startsWith("ui://")) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must start with "ui://"`,
    );
  }
  if (/\s/.test(uri)) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must not contain whitespace`,
    );
  }
  const rest = uri.slice("ui://".length);
  if (!rest || rest.startsWith("/")) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must include a non-empty host/path after "ui://"`,
    );
  }
}

function validateViews(
  views: readonly ViewerViewDeclaration[] | undefined,
  normalizedAppAssetRoot: string | undefined,
): {
  readonly viewUris: Set<string>;
  readonly frozenViews: readonly ViewerViewDeclaration[];
} {
  const viewNames = new Set<string>();
  const viewUris = new Set<string>();
  const frozenViews: ViewerViewDeclaration[] = [];

  if (views) {
    for (const view of views) {
      if (!view.name.trim()) {
        throw new Error("Viewer view name must not be empty");
      }
      if (!view.entry.trim()) {
        throw new Error(`Viewer view "${view.name}" entry must not be empty`);
      }
      validateUiResourceUri(view.resourceUri);
      if (viewNames.has(view.name)) {
        throw new Error(`Duplicate viewer view name: ${view.name}`);
      }
      if (viewUris.has(view.resourceUri)) {
        throw new Error(
          `Duplicate viewer view resourceUri: ${view.resourceUri}`,
        );
      }
      const normalizedViewAssetRoot =
        view.assetRoot !== undefined
          ? normalizeAssetRoot(view.assetRoot)
          : undefined;
      const effectiveAssetRoot =
        normalizedViewAssetRoot ?? normalizedAppAssetRoot;
      if (effectiveAssetRoot !== undefined) {
        const normalizedEntry = normalizeAssetPath(view.entry);
        if (
          normalizedEntry.startsWith("resources/") &&
          !normalizedEntry.startsWith(`${effectiveAssetRoot}/`)
        ) {
          throw new Error(
            `Viewer view "${view.name}" entry "${normalizedEntry}" must be inside assetRoot "${effectiveAssetRoot}/".`,
          );
        }
      }
      viewNames.add(view.name);
      viewUris.add(view.resourceUri);
      frozenViews.push(
        Object.freeze({
          ...view,
          ...(normalizedViewAssetRoot !== undefined
            ? { assetRoot: normalizedViewAssetRoot }
            : {}),
        }),
      );
    }
  }

  return { viewUris, frozenViews };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyViewerQuery<Model> = ViewerQuery<Model, any>;

function validateQueries<Model>(
  queries: Readonly<Record<string, AnyViewerQuery<Model>>> | undefined,
  viewUris: ReadonlySet<string>,
): {
  readonly frozenQueries: Readonly<Record<string, AnyViewerQuery<Model>>>;
} {
  const frozenQueries: Record<string, AnyViewerQuery<Model>> = {};
  if (queries) {
    const queryEntries = Object.entries(queries) as [
      string,
      ViewerQuery<Model>,
    ][];
    for (const [name, query] of queryEntries) {
      if (!name.trim()) {
        throw new Error("Viewer query name must not be empty");
      }
      if (RESERVED_TOOL_NAMES.has(name)) {
        throw new Error(
          `Viewer query name "${name}" is reserved by viewer-sdk`,
        );
      }
      if (query.viewUri !== undefined) {
        validateUiResourceUri(query.viewUri);
        if (!viewUris.has(query.viewUri)) {
          throw new Error(
            `Viewer query "${name}" references undeclared viewUri: ${query.viewUri}`,
          );
        }
      }
      frozenQueries[name] = Object.freeze({ ...query });
    }
  }
  return { frozenQueries };
}

export function defineViewer<
  Model,
  QueryInputs extends Readonly<Record<string, unknown>> = Record<never, never>,
  ViewState = unknown,
>(definition: {
  readonly name: string;
  readonly version: string;
  readonly assetRoot?: string;
  readonly model: SchemaParser<Model>;
  readonly codecs: readonly [
    ViewerCodec<NoInfer<Model>>,
    ...ViewerCodec<NoInfer<Model>>[],
  ];
  readonly queries?: {
    readonly [K in keyof QueryInputs]: ViewerQuery<
      NoInfer<Model>,
      QueryInputs[K]
    >;
  };
  readonly views?: readonly ViewerViewDeclaration[];
  readonly viewState?: ViewerViewStateDeclaration<NoInfer<Model>, ViewState>;
}): ViewerDefinition<Model> {
  if (!definition.name.trim()) {
    throw new Error("Viewer name must not be empty");
  }
  if (!definition.version.trim()) {
    throw new Error("Viewer version must not be empty");
  }
  if (definition.codecs.length === 0) {
    throw new Error("Viewer must declare at least one codec");
  }

  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  const frozenCodecs = definition.codecs.map((codec) =>
    Object.freeze({
      type: structuredClone(codec.type),
      load: codec.load.bind(codec),
    }),
  ) as unknown as readonly [ViewerCodec<Model>, ...ViewerCodec<Model>[]];

  const { viewUris, frozenViews } = validateViews(
    definition.views,
    normalizedAppAssetRoot,
  );
  const { frozenQueries } = validateQueries(definition.queries, viewUris);

  const frozenViewState = definition.viewState
    ? Object.freeze({
        schema: definition.viewState.schema,
        initial:
          typeof definition.viewState.initial === "function"
            ? definition.viewState.initial
            : structuredClone(definition.viewState.initial),
        ...(definition.viewState.description !== undefined
          ? { description: definition.viewState.description }
          : {}),
      })
    : undefined;

  return Object.freeze({
    name: definition.name,
    version: definition.version,
    ...(normalizedAppAssetRoot !== undefined
      ? { assetRoot: normalizedAppAssetRoot }
      : {}),
    model: definition.model,
    codecs: Object.freeze(frozenCodecs),
    ...(definition.queries ? { queries: Object.freeze(frozenQueries) } : {}),
    ...(definition.views ? { views: Object.freeze(frozenViews) } : {}),
    ...(frozenViewState ? { viewState: frozenViewState } : {}),
  });
}

export interface SupportedViewerType {
  readonly typeCid: string;
  readonly type: BundleType;
}

/** Derive exact Bundle Type CIDs from a ViewerDefinition for prepareApp and session dispatch. */
export async function supportedTypes<Model>(
  viewer: Pick<ViewerDefinition<Model>, "codecs">,
): Promise<readonly SupportedViewerType[]> {
  const seen = new Set<string>();
  const result: SupportedViewerType[] = [];
  for (const codec of viewer.codecs) {
    const schema = await encodeSchema(codec.type);
    const typeCid = schema.cid.toString();
    if (seen.has(typeCid)) {
      throw new Error(`Duplicate exact type across viewer codecs: ${typeCid}`);
    }
    seen.add(typeCid);
    result.push({ typeCid, type: structuredClone(schema.type) });
  }
  return result;
}
