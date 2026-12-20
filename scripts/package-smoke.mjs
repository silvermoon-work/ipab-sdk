import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.deepEqual([...names].sort(), [
  "@ipab/app-sdk",
  "@ipab/bundle-preview-ui",
  "@ipab/mcp-apps-sdk",
  "@ipab/open-sdk",
  "@ipab/viewer-sdk",
  "@ipab/web-app-sdk",
]);
for (const name of names) {
  const pkg = JSON.parse(
    await readFile(join("node_modules", name, "package.json"), "utf8"),
  );
  if (name === "@ipab/app-sdk") {
    assert.deepEqual(pkg.dependencies, {
      "@ipab/app-protocol": "0.1.0",
      "@ipab/kernel-client": "0.3.0",
    });
    for (const field of [
      "optionalDependencies",
      "peerDependencies",
      "bundledDependencies",
      "bundleDependencies",
    ]) {
      assert.equal(
        Object.keys(pkg[field] ?? {}).length,
        0,
        `Layer 0 may depend only on the protocol and kernel client (${field})`,
      );
    }
  }

  const optionalPeers = new Set(
    Object.entries(pkg.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional === true)
      .map(([peer]) => peer),
  );
  for (const subpath of Object.keys(pkg.exports)) {
    if (subpath === "./package.json") continue;
    const specifier = subpath === "." ? name : `${name}${subpath.slice(1)}`;
    try {
      await import(specifier);
    } catch (error) {
      const missingPeer =
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ERR_MODULE_NOT_FOUND" &&
        typeof error.message === "string"
          ? /^Cannot find package '([^']+)'/.exec(error.message)?.[1]
          : undefined;
      if (missingPeer && optionalPeers.has(missingPeer)) {
        continue;
      }
      throw error;
    }
  }
}

const sdk = await import("@ipab/app-sdk");
const sdkProtocol = await import("@ipab/app-sdk/protocol");
const sdkKernel = await import("@ipab/app-sdk/kernel");
assert.equal(typeof sdkKernel.runKernelApp, "function");
const sdkRequire = createRequire(import.meta.resolve("@ipab/app-sdk"));
const sdkPkgRoot = dirname(sdkRequire.resolve("@ipab/app-sdk/package.json"));
const kernelClientManifest = JSON.parse(
  await readFile(
    resolve(sdkPkgRoot, "..", "kernel-client", "package.json"),
    "utf8",
  ),
);
assert.equal(kernelClientManifest.version, "0.3.0");
const protocolManifestPath = sdkRequire.resolve(
  "@ipab/app-protocol/package.json",
);
const protocolManifest = JSON.parse(
  await readFile(protocolManifestPath, "utf8"),
);
const protocolEntry = (subpath) =>
  pathToFileURL(
    resolve(
      dirname(protocolManifestPath),
      protocolManifest.exports[subpath].import,
    ),
  ).href;
const protocol = await import(protocolEntry("."));
const protocolSubpath = await import(protocolEntry("./protocol"));
for (const entry of [sdkProtocol, protocol, protocolSubpath]) {
  assert.equal(entry.IpabAbiError, sdk.IpabAbiError);
  assert.equal(
    entry.validateChannelPayload,
    sdkProtocol.validateChannelPayload,
  );
  assert.equal(entry.isChannelMessageFrame, sdkProtocol.isChannelMessageFrame);
  assert.throws(
    () => entry.validateChannelPayload({ invalid: undefined }),
    (error) =>
      error.constructor === sdk.IpabAbiError &&
      error.code === "CHANNEL_PAYLOAD_INVALID" &&
      error.message ===
        "Channel payload contains non-JSON value of type undefined.",
  );
}
assert.throws(
  () => sdk.getAppContext({ minAbiVersion: -1 }),
  (error) =>
    error.constructor === protocol.IpabAbiError &&
    error.code === "OPERATION_FAILED",
);
const context = {
  abiVersion: sdk.IPAB_ABI_VERSION,
  appCid: "smoke",
  capabilities: new Set(),
};
for (const guard of [sdk.requireOpenExtension, sdk.requireRawBlockExtension]) {
  assert.throws(
    () => guard(context),
    (error) =>
      error.constructor === protocol.IpabAbiError &&
      error.code === "ABI_UNSUPPORTED",
  );
}
await assert.rejects(
  sdk.readBoundedStream(new ReadableStream(), -1),
  (error) =>
    error.constructor === protocol.IpabAbiError &&
    error.code === "OPERATION_FAILED",
);
