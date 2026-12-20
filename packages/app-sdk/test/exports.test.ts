import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as appProtocol from "@ipab/app-protocol";
import * as appProtocolSubpath from "@ipab/app-protocol/protocol";
import * as appSdk from "../src/index.js";
import * as appSdkProtocol from "../src/protocol.js";
import {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
  type IpabAppContext,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

describe(
  "TC-01: package boundary, constants, and IpabAbiError",
  { tags: ["unit"] },
  () => {
    it("declares the canonical protocol dependency, Node >=22.20.0, and required exports", async () => {
      const raw = await readFile(resolve(packageRoot, "package.json"), "utf8");
      const manifest = JSON.parse(raw) as {
        name?: string;
        private?: boolean;
        dependencies?: Record<string, string>;
        engines?: { node?: string };
        exports?: Record<string, unknown>;
      };

      expect(manifest.name).toBe("@ipab/app-sdk");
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
        "./protocol": {
          types: "./dist/protocol.d.ts",
          import: "./dist/protocol.js",
        },
        "./kernel": {
          types: "./dist/kernel/index.d.ts",
          import: "./dist/kernel/index.js",
        },
        "./package.json": "./package.json",
      });
    });

    it("SDK-B01-01: resolves exact @ipab/kernel-client@0.3.0 and @ipab/kernel@0.3.0 without dual-version fallback", async () => {
      const kernelClientRoot = dirname(
        dirname(fileURLToPath(import.meta.resolve("@ipab/kernel-client"))),
      );
      const kernelRoot = dirname(
        dirname(fileURLToPath(import.meta.resolve("@ipab/kernel"))),
      );
      const kernelClientPkg = JSON.parse(
        await readFile(join(kernelClientRoot, "package.json"), "utf8"),
      ) as { version?: string };
      const kernelPkg = JSON.parse(
        await readFile(join(kernelRoot, "package.json"), "utf8"),
      ) as { version?: string };

      expect(kernelClientPkg.version).toBe("0.3.0");
      expect(kernelPkg.version).toBe("0.3.0");
      expect(IPAB_ABI_VERSION).toBe(1);
    });

    it("exports authoritative ABI constants and does not export BundleInspection", () => {
      expect(IPAB_ABI_VERSION).toBe(1);
      expect(IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES).toBe(1_048_576);
      expect(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY).toBe("shutdown-negotiation");
      expect(IPAB_SHUTDOWN_REASON_MAX_CHARS).toBe(1024);
      expect(IPAB_SHUTDOWN_CODE_MAX_CHARS).toBe(64);
      expect(IPAB_SHUTDOWN_GRACE_MIN_MS).toBe(500);
      expect(IPAB_SHUTDOWN_GRACE_MAX_MS).toBe(30_000);
      expect("BundleInspection" in appSdk).toBe(false);
    });

    it("exports shutdown negotiation helpers and protocol guards from main and protocol entries", () => {
      expect(typeof appSdk.hasShutdownNegotiation).toBe("function");
      expect(typeof appSdk.registerShutdownHandler).toBe("function");

      for (const symbol of [
        "IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY",
        "IPAB_SHUTDOWN_REASON_MAX_CHARS",
        "IPAB_SHUTDOWN_CODE_MAX_CHARS",
        "IPAB_SHUTDOWN_GRACE_MIN_MS",
        "IPAB_SHUTDOWN_GRACE_MAX_MS",
        "IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS",
        "IPAB_SHUTDOWN_CODE_PATTERN",
        "isShutdownRequestReason",
        "isShutdownRequestFrame",
        "isShutdownCancelFrame",
        "isShutdownResponseFrame",
        "sanitizeShutdownReason",
        "sanitizeShutdownCode",
      ] as const) {
        expect(symbol in appSdk).toBe(true);
        expect(symbol in appSdkProtocol).toBe(true);
      }
    });

    it("constructs IpabAbiError with code, name, message, and optional cause", () => {
      const rootCause = new Error("policy denied");
      const err = new IpabAbiError("CHANNEL_FORBIDDEN", "Access denied", {
        cause: rootCause,
      });

      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(IpabAbiError);
      expect(err.name).toBe("IpabAbiError");
      expect(err.code).toBe("CHANNEL_FORBIDDEN");
      expect(err.message).toBe("Access denied");
      expect(err.cause).toBe(rootCause);

      const noCause = new IpabAbiError("OPERATION_FAILED", "Bad input");
      expect(noCause.cause).toBeUndefined();
    });

    it("keeps IpabAppContext strictly to the 6 orthogonal Layer 0 primitives", () => {
      type ExpectedKeys =
        | "abiVersion"
        | "appCid"
        | "capabilities"
        | "get"
        | "put"
        | "openChannel";
      type AssertExactKeys<
        T extends ExpectedKeys,
        U extends keyof IpabAppContext,
      > = [T] extends [U] ? ([U] extends [T] ? true : never) : never;
      const exact: AssertExactKeys<keyof IpabAppContext, ExpectedKeys> = true;
      expect(exact).toBe(true);
    });

    it("shares one error constructor across canonical and SDK entry points", () => {
      for (const entry of [appSdkProtocol, appProtocol, appProtocolSubpath]) {
        expect(entry.IpabAbiError).toBe(IpabAbiError);
      }
      expect(appSdkProtocol.validateChannelPayload).toBe(
        appProtocol.validateChannelPayload,
      );
      expect(appSdkProtocol.isChannelMessageFrame).toBe(
        appProtocol.isChannelMessageFrame,
      );
    });

    it("throws the canonical error from protocol validators and SDK runtime guards", async () => {
      for (const entry of [appSdkProtocol, appProtocol, appProtocolSubpath]) {
        expect(() =>
          entry.validateChannelPayload({ invalid: undefined }),
        ).toThrowError(appProtocol.IpabAbiError);
        expect(() =>
          entry.validateChannelPayload({ invalid: undefined }),
        ).toThrowError(
          "Channel payload contains non-JSON value of type undefined.",
        );
      }
      expect(() => appSdk.getAppContext({ minAbiVersion: -1 })).toThrowError(
        appProtocol.IpabAbiError,
      );
      const context: IpabAppContext = {
        abiVersion: IPAB_ABI_VERSION,
        appCid: "test",
        capabilities: new Set(),
        get: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        openChannel: () => Promise.reject(new Error("unused")),
      };
      expect(() => appSdk.requireOpenExtension(context)).toThrowError(
        appProtocol.IpabAbiError,
      );
      expect(() => appSdk.requireRawBlockExtension(context)).toThrowError(
        appProtocol.IpabAbiError,
      );
      await expect(
        appSdk.readBoundedStream(new ReadableStream<Uint8Array>(), -1),
      ).rejects.toBeInstanceOf(appProtocol.IpabAbiError);
    });
  },
);
