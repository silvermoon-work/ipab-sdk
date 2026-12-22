import {
  createAppAssetReader,
  createMcpAppServer as createLayer1McpAppServer,
  DEFAULT_MCP_APP_ASSET_ROOT,
  hasMcpAppsUiCapability,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeAssetRoot,
  normalizeCsp,
  type CreateMcpAppServerOptions,
  type McpAppCsp,
  type McpAppDefinition as Layer1McpAppDefinition,
  type McpAppPermissions,
  type McpAppToolBinding as Layer1McpAppToolBinding,
  type McpAppToolResult,
  type McpAppViewDefinition as Layer1McpAppViewDefinition,
  type McpAppViewRenderContext,
  type McpAppVisibility,
  type NormalizedMcpAppCsp,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SchemaParser, ViewerDefinition } from "./declarations.js";
import type { ViewerSession } from "./session.js";

export {
  createAppAssetReader,
  DEFAULT_MCP_APP_ASSET_ROOT,
  hasMcpAppsUiCapability,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeAssetRoot,
  normalizeCsp,
  type CreateMcpAppServerOptions,
  type McpAppCsp,
  type McpAppPermissions,
  type McpAppToolResult,
  type McpAppViewRenderContext,
  type McpAppVisibility,
  type NormalizedMcpAppCsp,
  type ReadAppAsset,
};

