import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  runKernelApp,
  type KernelApp,
  type KernelAppContext,
  type Payload,
} from "@ipab/app-sdk";
import { CID } from "multiformats/cid";
import { hostPage } from "./host.js";
import {
  errorReply,
  hasControlChar,
  json,
  MAX_BYTES,
  MAX_METHOD_RESPONSE_BYTES,
  MAX_METHOD_RESPONSE_NODES,
  MAX_NODES,
  name,
  object,
  PayloadLimitError,
  type JsonLimits,
  type JsonValue,
} from "./protocol.js";

export type { JsonValue, BackendEvent, JsonLimits } from "./protocol.js";
export {
  MAX_BYTES,
  MAX_METHOD_RESPONSE_BYTES,
  MAX_METHOD_RESPONSE_NODES,
  PayloadLimitError,
} from "./protocol.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_500;
const MAX_SHUTDOWN_TIMEOUT_MS = 3_000;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

export interface Parser<T extends JsonValue> {
  parse(value: unknown): T;
}
export interface WebAppCall {
  signal: AbortSignal;
  emit(this: void, name: string, data: JsonValue): void;
}
class MethodLimitError extends Error {
  readonly code: "RequestTooLarge" | "ResponseTooLarge";
  readonly kind: "bytes" | "nodes" | "depth";

  constructor(
    code: "RequestTooLarge" | "ResponseTooLarge",
    kind: "bytes" | "nodes" | "depth",
    message: string,
  ) {
    super(message);
    this.name = "MethodLimitError";
    this.code = code;
    this.kind = kind;
  }
}
const methodBrand = Symbol("WebAppMethod");
export interface WebAppMethod {
  readonly [methodBrand]: true;
  readonly responseLimits?: JsonLimits;
  invoke(input: unknown, call: WebAppCall): Promise<JsonValue>;
}
export function defineWebAppMethod<
  I extends JsonValue,
  O extends JsonValue,
>(definition: {
  request: Parser<I>;
  response: Parser<O>;
  maxResponseBytes?: number;
  maxResponseNodes?: number;
  handle(input: I, call: WebAppCall): O | Promise<O>;
}): WebAppMethod {
  if (
    definition.maxResponseBytes !== undefined &&
    (!Number.isInteger(definition.maxResponseBytes) ||
      definition.maxResponseBytes <= 0 ||
      definition.maxResponseBytes > MAX_METHOD_RESPONSE_BYTES)
  ) {
    throw new Error(
      `maxResponseBytes must be an integer between 1 and ${MAX_METHOD_RESPONSE_BYTES}`,
    );
  }
  if (
    definition.maxResponseNodes !== undefined &&
    (!Number.isInteger(definition.maxResponseNodes) ||
      definition.maxResponseNodes <= 0 ||
      definition.maxResponseNodes > MAX_METHOD_RESPONSE_NODES)
  ) {
    throw new Error(
      `maxResponseNodes must be an integer between 1 and ${MAX_METHOD_RESPONSE_NODES}`,
    );
  }
  const responseLimits: JsonLimits | undefined =
    definition.maxResponseBytes !== undefined ||
    definition.maxResponseNodes !== undefined
      ? {
          ...(definition.maxResponseBytes !== undefined
            ? { maxBytes: definition.maxResponseBytes }
            : {}),
          ...(definition.maxResponseNodes !== undefined
            ? { maxNodes: definition.maxResponseNodes }
            : {}),
        }
      : undefined;
  return {
    [methodBrand]: true,
    ...(responseLimits ? { responseLimits } : {}),
    async invoke(input, call) {
      let parsed: I;
      try {
        parsed = definition.request.parse(json(input));
        json(parsed);
      } catch (error) {
        if (error instanceof PayloadLimitError) {
          throw new MethodLimitError(
            "RequestTooLarge",
            error.kind,
            error.message,
          );
        }
        throw error;
      }
      const output = await definition.handle(parsed, call);
      try {
        return json(
          definition.response.parse(json(output, responseLimits)),
          responseLimits,
        );
      } catch (error) {
        if (error instanceof PayloadLimitError) {
          throw new MethodLimitError(
            "ResponseTooLarge",
            error.kind,
            error.message,
          );
        }
        throw error;
      }
    },
  };
}

export type WebAppAssetStream = Readable | ReadableStream<Uint8Array>;

