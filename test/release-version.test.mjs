// One framework version, stated in four manifests and three documents. A bump
// that misses one of them ships an install the plugin cache never refreshes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const text = (file) => fs.readFileSync(path.join(root, file), "utf8");
const json = (file) => JSON.parse(text(file));
const version = json("package.json").version;

test("the four manifest version fields agree with package.json", () => {
  assert.match(version, /^[0-9]+[.][0-9]+[.][0-9]+$/);
  const fields = {
    ".claude-plugin/plugin.json": json(".claude-plugin/plugin.json").version,
    ".claude-plugin/marketplace.json": json(".claude-plugin/marketplace.json").plugins.find((plugin) => plugin.name === "gmf")?.version,
    ".codex-plugin/plugin.json": json(".codex-plugin/plugin.json").version,
  };
  for (const [file, value] of Object.entries(fields)) {
    assert.equal(value, version, `${file} says ${value}, package.json says ${version}`);
  }
});

test("the changelog has a dated section for the package version, above every older one", () => {
  const headings = text("CHANGELOG.md").split(/\r?\n/).filter((line) => line.startsWith("## "));
  const released = headings.filter((line) => line !== "## Unreleased");
  assert.match(released[0] || "", new RegExp(`^## ${version.replaceAll(".", "[.]")} - [0-9]{4}-[0-9]{2}-[0-9]{2}$`), `first released heading is "${released[0]}"`);
});

test("the README status line and tarball name carry the package version", () => {
  const readme = text("README.md");
  assert.ok(readme.includes(`Status: ${version}.`), `README has no "Status: ${version}."`);
  const tarballs = [...readme.matchAll(/gmf-([0-9]+[.][0-9]+[.][0-9]+)[.]tgz/g)].map((match) => match[1]);
  assert.ok(tarballs.length > 0, "README names no gmf tarball");
  for (const found of tarballs) assert.equal(found, version, `README names gmf-${found}.tgz`);
});
