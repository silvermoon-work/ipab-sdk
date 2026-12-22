import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as appProtocol from "@ipab/app-protocol";
import * as kernelClient from "@ipab/kernel-client";
import * as appSdk from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

const EXPECTED_RUNTIME_EXPORTS = [
  // Own runtime entry
  "runKernelApp",
  // Re-exported from @ipab/app-protocol
  "AppProtocolError",
  "KERNEL_ENDPOINT_ENV",
  "MAX_ARGV_BYTES",
  "MAX_ARGV_ITEMS",
  "MAX_ARGV_JSON_BYTES",
  "MAX_FRAME_BYTES",
  "MAX_PAYLOAD_BYTES",
  "STOP_GRACE_MS",
  "decodePayloadBytes",
  "encodePayloadBytes",
  "encodeUpFrame",
  "isId",
  "isPayload",
  "parseDownFrame",
  "readKernelEndpoint",
  "validateArgv",
  // Re-exported from @ipab/kernel-client
  "KernelApiError",
  "KernelClient",
  "KernelProtocolError",
].sort();

describe(
  "TC-01: package boundary, manifest, and Kernel ABI 1.0.0 export surface",
  { tags: ["unit"] },
  () => {
    it("declares the canonical dependencies, Node >=22.20.0, and root-only exports", async () => {
      const raw = await readFile(resolve(packageRoot, "package.json"), "utf8");
      const manifest = JSON.parse(raw) as {
        name?: string;
        version?: string;
        private?: boolean;
        dependencies?: Record<string, string>;
        engines?: { node?: string };
        exports?: Record<string, unknown>;
      };

      expect(manifest.name).toBe("@ipab/app-sdk");
      expect(manifest.version).toBe("0.2.0-rc.0");
      expect(manifest.private).toBe(false);
      expect(manifest.dependencies).toEqual({
        "@ipab/app-protocol": "catalog:",
        "@ipab/kernel-client": "catalog:",
      });
      expect(manifest.engines?.node).toBe(">=22.20.0");
      expect(manifest.exports).toEqual({
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
        "./package.json": "./package.json",
      });
    });

    it("exports the exact planned Kernel ABI 1.0.0 runtime symbols and no legacy or internal symbols", () => {
      expect(Object.keys(appSdk).sort()).toEqual(EXPECTED_RUNTIME_EXPORTS);
      for (const removed of [
        "getAppContext",
        "IpabAbiError",
        "readBoundedStream",
        "requireOpenExtension",
        "requireRawBlockExtension",
        "runKernelAppWithRuntime",
        "NdjsonLineReader",
      ]) {
        expect(removed in appSdk).toBe(false);
      }
    });

    it("re-exports exact references from @ipab/app-protocol and @ipab/kernel-client", () => {
      expect(appSdk.AppProtocolError).toBe(appProtocol.AppProtocolError);
      expect(appSdk.parseDownFrame).toBe(appProtocol.parseDownFrame);
      expect(appSdk.encodeUpFrame).toBe(appProtocol.encodeUpFrame);
      expect(appSdk.encodePayloadBytes).toBe(appProtocol.encodePayloadBytes);
      expect(appSdk.decodePayloadBytes).toBe(appProtocol.decodePayloadBytes);
      expect(appSdk.isId).toBe(appProtocol.isId);
      expect(appSdk.isPayload).toBe(appProtocol.isPayload);
      expect(appSdk.readKernelEndpoint).toBe(appProtocol.readKernelEndpoint);
      expect(appSdk.validateArgv).toBe(appProtocol.validateArgv);
      expect(appSdk.KERNEL_ENDPOINT_ENV).toBe(appProtocol.KERNEL_ENDPOINT_ENV);
      expect(appSdk.MAX_FRAME_BYTES).toBe(appProtocol.MAX_FRAME_BYTES);
      expect(appSdk.MAX_PAYLOAD_BYTES).toBe(appProtocol.MAX_PAYLOAD_BYTES);
      expect(appSdk.MAX_ARGV_ITEMS).toBe(appProtocol.MAX_ARGV_ITEMS);
      expect(appSdk.MAX_ARGV_BYTES).toBe(appProtocol.MAX_ARGV_BYTES);
      expect(appSdk.MAX_ARGV_JSON_BYTES).toBe(appProtocol.MAX_ARGV_JSON_BYTES);
      expect(appSdk.STOP_GRACE_MS).toBe(appProtocol.STOP_GRACE_MS);

      expect(appSdk.KernelClient).toBe(kernelClient.KernelClient);
      expect(appSdk.KernelApiError).toBe(kernelClient.KernelApiError);
      expect(appSdk.KernelProtocolError).toBe(kernelClient.KernelProtocolError);
    });
  },
);
