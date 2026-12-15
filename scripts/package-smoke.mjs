import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.equal(names.length, 3);
for (const name of names) {
  const pkg = JSON.parse(
    await readFile(join("node_modules", name, "package.json"), "utf8"),
  );
  for (const subpath of Object.keys(pkg.exports)) {
    if (subpath === "./package.json") continue;
    await import(subpath === "." ? name : `${name}${subpath.slice(1)}`);
  }
}
