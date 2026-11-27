---
name: wt-swarm
description: Coordinate Antigravity `/swarm` sessions with Worktrunk (`git-wt` / `wt`) isolated worktrees, per-worker branch bindings, merge readiness checks, and safe cleanup. Use when starting or managing a `/swarm` that edits code inside a Git repository, when provisioning worktrees for swarm workers, or when landing and cleaning up swarm worker branches.
license: MIT OR Apache-2.0
compatibility: Requires the `git-wt` / `wt` CLI and Node.js 18+
---

# Worktrunk + Native Swarm (`wt-swarm`)

Pair Antigravity's native `/swarm` board and roster with Worktrunk's isolated Git worktrees, branch state (`swarm-member`, `🐝`/`💬` markers), and safe `merge`/`remove` lifecycle.

> **Helper script**: `node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs"` (PowerShell) or `node "$HOME/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs"` (Bash).

> **Live UI Panel**: Surface `[Worktrunk](sidecar://worktrunk/worktrunk/)` alongside `[Swarm](sidecar://swarm/swarm_board/)` so the user can monitor worktree diffs, merge readiness, and worker bindings side-by-side.

## Pattern A (Recommended): Pre-provisioned Worktrunk Worktrees

Pre-creating each editing worker's worktree with `wt-swarm.mjs provision` keeps Worktrunk's canonical paths, project hooks (`.config/wt.toml`), branch names, and `swarm-member` metadata aligned, while letting workers run in `workspace: "inherit"` without nested git-share cleanup surprises.

### 1. Provision worktrees before `swarm(action: "add")`

For each editing worker (e.g., `auth-worker`, `ui-worker`):

```powershell
node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" provision feat/auth --member auth-worker --repo C:/path/to/repo --task "Implement OAuth token refresh"
```

What `provision` does:
1. Runs `git-wt -C <repo> switch --create feat/auth --no-cd --format=json` (honoring `worktree-path` and approved project hooks; pass `--no-hooks` only if no provisioning hooks are needed).
2. Records `swarm-member=auth-worker`, `swarm-role=worker`, and `swarm-task=...` via `git-wt config state vars set --branch feat/auth`.
3. Sets the branch marker to `🐝`.
4. Outputs JSON containing `"path": "C:\\...\\repo.feat-auth"` and `"branch": "feat/auth"`.

> **Hook approval gate**: If `.config/wt.toml` has unapproved hooks, `provision` fails clearly without prompting. Stop and ask the user to run `git-wt config approvals add` — never pass `--yes`.

### 2. Add workers with explicit worktree isolation in the brief

Call `swarm(action: "add", name: "auth-worker", workspace: "inherit", brief: ...)` and include the provisioned path and branch in the brief:

```text
You are working in `<path from provision>` on branch `<branch>`.
- Scope ALL file reads/edits (`read_file`, `edit_file`, `write_file`) to absolute paths inside `<path from provision>`.
- Scope ALL shell commands with `-C <path from provision>` or `Set-Location <path from provision>` in each command.
- Do NOT touch the primary worktree (`<repo>`).
- Commit your finished changes to branch `<branch>` with clear commit messages, run relevant tests inside `<path from provision>`, and post your summary + commit SHA on the swarm board before finishing.
```

Readers/verifiers/monitors that only inspect code do not need their own worktree (`workspace: "inherit"` on the default/target worktree is fine).

### 3. Monitor progress

Check unified worktree + swarm worker status anytime:

```powershell
node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" status --repo C:/path/to/repo --conversation-id <your-conv-id>
```

The plugin's lifecycle hooks automatically update each worker's bound branch marker between `🐝` (working) and `💬` (waiting/stopped).

### 4. Land worker branches BEFORE killing workers

Never call `swarm(action: "kill")` while a worker holds unmerged commits or uncommitted edits. First verify the worker committed and passed tests, then land its branch:

```powershell
node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" land feat/auth --repo C:/path/to/repo
```

`land` runs `git-wt -C <worker-wt-path> merge` (squashes/rebases onto the target branch, runs `pre-merge`/`post-merge` hooks, and removes the worktree cleanly unless `--no-remove` is passed).

### 5. Clean up integrated worktrees and kill finished workers

```powershell
node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" cleanup --repo C:/path/to/repo --dry-run
node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" cleanup --repo C:/path/to/repo
```

`cleanup` only removes bound swarm worktrees that are **clean** AND **`empty` or `integrated`** — dirty or unmerged worktrees are always skipped and reported. Once landed, call `swarm(action: "kill", name: "auth-worker")` (our `PostToolUse` hook automatically clears any remaining marker for that member).

---

## Pattern B: Binding Native `swarm(workspace: "share" | "branch")` Worktrees

If workers were spawned with Antigravity's `workspace: "share"` or `"branch"`, you can still track their worktrees in Worktrunk:

1. Inspect `git-wt -C <repo> list` (and note `wt-swarm.mjs status` automatically heuristically matches branches/paths containing worker names).
2. Explicitly bind a branch to a worker:
   ```powershell
   node "$env:USERPROFILE/.gemini/config/plugins/worktrunk/scripts/wt-swarm.mjs" bind <branch> --member <name> --repo C:/path/to/repo
   ```
3. **CRITICAL**: `swarm(action: "kill")` deletes a `share` or `branch` workspace! Always merge/cherry-pick/land the worker's branch into your main working copy BEFORE killing the worker.
