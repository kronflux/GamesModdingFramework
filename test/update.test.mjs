// The staleness warning: an installed gmf older than the latest published release is reported by
// gmf doctor and by the session-start hook. No test here reaches the network; fetch is a stub.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cachedUpdate,
  checkForUpdate,
  compareVersions,
  refreshUpdateCache,
  updateCachePath,
  updateCommands,
  updateNotice,
} from "../src/core/update.mjs";
import { runCli } from "../src/cli/main.mjs";
import { repoRoot } from "./helpers/paths.mjs";
import { tempDir } from "./helpers/tmp.mjs";

const REPO = "kronflux/GamesModdingFramework";
const HOUR = 3_600_000;

function releaseFetch(tag, calls = []) {
  return async (url, options) => {
    calls.push({ url: String(url), signal: Boolean(options?.signal) });
    return { ok: true, status: 200, json: async () => ({ tag_name: tag, prerelease: false, draft: false }) };
  };
}

function envIn(dir) {
  return { GMF_TOOLS_DIR: path.join(dir, "tools") };
}

test("compareVersions orders by number, not by text, and ignores a leading v", () => {
  assert.equal(compareVersions("0.2.0", "0.10.0"), -1);
  assert.equal(compareVersions("v0.2.0", "0.2.0"), 0);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
  assert.equal(compareVersions("not a version", "0.1.0"), null);
});

test("checkForUpdate asks GitHub for the latest release, records it and says whether the install is behind", async (t) => {
  const env = envIn(tempDir(t, "gmf-update-"));
  const calls = [];
  const now = Date.parse("2026-12-16T12:00:00Z");
  const behind = await checkForUpdate({ installed: "0.1.0", repo: REPO, fetchImpl: releaseFetch("v0.2.0", calls), env, now });
  assert.deepEqual(calls, [{ url: `https://api.github.com/repos/${REPO}/releases/latest`, signal: true }]);
  assert.equal(behind.status, "checked");
  assert.equal(behind.latest, "0.2.0");
  assert.equal(behind.outdated, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(updateCachePath(env), "utf8")), { schema: "gmf.update_check/1", latest: "0.2.0", checkedAt: "2026-12-16T12:00:00.000Z" });

  const current = await checkForUpdate({ installed: "0.2.0", repo: REPO, fetchImpl: releaseFetch("v0.2.0"), env, now });
  assert.equal(current.outdated, false);
  const ahead = await checkForUpdate({ installed: "0.3.0", repo: REPO, fetchImpl: releaseFetch("v0.2.0"), env, now });
  assert.equal(ahead.outdated, false, "a development copy ahead of the release is not behind");
});

test("a failed lookup is reported as unavailable, never thrown, and leaves the cache alone", async (t) => {
  const env = envIn(tempDir(t, "gmf-update-"));
  const now = Date.parse("2026-12-16T12:00:00Z");
  await checkForUpdate({ installed: "0.1.0", repo: REPO, fetchImpl: releaseFetch("v0.2.0"), env, now });
  const before = fs.readFileSync(updateCachePath(env), "utf8");
  for (const fetchImpl of [
    async () => { throw new Error("offline"); },
    async () => ({ ok: false, status: 403, json: async () => ({}) }),
    async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "gmfdumper-latest" }) }),
  ]) {
    const result = await checkForUpdate({ installed: "0.1.0", repo: REPO, fetchImpl, env, now: now + HOUR });
    assert.equal(result.status, "unavailable");
    assert.equal(result.outdated, false);
    assert.ok(result.reason);
  }
  assert.equal(fs.readFileSync(updateCachePath(env), "utf8"), before);
});

test("the cache answers without the network, and says when it is older than a day", async (t) => {
  const env = envIn(tempDir(t, "gmf-update-"));
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(cachedUpdate({ installed: "0.1.0", env, now }), null);
  await checkForUpdate({ installed: "0.1.0", repo: REPO, fetchImpl: releaseFetch("v0.2.0"), env, now });
  const fresh = cachedUpdate({ installed: "0.1.0", env, now: now + HOUR });
  assert.equal(fresh.outdated, true);
  assert.equal(fresh.stale, false);
  assert.equal(cachedUpdate({ installed: "0.1.0", env, now: now + 25 * HOUR }).stale, true);
  fs.writeFileSync(updateCachePath(env), "{ not json");
  assert.equal(cachedUpdate({ installed: "0.1.0", env, now }), null, "a corrupt cache is no answer");
});

test("refreshUpdateCache fetches only when the cache is missing or stale, and never when turned off", async (t) => {
  const env = envIn(tempDir(t, "gmf-update-"));
  const now = Date.parse("2026-12-16T12:00:00Z");
  const calls = [];
  const fetchImpl = releaseFetch("v0.2.0", calls);
  assert.equal((await refreshUpdateCache({ installed: "0.1.0", repo: REPO, fetchImpl, env, now })).outdated, true);
  assert.equal(calls.length, 1);
  await refreshUpdateCache({ installed: "0.1.0", repo: REPO, fetchImpl, env, now: now + HOUR });
  assert.equal(calls.length, 1, "a fresh cache is not refreshed");
  await refreshUpdateCache({ installed: "0.1.0", repo: REPO, fetchImpl, env, now: now + 25 * HOUR });
  assert.equal(calls.length, 2, "a stale cache is refreshed");

  const off = { ...envIn(tempDir(t, "gmf-update-")), GMF_NO_UPDATE_CHECK: "1" };
  assert.equal(await refreshUpdateCache({ installed: "0.1.0", repo: REPO, fetchImpl, env: off, now }), null);
  assert.equal(calls.length, 2, "GMF_NO_UPDATE_CHECK stops the lookup");
  assert.equal(fs.existsSync(updateCachePath(off)), false);

  const noFetch = envIn(tempDir(t, "gmf-update-"));
  assert.equal(await refreshUpdateCache({ installed: "0.1.0", repo: REPO, fetchImpl: null, env: noFetch, now }), null);
});

