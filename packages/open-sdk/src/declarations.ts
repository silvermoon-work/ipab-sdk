import { normalizeAssetPath, normalizeAssetRoot } from "@ipab/mcp-apps-sdk";
import {
  defineViewer,
  supportedTypes as viewerSupportedTypes,
  type BundleTypeDefinition,
  type SchemaParser,
  type SupportedViewerType,
  type ViewerBundleReader,
  type ViewerCodec,
  type ViewerDefinition,
  type ViewerOperationOptions,
  type ViewerQuery,
  type ViewerQueryContext,
  type ViewerViewDeclaration,
} from "@ipab/viewer-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export { ImageContentSchema } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";
export {
  defineViewer,
  type BundleTypeDefinition,
  type SchemaParser,
  type ViewerBundleReader,
  type ViewerCodec,
  type ViewerDefinition,
  type ViewerOperationOptions,
  type ViewerQuery,
  type ViewerQueryContext,
  type ViewerViewDeclaration,
};

export type OpenBundleReader = ViewerBundleReader;
export type OpenQueryContext = ViewerQueryContext;
export type OpenOperationOptions = ViewerOperationOptions;
export type EditorQuery<Model, Input = unknown> = ViewerQuery<Model, Input>;
export type EditorViewDeclaration = ViewerViewDeclaration;

export type OpenFilePatch = Readonly<Record<string, Uint8Array>>;

export interface OpenSavePatch {
  readonly files: OpenFilePatch;
  /** Explicit Bundle-relative path to set as manifest.preview on first-time attachment. */
  readonly previewPath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isOpenSavePatch(value: unknown): value is OpenSavePatch {
  if (!isPlainRecord(value) || !Object.hasOwn(value, "files")) {
    return false;
  }
  if (!isPlainRecord(value.files)) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (key !== "files" && key !== "previewPath") {
      return false;
    }
  }
  if (
    Object.hasOwn(value, "previewPath") &&
    value.previewPath !== undefined &&
    typeof value.previewPath !== "string"
  ) {
    return false;
  }
  for (const entry of Object.values(value.files)) {
    if (!(entry instanceof Uint8Array)) {
      return false;
    }
  }
  return true;
}

/** Bidirectional Codec: extends ViewerCodec with optional save serialization. */
export interface BundleCodec<
  Model,
  SaveResult extends OpenFilePatch | OpenSavePatch = OpenFilePatch,
> extends ViewerCodec<Model> {
  /** Omit for read-only formats. */
  save?(
    model: Readonly<Model>,
    ctx: { readonly bundle: OpenBundleReader; readonly signal?: AbortSignal },
  ): Promise<SaveResult> | SaveResult;
}

export interface OperatorApplyResult<Model> {
  readonly model: Model;
  readonly result?: CallToolResult;
}

/** Pure write state transition Prev -> Next (only exposed in writable Editor sessions). */
export interface EditorOperator<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<OperatorApplyResult<Model>> | OperatorApplyResult<Model>;
}

/** Minimal Editor definition. */
export interface EditorDefinition<Model> {
  readonly name: string;
  readonly version: string;
  /** Optional default static asset root subdirectory under "resources/" for views. */
  readonly assetRoot?: string;
  /** In-memory model runtime validator. */
  readonly model: SchemaParser<Model>;
  /** One or more exact Bundle codecs sharing the same in-memory Model. */
  readonly codecs: readonly [
    BundleCodec<Model, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<Model, OpenFilePatch | OpenSavePatch>[],
  ];
  /** Read-only queries / projections (registered with readOnlyHint: true). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queries?: Readonly<Record<string, EditorQuery<Model, any>>>;
  /** Write operators (serialized through the session queue; only exposed when writable). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly operators?: Readonly<Record<string, EditorOperator<Model, any>>>;
  /** Optional interactive views (omit for headless / agent-only editors). */
  readonly views?: readonly EditorViewDeclaration[];
}

