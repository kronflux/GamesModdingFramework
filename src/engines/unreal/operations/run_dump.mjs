// unreal.run_dump: start the game once with GmfDumper deployed, wait for the run to end, and report how.
// The operation never stops, kills or signals a process; it only starts the game and watches.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evidence } from "../../../core/evidence.mjs";
import { backupFile } from "../../../core/workspace.mjs";
import * as coreProcesses from "../../../core/processes.mjs";
import { safeReaddir } from "../../../core/fsutil.mjs";
import { detectStore } from "../../../core/profile.mjs";
import { detectUe4ss, findBinariesDir, findShippingExe } from "../detect.mjs";
import { gmfError, resolveGameDirInput, workspaceRoot } from "./shared.mjs";
import { collectRun, listRuns } from "./dump.mjs";
import { verifyRun } from "./verify_dump.mjs";

// The run in the game folder duplicates its workspace copy. It is removed only when that copy
// passes verification, so a bad copy never leaves the run without a good one.
// How long a finished run waits for the game to close before the dumper is removed. The
// game closes itself after an automatic run; its native DLL cannot be deleted while loaded.
const DUMPER_EXIT_WAIT_MS = 60_000;

function listFiles(dir, found = []) {
  for (const entry of safeReaddir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, found);
    else found.push(full);
  }
  return found;
}

// GmfDumper is used once per game build, so after a verified run it is removed from the game
// like unreal.remove_mod does: every file is backed up into the workspace first. It waits for
// the game to close, because the loaded native part cannot be deleted while the game runs.
export async function removeDumper(requested, context, modDir, { processes, clock, exe }) {
  if (requested === false) return { removed: false, reason: "removeDumper is false" };
  if (!modDir || !fs.existsSync(modDir)) return { removed: false, reason: "the dumper is not deployed" };
  const deadline = clock.now() + DUMPER_EXIT_WAIT_MS;
  while (exe && (await processes.isExecutableRunning(exe))) {
    if (clock.now() >= deadline) {
      return { removed: false, reason: "the game is still running; remove it later with unreal.remove_mod --input name=GmfDumper" };
    }
    await clock.sleep(POLL_MS);
  }
  const files = listFiles(modDir);
  // Each entry restores with generic.restore: backupFile records it.
  const backups = files.map((file) => ({ target: file, backup: backupFile(context.workspace, file).backupPath }));
  try {
    fs.rmSync(modDir, { recursive: true, force: true });
  } catch (error) {
    return { removed: false, reason: `the dumper could not be removed: ${error.message}`, backups };
  }
  return { removed: true, path: modDir, files: files.length, backups };
}

export function removeGameCopy(requested, gameRunDir, workspaceRunDir) {
  if (requested === false) return { removed: false, reason: "removeGameCopy is false" };
  const verified = verifyRun(workspaceRunDir);
  if (!verified.pass) return { removed: false, reason: `the workspace copy did not pass verification: ${verified.problems[0]}` };
  fs.rmSync(gameRunDir, { recursive: true, force: true });
  return { removed: true, path: gameRunDir };
}

const POLL_MS = 2000;
const LOG_TAIL_LINES = 40;
const PROFILES = ["full", "quick"];

const defaultClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const STEP_ID = /^[a-z][a-z0-9_]*$/;
const TEMPLATE_STEPS = fileURLToPath(new URL("../../../../templates/unreal/dumper/Mods/GmfDumper/Scripts/gmfdumper/steps.lua", import.meta.url));

// The step ids of the dumper, read from Steps.ORDER in its steps.lua: the deployed copy when it
// has one, otherwise the copy this gmf ships. null when neither can be read.
export function knownSteps(modDir) {
  for (const file of [modDir && path.join(modDir, "Scripts", "gmfdumper", "steps.lua"), TEMPLATE_STEPS]) {
    let text;
    try {
      text = file ? fs.readFileSync(file, "utf8") : null;
    } catch {
      text = null;
    }
    const block = text ? /Steps\.ORDER\s*=\s*\{([^}]*)\}/.exec(text) : null;
    const ids = block ? [...block[1].matchAll(/"([a-z][a-z0-9_]*)"/g)].map((match) => match[1]) : [];
    if (ids.length > 0) return ids;
  }
  return null;
}

