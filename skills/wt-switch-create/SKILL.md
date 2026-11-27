---
name: wt-switch-create
description: Create or switch to a Worktrunk (`git-wt` / `wt`) worktree and scope Antigravity work or subagents to that isolated worktree path. Use when starting an isolated feature branch, moving uncommitted work mid-session to a new worktree, or provisioning a worktree for `invoke_subagent`.
license: MIT OR Apache-2.0
compatibility: Requires the `git-wt` / `wt` CLI (https://worktrunk.dev)
---

# Create & Work in a Worktrunk Worktree (`wt-switch-create`)

Creates a Worktrunk worktree and establishes clean path isolation in Antigravity (where tool calls take explicit paths and each `run_command` starts a fresh shell).

> **Windows binary note**: Always invoke `git-wt` on Windows (avoids `WindowsApps\wt.exe`); on macOS/Linux use `wt`.

## 1. Choose a branch name and repo

- If the user provided a branch name, use it. Otherwise pick a concise, kebab-case branch name from the task (e.g., `fix-auth-refresh`, `feat/swarm-status`).
- If working on a specific repo path, pass `-C <repo>`.

## 2. Create or switch via `git-wt`

Run:

```bash
git-wt switch --create <branch> --no-cd --format=json
```

(Omit `--create` if the branch already exists locally or remotely and you want to open/create its worktree.)

Example JSON stdout:

```json
{
  "action": "created",
  "branch": "fix-auth-refresh",
  "path": "C:\\Users\\me\\code\\myproject.fix-auth-refresh",
  "created_branch": true,
  "base_branch": "main"
}
```

- **Mid-session move with uncommitted changes**: If you want to carry uncommitted edits from the current worktree into the new one:
  1. `git -C <current-root> stash push -u -m "move to <branch>"`
  2. `git-wt -C <current-root> switch --create <branch> --no-cd --format=json`
  3. `git -C <new-path> stash pop` (if `switch` failed, pop back in `<current-root>`).
- **Hook approval error**: If `.config/wt.toml` hooks have not been approved yet, stop and ask the user to run `git-wt config approvals add`. Never pass `--yes`.

## 3. Scope all subsequent work to `<path>`

Because Antigravity file tools accept absolute paths and each `run_command` runs in a fresh shell:

- **File tools** (`read_file`, `edit_file`, `write_file`): Always pass absolute paths rooted under `<path>`.
- **Shell commands** (`run_command`): Prefix with `Set-Location "<path>"; ...` (PowerShell) or `git -C "<path>" ...` so commands never run against the primary checkout by mistake.
- **Subagents (`invoke_subagent`)**: Use `Workspace: "inherit"` and include `<path>` and `<branch>` explicitly in the subagent `Prompt`, instructing the subagent to keep all edits and commands inside `<path>`.

## 4. Merge or clean up when done

- Check status across all worktrees: `git-wt list` (or open `[Worktrunk](sidecar://worktrunk/worktrunk/)`).
- Inspect full branch diff against default branch: `git-wt -C "<path>" step diff`.
- Land into target branch (and remove worktree): `git-wt -C "<path>" merge`.
- Discard without merging: `git-wt remove <branch>`.