const RESERVED_EDITOR_TOOL_NAMES = new Set([
  "session_state",
  "derive",
  "submit",
  "close",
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

export function defineEditor<
  Model,
  QueryInputs extends Readonly<Record<string, unknown>> = Record<never, never>,
  OperatorInputs extends Readonly<Record<string, unknown>> = Record<
    never,
    never
  >,
>(definition: {
  readonly name: string;
  readonly version: string;
  readonly assetRoot?: string;
  readonly model: SchemaParser<Model>;
  readonly codecs: readonly [
    BundleCodec<Model, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<Model, OpenFilePatch | OpenSavePatch>[],
  ];
  readonly queries?: {
    readonly [K in keyof QueryInputs]: EditorQuery<Model, QueryInputs[K]>;
  };
  readonly operators?: {
    readonly [K in keyof OperatorInputs]: EditorOperator<
      Model,
      OperatorInputs[K]
    >;
  };
  readonly views?: readonly EditorViewDeclaration[];
}): EditorDefinition<Model> {
  if (!definition.name.trim()) {
    throw new Error("Editor name must not be empty");
  }
  if (!definition.version.trim()) {
    throw new Error("Editor version must not be empty");
  }
  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  if (definition.codecs.length === 0) {
    throw new Error("Editor must declare at least one BundleCodec");
  }

  const frozenCodecs = definition.codecs.map((codec) =>
    Object.freeze({
      type: structuredClone(codec.type),
      load: codec.load.bind(codec),
      ...(codec.save !== undefined ? { save: codec.save.bind(codec) } : {}),
    }),
  ) as unknown as readonly [
    BundleCodec<Model, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<Model, OpenFilePatch | OpenSavePatch>[],
  ];

  const viewNames = new Set<string>();
  const viewUris = new Set<string>();
  const frozenViews: EditorViewDeclaration[] = [];
  if (definition.views) {
    for (const view of definition.views) {
      if (!view.name.trim()) {
        throw new Error("Editor view name must not be empty");
      }
      if (!view.entry.trim()) {
        throw new Error(`Editor view "${view.name}" entry must not be empty`);
      }
      validateUiResourceUri(view.resourceUri);
      if (viewNames.has(view.name)) {
        throw new Error(`Duplicate editor view name: ${view.name}`);
      }
      if (viewUris.has(view.resourceUri)) {
        throw new Error(
          `Duplicate editor view resourceUri: ${view.resourceUri}`,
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
            `Editor view "${view.name}" entry "${normalizedEntry}" must be inside assetRoot "${effectiveAssetRoot}/".`,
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

  const usedToolNames = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const frozenQueries: Record<string, EditorQuery<Model, any>> = {};
  if (definition.queries) {
    const queryEntries = Object.entries(definition.queries) as [
      string,
      EditorQuery<Model>,
    ][];
    for (const [name, query] of queryEntries) {
      if (!name.trim()) {
        throw new Error("Editor query name must not be empty");
      }
      if (RESERVED_EDITOR_TOOL_NAMES.has(name)) {
        throw new Error(`Editor query name "${name}" is reserved by open-sdk`);
      }
      if (query.viewUri !== undefined) {
        validateUiResourceUri(query.viewUri);
        if (!viewUris.has(query.viewUri)) {
          throw new Error(
            `Editor query "${name}" references undeclared viewUri: ${query.viewUri}`,
          );
        }
      }
      usedToolNames.add(name);
      frozenQueries[name] = Object.freeze({ ...query });
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const frozenOperators: Record<string, EditorOperator<Model, any>> = {};
  if (definition.operators) {
    const operatorEntries = Object.entries(definition.operators) as [
      string,
      EditorOperator<Model>,
    ][];
    for (const [name, operator] of operatorEntries) {
      if (!name.trim()) {
        throw new Error("Editor operator name must not be empty");
      }
      if (RESERVED_EDITOR_TOOL_NAMES.has(name)) {
        throw new Error(
          `Editor operator name "${name}" is reserved by open-sdk`,
        );
      }
      if (usedToolNames.has(name)) {
        throw new Error(
          `Editor operator name "${name}" collides with query "${name}"`,
        );
      }
      usedToolNames.add(name);
      frozenOperators[name] = Object.freeze({ ...operator });
    }
  }

  return Object.freeze({
    name: definition.name,
    version: definition.version,
    ...(normalizedAppAssetRoot !== undefined
      ? { assetRoot: normalizedAppAssetRoot }
      : {}),
    model: definition.model,
    codecs: Object.freeze(frozenCodecs),
    queries: Object.freeze(frozenQueries),
    operators: Object.freeze(frozenOperators),
    views: Object.freeze(frozenViews),
  });
}

export async function supportedTypes<Model>(
  definition: Pick<ViewerDefinition<Model> | EditorDefinition<Model>, "codecs">,
): Promise<readonly SupportedViewerType[]> {
  return viewerSupportedTypes(definition);
}

export type { SupportedViewerType };
