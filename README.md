# Worktrunk (`git-wt` / `wt`) Plugin for Antigravity

Native Antigravity integration for [Worktrunk](https://worktrunk.dev) with first-class `/swarm` orchestration, automatic lifecycle activity markers, workflow skills, and a live Auxiliary Pane UI.

## Quick Install

### Option 1 — One-line `git clone` (fastest)

Clone directly into your Antigravity plugins directory as `worktrunk`:

```powershell
# Windows (PowerShell)
git clone https://github.com/ooodnakov/antigravity-worktrunk "$HOME\.gemini\config\plugins\worktrunk"
```

```bash
# macOS / Linux
git clone https://github.com/ooodnakov/antigravity-worktrunk ~/.gemini/config/plugins/worktrunk
```

Update anytime with:

```bash
git -C ~/.gemini/config/plugins/worktrunk pull
```

### Option 2 — Clone anywhere + install script / `agy` CLI

```bash
git clone https://github.com/ooodnakov/antigravity-worktrunk
cd antigravity-worktrunk
npm run install:plugin
# or: agy plugin install .
```

> **Note on directory name**: Installing into `~/.gemini/config/plugins/worktrunk` keeps the sidecar pill link (`sidecar://worktrunk/worktrunk/`) and the `wt-swarm.mjs` helper path aligned out of the box.

## Requirements

- [Worktrunk](https://worktrunk.dev) installed (`git-wt` on Windows, or `wt` on macOS/Linux).
- **Node.js 18+** (zero external npm dependencies).

## What Is Included

- **Windows-safe CLI resolution (`lib/wt-bin.mjs`)**: Prefers `git-wt.exe` on Windows and explicitly rejects the Windows Terminal `WindowsApps/wt.exe` alias. Honors `WORKTRUNK_BIN` if set.
- **Lifecycle Activity Markers (`hooks.json` + `hooks/worktrunk-hook.mjs`)**:
  - `SessionStart` / `PreInvocation` → sets worktree marker to `🤖` (or `🐝` inside a native `/swarm`).
  - `PreToolUse` (`ask_question`) & `Stop` → sets marker to `💬` (waiting for user).
  - `PostToolUse` (`swarm`) → clears markers when a bound worker is killed.
  - Records `swarm-member`, `swarm-role`, `swarm-id`, and `swarm-task` per-branch vars (`git-wt config state vars`).
- **Swarm Orchestration CLI (`scripts/wt-swarm.mjs`) & Skill (`skills/wt-swarm/`)**:
  - `provision` — pre-create a clean Worktrunk worktree and bind it to a swarm worker name.
  - `bind` — bind an existing branch/worktree to a swarm member.
  - `status` — unified worktree + swarm worker table (or `--json`).
  - `land` — merge cleanly via `git-wt merge` before killing workers.
  - `cleanup` — safely prune only clean, integrated/empty swarm worktrees.
- **Skills (`skills/`)**:
  - `worktrunk` — full Worktrunk CLI, `.config/wt.toml` hooks, LLM commits, and synced reference docs (`skills/worktrunk/reference/`).
  - `wt-swarm` — `/swarm` + Worktrunk parallel coordination playbook.
  - `wt-switch-create` — create/switch worktrees cleanly in Antigravity sessions.
- **Live Aux Pane (`sidecars/worktrunk/`)**:
  - **Worktrees** tab: live status, uncommitted diff counts, ahead/behind, merge readiness (`integrated`, `empty`, `would conflict`, `conflicted`), bound swarm worker pills with one-click conversation jump, and quick command copy.
  - **Swarm** tab: swarm member roster mapped directly to worktrees and merge readiness.
  - **Diff** tab: collapsible per-file dropdowns with syntax & intra-line highlighting, dual line numbers, file filter, and native **Open** into Antigravity's file viewer (`git-wt step diff --branch <branch>`).

## Testing & Development

```bash
# Run unit & integration tests
npm test

# Strict Antigravity plugin validation
npm run validate

# Preview the sidecar UI standalone in a browser
npm run dev
```

## License

- Plugin code, skills (`wt-swarm`, `wt-switch-create`, `worktrunk/SKILL.md`), hooks, and sidecar UI: [MIT](LICENSE) © 2026 ooodnakov.
- Synced upstream Worktrunk reference documentation in `skills/worktrunk/reference/`: licensed under MIT OR Apache-2.0 by [max-sixty/worktrunk](https://github.com/max-sixty/worktrunk).
