import type { KernelAppContext } from "@ipab/app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const DEFAULT_MCP_APP_ASSET_ROOT = "resources/mcp" as const;
export const MAX_MCP_APP_ASSET_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_MCP_CONCURRENT_REQUESTS = 64;
export const DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS = 3_000;

export type McpAppVisibility = "model" | "app";

export interface McpAppCsp {
  readonly connectDomains?: readonly string[];
  readonly resourceDomains?: readonly string[];
  readonly frameDomains?: readonly string[];
  readonly baseUriDomains?: readonly string[];
}

export interface NormalizedMcpAppCsp {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
  readonly frameDomains: readonly string[];
  readonly baseUriDomains: readonly string[];
}

export type McpAppPermissions = Readonly<Record<string, unknown>>;

export type ReadAppAsset = (
  path: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<Uint8Array>;

export interface McpAppViewRenderContext {
  readonly readAppAsset?: ReadAppAsset;
  readonly signal?: AbortSignal;
}

export interface McpAppViewDefinition {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  readonly assetRoot?: string;
  readonly assetEntry?: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
  readonly domain?: string;
  readonly permissions?: McpAppPermissions;
  readonly renderHtml?: (
    context: McpAppViewRenderContext,
  ) => string | Promise<string>;
}

export type McpAppToolResult = CallToolResult;

export interface McpAppToolContext {
  readonly signal?: AbortSignal;
}

export interface McpAppToolBinding {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema?: z.ZodType;
  readonly visibility?: readonly McpAppVisibility[];
  readonly viewUri?: `ui://${string}`;
  readonly annotations?: ToolAnnotations;
  readonly handler: (
    input: unknown,
    context: McpAppToolContext,
  ) => Promise<McpAppToolResult> | McpAppToolResult;
}

export interface McpAppResourceRegistrationContext {
  readonly readAppAsset?: ReadAppAsset;
}

export interface McpAppDefinition {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly assetRoot?: string;
  readonly views: readonly McpAppViewDefinition[];
  readonly tools: readonly McpAppToolBinding[];
  readonly resources?: (
    server: McpServer,
    context: McpAppResourceRegistrationContext,
  ) => void;
}

export interface CreateMcpAppServerOptions {
  readonly readAppAsset?: ReadAppAsset;
}

export interface McpKernelServerFactoryContext {
  readonly kernel: KernelAppContext;
  readonly appCid?: string;
  readonly argv: readonly string[];
  readonly readAppAsset?: ReadAppAsset;
}

export type McpServerFactory = (
  context: McpKernelServerFactoryContext,
) => McpServer | Promise<McpServer>;

export interface CreateMcpKernelAppOptions {
  readonly mcpApp?: McpAppDefinition;
  readonly createServer?: McpServerFactory;
  readonly appCid?: string;
  readonly readAppAsset?: ReadAppAsset;
  readonly maxAssetBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrentRequests?: number;
  readonly shutdownTimeoutMs?: number;
  readonly onDiagnostic?: (message: string) => void;
  readonly onStop?: (ctx: KernelAppContext) => void | Promise<void>;
}

export interface StartMcpAppOptions {
  readonly mcpApp: McpAppDefinition;
  readonly appCid?: string;
  readonly readAppAsset?: ReadAppAsset;
  readonly maxAssetBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrentRequests?: number;
  readonly shutdownTimeoutMs?: number;
  readonly onDiagnostic?: (message: string) => void;
  readonly onStop?: (ctx: KernelAppContext) => void | Promise<void>;
}