// skipSteps as a list of step ids: an array, or one string with commas. Every id must be a step
// the dumper has, because the ids are written into a Lua file.
export function parseSkipSteps(value, modDir) {
  if (value === undefined || value === null || value === "") return [];
  const ids = (Array.isArray(value) ? value : String(value).split(",")).map((id) => String(id).trim()).filter(Boolean);
  const known = knownSteps(modDir);
  for (const id of ids) {
    if (!STEP_ID.test(id) || (known && !known.includes(id))) {
      throw gmfError(
        "GMF-E-PLAN-001",
        `GMF-E-PLAN-001: skipSteps names an unknown dump step: ${id.slice(0, 40)}`,
        known ? `Use step ids from this list: ${known.join(", ")}.` : "Use the step ids the dumper lists with its gmfdump steps command.",
      );
    }
  }
  return [...new Set(ids)];
}

// The text of Mods/GmfDumper/config.lua: automatic run on, the chosen profile, input frozen, the level
// dump on unless levels is false, the map tour off, and the steps to leave out. Only keys that the
// mod's config loader knows are written.
export function renderConfig({ profile = "full", quitWhenDone = true, skipSteps = [], levels = true } = {}) {
  const chosen = PROFILES.includes(profile) ? profile : "full";
  const skipped = skipSteps.filter((id) => STEP_ID.test(id));
  return [
    "-- Written by unreal.run_dump. Delete this file to get the defaults back.",
    "return {",
    `    auto_run = { mode = "once", freeze_input = true, quit_when_done = ${quitWhenDone === false ? "false" : "true"} },`,
    `    default_profile = "${chosen}",`,
    ...(skipped.length > 0 ? [`    disabled_steps = { ${skipped.map((id) => `"${id}"`).join(", ")} },`] : []),
    `    levels = { enabled = ${levels === false ? "false" : "true"} },`,
    "    map_tour = { enabled = false },",
    "}",
    "",
  ].join("\n");
}

function readJsonObject(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function lastLines(file, count) {
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-count).join("\n");
  } catch {
    return null;
  }
}

// Crash dumps appear in the UE4SS folder and may appear beside the executable.
function crashDumps(dirs) {
  const found = [];
  for (const dir of dirs) {
    for (const entry of safeReaddir(dir, { withFileTypes: true })) {
      if (entry.isFile() && /^crash_.*\.dmp$/i.test(entry.name)) found.push(path.join(dir, entry.name));
    }
  }
  return found;
}

// Where Unreal's own crash handler writes: one folder per crash, with UEMinidump.dmp and
// CrashContext.runtime-xml, under <Project>/Saved/Crashes. A shipping game keeps Saved under
// %LOCALAPPDATA%/<Project>; other builds keep it in the project folder.
export function ueCrashRoots(exe, env = process.env) {
  const roots = [];
  const names = new Set();
  const platformDir = path.dirname(exe);
  if (path.basename(path.dirname(platformDir)).toLowerCase() === "binaries") {
    const projectDir = path.dirname(path.dirname(platformDir));
    roots.push(path.join(projectDir, "Saved", "Crashes"));
    names.add(path.basename(projectDir));
  }
  const fromExe = /^(.+?)[-_](?:Win64|WinGDK|Win32)(?:[-_][A-Za-z]+)?$/.exec(path.basename(exe, path.extname(exe)));
  if (fromExe) names.add(fromExe[1]);
  const local = typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA : null;
  if (local) for (const name of names) roots.push(path.join(local, name, "Saved", "Crashes"));
  return [...new Set(roots)];
}

function ueCrashFolders(roots) {
  const found = [];
  for (const root of roots) {
    for (const entry of safeReaddir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) found.push(path.join(root, entry.name));
    }
  }
  return found;
}

