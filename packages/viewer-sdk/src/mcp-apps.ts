import type { IpabAppContext } from "@ipab/app-sdk";
import {
  createAppAssetReader as createLayer1AppAssetReader,
  createMcpAppServer as createLayer1McpAppServer,
  DEFAULT_MCP_APP_ASSET_ROOT,
  hasMcpAppsUiCapability,
  IPAB_MCP_CHANNEL_NAME,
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
  DEFAULT_MCP_APP_ASSET_ROOT,
  hasMcpAppsUiCapability,
  IPAB_MCP_CHANNEL_NAME,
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
const saveInputSchema = z
  .object({
    expectCid: z.string().min(1).optional(),
  })
  .strict();
const loadBundleInputSchema = z
  .object({
    bundleCid: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict();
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
  // Advertise the author schema, but preserve raw arguments until the session
  // checks its budget and parses them. SDK-side parsing could strip fields first.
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

export function createAppAssetReader(
  context: Pick<IpabAppContext, "appCid" | "get">,
  options?: { readonly maxBytes?: number },
): ReadAppAsset {
  return createLayer1AppAssetReader(context as IpabAppContext, options);
}

/**
 * Builds the MCP Server for a ViewerDefinition and ViewerSession:
 * - Registers declared `views` as `ui://` resources backed by `readAppAsset(view.entry)`
 * - Registers `queries` as read-only tools (`readOnlyHint: true`, `visibility: ["model", "app"]`)
 * - Registers `operators` (`visibility: ["model"]` ONLY) when `!session.readOnly`
 * - Registers `save` (`visibility: ["model"]` ONLY) when `!session.readOnly`
 * - Registers `load_bundle` (`visibility: ["model"]` ONLY) for in-place live sync
 * - Registers `set_citations` (`visibility: ["model"]` ONLY) for Agent-driven citations and panel control
 * - Registers `get_view_state` / `set_view_state` (`visibility: ["model", "app"]`) when `viewer.viewState` is declared
 * - Registers `session_state`, `close`, and `session_suspend` (`visibility: ["app"]`)
 * - Registers `restore_draft` / `discard_draft` (`visibility: ["model"]` ONLY) when `session.pendingDraft !== null`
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

  if (!session.readOnly) {
    for (const [name, operatorDef] of Object.entries(viewer.operators ?? {})) {
      tools.push({
        name,
        description: operatorDef.description,
        inputSchema: toToolInputSchema(operatorDef.input),
        visibility: ["model"],
        handler: async (input, context) => {
          try {
            const outcome = await session.apply(name, input, context.signal);
            return outcome.result;
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      });
    }

    tools.push({
      name: "save",
      description:
        "Confirm current edits as an immutable Checkpoint Bundle CID (and atomically CAS-write to the bound Swarm target URI when writable).",
      inputSchema: saveInputSchema,
      visibility: ["model"],
      handler: async (input, context) => {
        try {
          const parsed = saveInputSchema.parse(input);
          const result = await session.save({
            ...(parsed.expectCid !== undefined
              ? { expectCid: parsed.expectCid }
              : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          });
          const payload: Record<string, unknown> = { ...result };
          const text =
            result.status === "saved"
              ? result.uri
                ? `Saved to ${result.uri} at revision ${String(result.revision)}: ${result.bundleCid}`
                : `Checkpoint saved at revision ${String(result.revision)}: ${result.bundleCid}`
              : result.status === "unchanged"
                ? `No changes to save at revision ${String(result.revision)}: ${result.bundleCid}`
                : `Conflict saving to ${result.uri} (baseCid=${result.baseCid}, remoteCid=${result.remoteCid ?? "null"}, localCid=${result.localCid})`;
          return {
            isError: false,
            content: [{ type: "text", text }],
            structuredContent: payload,
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  tools.push({
    name: "load_bundle",
    description:
      "Load a new Bundle CID into the active viewer session in place, updating the model and refreshing open Views without reopening. Rejects when unsaved edits or a pending draft exist unless force: true.",
    inputSchema: loadBundleInputSchema,
    visibility: ["model"],
    handler: async (input, context) => {
      try {
        const parsed = loadBundleInputSchema.parse(input);
        const next = await session.loadBundle(parsed.bundleCid, {
          ...(parsed.force !== undefined ? { force: parsed.force } : {}),
          ...(context.signal ? { signal: context.signal } : {}),
        });
        const payload: Record<string, unknown> = {
          model: next.model,
          meta: next.meta,
        };
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `Loaded bundle ${next.meta.bundle.cid} at revision ${String(next.meta.revision)}`,
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  tools.push({
    name: "set_citations",
    description:
      "Control highlighted citations ([1], [2], ...) and the Citations panel in the open Viewer UI without changing document revision or dirty state. All fields are optional (omitted fields stay unchanged; citations: [] clears all). Shape: { citations?: [{ locator, ref?, label?, kind?, excerpt?, region?: { x, y, width, height, unit?: 'ratio'|'px' } }], panelOpen?: boolean, picking?: boolean, focus?: string | number, scroll?: boolean }.",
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
            bundleCid: next.meta.bundle.cid,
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
        ? `Read the current view-level state (non-persistent; does not affect document revision or dirty state). ${viewStateDecl.description}`
        : "Read the current view-level state (non-persistent; does not affect document revision or dirty state).",
      inputSchema: emptyInputSchema,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      handler: () => {
        const current = session.state();
        const payload: Record<string, unknown> = {
          viewState: current.meta.viewState,
          viewStateSeq: current.meta.viewStateSeq ?? 0,
          revision: current.meta.revision,
          bundleCid: current.meta.bundle.cid,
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
        ? `Update the view-level state (non-persistent; does not change document revision, dirty state, or confirmedCid) and sync all open Views. ${viewStateDecl.description}`
        : "Update the view-level state (non-persistent; does not change document revision, dirty state, or confirmedCid) and sync all open Views.",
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
            bundleCid: next.meta.bundle.cid,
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

  tools.push({
    name: "close",
    description:
      "Gracefully close the viewer session and submit the last confirmed Checkpoint CID (or inputCid if never saved).",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    handler: async (_input, context) => {
      try {
        const outcome = await session.close(
          context.signal ? { signal: context.signal } : {},
        );
        const payload: Record<string, unknown> = { ...outcome };
        const text =
          outcome.status === "closed"
            ? `Session closed at revision ${String(outcome.revision)}: ${outcome.bundleCid}`
            : `Session ended with status: ${outcome.status}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  tools.push({
    name: "session_suspend",
    description:
      "Internal host suspend hook: preserve dirty edits as a local draft if supported, then submit confirmedCid and close.",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    handler: async (_input, context) => {
      try {
        const outcome = await session.suspendAndClose(
          context.signal ? { signal: context.signal } : {},
        );
        const payload: Record<string, unknown> = { ...outcome };
        const text =
          outcome.status === "closed"
            ? `Session suspended and closed at revision ${String(outcome.revision)}: ${outcome.bundleCid}`
            : `Session ended with status: ${outcome.status}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  if (session.pendingDraft !== null) {
    if (!session.readOnly) {
      tools.push({
        name: "restore_draft",
        description:
          "Restore the pending local draft into memory without advancing confirmedCid.",
        inputSchema: emptyInputSchema,
        visibility: ["model"],
        handler: async (_input, context) => {
          try {
            const restored = await session.restoreDraft(
              context.signal ? { signal: context.signal } : {},
            );
            const payload: Record<string, unknown> = {
              model: restored.model,
              meta: restored.meta,
            };
            return {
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
      name: "discard_draft",
      description: "Discard the pending local draft for this session.",
      inputSchema: emptyInputSchema,
      visibility: ["model"],
      handler: async (_input, context) => {
        try {
          const next = await session.discardDraft(
            context.signal ? { signal: context.signal } : {},
          );
          const payload: Record<string, unknown> = {
            model: next.model,
            meta: next.meta,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  const layer1Definition: Layer1McpAppDefinition = {
    serverInfo: { name: viewer.name, version: viewer.version },
    ...(viewer.assetRoot !== undefined ? { assetRoot: viewer.assetRoot } : {}),
    views,
    tools,
  };

  return createLayer1McpAppServer(layer1Definition, options);
}