export type WebAppAssetReader = (
  path: string,
  options: { readonly signal: AbortSignal },
) => Promise<WebAppAssetStream>;

export interface WebAppResource {
  readonly contentType: string;
  readonly body: WebAppAssetStream | Uint8Array | string;
  readonly contentLength?: number;
  readonly cacheControl?: string;
  readonly filename?: string;
}

export interface WebStartRequest {
  readonly op: "web.start";
}

export interface WebStartSuccessResponse {
  readonly ok: true;
  readonly url: string;
}

export interface WebStartErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export type WebStartResponse = WebStartSuccessResponse | WebStartErrorResponse;

export interface CreateWebKernelAppOptions {
  /** Explicit App Bundle CID for reading frontend assets via KernelClient.downloadFile. */
  readonly appCid?: string;
  /** Custom asset reader; when provided, appCid / --app-cid may be omitted. */
  readonly readAsset?: WebAppAssetReader;
  readonly frontendRoot: string;
  readonly handlers: Readonly<Record<string, WebAppMethod>>;
  readonly readResource?: (
    path: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<WebAppResource | null | undefined>;
  readonly openBrowser?: boolean;
  readonly onDiagnostic?: (message: string) => void;
  readonly renderFrontend?: (options: {
    readonly signal: AbortSignal;
  }) => Promise<string>;
  /** Explicit service ownership for apps that also expose non-browser interfaces. */
  readonly closeOnLastDisconnect?: boolean;
  /** Grace period in milliseconds before closing after the last session disconnects. */
  readonly disconnectGraceMs?: number;
  /** Hard upper bound (ms, <= 3000) for force-closing HTTP sockets on stop. */
  readonly shutdownTimeoutMs?: number;
  readonly onListening?: (url: string) => void;
}

export type RunWebAppOptions = CreateWebKernelAppOptions;

export function validateAppCid(cid: string): string {
  const trimmed = cid.trim();
  if (!trimmed || trimmed !== cid) {
    throw new Error(`Invalid app CID: ${JSON.stringify(cid)}`);
  }
  try {
    CID.parse(trimmed);
  } catch {
    throw new Error(`Invalid app CID: ${JSON.stringify(cid)}`);
  }
  return trimmed;
}

export function parseAppCidFromArgv(
  argv: readonly string[],
  explicitAppCid?: string,
): {
  readonly appCid: string | undefined;
  readonly restArgv: readonly string[];
} {
  const normalizedExplicit =
    explicitAppCid !== undefined ? validateAppCid(explicitAppCid) : undefined;
  let argvAppCid: string | undefined;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--app-cid") {
      if (i + 1 >= argv.length) {
        throw new Error("--app-cid requires a CID value");
      }
      const next = validateAppCid(argv[i + 1]!);
      if (argvAppCid !== undefined) {
        throw new Error("Duplicate --app-cid argument");
      }
      argvAppCid = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--app-cid=")) {
      const value = token.slice("--app-cid=".length);
      if (!value) {
        throw new Error("--app-cid requires a CID value");
      }
      const next = validateAppCid(value);
      if (argvAppCid !== undefined) {
        throw new Error("Duplicate --app-cid argument");
      }
      argvAppCid = next;
      continue;
    }
    rest.push(token);
  }

  if (
    normalizedExplicit !== undefined &&
    argvAppCid !== undefined &&
    normalizedExplicit !== argvAppCid
  ) {
    throw new Error(
      `Conflicting app CID: options.appCid (${normalizedExplicit}) !== --app-cid (${argvAppCid})`,
    );
  }

  return {
    appCid: normalizedExplicit ?? argvAppCid,
    restArgv: rest,
  };
}

const mime: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
};

function safePath(path: string): string {
  if (
    !path ||
    path
      .split("/")
      .some((part) => !/^[a-zA-Z0-9_@.-]+$/.test(part) || part.startsWith("."))
  )
    throw new Error("Invalid asset path");
  return path;
}

function safeResourceRelativePath(rawPathname: string): string {
  if (!rawPathname) throw new Error("Invalid resource path");
  const segments = rawPathname.split("/");
  const decodedSegments: string[] = [];
  for (const segment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error("Invalid resource path");
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChar(decoded)
    ) {
      throw new Error("Invalid resource path");
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments.join("/");
}

function sanitizeDownloadFilename(filename: string): string {
  const cleaned = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\/;]/g, "_")
    .trim();
  return cleaned || "download";
}

