# Changelog

## 1.0.0 - 2026-12-17

First release.

### What gmf is

An LLM-first catalog of game modding operations, tools, knowledge, templates and skills. gmf identifies a game, selects a working toolchain and exposes every capability as a structured operation with a stable id, input and output schemas, declared effects and a gate. The same catalog is reachable four ways: the `gmf` command line, an MCP server (`gmf mcp`, one tool per operation and one prompt per skill), a Claude Code plugin with its own marketplace, and a Codex plugin with its marketplace file.

### Engines

- **Unity** (Mono and IL2CPP; BepInEx 5, BepInEx 6, MelonLoader 0.6+): detection with the Unity version, backend, IL2CPP metadata version, loader and store; loader setup; decompilation with ILSpy, Cpp2IL (`diffable-cs` and dummy assemblies) or Il2CppDumper; a normalized class dump; scaffolds with an example Harmony patch for every loader; build, deploy, validate (Harmony targets checked against the dump), remove and package (`Team-Mod-Version.zip`); asset extraction with AssetStudioModCLI and asset inspect and replace with a bundled UnityPy helper.
- **Unreal Engine 4 and 5** (UE4SS): detection of shipped layouts and the engine version from the executable; UE4SS install from the pinned `experimental-latest` release with the development or release console profile, recorded in `gmf-install.json`, and an update that keeps the user's settings and mod choices; Lua, C++ and pak scaffolds with feature and helper modules; a dump helper for object, usmap and header dumps and a normalized dump; deploy, validate, Lua checks, crash-stack reading, PE analysis and AOB signature emit and verify; asset mods on retoc, repak and UAssetGUI (extract, inspect as JSON, stage, pack to a `_P` pak or IoStore set, deploy to `Content/Paks/~mods`, remove), with AES-encrypted containers detected from their headers and opened with a key from the call, `GMF_AES_KEY` or the machine-local `gmf.local.json`; packaging.
- Games that are neither get engine family hints (Godot, GameMaker, Source, Ren'Py, RPG Maker, CryEngine, Frostbite, Construct, Unity WebGL) with the file that produced each hint.

### Unreal first dump

- GmfDumper is a dumper mod with a Lua part and a C++ part, ported from OmniDumper commit 42ea496. It runs by itself once the game reaches its menu, holds input, writes one run folder `<ue4ss>/Dumps/<Game>-<engine>-<timestamp>/` with `manifest.json` and, last, `run_complete.json`, and closes the game. The console command is `gmfdump [full|quick|list|help|<step> ...]`; options and the key bind are in `Mods/GmfDumper/config.lua`.
- The native part is built by `.github/workflows/gmfdumper.yml` against the `experimental-latest` UE4SS release and published as the rolling release `gmfdumper-latest`. `unreal.deploy_dumper` installs it and reports `native` as `installed`, `mismatch`, `unknown`, `unavailable` or `not_authorized`; a mismatch names the next step in `native.next`. Assets are loaded through the reflected `AssetRegistryHelpers.GetAsset` with the engine's own struct size, verified on UE 5.8.4, and an access violation while loading ends the step, not the game.
- `unreal.run_dump` (needs `gameWrite` and `launchGame`) launches the game, through Steam when the profile has an app id, and reports `complete`, `empty`, `crashed`, `exited` or `running`; it never stops the game. Inputs `skipSteps` and `levels` leave steps out. A crash folder under `Saved/Crashes` is reported with `crashDump`, `crashContext`, the step that was running in `failedStep` and `advice` on running again without it. After a verified run it removes the run from the game folder and the dumper mod, with backups, and lists unfinished earlier runs as `leftoverRuns`.
- `unreal.verify_dump` checks a run against its manifest. `unreal.dump` with `collect=true` collects the newest complete run into `dumps/unreal/runs/<run>/`. `unreal.read_containers` extracts ini, localization and plugin files from the paks.
- `unreal.build_docs` turns a run into Markdown pages under `gamedocs/`; start at `gamedocs/overview.md`. Pages cover classes, Kismet scripts with recovered if, loop and sequence structure, asset values, settings, localization, plugins and console variables read from the game executable with the values the ini files set. It removes the run files its pages distilled and records them in `pruned.json`; tool inputs such as the usmap and headers stay.
- The UE4SS development profile sets `GraphicsAPI = dx11`; with OpenGL the GUI console and the Steam overlay recursed into a stack overflow at startup on two games. `unreal.setup_ue4ss` lists every setting the profile changed in `profileChanged`.
- The skill `unreal-first-dump` and the knowledge notes `unreal.gamedocs`, `unreal.gmfdumper.native`, `unreal.asset-export` and `unreal.blueprint-mods.suzie` describe the flow.

### Workflow

- `gmf investigate` writes an evidence-backed profile without touching the game folder. `gmf plan draft|validate|apply` turns a goal into gated steps and runs them; `gmf verify` runs each step's check and records the result.
- Analysis operations (`analyze.classes`, `objects`, `entrypoints`, `references`, `assets`, `strings`) read the normalized dump, never game content.
- A workspace holds committed identity (`gmf.json`), machine paths (`gmf.local.json`), generated evidence (`gmf.profile.json`) and the active plan with its authorizations (`gmf.plan.json`); `gmf init` writes it with `AGENTS.md`, `CLAUDE.md`, `.gitignore` and `mods/`.
- 54 knowledge notes (core, Unity, Unreal, a per-game note format) and 25 skills, each labelled verified, observed or inferred and naming its origin.

### Safety

- Effects and gates: `read` and `workspaceWrite` run on their own; `gameWrite`, `toolInstall`, `network`, `launchGame`, `antiCheat` and `execute` need an authorization from the plan or the user's quoted instruction for every effect the operation declares (`toolInstall` covers `network`); `destructive`, `credentials` and `piracy` are hard gates. The executor enforces the gate before every handler.
- Every game write is backed up into the workspace first and recorded in `backups/manifest.json`; multi-file writes roll back when one copy fails; `generic.restore` accepts only recorded backups onto their own file.
- Tools are pinned by release tag, verified against the publisher's SHA-256, installed into a temporary folder and swapped in only on success; nothing is vendored.
- Corrupt JSON state is reported, never replaced. Path containment follows symlinks and treats a dangling link as outside. Processes that outlive their timeout fail.
- Hooks for Claude Code and Codex print the workspace at session start, block writes into the game folder and generated folders, and remind about an unvalidated mod; a pre-commit gate keeps game content, loader binaries and secrets out of the repository.

### Hosts

- Command line: `gmf catalog|games|detect|investigate|init|profile|plan|verify|run|setup|tool|knowledge|skill|package|status|doctor|hook|mcp|version`, every command with `--json`. `--authorized` may be repeated, once per effect.
- MCP: stdio server speaking the handshake protocol versions through 2025-11-25; tools carry the operation schemas plus `workspace`, `authorized` and `authorizationSource`.
- Claude Code: `.claude-plugin/` manifest and marketplace with skills, agents, hooks and the MCP server. Codex: `.codex-plugin/` and `.agents/plugins/marketplace.json`.

### Updates

- `gmf doctor` reports the installed version, compares it with the latest GitHub release and lists the update commands when the install is older, with a note on which Claude Code profile the plugin commands update. The session-start hook adds one warning line in a workspace, from a result cached for 24 hours beside the tool cache. `GMF_NO_UPDATE_CHECK=1` turns both off.
