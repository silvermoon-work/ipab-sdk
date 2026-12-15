import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.deepEqual([...names].sort(), [
  "@ipab/app-sdk",
  "@ipab/bundle-preview-ui",
  "@ipab/mcp-apps-sdk",
  "@ipab/open-sdk",
  "@ipab/web-app-sdk",
]);
for (const name of names) {
  const pkg = JSON.parse(
    await readFile(join("node_modules", name, "package.json"), "utf8"),
  );
  if (name === "@ipab/app-sdk") {
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
      "bundledDependencies",
      "bundleDependencies",
    ]) {
      assert.equal(
        Object.keys(pkg[field] ?? {}).length,
        0,
        `Layer 0 must have no runtime dependencies (${field})`,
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