function openBrowser(url: string, diagnostic: (message: string) => void) {
  const [command, args] =
    process.platform === "win32"
      ? (["rundll32.exe", ["url.dll,FileProtocolHandler", url]] as const)
      : process.platform === "darwin"
        ? (["open", [url]] as const)
        : (["xdg-open", [url]] as const);
  const child = spawn(command, args, { stdio: "ignore", shell: false });
  child.once("error", (error) => {
    diagnostic(`Could not open browser: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    if (signal || (code !== null && code !== 0))
      diagnostic(`Could not open browser (${signal ?? String(code)})`);
  });
  child.unref();
}

interface Session {
  calls: Map<string, AbortController>;
  events: JsonValue[];
  poll?: ServerResponse;
  timer: ReturnType<typeof setTimeout>;
}

interface WebHttpServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

function isWebReadableStream(
  stream: WebAppAssetStream,
): stream is ReadableStream<Uint8Array> {
  return (
    typeof (stream as Partial<ReadableStream<Uint8Array>>).getReader ===
    "function"
  );
}

function validateWebAppOptions(options: CreateWebKernelAppOptions): {
  readonly root: string;
  readonly disconnectGraceMs: number;
  readonly shutdownTimeoutMs: number;
} {
  const root = safePath(options.frontendRoot);
  for (const method of Object.keys(options.handlers)) {
    name(method);
    if (!options.handlers[method]?.[methodBrand])
      throw new Error("Handlers must use defineWebAppMethod with both parsers");
  }
  const disconnectGraceMs = options.disconnectGraceMs ?? 3000;
  if (
    !Number.isFinite(disconnectGraceMs) ||
    !Number.isInteger(disconnectGraceMs) ||
    disconnectGraceMs < 0
  ) {
    throw new Error("disconnectGraceMs must be a non-negative integer");
  }
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (
    !Number.isFinite(shutdownTimeoutMs) ||
    !Number.isInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs <= 0 ||
    shutdownTimeoutMs > MAX_SHUTDOWN_TIMEOUT_MS
  ) {
    throw new Error(
      `shutdownTimeoutMs must be an integer between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS}`,
    );
  }
  return { root, disconnectGraceMs, shutdownTimeoutMs };
}

async function startWebHttpServer(
  options: CreateWebKernelAppOptions,
  validated: {
    readonly root: string;
    readonly disconnectGraceMs: number;
    readonly shutdownTimeoutMs: number;
  },
  readAsset: WebAppAssetReader,
  onSelfClosed?: () => void,
): Promise<WebHttpServerHandle> {
  const { root, disconnectGraceMs, shutdownTimeoutMs } = validated;
  const diagnostic = options.onDiagnostic ?? (() => {});
  const report = (message: string) => {
    try {
      diagnostic(message);
    } catch {
      // Never leak diagnostic failures into HTTP responses or crash shutdown.
    }
  };
  const secret = randomBytes(24).toString("hex");
  const sessions = new Map<string, Session>();
  const assets = new Set<AbortController>();
  const sockets = new Set<Socket>();
  const cancellations = new Set<Promise<void>>();
  const cleanupErrors: Error[] = [];
  let origin = "";
  let host = "";
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;

  const reply = (
    response: ServerResponse,
    value: unknown,
    status = 200,
    limits?: JsonLimits,
  ) => {
    const serialized = JSON.stringify(json(value, limits));
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(serialized);
  };

  const writeChunk = async (
    response: ServerResponse,
    chunk: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> => {
    if (!response.write(chunk)) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          response.removeListener("drain", finish);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        response.once("drain", finish);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
  };

  const pipeStream = async (
    stream: WebAppAssetStream,
    response: ServerResponse,
    controller: AbortController,
  ) => {
    if (isWebReadableStream(stream)) {
      const reader = stream.getReader();
      const cancel = () => {
        const cancellation = reader.cancel().catch((error: unknown) => {
          cleanupErrors.push(
            error instanceof Error ? error : new Error("Asset cleanup failed"),
          );
        });
        cancellations.add(cancellation);
        void cancellation.finally(() => cancellations.delete(cancellation));
      };
      controller.signal.addEventListener("abort", cancel, { once: true });
      if (controller.signal.aborted) cancel();
      try {
        while (!controller.signal.aborted) {
          const next = await reader.read();
          if (next.done) break;
          await writeChunk(response, next.value, controller.signal);
        }
      } finally {
        controller.signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
      response.end();
      return;
    }

    const cancel = () => {
      stream.destroy();
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    if (controller.signal.aborted) cancel();
    try {
      for await (const rawChunk of stream) {
        if (controller.signal.aborted) break;
        const chunk =
          rawChunk instanceof Uint8Array
            ? rawChunk
            : typeof rawChunk === "string"
              ? UTF8_ENCODER.encode(rawChunk)
              : new Uint8Array(rawChunk as ArrayBufferLike);
        await writeChunk(response, chunk, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        throw error;
      }
    } finally {
      controller.signal.removeEventListener("abort", cancel);
    }
    response.end();
  };

  const drop = (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    clearTimeout(session.timer);
    for (const controller of session.calls.values()) controller.abort();
    if (session.poll) reply(session.poll, { events: [] });
    sessions.delete(id);
    if (
      !closing &&
      sessions.size === 0 &&
      options.closeOnLastDisconnect !== false
    ) {
      reconnect = setTimeout(() => {
        void closeServer().catch(() => {});
      }, disconnectGraceMs);
    }
  };

  const touch = (id: string, session: Session) => {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      drop(id);
    }, 30_000);
  };

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else
        reply(
          response,
          { error: { code: "BadRequest", message: "BadRequest" } },
          400,
        );
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
  });

  function closeServer(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    clearTimeout(reconnect);
    for (const id of [...sessions.keys()]) drop(id);
    for (const controller of assets) controller.abort();

    closePromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (failure?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        onSelfClosed?.();
        if (failure) cleanupErrors.push(failure);
        if (cleanupErrors.length) {
          reject(new AggregateError(cleanupErrors, "Web App cleanup failed"));
        } else {
          resolve();
        }
      };

      const hardTimer = setTimeout(() => {
        for (const socket of sockets) {
          socket.destroy();
        }
        finish();
      }, shutdownTimeoutMs);
      hardTimer.unref();

      server.close((failure) => {
        void Promise.allSettled(cancellations).then(() => {
          finish(failure);
        });
      });
      server.closeAllConnections();
    });

    return closePromise;
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.headers.host !== host || closing) {
      reply(response, {}, 403);
      return;
    }
    const path = request.url;
    if (request.method === "GET" && path === "/") {
      if (request.headers.origin && request.headers.origin !== origin) {
        reply(response, {}, 403);
        return;
      }
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${secret}'; style-src 'unsafe-inline'; frame-src ${origin}; connect-src ${origin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      );
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(hostPage(secret));
      return;
    }
    if (request.method === "GET" && path?.startsWith("/frame/")) {
      if (request.headers.origin && request.headers.origin !== "null") {
        reply(response, {}, 403);
        return;
      }
      const relative = safePath(decodeURIComponent(path.slice(7)));
      const type = mime[relative.split(".").at(-1)!];
      if (!type) {
        reply(response, {}, 415);
        return;
      }
      const controller = new AbortController();
      assets.add(controller);
      response.once("close", () => {
        controller.abort();
      });
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src ${origin}; style-src ${origin} 'unsafe-inline'; img-src ${origin} data: blob:; media-src ${origin} blob:; font-src ${origin}; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`,
      );
      try {
        if (relative === "index.html" && options.renderFrontend) {
          try {
            const html = await options.renderFrontend({
              signal: controller.signal,
            });
            controller.signal.throwIfAborted();
            if (Buffer.byteLength(html) > 8 * 1024 * 1024)
              throw new Error("Rendered frontend exceeds 8 MiB");
            response.setHeader("Cache-Control", "no-store");
            response.setHeader("Content-Type", type);
            response.setHeader("Access-Control-Allow-Origin", "null");
            response.end(html);
          } catch (error) {
            report(
              `Frontend rendering failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            if (!response.destroyed)
              reply(response, { error: { code: "RenderFailed" } }, 500);
          }
          return;
        }
        const stream = await readAsset(`${root}/${relative}`, {
          signal: controller.signal,
        });
        response.setHeader("Content-Type", type);
        response.setHeader(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
        response.setHeader("Access-Control-Allow-Origin", "null");
        await pipeStream(stream, response, controller);
      } finally {
        assets.delete(controller);
      }
      return;
    }
    if (request.method === "GET" && path?.startsWith("/resources/")) {
      if (
        request.headers.origin &&
        request.headers.origin !== "null" &&
        request.headers.origin !== origin
      ) {
        reply(response, {}, 403);
        return;
      }
      if (!options.readResource) {
        reply(response, {}, 404);
        return;
      }
      const queryOrHash = path.search(/[?#]/);
      const rawPathname =
        queryOrHash === -1 ? path : path.slice(0, queryOrHash);
      const relative = safeResourceRelativePath(
        rawPathname.slice("/resources/".length),
      );
      const controller = new AbortController();
      assets.add(controller);
      response.once("close", () => {
        controller.abort();
      });
      try {
        const resource = await options.readResource(relative, {
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (!resource) {
          reply(response, {}, 404);
          return;
        }
        if (!resource.contentType || hasControlChar(resource.contentType)) {
          throw new Error("Invalid resource contentType");
        }
        if (
          resource.cacheControl !== undefined &&
          hasControlChar(resource.cacheControl)
        ) {
          throw new Error("Invalid resource cacheControl");
        }
        response.setHeader("Content-Type", resource.contentType);
        response.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; sandbox",
        );
        response.setHeader(
          "Cache-Control",
          resource.cacheControl ?? "no-store",
        );
        response.setHeader("Access-Control-Allow-Origin", "null");
        if (resource.contentLength !== undefined) {
          response.setHeader("Content-Length", String(resource.contentLength));
        }
        if (resource.filename !== undefined) {
          response.setHeader(
            "Content-Disposition",
            `attachment; filename="${sanitizeDownloadFilename(resource.filename)}"`,
          );
        }
        if (
          typeof resource.body === "string" ||
          resource.body instanceof Uint8Array
        ) {
          response.end(resource.body);
        } else {
          await pipeStream(resource.body, response, controller);
        }
      } finally {
        assets.delete(controller);
      }
      return;
    }
    if (
      request.method !== "POST" ||
      request.headers.origin !== origin ||
      request.headers["x-ipab-web"] !== secret ||
      request.headers["content-type"] !== "application/json"
    ) {
      reply(response, {}, 403);
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      bytes += buffer.length;
      if (bytes > MAX_BYTES) throw new Error("Request too large");
      chunks.push(buffer);
    }
    const body = object(
      JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
    );
    if (path === "/session") {
      if (sessions.size >= 32) throw new Error("Session limit exceeded");
      clearTimeout(reconnect);
      const id = randomBytes(24).toString("hex");
      const session: Session = {
        calls: new Map(),
        events: [],
        timer: setTimeout(() => {
          drop(id);
        }, 30_000),
      };
      sessions.set(id, session);
      reply(response, { session: id });
      return;
    }
    if (typeof body.session !== "string") throw new Error("Invalid session");
    const sessionId = body.session;
    const session = sessions.get(sessionId);
    if (!session) throw new Error("Unknown session");
    touch(sessionId, session);
    if (path === "/disconnect") {
      drop(sessionId);
      reply(response, {});
    } else if (path === "/poll") {
      if (session.poll) throw new Error("Already polling");
      if (session.events.length)
        reply(response, { events: session.events.splice(0) });
      else {
        session.poll = response;
        const timer = setTimeout(() => {
          delete session.poll;
          reply(response, { events: [] });
        }, 10_000);
        response.once("close", () => {
          clearTimeout(timer);
          delete session.poll;
        });
      }
    } else if (path === "/cancel") {
      session.calls.get(name(body.id))?.abort();
      reply(response, {});
    } else if (path === "/call") {
      const id = name(body.id);
      const method = name(body.method);
      const handler = Object.hasOwn(options.handlers, method)
        ? options.handlers[method]
        : undefined;
      if (!handler || session.calls.has(id) || session.calls.size >= 32) {
        reply(response, errorReply(id, "UnavailableMethod"));
        return;
      }
      const controller = new AbortController();
      session.calls.set(id, controller);
      const timeout = setTimeout(() => {
        controller.abort();
      }, 30_000);
      try {
        const aborted = new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("Cancelled"));
            },
            { once: true },
          );
        });
        const result = await Promise.race([
          handler.invoke(body.input, {
            signal: controller.signal,
            emit(eventName, data) {
              if (controller.signal.aborted) return;
              const event = json({
                type: "event",
                name: name(eventName),
                data: json(data),
              });
              if (session.events.length >= 64)
                throw new Error("Event limit exceeded");
              json({ events: [...session.events, event] });
              session.events.push(event);
              if (session.poll) {
                const poll = session.poll;
                delete session.poll;
                reply(poll, { events: session.events.splice(0) });
              }
            },
          }),
          aborted,
        ]);
        const envelopeLimits: JsonLimits | undefined = handler.responseLimits
          ? {
              maxBytes: (handler.responseLimits.maxBytes ?? MAX_BYTES) + 256,
              maxNodes: (handler.responseLimits.maxNodes ?? MAX_NODES) + 16,
            }
          : undefined;
        reply(
          response,
          { type: "result", id, value: json(result, handler.responseLimits) },
          200,
          envelopeLimits,
        );
      } catch (error) {
        if (controller.signal.aborted) {
          reply(response, errorReply(id, "Cancelled"));
        } else if (error instanceof MethodLimitError) {
          if (error.code === "ResponseTooLarge") {
            report(
              `Method "${method}" response exceeded limit (${error.kind})`,
            );
          }
          reply(response, errorReply(id, error.code));
        } else if (error instanceof PayloadLimitError) {
          report(`Method "${method}" response exceeded limit (${error.kind})`);
          reply(response, errorReply(id, "ResponseTooLarge"));
        } else {
          reply(response, errorReply(id, "MethodFailed"));
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
        session.calls.delete(id);
      }
    } else reply(response, {}, 404);
  }

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Missing server address");
  }
  host = `127.0.0.1:${address.port}`;
  origin = `http://${host}`;

  return {
    url: `${origin}/`,
    close: closeServer,
  };
}

const MAX_CONTROL_ERROR_MESSAGE_BYTES = 512;
const MAX_CONTROL_OP_ECHO_BYTES = 64;

function truncateControlUtf8(text: string, maxBytes: number): string {
  if (UTF8_ENCODER.encode(text).byteLength <= maxBytes) {
    return text;
  }
  const ellipsis = "...";
  const budget = Math.max(0, maxBytes - ellipsis.length);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = UTF8_ENCODER.encode(ch).byteLength;
    if (used + chBytes > budget) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return `${out}${ellipsis}`;
}

function encodeControlResponse(response: WebStartResponse): Payload {
  const safeResponse: WebStartResponse = response.ok
    ? response
    : {
        ok: false,
        error: {
          code: response.error.code,
          message: truncateControlUtf8(
            response.error.message,
            MAX_CONTROL_ERROR_MESSAGE_BYTES,
          ),
        },
      };
  return encodePayloadBytes(UTF8_ENCODER.encode(JSON.stringify(safeResponse)));
}

class WebAppClosingError extends Error {
  constructor() {
    super("Web app is closing or closed");
    this.name = "WebAppClosingError";
  }
}

function decodeControlRequest(payload: Payload): unknown {
  const bytes = decodePayloadBytes(payload);
  const text = UTF8_DECODER.decode(bytes);
  return JSON.parse(text) as unknown;
}

type WebKernelState = "idle" | "starting" | "running" | "closing" | "closed";

export function createWebKernelApp(
  options: CreateWebKernelAppOptions,
): KernelApp {
  const validated = validateWebAppOptions(options);
  if (options.appCid !== undefined) {
    validateAppCid(options.appCid);
  }

  let state: WebKernelState = "idle";
  const getState = (): WebKernelState => state;
  let handle: WebHttpServerHandle | undefined;
  let startPromise: Promise<WebHttpServerHandle> | undefined;

  async function ensureStarted(
    ctx: KernelAppContext,
  ): Promise<WebStartResponse> {
    if (state === "closing" || state === "closed") {
      return {
        ok: false,
        error: {
          code: "CLOSING",
          message: "Web app is closing or closed",
        },
      };
    }
    if (state === "running" && handle) {
      return { ok: true, url: handle.url };
    }
    if (state === "starting" && startPromise) {
      const inFlight = startPromise;
      try {
        const started = await inFlight;
        if (getState() !== "running") {
          return {
            ok: false,
            error: {
              code: "CLOSING",
              message: "Web app is closing or closed",
            },
          };
        }
        return { ok: true, url: started.url };
      } catch (error) {
        if (
          error instanceof WebAppClosingError ||
          getState() === "closing" ||
          getState() === "closed"
        ) {
          return {
            ok: false,
            error: {
              code: "CLOSING",
              message: "Web app is closing or closed",
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "START_FAILED",
            message:
              error instanceof Error ? error.message : "Failed to start server",
          },
        };
      }
    }

    let parsed: ReturnType<typeof parseAppCidFromArgv>;
    try {
      parsed = parseAppCidFromArgv(ctx.argv, options.appCid);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "START_FAILED",
          message: error instanceof Error ? error.message : "Invalid --app-cid",
        },
      };
    }

    let reader: WebAppAssetReader;
    if (options.readAsset) {
      reader = options.readAsset;
    } else if (parsed.appCid) {
      const appCid = parsed.appCid;
      reader = async (assetPath, { signal }) => {
        const download = await ctx.client.downloadFile({
          target: {
            root: appCid,
            path: assetPath.startsWith("/") ? assetPath : `/${assetPath}`,
          },
          signal,
        });
        return download.stream;
      };
    } else {
      return {
        ok: false,
        error: {
          code: "START_FAILED",
          message:
            "Missing app CID: provide options.appCid, --app-cid <cid>, or options.readAsset",
        },
      };
    }

    state = "starting";
    const launching = (async (): Promise<WebHttpServerHandle> => {
      let started: WebHttpServerHandle | undefined;
      try {
        started = await startWebHttpServer(options, validated, reader, () => {
          if (state === "running" && handle === started) {
            handle = undefined;
            state = "idle";
          }
        });
        if (getState() !== "starting") {
          throw new WebAppClosingError();
        }
        options.onListening?.(started.url);
        if (getState() !== "starting") {
          throw new WebAppClosingError();
        }
        handle = started;
        state = "running";
        if (
          options.openBrowser === true &&
          !parsed.restArgv.includes("--no-open")
        ) {
          openBrowser(started.url, options.onDiagnostic ?? (() => {}));
        }
        return started;
      } catch (error) {
        if (started) {
          await started.close().catch(() => {});
        }
        if (getState() === "starting") {
          state = "idle";
        }
        throw error;
      }
    })();
    startPromise = launching;
    try {
      const started = await launching;
      if (getState() !== "running") {
        return {
          ok: false,
          error: {
            code: "CLOSING",
            message: "Web app is closing or closed",
          },
        };
      }
      return { ok: true, url: started.url };
    } catch (error) {
      if (
        error instanceof WebAppClosingError ||
        getState() === "closing" ||
        getState() === "closed"
      ) {
        return {
          ok: false,
          error: {
            code: "CLOSING",
            message: "Web app is closing or closed",
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "START_FAILED",
          message:
            error instanceof Error ? error.message : "Failed to start server",
        },
      };
    } finally {
      if (startPromise === launching) {
        startPromise = undefined;
      }
    }
  }

  return {
    async request(ctx: KernelAppContext, payload: Payload): Promise<Payload> {
      let decoded: unknown;
      try {
        decoded = decodeControlRequest(payload);
      } catch (error) {
        return encodeControlResponse({
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message:
              error instanceof Error ? error.message : "Invalid JSON payload",
          },
        });
      }
      if (
        typeof decoded !== "object" ||
        decoded === null ||
        Array.isArray(decoded)
      ) {
        return encodeControlResponse({
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message: "Control request must be a JSON object",
          },
        });
      }
      const op = (decoded as { readonly op?: unknown }).op;
      if (op !== "web.start") {
        const safeOp = truncateControlUtf8(
          String(op),
          MAX_CONTROL_OP_ECHO_BYTES,
        );
        return encodeControlResponse({
          ok: false,
          error: {
            code: "UNSUPPORTED_OP",
            message: `Unsupported control operation: ${safeOp}`,
          },
        });
      }
      const response = await ensureStarted(ctx);
      return encodeControlResponse(response);
    },

    async stop(): Promise<void> {
      if (state === "closed") return;
      state = "closing";
      const inFlight = startPromise;
      const currentHandle = handle;
      handle = undefined;
      try {
        if (inFlight) {
          const started = await inFlight.catch(() => undefined);
          if (started && started !== currentHandle) {
            await started.close();
          }
        }
        if (currentHandle) {
          await currentHandle.close();
        }
      } finally {
        state = "closed";
      }
    },
  };
}

export async function runWebApp(options: RunWebAppOptions): Promise<void> {
  await runKernelApp(createWebKernelApp(options));
}
