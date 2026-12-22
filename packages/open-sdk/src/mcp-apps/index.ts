import {
  createAppAssetReader,
  createMcpAppServer,
  type CreateMcpAppServerOptions,
  type McpAppDefinition,
  type McpAppToolBinding,
  type McpAppToolResult,
  type McpAppViewDefinition,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import { createViewerMcpServer } from "@ipab/viewer-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EditorDefinition, SchemaParser } from "../declarations.js";
import type { OpenSession } from "../session.js";

export {
  createAppAssetReader,
  createViewerMcpServer,
  type CreateMcpAppServerOptions,
  type ReadAppAsset,
};

export type CreateEditorMcpServerOptions = CreateMcpAppServerOptions;

const emptyInputSchema = z.object({}).strict();
const submitInputSchema = z
  .object({
    expectedBundleCid: z.string().min(1).optional(),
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

function jsonToolResult(payload: Record<string, unknown>): McpAppToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Create an MCP Server exposing an Editor `OpenSession`:
 * - Always registers `session_state` (`visibility: ["app"]`, read-only), all `editor.queries`, and `close`.
 * - Registers `editor.operators` only when `!session.meta.readOnly`.
 * - Registers `derive` only when `session.meta.canDerive`.
 * - Registers `submit` only when `session.meta.canSubmit`.
 * - Registers `editor.views` HTML resources when declared (requires `readAppAsset`).
 */
export function createEditorMcpServer<Model>(
  editor: EditorDefinition<Model>,
  session: OpenSession<Model>,
  options: CreateEditorMcpServerOptions = {},
): McpServer {
  const views: McpAppViewDefinition[] = (editor.views ?? []).map((view) => ({
    resourceUri: view.resourceUri,
    name: view.name,
    assetEntry: view.entry,
    ...(view.assetRoot !== undefined ? { assetRoot: view.assetRoot } : {}),
    ...(view.description !== undefined
      ? { description: view.description }
      : {}),
    prefersBorder: true,
  }));

  const tools: McpAppToolBinding[] = [];

  for (const [name, queryDef] of Object.entries(editor.queries ?? {})) {
    tools.push({
      name,
      description: queryDef.description,
      inputSchema: toToolInputSchema(queryDef.input),
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      ...(queryDef.viewUri !== undefined ? { viewUri: queryDef.viewUri } : {}),
      handler: async (input, context) => {
        try {
          return await session.query(
            name,
            input,
            context.signal !== undefined ? { signal: context.signal } : {},
          );
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  if (!session.meta.readOnly) {
    for (const [name, operatorDef] of Object.entries(editor.operators ?? {})) {
      tools.push({
        name,
        description: operatorDef.description,
        inputSchema: toToolInputSchema(operatorDef.input),
        visibility: ["model", "app"],
        annotations: { readOnlyHint: false },
        handler: async (input, context) => {
          try {
            return await session.apply(
              name,
              input,
              context.signal !== undefined ? { signal: context.signal } : {},
            );
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      });
    }
  }

  if (session.meta.canDerive) {
    tools.push({
      name: "derive",
      description:
        "Derive a new immutable content Bundle from the current edited model without mutating any namespace path.",
      inputSchema: emptyInputSchema,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: false },
      handler: async (_input, context) => {
        try {
          const result = await session.derive(
            context.signal !== undefined ? { signal: context.signal } : {},
          );
          return jsonToolResult({
            status: result.status,
            bundleCid: result.bundleCid,
            baseCid: result.baseCid,
            revision: result.revision,
          });
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  if (session.meta.canSubmit) {
    tools.push({
      name: "submit",
      description:
        "Submit the derived Bundle CID to the configured namespace target with CAS protection.",
      inputSchema: submitInputSchema,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: false },
      handler: async (input, context) => {
        try {
          const parsed = submitInputSchema.parse(input);
          const result = await session.submit({
            ...(parsed.expectedBundleCid !== undefined
              ? { expectedBundleCid: parsed.expectedBundleCid }
              : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          });
          return jsonToolResult(result);
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  tools.push({
    name: "close",
    description:
      "Close the active editor session without implicitly submitting unsaved changes.",
    inputSchema: emptyInputSchema,
    visibility: ["model", "app"],
    annotations: { readOnlyHint: false },
    handler: async () => {
      try {
        await session.close();
        return jsonToolResult({
          status: session.meta.status,
          baseCid: session.meta.baseCid,
          derivedCid: session.meta.derivedCid,
          dirty: session.meta.dirty,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  tools.push({
    name: "session_state",
    description: "Read the current editor model and session metadata.",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    annotations: { readOnlyHint: true },
    handler: () => {
      const current = session.state;
      return jsonToolResult({
        model: current.model,
        meta: current.meta,
      });
    },
  });

  const layer1App: McpAppDefinition = {
    serverInfo: {
      name: editor.name,
      version: editor.version,
    },
    ...(editor.assetRoot !== undefined ? { assetRoot: editor.assetRoot } : {}),
    views,
    tools,
  };

  return createMcpAppServer(layer1App, options);
}
