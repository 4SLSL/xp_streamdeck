# AGENTS.md

Project overview, tech stack, and detailed conventions live in `CLAUDE.md`. Standard
commands live in the `Makefile` (`make help`) and `package.json` scripts. This file
only captures durable, non-obvious guidance for agents.

## Cursor Cloud specific instructions

This is a TypeScript **Stream Deck plugin build pipeline**, not a long-running service.
There is nothing to `npm start`; the plugin only runs inside the Elgato Stream Deck
desktop app, which is macOS/Windows-only. On the Linux cloud VM you can build, lint,
typecheck, generate icons, and pack the plugin, but you cannot run the plugin at
runtime or drive real hardware.

### What runs headless on this VM (use these to verify changes)

- `make check` — Biome lint + `tsc --noEmit` (the pre-commit gate; also what CI runs).
- `make build` — Rollup bundle → `com.robertw.xplane.sdPlugin/bin/plugin.js`.
- `make icons` — generates 300+ PNGs into `out/` via `sharp` (also refreshes committed
  bundle assets under `com.robertw.xplane.sdPlugin/imgs/`).
- `make package` — build + `streamdeck pack` → `com.robertw.xplane.streamDeckPlugin`.
- `npm run smoke:format` — pure-logic test of the value formatter (13 cases, exits
  non-zero on failure). This is the only self-contained functional test in the repo.

### What CANNOT run here (needs macOS/Windows + hardware / X-Plane)

- `make deploy`, `make watch` — need the Stream Deck app (`streamdeck restart`).
- `make import` / `make export` — profile sync via AppleScript, macOS-only.
- `make smoke` — needs X-Plane 12.1.1+ exposing its Web API on `localhost:8086`.

### Non-obvious environment gotchas

- **Node version:** the repo pins Node 24 (`.nvmrc`), but the VM's default `node` on
  `PATH` is v22 (injected from `/exec-daemon`, which is prepended *after* `~/.bashrc`
  runs, so `nvm use 24` does not win). The whole headless toolchain above works fine on
  v22 — don't fight the version. If you truly need v24, call it by full path via
  `nvm which 24`.
- **npm install scripts are skipped** by the sandboxed npm (you'll see an
  `allow-scripts` warning naming `sharp` and `esbuild`). This is harmless: both ship
  prebuilt platform binaries via `optionalDependencies`, so `sharp` icon generation and
  `tsx`/`esbuild` script running both work without running those install scripts.
- **`make icons` / `make package` dirty the working tree** by regenerating committed
  files (`imgs/sim_offline.png`, `imgs/guarded/*`, `imgs/states/*`, and `streamdeck
  pack` strips the trailing newline from `manifest.json`). Revert unintended changes
  with `git checkout --` before committing unrelated work.
