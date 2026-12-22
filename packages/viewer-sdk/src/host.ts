import { Readable } from "node:stream";
import type { KernelClient } from "@ipab/app-sdk";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
  safePath,
} from "@ipab/bundle/data";
import { CID } from "multiformats/cid";
import type { ViewerBundleReader } from "./declarations.js";

const MAX_TRAVERSAL_DEPTH = 32;
const MAX_TRAVERSAL_ENTRIES = 10_000;
const LIST_PAGE_LIMIT = 256;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TYPE_BYTES = 1024 * 1024;

/** Read-only storage port for opening an exact content Bundle by CID. */
export interface ViewerBundleLoader {
  open(
    cid: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerBundleReader>;
}

export interface KernelBundleLoaderOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
}

export function assertExactBundleCid(cid: string): string {
  if (typeof cid !== "string" || cid.length === 0 || cid.length > 256) {
    throw new Error("Viewer requires an exact content Bundle CID");
  }
  try {
    return CID.parse(cid).toString();
  } catch (error) {
    throw new Error("Viewer requires an exact content Bundle CID", {
      cause: error,
    });
  }
}

/** Bounded, cancellation-aware reads; Format loaders need not load every file. */
export async function readViewerFile(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError("limit must be a non-negative integer");
  }
  signal?.throwIfAborted();
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error(`Stream exceeded byte limit of ${String(limit)} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toBoundedWebStream(
  nodeStream: Readable,
  maxBytes?: number,
): ReadableStream<Uint8Array> {
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  if (maxBytes === undefined) {
    return webStream;
  }
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = webStream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            controller.error(
              new Error(
                `Bundle file exceeds maxFileBytes limit of ${String(maxBytes)} bytes`,
              ),
            );
            return;
          }
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return webStream.cancel(reason);
    },
  });
}

async function listBundleFiles(
  client: KernelClient,
  cid: string,
  options: {
    readonly signal?: AbortSignal;
    readonly maxDepth: number;
    readonly maxEntries: number;
  },
): Promise<string[]> {
  const files: string[] = [];
  let visitedEntries = 0;

  async function walk(
    dirPath: string | undefined,
    depth: number,
  ): Promise<void> {
    options.signal?.throwIfAborted();
    if (depth > options.maxDepth) {
      throw new Error(
        `Bundle directory depth exceeds limit of ${String(options.maxDepth)}`,
      );
    }
    const targetPath = dirPath === undefined ? "/" : `/${dirPath}`;
    let after: string | null = null;
    for (;;) {
      options.signal?.throwIfAborted();
      const page = await client.content.list(
        {
          target: { root: cid, path: targetPath },
          after,
          limit: LIST_PAGE_LIMIT,
        },
        options.signal ? { signal: options.signal } : undefined,
      );
      for (const entry of page.entries) {
        options.signal?.throwIfAborted();
        visitedEntries++;
        if (visitedEntries > options.maxEntries) {
          throw new Error(
            `Bundle directory traversal exceeds limit of ${String(options.maxEntries)} entries`,
          );
        }
        const relativePath =
          dirPath === undefined ? entry.name : `${dirPath}/${entry.name}`;
        const validatedPath = safePath(relativePath);
        if (entry.kind === "file") {
          files.push(validatedPath);
        } else if (entry.kind === "directory") {
          await walk(validatedPath, depth + 1);
        } else {
          throw new Error(
            `Unsupported bundle entry kind "${entry.kind}" at "${validatedPath}"`,
          );
        }
      }
      if (page.next === null) {
        break;
      }
      after = page.next;
    }
  }

  await walk(undefined, 0);
  files.sort();
  return files;
}

/**
 * Create a read-only ViewerBundleLoader backed by a KernelClient (Kernel ABI 1.0).
 */
export function createKernelBundleLoader(
  client: KernelClient,
  loaderOptions: KernelBundleLoaderOptions = {},
): ViewerBundleLoader {
  const maxDepth = loaderOptions.maxDepth ?? MAX_TRAVERSAL_DEPTH;
  const maxEntries = loaderOptions.maxEntries ?? MAX_TRAVERSAL_ENTRIES;
  const maxFileBytes = loaderOptions.maxFileBytes;

  return {
    async open(cid, options = {}) {
      const normalizedCid = assertExactBundleCid(cid);
      options.signal?.throwIfAborted();

      const inspection = await client.content.inspect(
        { target: { root: normalizedCid, path: "/" } },
        options.signal ? { signal: options.signal } : undefined,
      );
      if (inspection.node.kind !== "bundle") {
        throw new Error(
          `Expected a bundle at ${normalizedCid}, got ${inspection.node.kind}`,
        );
      }

      const files = await listBundleFiles(client, normalizedCid, {
        ...(options.signal ? { signal: options.signal } : {}),
        maxDepth,
        maxEntries,
      });
      const fileSet = new Set(files);

      const readFile = async (
        path: string,
        readOptions: { readonly signal?: AbortSignal } = {},
      ): Promise<ReadableStream<Uint8Array>> => {
        readOptions.signal?.throwIfAborted();
        const validated = safePath(path);
        if (!fileSet.has(validated)) {
          throw new Error(`Bundle file "${validated}" not found`);
        }
        const download = await client.downloadFile({
          target: { root: normalizedCid, path: `/${validated}` },
          ...(readOptions.signal ? { signal: readOptions.signal } : {}),
        });
        if (
          maxFileBytes !== undefined &&
          download.contentLength > maxFileBytes
        ) {
          download.stream.destroy();
          throw new Error(
            `Bundle file "${validated}" exceeds maxFileBytes limit of ${String(maxFileBytes)} bytes`,
          );
        }
        return toBoundedWebStream(download.stream, maxFileBytes);
      };

      const manifest = parseBundleManifest(
        await readViewerFile(
          await readFile(".bundle.yaml", options),
          MAX_MANIFEST_BYTES,
          options.signal,
        ),
      );
      const type = parseBundleType(
        await readViewerFile(
          await readFile(manifest.type, options),
          MAX_TYPE_BYTES,
          options.signal,
        ),
      );
      const typeCid = (await encodeSchema(type)).cid.toString();
      if (typeCid !== inspection.node.tid) {
        throw new Error(
          `Bundle type CID mismatch: schema evaluated to ${typeCid} but kernel reported ${inspection.node.tid}`,
        );
      }

      return {
        cid: normalizedCid,
        manifest,
        type,
        typeCid,
        files: Object.freeze([...files]),
        readFile,
      };
    },
  };
}