const emptyInputSchema = z.object({}).strict();
const setCitationsInputSchema = z
  .object({
    citations: z
      .array(
        z
          .object({
            locator: z.string().min(1),
            ref: z.number().int().positive().optional(),
            label: z.string().min(1).optional(),
            kind: z.string().min(1).optional(),
            excerpt: z.string().min(1).optional(),
            region: z
              .object({
                x: z.number().finite(),
                y: z.number().finite(),
                width: z.number().finite().positive(),
                height: z.number().finite().positive(),
                unit: z.enum(["ratio", "px"]).optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    panelOpen: z.boolean().optional(),
    picking: z.boolean().optional(),
    focus: z.union([z.string().min(1), z.number().int().positive()]).optional(),
    scroll: z.boolean().optional(),
  })
  .strict();

function toToolInputSchema(parser: SchemaParser<unknown>): z.ZodType {
  const schema = parser instanceof z.ZodType ? parser : z.looseObject({});
  return z.looseObject({}).meta(z.toJSONSchema(schema, { io: "input" }));
}

function formatErrorResult(error: unknown): McpAppToolResult {
  const message =
    error instanceof Error && error.name !== "ZodError"
      ? error.message.slice(0, 2048)
      : "Tool input or execution validation failed";
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export type CreateViewerMcpServerOptions = CreateMcpAppServerOptions;

/**
 * Builds the read-only MCP Server for a ViewerDefinition and ViewerSession:
 * - Registers declared `views` as `ui://` resources backed by `readAppAsset(view.entry)`
 * - Registers `queries` as read-only tools (`readOnlyHint: true`, `visibility: ["model", "app"]`)
 * - Registers `set_citations` (`visibility: ["model"]` ONLY) for Agent-driven citations and panel control
 * - Registers `get_view_state` / `set_view_state` (`visibility: ["model", "app"]`) when `viewer.viewState` is declared
 * - Registers `session_state` (`visibility: ["app"]`, `readOnlyHint: true`)
 */
export function createViewerMcpServer<Model>(
  viewer: ViewerDefinition<Model>,
  session: ViewerSession<Model>,
  options: CreateViewerMcpServerOptions = {},
): McpServer {
  const views: Layer1McpAppViewDefinition[] = (viewer.views ?? []).map(
    (view) => ({
      resourceUri: view.resourceUri,
      name: view.name,
      assetEntry: view.entry,
      ...(view.assetRoot !== undefined ? { assetRoot: view.assetRoot } : {}),
      ...(view.description !== undefined
        ? { description: view.description }
        : {}),
      prefersBorder: true,
    }),
  );

  const tools: Layer1McpAppToolBinding[] = [];

  for (const [name, queryDef] of Object.entries(viewer.queries ?? {})) {
    tools.push({
      name,
      description: queryDef.description,
      inputSchema: toToolInputSchema(queryDef.input),
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      ...(queryDef.viewUri !== undefined ? { viewUri: queryDef.viewUri } : {}),
      handler: async (input, context) => {
        try {
          return await session.query(name, input, context.signal);
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  tools.push({
    name: "set_citations",
    description:
      "Control highlighted citations ([1], [2], ...) and the Citations panel in the open Viewer UI without changing document revision. All fields are optional (omitted fields stay unchanged; citations: [] clears all).",
    inputSchema: setCitationsInputSchema,
    visibility: ["model"],
    handler: (input) => {
      try {
        const parsed = setCitationsInputSchema.parse(input);
        const citations = parsed.citations?.map((item) => ({
          locator: item.locator,
          ...(item.ref !== undefined ? { ref: item.ref } : {}),
          ...(item.label !== undefined ? { label: item.label } : {}),
          ...(item.kind !== undefined ? { kind: item.kind } : {}),
          ...(item.excerpt !== undefined ? { excerpt: item.excerpt } : {}),
          ...(item.region !== undefined
            ? {
                region: {
                  x: item.region.x,
                  y: item.region.y,
                  width: item.region.width,
                  height: item.region.height,
                  ...(item.region.unit !== undefined
                    ? { unit: item.region.unit }
                    : {}),
                },
              }
            : {}),
        }));
        const next = session.setCitations({
          ...(citations !== undefined ? { citations } : {}),
          ...(parsed.panelOpen !== undefined
            ? { panelOpen: parsed.panelOpen }
            : {}),
          ...(parsed.picking !== undefined ? { picking: parsed.picking } : {}),
          ...(parsed.focus !== undefined ? { focus: parsed.focus } : {}),
          ...(parsed.scroll !== undefined ? { scroll: parsed.scroll } : {}),
        });
        const text =
          citations === undefined
            ? "Updated viewer citations panel state"
            : citations.length === 0
              ? "Cleared viewer citations"
              : `Updated viewer citations (${String(citations.length)} item${citations.length === 1 ? "" : "s"})`;
        return {
          isError: false,
          content: [{ type: "text", text }],
          structuredContent: {
            citations: next.meta.citations,
            revision: next.meta.revision,
            bundleCid: next.meta.bundleCid,
          },
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  if (viewer.viewState !== undefined) {
    const viewStateDecl = viewer.viewState;
    const setViewStateInputSchema =
      viewStateDecl.schema instanceof z.ZodType
        ? z.object({ state: viewStateDecl.schema }).strict()
        : z.object({ state: z.unknown() }).strict();

    tools.push({
      name: "get_view_state",
      description: viewStateDecl.description
        ? `Read the current view-level state (non-persistent; does not affect document revision). ${viewStateDecl.description}`
        : "Read the current view-level state (non-persistent; does not affect document revision).",
      inputSchema: emptyInputSchema,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      handler: () => {
        const current = session.state();
        const payload: Record<string, unknown> = {
          viewState: current.meta.viewState,
          viewStateSeq: current.meta.viewStateSeq ?? 0,
          revision: current.meta.revision,
          bundleCid: current.meta.bundleCid,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      },
    });

    tools.push({
      name: "set_view_state",
      description: viewStateDecl.description
        ? `Update the view-level state (non-persistent; does not change document revision) and sync all open Views. ${viewStateDecl.description}`
        : "Update the view-level state (non-persistent; does not change document revision) and sync all open Views.",
      inputSchema: setViewStateInputSchema,
      visibility: ["model", "app"],
      handler: (input) => {
        try {
          const parsed = setViewStateInputSchema.parse(input);
          const next = session.setViewState(parsed.state);
          const payload: Record<string, unknown> = {
            viewState: next.meta.viewState,
            viewStateSeq: next.meta.viewStateSeq ?? 0,
            revision: next.meta.revision,
            bundleCid: next.meta.bundleCid,
          };
          return {
            isError: false,
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  tools.push({
    name: "session_state",
    description:
      "Read the current IPAB Viewer session model and session metadata.",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    annotations: { readOnlyHint: true },
    handler: () => {
      const current = session.state();
      const payload: Record<string, unknown> = {
        model: current.model,
        meta: current.meta,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  });

  const layer1App: Layer1McpAppDefinition = {
    serverInfo: {
      name: viewer.name,
      version: viewer.version,
    },
    ...(viewer.assetRoot !== undefined ? { assetRoot: viewer.assetRoot } : {}),
    views,
    tools,
  };

  return createLayer1McpAppServer(layer1App, options);
}
