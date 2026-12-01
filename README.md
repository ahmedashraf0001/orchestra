# orchestra

Orchestrator hub for Claude Code. One checkout holds:

- `bin/orch.mjs`: dispatcher that routes briefs to Antigravity (`agy`) or Codex tiers and records runs.
- `bin/opus-hook.mjs`, `bin/context-budget.mjs`, `bin/inline-guard.mjs`: Claude Code hooks (lane status, context budget, inline-edit reminder).
- `dashboard/`: local web dashboard for lanes, runs and quota.
- `guardrails/`: rules prepended to briefs, plus `slop-scan.mjs`.
- `claude/skills/`: the skills that drive the workflow (`orchestrator`, `handoff`, `slop-review`, `agy-delegate`, `codex-delegate`).

## Prerequisites

- Node >= 20
- The `agy` CLI installed and signed in
- Optional: the `agy-relay` MCP server (its hooks are left alone by the installer)

## Install

From the checkout, any location:

```sh
./install.sh [--no-hooks] [--claude-md]
```

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 [--no-hooks] [--claude-md]
```

The scripts do not `cd` into the checkout: relative `--claude-dir` / `--data-dir` resolve against your current directory. They run no `npm install` (there are no dependencies). `.gitattributes` keeps `install.sh` on LF endings.

This renders the skills into `<claude dir>/skills/` (with `{{ORCHESTRA_HOME}}` replaced by this checkout's path), merges the hooks into `<claude dir>/settings.json`, and creates `state/`, `runs/`, `briefs/`, `handoffs/` plus a starter `HANDOFF.md` if missing. Existing files that would change are first copied to `<file>.bak-<timestamp>` (a `-1`, `-2` suffix is added instead of overwriting an earlier backup). Re-running with nothing to change writes and backs up nothing. Every input (`settings.json` JSON and shape) is validated before the first write; a malformed file or a wrong-typed `hooks` value aborts with nothing changed. Symlinked config files are written through and keep their mode.

Flags: `--claude-dir <d>`, `--no-hooks`, `--no-skills`, `--claude-md` (adds an orchestra section to `CLAUDE.md` between `<!-- orchestra:start -->` and `<!-- orchestra:end -->`), `--dry-run` (writes nothing, prints what would happen).

Re-run the installer after moving the checkout: stale hook paths are re-pointed. Our hooks are `bin/opus-hook.mjs`, `bin/context-budget.mjs` and `bin/inline-guard.mjs`. A hook command is replaced only if it points inside this checkout's `bin/`, or at a stale orchestra copy (the script exists and its checkout's `package.json` is named `orchestra`; or the path is gone, ends in `bin/<script>` and has our exact args). A same-named hook from another tool, and every other hook, stays untouched.

## Doctor and uninstall

```sh
node bin/install.mjs doctor      # or: npm run doctor. Always exits 0, prints fix hints that repeat your `--claude-dir` / `--data-dir` flags.
node bin/install.mjs uninstall   # removes our hooks, the CLAUDE.md section, unmodified skill copies
```

Uninstall removes only skill files that are byte-identical to what we installed (each backed up first) and a skill dir only when it ends up empty, so your own files and `*.bak-*` backups stay. It never touches runtime data (`HANDOFF.md`, `handoffs/`, `briefs/`, `runs/`, `state/`, `backups/`). Skill dirs you edited by hand are kept.

## Dashboard

```sh
npm run dashboard    # http://127.0.0.1:4777
```

## Tests

```sh
npm test
```

## Environment

- `CLAUDE_CONFIG_DIR`: Claude Code config dir to install into and read from. Defaults to `~/.claude`.

## License

MIT, see [LICENSE](LICENSE).
