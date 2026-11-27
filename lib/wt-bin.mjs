/**
 * Cross-platform Worktrunk (`git-wt` / `wt`) CLI resolver and helpers.
 * Zero external dependencies — Node >= 18 ESM.
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cachedResolution = undefined;

/**
 * Reset cached CLI resolution (for unit tests).
 */
export function resetWtBinCache() {
  cachedResolution = undefined;
}

function tryWhere(exeName) {
  try {
    const out = execFileSync('where.exe', [exeName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function tryWhich(exeName) {
  try {
    const out = execFileSync('which', [exeName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function canExecute(bin, args = ['--version']) {
  try {
    execFileSync(bin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the Worktrunk executable safely across Windows and Unix.
 * Rejects the Windows Terminal `WindowsApps\wt.exe` alias.
 * @returns {{ bin: string, prefixArgs: string[], source: string } | null}
 */
export function resolveWtBin() {
  if (cachedResolution !== undefined) {
    return cachedResolution;
  }

  const override = (process.env.WORKTRUNK_BIN || '').trim();
  if (override) {
    if (canExecute(override, ['--version'])) {
      cachedResolution = { bin: override, prefixArgs: [], source: 'env' };
      return cachedResolution;
    }
    cachedResolution = null;
    return null;
  }

  if (process.platform === 'win32') {
    for (const candidate of tryWhere('git-wt.exe')) {
      if (existsSync(candidate)) {
        cachedResolution = { bin: candidate, prefixArgs: [], source: 'where:git-wt.exe' };
        return cachedResolution;
      }
    }
    for (const candidate of tryWhere('wt.exe')) {
      if (/[/\\]WindowsApps[/\\]/i.test(candidate)) continue;
      if (existsSync(candidate) && canExecute(candidate, ['--version'])) {
        cachedResolution = { bin: candidate, prefixArgs: [], source: 'where:wt.exe' };
        return cachedResolution;
      }
    }
    if (canExecute('git', ['wt', '--version'])) {
      cachedResolution = { bin: 'git', prefixArgs: ['wt'], source: 'git-subcommand' };
      return cachedResolution;
    }
    cachedResolution = null;
    return null;
  }

  for (const candidate of tryWhich('wt')) {
    if (canExecute(candidate, ['--version'])) {
      cachedResolution = { bin: candidate, prefixArgs: [], source: 'which:wt' };
      return cachedResolution;
    }
  }
  for (const candidate of tryWhich('git-wt')) {
    if (canExecute(candidate, ['--version'])) {
      cachedResolution = { bin: candidate, prefixArgs: [], source: 'which:git-wt' };
      return cachedResolution;
    }
  }
  if (canExecute('git', ['wt', '--version'])) {
    cachedResolution = { bin: 'git', prefixArgs: ['wt'], source: 'git-subcommand' };
    return cachedResolution;
  }

  cachedResolution = null;
  return null;
}

/**
 * Walk upward from `startDir` to locate the nearest git worktree root.
 * Works for both primary repos (`.git` directory) and linked worktrees (`.git` file).
 * @param {string} startDir
 * @returns {string | null}
 */
export function findGitRoot(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let cur;
  try {
    cur = resolve(startDir);
    if (existsSync(cur) && !statSync(cur).isDirectory()) {
      cur = dirname(cur);
    }
  } catch {
    return null;
  }

  while (true) {
    if (existsSync(join(cur, '.git'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Run a Worktrunk CLI command synchronously without a shell.
 * Prepends `-C <repoCwd>` when `repoCwd` is provided.
 * @param {string[]} args
 * @param {{ cwd?: string, repoCwd?: string, timeoutMs?: number }} [opts]
 */
export function runWtSync(args, opts = {}) {
  const resolved = resolveWtBin();
  if (!resolved) {
    throw new Error("Worktrunk CLI ('git-wt' / 'wt') not found in PATH");
  }
  const finalArgs = [...resolved.prefixArgs];
  if (opts.repoCwd) {
    finalArgs.push('-C', opts.repoCwd);
  }
  finalArgs.push(...args);

  const stdout = execFileSync(resolved.bin, finalArgs, {
    cwd: opts.cwd || opts.repoCwd || process.cwd(),
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 8000,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return stdout;
}

/**
 * Run a Worktrunk CLI command asynchronously without a shell.
 * @param {string[]} args
 * @param {{ cwd?: string, repoCwd?: string, timeoutMs?: number }} [opts]
 */
export async function runWtAsync(args, opts = {}) {
  const resolved = resolveWtBin();
  if (!resolved) {
    throw new Error("Worktrunk CLI ('git-wt' / 'wt') not found in PATH");
  }
  const finalArgs = [...resolved.prefixArgs];
  if (opts.repoCwd) {
    finalArgs.push('-C', opts.repoCwd);
  }
  finalArgs.push(...args);

  const { stdout, stderr } = await execFileAsync(resolved.bin, finalArgs, {
    cwd: opts.cwd || opts.repoCwd || process.cwd(),
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 10000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout, stderr };
}

/**
 * Run `git-wt list --format=json` and return parsed schema-2 (or normalized schema-1) envelope.
 * @param {string} repoCwd
 * @param {{ full?: boolean, branches?: boolean }} [opts]
 */
export function getWorktreeList(repoCwd, opts = {}) {
  const args = ['list', '--format=json'];
  if (opts.full) args.push('--full');
  if (opts.branches) args.push('--branches');
  const raw = runWtSync(args, { repoCwd, timeoutMs: opts.full ? 15000 : 8000 });
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    return {
      schema: 1,
      repo: { default_branch: null },
      collected: { ci: false, summary: false },
      items: parsed,
    };
  }
  return {
    schema: parsed.schema ?? 2,
    repo: parsed.repo || { default_branch: null },
    collected: parsed.collected || { ci: false, summary: false },
    items: Array.isArray(parsed.items) ? parsed.items : [],
  };
}

/**
 * Async variant of `getWorktreeList`.
 * @param {string} repoCwd
 * @param {{ full?: boolean, branches?: boolean }} [opts]
 */
export async function getWorktreeListAsync(repoCwd, opts = {}) {
  const args = ['list', '--format=json'];
  if (opts.full) args.push('--full');
  if (opts.branches) args.push('--branches');
  const { stdout } = await runWtAsync(args, { repoCwd, timeoutMs: opts.full ? 15000 : 8000 });
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed)) {
    return {
      schema: 1,
      repo: { default_branch: null },
      collected: { ci: false, summary: false },
      items: parsed,
    };
  }
  return {
    schema: parsed.schema ?? 2,
    repo: parsed.repo || { default_branch: null },
    collected: parsed.collected || { ci: false, summary: false },
    items: Array.isArray(parsed.items) ? parsed.items : [],
  };
}

/**
 * Parse `git config --get-regexp "^worktrunk\.state\."` output into a map keyed by branch.
 * Reads all branches in a single git invocation.
 * @param {string} repoCwd
 * @returns {Record<string, { marker: string | null, setAt: number | null, vars: Record<string, string> }>}
 */
export function parseWorktrunkStateLines(raw) {
  const map = Object.create(null);
  const ensure = (branch) => {
    if (!map[branch]) {
      map[branch] = { marker: null, setAt: null, vars: Object.create(null) };
    }
    return map[branch];
  };

  for (const line of (raw || '').split(/\r?\n/)) {
    if (!line) continue;
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const key = line.slice(0, spaceIdx);
    const val = line.slice(spaceIdx + 1);

    const varMatch = /^worktrunk\.state\.(.+)\.vars\.([a-zA-Z0-9-]+)$/.exec(key);
    if (varMatch) {
      const [, branch, varKey] = varMatch;
      ensure(branch).vars[varKey] = val;
      continue;
    }

    const markerMatch = /^worktrunk\.state\.(.+)\.marker$/.exec(key);
    if (markerMatch) {
      const [, branch] = markerMatch;
      const entry = ensure(branch);
      try {
        const parsed = JSON.parse(val);
        entry.marker = typeof parsed?.marker === 'string' ? parsed.marker : val;
        entry.setAt = typeof parsed?.set_at === 'number' ? parsed.set_at : null;
      } catch {
        entry.marker = val;
      }
    }
  }
  return map;
}

/**
 * Read Worktrunk per-branch state (markers and vars) for all branches in a repo.
 * @param {string} repoCwd
 */
export function getBranchVarsMap(repoCwd) {
  try {
    const out = execFileSync('git', ['-C', repoCwd, 'config', '--get-regexp', '^worktrunk\\.state\\.'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
    });
    return parseWorktrunkStateLines(out);
  } catch {
    return Object.create(null);
  }
}

/**
 * Async variant of `getBranchVarsMap`.
 * @param {string} repoCwd
 */
export async function getBranchVarsMapAsync(repoCwd) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoCwd, 'config', '--get-regexp', '^worktrunk\\.state\\.'], {
      encoding: 'utf8',
      timeout: 4000,
    });
    return parseWorktrunkStateLines(stdout);
  } catch {
    return Object.create(null);
  }
}

/**
 * Set a single Worktrunk branch var (`key` must use only letters, digits, and hyphens).
 * @param {string} repoCwd
 * @param {string} key
 * @param {string} value
 * @param {string} [branch]
 */
export function setBranchVar(repoCwd, key, value, branch) {
  if (!/^[a-zA-Z0-9-]+$/.test(key)) {
    throw new Error(`Invalid Worktrunk var key '${key}': use only letters, digits, and hyphens`);
  }
  const args = ['config', 'state', 'vars', 'set'];
  if (branch) args.push('--branch', branch);
  args.push(`${key}=${value}`);
  return runWtSync(args, { repoCwd });
}

/**
 * Set a Worktrunk branch marker.
 * @param {string} repoCwd
 * @param {string} marker
 * @param {string} [branch]
 */
export function setBranchMarker(repoCwd, marker, branch) {
  const args = ['config', 'state', 'marker', 'set'];
  if (branch) args.push('--branch', branch);
  args.push(marker);
  return runWtSync(args, { repoCwd });
}

/**
 * Clear a Worktrunk branch marker.
 * @param {string} repoCwd
 * @param {string} [branch]
 */
export function clearBranchMarker(repoCwd, branch) {
  const args = ['config', 'state', 'marker', 'clear'];
  if (branch) args.push('--branch', branch);
  return runWtSync(args, { repoCwd });
}

/**
 * Get the current branch checked out in `repoCwd` (or null if detached/invalid).
 * @param {string} repoCwd
 * @returns {string | null}
 */
export function getCurrentBranch(repoCwd) {
  try {
    const out = execFileSync('git', ['-C', repoCwd, 'branch', '--show-current'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Resolve the primary git worktree root for any worktree path.
 * @param {string} repoCwd
 * @returns {string | null}
 */
export function getPrimaryRepoRoot(repoCwd) {
  try {
    const commonDir = execFileSync('git', ['-C', repoCwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (!commonDir) return null;
    if (commonDir.endsWith('.git')) {
      return dirname(commonDir);
    }
    return commonDir;
  } catch {
    return findGitRoot(repoCwd);
  }
}
