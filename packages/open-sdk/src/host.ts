import { KernelApiError, type KernelClient } from "@ipab/app-sdk";
import {
  createKernelBundleLoader,
  type KernelBundleLoaderOptions,
  type ViewerBundleLoader,
} from "@ipab/viewer-sdk";
import { CID } from "multiformats/cid";
import type { OpenBundleReader, OpenOperationOptions } from "./declarations.js";
import type { OpenSubmitHandler, OpenSubmitResult } from "./session.js";

export {
  createKernelBundleLoader,
  type KernelBundleLoaderOptions,
  type ViewerBundleLoader,
};

export interface OpenStorage {
  openBundle(
    cid: string,
    options?: OpenOperationOptions,
  ): Promise<OpenBundleReader>;
}

export type KernelOpenStorageOptions = KernelBundleLoaderOptions;

/**
 * Create a Kernel ABI 1.0 storage adapter for Editor sessions by reusing
 * `@ipab/viewer-sdk`'s read-only `createKernelBundleLoader`.
 */
export function createKernelOpenStorage(
  client: KernelClient,
  options: KernelOpenStorageOptions = {},
): OpenStorage {
  const loader = createKernelBundleLoader(client, options);
  return {
    openBundle(cid, opOptions) {
      return loader.open(cid, opOptions);
    },
  };
}

export interface NamespaceSubmitHandlerOptions {
  readonly client: KernelClient;
  /** Trusted caller-fixed namespace path to bind the derived Bundle CID to. */
  readonly path: string;
  /** Expected namespace head CID (`null` only when initializing an empty namespace). */
  readonly expectedHead: string | null;
  /**
   * When `true`, expects the target path to be absent (first bind) instead of
   * equal to `baseCid`. Defaults to `false` (CAS `equal` against `baseCid`).
   */
  readonly createNew?: boolean;
}

function isCommitConflictError(error: unknown): boolean {
  if (!(error instanceof KernelApiError)) {
    return false;
  }
  return (
    error.httpStatus === 409 ||
    error.code === "content.headConflict" ||
    error.code === "content.pathConflict"
  );
}

/**
 * Create a CAS-protected namespace submit handler backed by `client.content.commit`.
 *
 * - Keeps the namespace `headCid` separate from the document `baseCid`.
 * - Never performs an unconditional `{ kind: "any" }` overwrite: binds with
 *   `expect: { kind: "equal", cid: baseCid }` (or `{ kind: "absent" }` when
 *   `createNew: true` for the initial bind).
 * - Advances the tracked `headCid` only after a confirmed commit response.
 * - Maps kernel conflict responses (HTTP 409 / conflict error codes) to
 *   `{ status: "conflict", ... }` so local state and `derivedCid` are preserved.
 */
export function createNamespaceSubmitHandler(
  options: NamespaceSubmitHandlerOptions,
): OpenSubmitHandler {
  const targetPath = options.path.trim();
  if (!targetPath) {
    throw new Error("Namespace submit path must not be empty");
  }
  if (options.expectedHead !== null) {
    CID.parse(options.expectedHead);
  }
  let currentHead: string | null = options.expectedHead;
  let expectAbsent = options.createNew === true;

  return async ({ baseCid, bundleCid, signal }): Promise<OpenSubmitResult> => {
    CID.parse(baseCid);
    CID.parse(bundleCid);
    try {
      const response = await options.client.content.commit(
        {
          expectedHead: currentHead,
          changes: [
            {
              kind: "bind",
              path: targetPath,
              cid: bundleCid,
              expect: expectAbsent
                ? { kind: "absent" }
                : { kind: "equal", cid: baseCid },
            },
          ],
        },
        signal !== undefined ? { signal } : undefined,
      );
      currentHead = response.headCid;
      expectAbsent = false;
      return {
        status: "submitted",
        bundleCid,
        headCid: response.headCid,
        path: targetPath,
      };
    } catch (error) {
      if (isCommitConflictError(error)) {
        return {
          status: "conflict",
          baseCid,
          bundleCid,
          headCid: currentHead,
          path: targetPath,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      throw error;
    }
  };
}
