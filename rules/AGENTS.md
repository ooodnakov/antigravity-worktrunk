# Worktrunk (`git-wt` / `wt`) & Swarm Guidelines

- **Windows binary safety**: On Windows, invoke `git-wt` (never bare `wt`, which resolves to Windows Terminal `WindowsApps\wt.exe` in many shells). On macOS/Linux, use `wt`.
- **Use Worktrunk for worktrees**: Prefer `git-wt switch --create <branch> --no-cd --format=json` over raw `git worktree add`, `git-wt list` to inspect status/markers, `git-wt merge` to land work, and `git-wt remove` to clean up.
- **Never bypass hook approvals**: Project hooks in `.config/wt.toml` require explicit user trust. NEVER pass `--yes` or run `git-wt config approvals add --yes` to silence an approval prompt — stop and ask the user to review and run `git-wt config approvals add`.
- **Swarm + Worktrunk workflow**: When coordinating a `/swarm` session that edits files in a Git repository, load the `wt-swarm` skill before adding editing workers so each worker gets an isolated Worktrunk worktree bound to its member name.
- **Land before killing**: Never call `swarm(action: "kill")` on a worker that owns unmerged commits or dirty work in a dedicated/shared worktree until you inspect or land its branch (`git-wt merge` / `wt-swarm.mjs land`).
- **Live panel**: When the user asks about worktrees, diffs, or multi-worktree swarm progress, surface `[Worktrunk](sidecar://worktrunk/worktrunk/)` to open the live Worktrunk side pane.