test("the notice names both versions and where the update commands are, and is empty when current", () => {
  assert.equal(updateNotice({ installed: "0.1.0", latest: "0.2.0", outdated: true }), "update: gmf 0.1.0 is installed and 0.2.0 is published; run gmf doctor for the update commands");
  assert.equal(updateNotice({ installed: "0.2.0", latest: "0.2.0", outdated: false }), "");
  assert.equal(updateNotice(null), "");
});

// npm 12 refuses a tarball URL (EALLOWREMOTE), so the file is downloaded first and installed from disk.
test("the update commands download the release tarball, install it from disk and refresh both plugin hosts", () => {
  const commands = updateCommands({ repo: REPO, latest: "0.2.0" });
  assert.deepEqual(commands, [
    `curl -fLO https://github.com/${REPO}/releases/download/v0.2.0/gmf-0.2.0.tgz`,
    "npm install -g ./gmf-0.2.0.tgz",
    "claude plugin marketplace update gmf",
    "claude plugin update gmf@gmf",
    "codex plugin marketplace upgrade",
  ]);
});

test("gmf doctor reports the installed version, the latest release and the update commands", async (t) => {
  const dir = tempDir(t, "gmf-update-cli-");
  const env = { GMF_ROOT: repoRoot, GMF_WORKSPACE: dir, ...envIn(dir) };
  const installed = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;

  const behind = JSON.parse((await runCli(["doctor", "--json"], env, { fetchImpl: releaseFetch("v99.0.0") })).stdout);
  assert.equal(behind.ok, true);
  assert.equal(behind.data.version, installed);
  assert.equal(behind.data.update.status, "checked");
  assert.equal(behind.data.update.latest, "99.0.0");
  assert.equal(behind.data.update.outdated, true);
  assert.match(behind.data.update.commands[0], /^curl -fLO https:.*releases\/download\/v99\.0\.0\/gmf-99\.0\.0\.tgz$/);
  assert.equal(behind.data.update.commands[1], "npm install -g ./gmf-99.0.0.tgz");

  const current = JSON.parse((await runCli(["doctor", "--json"], env, { fetchImpl: releaseFetch(`v${installed}`) })).stdout);
  assert.equal(current.data.update.outdated, false);
  assert.equal(current.data.update.commands, undefined);

  const offline = JSON.parse((await runCli(["doctor", "--json"], { ...env, GMF_TOOLS_DIR: path.join(dir, "other", "tools") })).stdout);
  assert.equal(offline.ok, true);
  assert.equal(offline.data.update.status, "not_checked", "without a fetch the command makes no lookup");

  const off = JSON.parse((await runCli(["doctor", "--json"], { ...env, GMF_NO_UPDATE_CHECK: "1" }, { fetchImpl: releaseFetch("v99.0.0") })).stdout);
  assert.equal(off.data.update.status, "disabled");
});

test("gmf hook session-start warns in a workspace when the install is behind, and a failed lookup stays quiet", async (t) => {
  const dir = tempDir(t, "gmf-update-hook-");
  fs.writeFileSync(path.join(dir, "gmf.json"), JSON.stringify({ version: 1, game: { name: "Test Game", engine: "unreal" } }));
  const env = { GMF_ROOT: repoRoot, GMF_WORKSPACE: dir, ...envIn(dir) };
  const calls = [];
  const warned = await runCli(["hook", "session-start"], env, { stdin: "", fetchImpl: releaseFetch("v99.0.0", calls) });
  assert.equal(warned.exitCode, 0);
  assert.match(warned.stdout, /^GMF workspace\n/);
  assert.match(warned.stdout, /update: gmf [0-9.]+ is installed and 99\.0\.0 is published; run gmf doctor for the update commands\n$/);
  assert.equal(calls.length, 1);

  const other = { ...env, GMF_TOOLS_DIR: path.join(dir, "other", "tools") };
  const quiet = await runCli(["hook", "session-start"], other, { stdin: "", fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal(quiet.exitCode, 0);
  assert.match(quiet.stdout, /^GMF workspace\n/);
  assert.doesNotMatch(quiet.stdout, /update:/);

  const outside = tempDir(t, "gmf-update-outside-");
  const outsideCalls = [];
  const silent = await runCli(["hook", "session-start"], { GMF_ROOT: repoRoot, GMF_WORKSPACE: outside, ...envIn(outside) }, { stdin: "", fetchImpl: releaseFetch("v99.0.0", outsideCalls) });
  assert.equal(silent.stdout, "");
  assert.deepEqual(outsideCalls, [], "outside a workspace nothing is looked up");
});

test("gmf doctor says which Claude Code profile the plugin commands update", async (t) => {
  const { updateNotes } = await import("../src/core/update.mjs");
  assert.match(updateNotes({})[0], /default Claude Code profile/);
  assert.match(updateNotes({})[0], /CLAUDE_CONFIG_DIR/);
  assert.match(updateNotes({ CLAUDE_CONFIG_DIR: "C:/profiles/work" })[0], /profile at C:\/profiles\/work/);
  const dir = tempDir(t, "gmf-update-notes-");
  const env = { GMF_ROOT: repoRoot, GMF_WORKSPACE: dir, ...envIn(dir), CLAUDE_CONFIG_DIR: "C:/profiles/work" };
  const behind = JSON.parse((await runCli(["doctor", "--json"], env, { fetchImpl: releaseFetch("v99.0.0") })).stdout);
  assert.match(behind.data.update.notes[0], /C:\/profiles\/work/);
});
