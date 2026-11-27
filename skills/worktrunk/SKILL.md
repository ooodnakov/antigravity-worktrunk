---
name: worktrunk
description: Guidance for Worktrunk (`git-wt` / `wt` CLI) — git worktree management, project hooks, LLM commit generation, status markers, and configuration. Load when working out which worktree a command acts on, configuring `.config/wt.toml` or `~/.config/worktrunk/config.toml`, setting up commit generation or aliases, troubleshooting hooks/approvals, or inspecting worktrees with the Worktrunk side pane.
license: MIT OR Apache-2.0
compatibility: Requires the `git-wt` / `wt` CLI (https://worktrunk.dev)
---

# Worktrunk (`git-wt` / `wt`)

Worktrunk is a CLI for managing git worktrees, built for parallel AI agent workflows.

> **Windows binary note**: On Windows, invoke `git-wt` (never bare `wt`, which often resolves to Windows Terminal `WindowsApps\wt.exe`). On macOS/Linux, use `wt`.

> **Live UI Panel**: When inspecting multiple worktrees, diffs, or Swarm worker bindings, surface `[Worktrunk](sidecar://worktrunk/worktrunk/)` so the user can open the Worktrunk side pane.

## Available documentation

Reference files synced from [worktrunk.dev](https://worktrunk.dev) live in `reference/`:

- **reference/config.md**: User and project configuration (LLM, hooks, command defaults)
- **reference/hook.md**: Hook types, timing, and execution order
- **reference/switch.md**, **merge.md**, **list.md**, **remove.md**, **step.md**: Command documentation
- **reference/extending.md**: Aliases, multi-step pipelines, custom subcommands, template expansion
- **reference/llm-commits.md**: LLM commit message generation
- **reference/tips-patterns.md**: Practical recipes — per-branch variables, dev server per worktree, parallel patterns
- **reference/shell-integration.md**: Shell integration debugging
- **reference/troubleshooting.md**: Troubleshooting LLM commits and hooks

For command-specific options, run `git-wt <command> --help` (or `wt <command> --help`).

## Which worktree a command acts on

1. **A command that names a branch already names its worktree.** `git-wt switch <branch>`, `git-wt remove <branch>`, `git-wt step diff --branch <branch>`, and `git-wt config state marker set --branch <branch>` act on that branch's worktree from any worktree in the repository.
2. **`-C <path>` selects the repository (or the worktree for branchless commands).** Use `-C <path>` when running from outside the repo or for commands that act on the current worktree without a branch argument (`git-wt merge`, `git-wt step rebase|squash|push`).

```bash
git-wt step diff --branch beta                 # ✓ branch selects the worktree
git-wt switch --create beta --no-cd --format=json  # ✓ --base defaults to default branch
git-wt -C C:/path/to/repo.beta merge           # ✓ -C targets beta's worktree for merge
```

## Two types of configuration

- **User config** (`%APPDATA%\worktrunk\config.toml` on Windows, `~/.config/worktrunk/config.toml` on Unix; never committed): personal preferences such as `worktree-path`, `[commit.generation]`, and user hooks. Propose changes and ask consent before editing.
- **Project config** (`<repo>/.config/wt.toml`; checked into git): team automation hooks (`pre-start`, `post-start`, `pre-commit`, `pre-merge`, `post-merge`, `pre-remove`). Derive commands from the project's actual tooling (`package.json`, `Cargo.toml`, `pyproject.toml`) and comment why each hook exists.

```toml
# .config/wt.toml
[[pre-start]]
install = "npm ci"

[[pre-merge]]
test = "npm test"
```

## Hook approvals in non-interactive sessions

Worktrunk never executes `.config/wt.toml` hooks or aliases until the user approves them (stored in `approvals.toml`). If an agent command fails with `Cannot prompt for approval in non-interactive environment`:

- **Stop and ask the user** to review and run `git-wt config approvals add`.
- **Never** pass `--yes` or run `git-wt config approvals add --yes` to bypass the approval gate.

## Parallel agents & `/swarm`

In Antigravity, use the **`wt-swarm`** skill to coordinate `/swarm` workers with pre-provisioned Worktrunk worktrees, per-branch `swarm-member` bindings, clean landing via `git-wt merge`, and automatic `🐝` / `💬` activity markers.

For a single isolated task or subagent (`invoke_subagent`), use **`wt-switch-create`** to create the worktree with `git-wt switch --create <branch> --no-cd --format=json` and pass the returned absolute `path` in the subagent prompt.
