import type { Readable } from "node:stream";
import type { KernelClient } from "@ipab/app-sdk";
import { CID } from "multiformats/cid";
import {
  DEFAULT_MCP_APP_ASSET_ROOT,
  MAX_MCP_APP_ASSET_BYTES,
  type ReadAppAsset,
} from "./types.js";

export { DEFAULT_MCP_APP_ASSET_ROOT };

// eslint-disable-next-line no-control-regex -- Intentional validation against ASCII control chars and NUL.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_CID_LENGTH = 256;

export function validateAppCid(cid: string, label = "appCid"): string {
  if (typeof cid !== "string") {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const trimmed = cid.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CID_LENGTH) {
    throw new Error(`${label} must be a valid CID.`);
  }
  try {
    CID.parse(trimmed);
  } catch (error) {
    throw new Error(`${label} is not a valid CID: "${trimmed}".`, {
      cause: error,
    });
  }
  return trimmed;
}

export interface ParsedAppCidArgv {
  readonly appCid?: string;
  readonly restArgv: readonly string[];
}

export function parseAppCidFromArgv(
  argv: readonly string[],
  explicitAppCid?: string,
): ParsedAppCidArgv {
  const validatedExplicit =
    explicitAppCid !== undefined
      ? validateAppCid(explicitAppCid, "appCid")
      : undefined;

  let argvAppCid: string | undefined;
  const restArgv: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      restArgv.push(...argv.slice(i));
      break;
    }

    if (arg === "--app-cid") {
      if (i + 1 >= argv.length) {
        throw new Error('Missing CID value after "--app-cid".');
      }
      if (argvAppCid !== undefined) {
        throw new Error('Duplicate "--app-cid" argument is not allowed.');
      }
      argvAppCid = validateAppCid(argv[i + 1]!, "--app-cid");
      i += 1;
      continue;
    }

    if (arg.startsWith("--app-cid=")) {
      if (argvAppCid !== undefined) {
        throw new Error('Duplicate "--app-cid" argument is not allowed.');
      }
      argvAppCid = validateAppCid(arg.slice("--app-cid=".length), "--app-cid");
      continue;
    }

    restArgv.push(arg);
  }

  if (
    validatedExplicit !== undefined &&
    argvAppCid !== undefined &&
    validatedExplicit !== argvAppCid
  ) {
    throw new Error(
      `Conflicting appCid: explicit "${validatedExplicit}" does not match "--app-cid=${argvAppCid}".`,
    );
  }

  const appCid = validatedExplicit ?? argvAppCid;
  return {
    ...(appCid !== undefined ? { appCid } : {}),
    restArgv,
  };
}

export function normalizeAssetPath(path: string): string {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new Error("App asset path must be a non-empty string.");
  }
  if (CONTROL_CHAR_PATTERN.test(path)) {
    throw new Error(
      `Invalid app asset path "${path}": control characters are not allowed.`,
    );
  }
  if (path.includes("\\")) {
    throw new Error(
      `Invalid app asset path "${path}": backslashes are not allowed.`,
    );
  }
  if (path.startsWith("/")) {
    throw new Error(
      `Invalid app asset path "${path}": leading "/" is not allowed.`,
    );
  }

  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      throw new Error(
        `Invalid app asset path "${path}": parent traversal ".." is not allowed.`,
      );
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    throw new Error(
      `Invalid app asset path "${path}": path resolves to empty.`,
    );
  }

  return segments.join("/");
}

export function normalizeAssetRoot(path: string): string {
  const normalized = normalizeAssetPath(path);
  const segments = normalized.split("/");
  if (segments.length < 2 || segments[0] !== "resources") {
    throw new Error(
      `Invalid app assetRoot "${path}": must be a subdirectory under "resources/" (e.g. "${DEFAULT_MCP_APP_ASSET_ROOT}").`,
    );
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new Error(
      `Invalid app assetRoot "${path}": hidden path segments starting with "." are not allowed.`,
    );
  }
  return normalized;
}

function toAbortError(signal: AbortSignal, fallbackMessage: string): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(fallbackMessage);
}

function combineSignals(
  first?: AbortSignal,
  second?: AbortSignal,
): AbortSignal | undefined {
  if (first && second) {
    return AbortSignal.any([first, second]);
  }
  return first ?? second;
}

export async function readBoundedStream(
  stream: Readable,
  maxBytes: number,
  options?: { readonly signal?: AbortSignal },
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    stream.destroy();
    throw new Error("maxBytes must be a non-negative safe integer.");
  }

  const signal = options?.signal;
  if (signal?.aborted) {
    stream.destroy();
    throw toAbortError(signal, "Stream read was aborted.");
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const onAbort = (): void => {
    stream.destroy(toAbortError(signal!, "Stream read was aborted."));
  };

  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for await (const rawChunk of stream as AsyncIterable<Uint8Array | string>) {
      if (signal?.aborted) {
        stream.destroy();
        throw toAbortError(signal, "Stream read was aborted.");
      }

      const chunk =
        typeof rawChunk === "string"
          ? new TextEncoder().encode(rawChunk)
          : new Uint8Array(
              rawChunk.buffer,
              rawChunk.byteOffset,
              rawChunk.byteLength,
            );

      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        stream.destroy();
        throw new Error(
          `Content exceeded maximum allowed size of ${String(maxBytes)} bytes.`,
        );
      }

      chunks.push(chunk);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function createAppAssetReader(
  client: KernelClient,
  appCid: string,
  options?: {
    readonly maxBytes?: number;
    readonly signal?: AbortSignal;
  },
): ReadAppAsset {
  const validatedAppCid = validateAppCid(appCid, "appCid");
  const maxBytes = options?.maxBytes ?? MAX_MCP_APP_ASSET_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("maxBytes must be a non-negative safe integer.");
  }

  return async (path, readOptions) => {
    const normalizedPath = normalizeAssetPath(path);
    const signal = combineSignals(options?.signal, readOptions?.signal);
    if (signal?.aborted) {
      throw toAbortError(signal, "App asset read was aborted.");
    }

    const download = await client.downloadFile({
      target: {
        root: validatedAppCid,
        path: `/${normalizedPath}`,
      },
      ...(signal !== undefined ? { signal } : {}),
    });

    if (
      Number.isFinite(download.contentLength) &&
      download.contentLength > maxBytes
    ) {
      download.stream.destroy();
      throw new Error(
        `App asset "${normalizedPath}" (${String(download.contentLength)} bytes) exceeds maximum allowed size of ${String(maxBytes)} bytes.`,
      );
    }

    return readBoundedStream(
      download.stream,
      maxBytes,
      signal !== undefined ? { signal } : undefined,
    );
  };
}