// The minidump of a crash folder, once the crash handler has written it.
function ueCrashDump(folder) {
  const dumps = safeReaddir(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.dmp$/i.test(entry.name)).map((entry) => entry.name);
  if (dumps.length === 0) return null;
  const context = path.join(folder, "CrashContext.runtime-xml");
  return {
    crashDump: path.join(folder, dumps.find((name) => /^UEMinidump\.dmp$/i.test(name)) || dumps.sort()[0]),
    ...(fs.existsSync(context) ? { crashContext: context } : {}),
  };
}

// The step a run that never finished was in: the manifest is rewritten after every change, so a
// crash leaves that step marked "running".
function runningStep(runDir) {
  const manifest = readJsonObject(path.join(runDir, "manifest.json"));
  const step = (Array.isArray(manifest?.steps) ? manifest.steps : []).find((entry) => entry && entry.status === "running");
  return typeof step?.id === "string" && STEP_ID.test(step.id) ? step.id : null;
}

// What to do after a run that crashed or closed early. Skipping the one step keeps the full
// profile; the quick profile would also drop class defaults and asset values.
function unfinishedAdvice(status, failedStep) {
  const what = status === "crashed" ? "crashed" : "closed";
  if (failedStep) {
    return `The game ${what} while the dump step ${failedStep} was running. Run unreal.run_dump again with skipSteps=${failedStep}: the full profile then runs every other step. The files the run wrote before that step are still in its run folder.${status === "crashed" ? " crashDump holds the crash." : ""}`;
  }
  return status === "crashed"
    ? "The game crashed and no dump step was marked as running. Read crashDump (unreal.crash_stack) and UE4SS.log to see whether UE4SS, a mod or the game faulted."
    : "The game closed before the run finished and no dump step was marked as running. Read logTail for the last lines the dumper or UE4SS wrote.";
}

// Failed and skipped steps of one run's manifest.json, with the reason the mod recorded.
function manifestReasons(runDir) {
  const manifest = readJsonObject(path.join(runDir, "manifest.json"));
  const steps = Array.isArray(manifest?.steps) ? manifest.steps : [];
  return steps
    .filter((step) => step && (step.status === "failed" || step.status === "skipped"))
    .map((step) => ({ id: step.id, status: step.status, reason: step.reason ?? step.error ?? null }));
}

