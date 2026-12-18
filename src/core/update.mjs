// Is the installed gmf older than the latest published release? gmf doctor asks GitHub; the
// session-start hook answers from a cached result and refreshes it at most once a day. A lookup
// sends nothing but the request, never throws, and is turned off by GMF_NO_UPDATE_CHECK.

import fs from "node:fs";
import path from "node:path";
import { toolCacheDir } from "./tools.mjs";
import { writeJsonAtomic } from "./fsutil.mjs";

export const NO_UPDATE_CHECK_ENV = "GMF_NO_UPDATE_CHECK";
const CACHE_SCHEMA = "gmf.update_check/1";
const CACHE_FILE = "update-check.json";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const VERSION = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/;

function parseVersion(value) {
  const match = VERSION.exec(String(value ?? "").trim());
  return match ? match.slice(1).map(Number) : null;
}

// -1, 0 or 1; null when either side is not a plain x.y.z version.
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

// The "owner/name" of the GitHub repository a package.json names, or null.
export function repoSlug(pkg) {
  const url = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(String(url ?? ""));
  return match ? `${match[1]}/${match[2]}` : null;
}

export function updateCheckDisabled(env = process.env) {
  const value = String(env?.[NO_UPDATE_CHECK_ENV] ?? "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

// Beside the tool cache, so GMF_TOOLS_DIR moves both.
export function updateCachePath(env = process.env) {
  return path.join(path.dirname(toolCacheDir(env)), CACHE_FILE);
}

function describe(installed, latest) {
  return { installed, latest, outdated: compareVersions(installed, latest) === -1 };
}

// The last recorded lookup, or null when there is none that can be read.
export function cachedUpdate({ installed, env = process.env, now = Date.now() }) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(updateCachePath(env), "utf8"));
  } catch {
    return null;
  }
  const checked = Date.parse(record?.checkedAt);
  if (record?.schema !== CACHE_SCHEMA || !parseVersion(record.latest) || !Number.isFinite(checked)) return null;
  return { status: "cached", ...describe(installed, record.latest), checkedAt: record.checkedAt, stale: now - checked > MAX_AGE_MS || checked > now };
}

// Ask GitHub for the latest release (drafts and pre-releases are never "latest") and record it.
export async function checkForUpdate({ installed, repo, fetchImpl, env = process.env, now = Date.now(), timeoutMs = 5000 }) {
  const unavailable = (reason) => ({ status: "unavailable", installed, latest: null, outdated: false, reason });
  if (!repo) return unavailable("package.json names no GitHub repository");
  let release;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { "User-Agent": "gmf", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return unavailable(`GitHub answered ${response.status}`);
    release = await response.json();
  } catch (error) {
    return unavailable(error?.message || String(error));
  }
  const parsed = parseVersion(release?.tag_name);
  if (!parsed) return unavailable(`the latest release tag is not a version: ${String(release?.tag_name).slice(0, 60)}`);
  const latest = parsed.join(".");
  const checkedAt = new Date(now).toISOString();
  try {
    fs.mkdirSync(path.dirname(updateCachePath(env)), { recursive: true });
    writeJsonAtomic(updateCachePath(env), { schema: CACHE_SCHEMA, latest, checkedAt });
  } catch {
    // The answer still stands when it cannot be recorded.
  }
  return { status: "checked", ...describe(installed, latest), checkedAt };
}

// For the session-start hook: the cached answer, refreshed first when it is missing or older than a
// day. null when the check is turned off, there is no fetch, or nothing is known.
export async function refreshUpdateCache({ installed, repo, fetchImpl, env = process.env, now = Date.now(), timeoutMs = 2000 }) {
  if (updateCheckDisabled(env) || typeof fetchImpl !== "function") return null;
  const cached = cachedUpdate({ installed, env, now });
  if (cached && !cached.stale) return cached;
  const checked = await checkForUpdate({ installed, repo, fetchImpl, env, now, timeoutMs });
  if (checked.status === "checked") return checked;
  return cached;
}

export function updateNotice(update) {
  if (!update?.outdated) return "";
  return `update: gmf ${update.installed} is installed and ${update.latest} is published; run gmf doctor for the update commands`;
}

// Claude Code keeps plugins per configuration folder. With CLAUDE_CONFIG_DIR set (a profile), the
// claude commands act on that profile only when they run with the same variable.
export function updateNotes(env = process.env) {
  const dir = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
  return [
    dir
      ? `The claude commands update the Claude Code profile at ${dir} (CLAUDE_CONFIG_DIR). Run them in a shell that has this variable, or inside that profile's session.`
      : "The claude commands update the default Claude Code profile. For another profile, run them with CLAUDE_CONFIG_DIR set to its folder, or inside that profile's session.",
  ];
}

// The release carries the packed tarball as gmf-<version>.tgz; the plugin hosts read the repository.
// The tarball is downloaded first because npm 12 refuses to install from a URL (EALLOWREMOTE).
export function updateCommands({ repo, latest }) {
  return [
    `curl -fLO https://github.com/${repo}/releases/download/v${latest}/gmf-${latest}.tgz`,
    `npm install -g ./gmf-${latest}.tgz`,
    "claude plugin marketplace update gmf",
    "claude plugin update gmf@gmf",
    "codex plugin marketplace upgrade",
  ];
}

// What gmf doctor reports under "update".
export async function doctorUpdate({ installed, repo, fetchImpl, env = process.env, now = Date.now() }) {
  if (updateCheckDisabled(env)) return { status: "disabled", installed, latest: null, outdated: false, reason: `${NO_UPDATE_CHECK_ENV} is set` };
  let update;
  if (typeof fetchImpl === "function") {
    update = await checkForUpdate({ installed, repo, fetchImpl, env, now });
    if (update.status === "unavailable") {
      const cached = cachedUpdate({ installed, env, now });
      if (cached) update = { ...cached, reason: update.reason };
    }
  } else {
    update = cachedUpdate({ installed, env, now }) || { status: "not_checked", installed, latest: null, outdated: false };
  }
  if (update.outdated && repo) {
    update.commands = updateCommands({ repo, latest: update.latest });
    update.notes = updateNotes(env);
  }
  return update;
}
