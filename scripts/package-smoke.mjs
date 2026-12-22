import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Resolve an ESM specifier using Node's native ESM resolver scoped to `parentDir`
 * (without relying on the ignored second argument of `import.meta.resolve` when
 * `--experimental-import-meta-resolve` is not enabled).
 */
function resolveEsmFromDir(specifier, parentDir) {
  return execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "process.stdout.write(import.meta.resolve(process.argv[1]))",
      "--",
      specifier,
    ],
    {
      cwd: parentDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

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
    assert.equal(pkg.version, "0.2.0-rc.0");
    assert.deepEqual(pkg.dependencies, {
      "@ipab/app-protocol": "0.3.0-rc.0",
      "@ipab/kernel-client": "0.3.0",
    });
    assert.deepEqual(Object.keys(pkg.exports).sort(), [".", "./package.json"]);
    for (const field of [
      "optionalDependencies",
      "peerDependencies",
      "bundledDependencies",
      "bundleDependencies",
    ]) {
      assert.equal(
        Object.keys(pkg[field] ?? {}).length,
        0,
        `Layer 0 must depend only on the canonical protocol and kernel client (${field})`,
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
assert.equal(typeof sdk.runKernelApp, "function");

const rootAppSdkPkgPath = await realpath(
  fileURLToPath(import.meta.resolve("@ipab/app-sdk/package.json")),
);
const rootAppSdkEntryPath = await realpath(
  fileURLToPath(import.meta.resolve("@ipab/app-sdk")),
);
const topLevelAppSdkPkg = JSON.parse(await readFile(rootAppSdkPkgPath, "utf8"));
assert.equal(topLevelAppSdkPkg.version, "0.2.0-rc.0");

// Prove that resolveEsmFromDir genuinely honors different parent directories
// (unlike two-argument import.meta.resolve without --experimental-import-meta-resolve).
const probeRoot = await mkdtemp(join(tmpdir(), "ipab-smoke-esm-parent-"));
try {
  const dirA = join(probeRoot, "a");
  const dirB = join(probeRoot, "b");
  for (const dir of [dirA, dirB]) {
    const pkgDir = join(dir, "node_modules", "smoke-parent-probe");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "smoke-parent-probe",
        type: "module",
        exports: "./index.mjs",
      }),
    );
    await writeFile(join(pkgDir, "index.mjs"), "export default 1;\n");
  }
  const resolvedA = await realpath(
    fileURLToPath(resolveEsmFromDir("smoke-parent-probe", dirA)),
  );
  const resolvedB = await realpath(
    fileURLToPath(resolveEsmFromDir("smoke-parent-probe", dirB)),
  );
  assert.equal(
    resolvedA,
    await realpath(
      join(dirA, "node_modules", "smoke-parent-probe", "index.mjs"),
    ),
  );
  assert.equal(
    resolvedB,
    await realpath(
      join(dirB, "node_modules", "smoke-parent-probe", "index.mjs"),
    ),
  );
  assert.notEqual(
    resolvedA,
    resolvedB,
    "consumer-scoped ESM resolution must yield distinct targets for distinct parent directories",
  );
} finally {
  await rm(probeRoot, { recursive: true, force: true });
}