export const runDumpOperation = {
  id: "unreal.run_dump",
  title: "Start the game once and dump it with GmfDumper",
  summary:
    "Write Mods/GmfDumper/config.lua for an automatic run, remove the once-only marker, start the game (through Steam when the app id is known, otherwise the executable) and wait for the run. status is complete (the run is collected into dumps/unreal/runs/), empty (the mod produced nothing; manifestReasons says why), crashed (a new crash dump in the UE4SS folder or in Unreal's Saved/Crashes folder; crashDump holds its path), exited (the game closed without finishing; logTail holds the log), or running (waitMinutes passed; call unreal.dump with collect=true later). For crashed and exited, failedStep names the dump step that was running and advice says how to run again without it (skipSteps). It never stops the game. It refuses when the dumper is not deployed or the game is already running.",
  engine: "unreal",
  inputs: {
    type: "object",
    properties: {
      gameDir: { type: "string" },
      profile: { type: "string", description: "full (default) or quick." },
      quitWhenDone: { type: "boolean", description: "Close the game when the run has finished. Default true." },
      skipSteps: {
        description:
          "Dump steps to leave out, as a list or one comma-separated string, for example load_assets. Use it when a step crashes the game: the full profile still runs every other step.",
      },
      levels: { type: "boolean", description: "Dump every level by loading it. Default true; false when loading levels crashes the game." },
      removeDumper: {
        type: "boolean",
        description: "After a verified run, wait for the game to close and remove Mods/GmfDumper (backed up first); deploy it again for the next dump. Default true.",
      },
      removeGameCopy: {
        type: "boolean",
        description: "Remove the run from <ue4ss>/Dumps once its workspace copy passes unreal.verify_dump. Default true.",
      },
      waitMinutes: { type: "number", description: "How long to wait for the run before returning status running. Default 10." },
    },
    required: [],
  },
  outputs: {
    type: "object",
    properties: {
      status: { type: "string" },
      run: { type: "string" },
      collected: { type: "object" },
      manifestReasons: { type: "array" },
      crashDump: { type: "string" },
      crashContext: { type: "string" },
      failedStep: { type: "string" },
      skippedSteps: { type: "array" },
      leftoverRuns: { type: "array", description: "Unfinished runs of earlier attempts still under <ue4ss>/Dumps; they are kept, delete them by hand when the crash is understood." },
      logTail: { type: "string" },
      advice: { type: "string" },
      launch: { type: "object" },
    },
  },
  effects: ["read", "workspaceWrite", "gameWrite", "launchGame"],
  requires: [],
  gates: ["soft"],
  skill: "unreal-first-dump",
  docs: [],

  async handler(inputs = {}, context = {}) {
    const gameDir = resolveGameDirInput(inputs, context);
    const profileName = inputs.profile === undefined ? "full" : inputs.profile;
    if (!PROFILES.includes(profileName)) {
      throw gmfError("GMF-E-PLAN-001", `Unknown profile: ${profileName}`, "Use full or quick.");
    }
    const quitWhenDone = inputs.quitWhenDone !== false && inputs.quitWhenDone !== "false";
    const levels = inputs.levels !== false && inputs.levels !== "false";
    const waitMinutes = Number.isFinite(Number(inputs.waitMinutes)) && Number(inputs.waitMinutes) >= 0 ? Number(inputs.waitMinutes) : 10;
    const processes = context.processes || coreProcesses;
    const clock = context.clock || defaultClock;

    const loader = detectUe4ss(gameDir);
    const modDir = loader.installed ? path.join(loader.path, "Mods", "GmfDumper") : null;
    if (!modDir || !fs.existsSync(path.join(modDir, "Scripts", "main.lua"))) {
      throw gmfError(
        "GMF-E-TOOL-001",
        "GMF-E-TOOL-001: UE4SS with the GmfDumper mod is required to run a dump.",
        "Run unreal.deploy_dumper first (after unreal.setup_ue4ss if UE4SS is missing).",
      );
    }
    if (!context?.workspace?.root) {
      throw gmfError(
        "GMF-E-GATE-001",
        "GMF-E-GATE-001: running the dump needs a workspace so the old config.lua can be backed up.",
        "Run gmf init first, or pass --workspace.",
      );
    }
    const exe = findShippingExe(gameDir);
    if (!exe) {
      throw gmfError("GMF-E-PLAN-001", `No game executable found under ${gameDir}.`, "Pass the game folder that holds Binaries/<platform>.");
    }
    if (await processes.isExecutableRunning(exe)) {
      throw gmfError(
        "GMF-E-PLAN-001",
        `GMF-E-PLAN-001: the game is already running (${path.basename(exe)}); close the game first.`,
        "Close the game yourself, then call unreal.run_dump again. This operation never stops the game.",
      );
    }

    const skipSteps = parseSkipSteps(inputs.skipSteps, modDir);

    // Configuration and marker, then the snapshot the new run is measured against.
    const configPath = path.join(modDir, "config.lua");
    if (fs.existsSync(configPath)) backupFile(context.workspace, configPath);
    fs.writeFileSync(configPath, renderConfig({ profile: profileName, quitWhenDone, skipSteps, levels }));
    fs.rmSync(path.join(modDir, "auto_run_done.txt"), { force: true });
    const crashDirs = [...new Set([loader.path, findBinariesDir(gameDir)].filter(Boolean))];
    const knownRuns = new Set(listRuns(loader.path).map((run) => run.name));
    const knownCrashes = new Set(crashDumps(crashDirs));
    const crashRoots = ueCrashRoots(exe, context.env || process.env);
    const knownCrashFolders = new Set(ueCrashFolders(crashRoots));
    // A run that did not finish: its name, the step it was in, and what to do next.
    const unfinished = (status, fresh) => {
      const newest = fresh.find((run) => !run.complete) || null;
      const failedStep = newest ? runningStep(newest.path) : null;
      return { ...(newest ? { run: newest.name } : {}), ...(failedStep ? { failedStep } : {}), advice: unfinishedAdvice(status, failedStep) };
    };

    // The app id comes from files in the game folder, so only a plain number is sent to Steam.
    const found = context.profile?.store?.appId || context.profile?.game?.store?.appId
      || context.workspace?.profile?.store?.appId || context.workspace?.profile?.game?.store?.appId || detectStore(gameDir).appId || null;
    const appId = /^[0-9]{1,12}$/.test(String(found ?? "")) ? String(found) : null;
    let launch;
    try {
      if (appId) {
        launch = { method: "steam", target: `steam://rungameid/${appId}` };
        await processes.openUrl(launch.target);
      } else {
        launch = { method: "exe", target: exe };
        await processes.launchDetached(exe, [], { cwd: path.dirname(exe) });
      }
    } catch (error) {
      throw gmfError(
        "GMF-E-EXEC-001",
        `GMF-E-EXEC-001: the game could not be started (${launch.method}: ${launch.target}): ${error.message}`,
        "Start the game yourself; GmfDumper runs by itself. Then call unreal.dump with collect=true.",
      );
    }

    const deadline = clock.now() + waitMinutes * 60_000;
    let seenRunning = false;
    let missing = 0;
    for (;;) {
      const fresh = listRuns(loader.path).filter((run) => !knownRuns.has(run.name));
      const done = fresh.find((run) => run.complete);
      if (done) {
        const summary = readJsonObject(path.join(done.path, "run_complete.json"));
        if (summary.produced === true) {
          const collected = collectRun(loader.path, workspaceRoot(context), { run: done.name });
          const gameCopy = removeGameCopy(inputs.removeGameCopy, done.path, collected.path);
          const dumper = gameCopy.removed || inputs.removeGameCopy === false
            ? await removeDumper(inputs.removeDumper, context, modDir, { processes, clock, exe })
            : { removed: false, reason: "the run did not verify, so the dumper stays for another run" };
          // Older runs that never finished are evidence of a crash, so they are listed and kept.
          const leftoverRuns = listRuns(loader.path)
            .filter((run) => !run.complete && run.name !== done.name)
            .map((run) => ({ run: run.name, path: run.path, ...(runningStep(run.path) ? { failedStep: runningStep(run.path) } : {}) }));
          return finish("complete", launch, { run: done.name, collected, gameCopy, dumper, ...(leftoverRuns.length > 0 ? { leftoverRuns } : {}) });
        }
        return finish("empty", launch, { run: done.name, manifestReasons: manifestReasons(done.path) });
      }

      const crash = crashDumps(crashDirs).find((file) => !knownCrashes.has(file));
      if (crash) return finish("crashed", launch, { crashDump: crash, ...unfinished("crashed", fresh) });
      // Unreal's own crash folder; reported once its minidump is there.
      const ueCrash = ueCrashFolders(crashRoots).filter((folder) => !knownCrashFolders.has(folder)).map(ueCrashDump).find(Boolean);
      if (ueCrash) return finish("crashed", launch, { ...ueCrash, ...unfinished("crashed", fresh) });

      if (await processes.isExecutableRunning(exe)) {
        seenRunning = true;
        missing = 0;
      } else if (seenRunning) {
        missing += 1;
        if (missing >= 2) {
          const newest = fresh[0];
          const tail =
            (newest && lastLines(path.join(newest.path, "gmfdumper.log"), LOG_TAIL_LINES)) ??
            lastLines(path.join(loader.path, "UE4SS.log"), LOG_TAIL_LINES);
          return finish("exited", launch, { logTail: tail ?? "", ...unfinished("exited", fresh) });
        }
      }

      if (clock.now() >= deadline) {
        return finish("running", launch, {
          advice: "The run has not finished yet. Call unreal.dump with collect=true later to collect it when it is complete.",
        });
      }
      await clock.sleep(POLL_MS);
    }

    function finish(status, launchInfo, fields) {
      return {
        data: { status, ...fields, ...(skipSteps.length > 0 ? { skippedSteps: skipSteps } : {}), launch: launchInfo },
        evidence: [
          evidence({
            claim: `unreal.run_dump ended with status ${status}.`,
            confidence: "observed",
            authority: "controlled-replay",
            source: modDir,
            detail: { status, launch: launchInfo.method },
          }),
        ],
      };
    }
  },
};

export default runDumpOperation;