for (const siblingName of [
  "@ipab/mcp-apps-sdk",
  "@ipab/open-sdk",
  "@ipab/viewer-sdk",
  "@ipab/web-app-sdk",
]) {
  const siblingEntry = import.meta.resolve(siblingName);
  const siblingRealEntry = await realpath(fileURLToPath(siblingEntry));
  const siblingRealDir = dirname(siblingRealEntry);
  const siblingRequire = createRequire(siblingRealEntry);
  const siblingAppSdkPkgPath = await realpath(
    siblingRequire.resolve("@ipab/app-sdk/package.json"),
  );
  const siblingAppSdkPkg = JSON.parse(
    await readFile(siblingAppSdkPkgPath, "utf8"),
  );
  assert.equal(
    siblingAppSdkPkg.version,
    "0.2.0-rc.0",
    `${siblingName} must resolve @ipab/app-sdk@0.2.0-rc.0, got ${siblingAppSdkPkg.version}`,
  );
  assert.equal(
    siblingAppSdkPkgPath,
    rootAppSdkPkgPath,
    `${siblingName} must resolve the exact same @ipab/app-sdk package.json realpath as root (${rootAppSdkPkgPath}), got ${siblingAppSdkPkgPath}`,
  );
  const siblingAppSdkEntryPath = await realpath(
    fileURLToPath(resolveEsmFromDir("@ipab/app-sdk", siblingRealDir)),
  );
  assert.equal(
    siblingAppSdkEntryPath,
    rootAppSdkEntryPath,
    `${siblingName} must resolve the exact same @ipab/app-sdk entry realpath as root (${rootAppSdkEntryPath}), got ${siblingAppSdkEntryPath}`,
  );
  const siblingSdk = await import(pathToFileURL(siblingAppSdkEntryPath).href);
  assert.equal(
    siblingSdk,
    sdk,
    `${siblingName} must share the exact @ipab/app-sdk module singleton with root`,
  );
  assert.equal(siblingSdk.runKernelApp, sdk.runKernelApp);
  assert.equal(siblingSdk.AppProtocolError, sdk.AppProtocolError);
  assert.equal(siblingSdk.KernelClient, sdk.KernelClient);
  assert.equal(siblingSdk.KernelApiError, sdk.KernelApiError);
  assert.equal(siblingSdk.KernelProtocolError, sdk.KernelProtocolError);
}

for (const removed of [
  "IpabAbiError",
  "getAppContext",
  "readBoundedStream",
  "requireOpenExtension",
  "requireRawBlockExtension",
  "runKernelAppWithRuntime",
  "NdjsonLineReader",
]) {
  assert.equal(
    removed in sdk,
    false,
    `@ipab/app-sdk must not export removed or internal symbol ${removed}`,
  );
}

for (const removedSubpath of [
  "@ipab/app-sdk/protocol",
  "@ipab/app-sdk/kernel",
]) {
  await assert.rejects(
    import(removedSubpath),
    (error) => error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
  );
}

const sdkScopeDir = resolve(
  dirname(fileURLToPath(import.meta.resolve("@ipab/app-sdk"))),
  "../..",
);
async function importSdkDependency(pkgShortName) {
  const depDir = join(sdkScopeDir, pkgShortName);
  const manifest = JSON.parse(
    await readFile(join(depDir, "package.json"), "utf8"),
  );
  const entry = manifest.exports["."];
  const importPath = typeof entry === "string" ? entry : entry.import;
  return import(pathToFileURL(resolve(depDir, importPath)).href);
}
const protocol = await importSdkDependency("app-protocol");
const kernelClient = await importSdkDependency("kernel-client");

assert.equal(sdk.AppProtocolError, protocol.AppProtocolError);
assert.equal(sdk.parseDownFrame, protocol.parseDownFrame);
assert.equal(sdk.encodeUpFrame, protocol.encodeUpFrame);
assert.equal(sdk.encodePayloadBytes, protocol.encodePayloadBytes);
assert.equal(sdk.decodePayloadBytes, protocol.decodePayloadBytes);
assert.equal(sdk.readKernelEndpoint, protocol.readKernelEndpoint);
assert.equal(sdk.validateArgv, protocol.validateArgv);
assert.equal(sdk.isId, protocol.isId);
assert.equal(sdk.isPayload, protocol.isPayload);

assert.equal(sdk.KernelClient, kernelClient.KernelClient);
assert.equal(sdk.KernelApiError, kernelClient.KernelApiError);
assert.equal(sdk.KernelProtocolError, kernelClient.KernelProtocolError);

assert.throws(
  () => sdk.parseDownFrame("not-json"),
  (error) =>
    error.constructor === protocol.AppProtocolError &&
    error.code === "INVALID_LINE",
);
assert.throws(
  () => sdk.readKernelEndpoint({}),
  (error) =>
    error.constructor === protocol.AppProtocolError &&
    error.code === "MISSING_ENDPOINT",
);
assert.throws(
  () => sdk.validateArgv("not-an-array"),
  (error) =>
    error.constructor === protocol.AppProtocolError &&
    error.code === "INVALID_ARGV",
);
