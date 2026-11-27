#!/usr/bin/env node
/**
 * Worktrunk + Antigravity Native Swarm coordination CLI.
 *
 * Subcommands:
 *   provision <branch> --member <name> [--repo <path>] [--base <ref>] [--swarm-id <id>] [--task <desc>] [--existing] [--no-hooks]
 *   bind      <branch> --member <name> [--repo <path>] [--swarm-id <id>] [--task <desc>]
 *   status    [--repo <path>] [--conversation-id <id>] [--json]
 *   land      <branch> [--repo <path>] [--target <branch>] [--no-remove] [--no-squash] [--no-verify]
 *   cleanup   [--repo <path>] [--conversation-id <id>] [--dry-run]
 */

import {
  clearBranchMarker,
  findGitRoot,
  getBranchVarsMap,
  getPrimaryRepoRoot,
  getWorktreeList,
  runWtSync,
  setBranchMarker,
  setBranchVar,
} from '../lib/wt-bin.mjs';
import { findSwarmForConversation, matchWorktreesToSwarm } from '../lib/swarm-state.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--') && !['existing', 'no-hooks', 'json', 'no-remove', 'no-squash', 'no-verify', 'dry-run', 'help'].includes(key)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function resolveRepo(repoFlag) {
  const candidate = repoFlag || process.cwd();
  const root = findGitRoot(candidate);
  if (!root) {
    throw new Error(`Not inside a git repository: ${candidate}`);
  }
  return getPrimaryRepoRoot(root) || root;
}

function bindBranchMetadata(repoRoot, branch, { member, swarmId, task, role = 'worker' }) {
  setBranchVar(repoRoot, 'swarm-member', member, branch);
  setBranchVar(repoRoot, 'swarm-role', role, branch);
  if (swarmId) setBranchVar(repoRoot, 'swarm-id', swarmId, branch);
  if (task) setBranchVar(repoRoot, 'swarm-task', task, branch);
  setBranchMarker(repoRoot, '🐝', branch);
}

function cmdProvision(positionals, flags) {
  const branch = positionals[0];
  const member = typeof flags.member === 'string' ? flags.member.trim() : '';
  if (!branch || !member) {
    throw new Error('Usage: wt-swarm.mjs provision <branch> --member <name> [--repo <path>] [--base <ref>] [--swarm-id <id>] [--task <desc>] [--existing] [--no-hooks]');
  }
  const repoRoot = resolveRepo(typeof flags.repo === 'string' ? flags.repo : undefined);

  const switchArgs = ['switch'];
  if (!flags.existing) switchArgs.push('--create');
  switchArgs.push(branch);
  if (typeof flags.base === 'string' && flags.base) {
    switchArgs.push('--base', flags.base);
  }
  if (flags['no-hooks']) {
    switchArgs.push('--no-hooks');
  }
  switchArgs.push('--no-cd', '--format=json');

  const raw = runWtSync(switchArgs, { repoCwd: repoRoot, timeoutMs: 20000 });
  const result = JSON.parse(raw);

  bindBranchMetadata(repoRoot, result.branch || branch, {
    member,
    swarmId: typeof flags['swarm-id'] === 'string' ? flags['swarm-id'] : undefined,
    task: typeof flags.task === 'string' ? flags.task : undefined,
  });

  const out = {
    ok: true,
    action: result.action || (flags.existing ? 'switched' : 'created'),
    branch: result.branch || branch,
    path: result.path,
    baseBranch: result.base_branch || null,
    member,
    swarmId: typeof flags['swarm-id'] === 'string' ? flags['swarm-id'] : null,
    task: typeof flags.task === 'string' ? flags.task : null,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

function cmdBind(positionals, flags) {
  const branch = positionals[0];
  const member = typeof flags.member === 'string' ? flags.member.trim() : '';
  if (!branch || !member) {
    throw new Error('Usage: wt-swarm.mjs bind <branch> --member <name> [--repo <path>] [--swarm-id <id>] [--task <desc>]');
  }
  const repoRoot = resolveRepo(typeof flags.repo === 'string' ? flags.repo : undefined);

  bindBranchMetadata(repoRoot, branch, {
    member,
    swarmId: typeof flags['swarm-id'] === 'string' ? flags['swarm-id'] : undefined,
    task: typeof flags.task === 'string' ? flags.task : undefined,
  });

  process.stdout.write(`${JSON.stringify({ ok: true, branch, member }, null, 2)}\n`);
}

function cmdStatus(flags) {
  const repoRoot = resolveRepo(typeof flags.repo === 'string' ? flags.repo : undefined);
  const convId = typeof flags['conversation-id'] === 'string'
    ? flags['conversation-id']
    : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  const listEnv = getWorktreeList(repoRoot);
  const varsMap = getBranchVarsMap(repoRoot);
  const swarm = convId ? findSwarmForConversation(convId) : null;
  const matched = matchWorktreesToSwarm(listEnv.items, varsMap, swarm);

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({
      repoRoot,
      defaultBranch: listEnv.repo?.default_branch || null,
      ...matched,
    }, null, 2)}\n`);
    return;
  }

  const rows = matched.worktrees.map((wt) => ({
    branch: wt.branch || '(detached)',
    state: wt.display?.state || '-',
    marker: wt.marker || '-',
    member: wt.swarmBinding ? `${wt.swarmBinding.member} (${wt.swarmBinding.status})` : '-',
    path: wt.worktree?.path || '-',
  }));

  const widths = {
    branch: Math.max(6, ...rows.map((r) => r.branch.length)),
    state: Math.max(5, ...rows.map((r) => r.state.length)),
    marker: 6,
    member: Math.max(12, ...rows.map((r) => r.member.length)),
  };

  const pad = (s, w) => String(s).padEnd(w, ' ');
  console.log(`${pad('Branch', widths.branch)}  ${pad('State', widths.state)}  ${pad('Marker', widths.marker)}  ${pad('Swarm Member', widths.member)}  Path`);
  console.log(`${'-'.repeat(widths.branch)}  ${'-'.repeat(widths.state)}  ${'-'.repeat(widths.marker)}  ${'-'.repeat(widths.member)}  ----`);
  for (const r of rows) {
    console.log(`${pad(r.branch, widths.branch)}  ${pad(r.state, widths.state)}  ${pad(r.marker, widths.marker)}  ${pad(r.member, widths.member)}  ${r.path}`);
  }
}

function cmdLand(positionals, flags) {
  const branch = positionals[0];
  if (!branch) {
    throw new Error('Usage: wt-swarm.mjs land <branch> [--repo <path>] [--target <branch>] [--no-remove] [--no-squash] [--no-verify]');
  }
  const repoRoot = resolveRepo(typeof flags.repo === 'string' ? flags.repo : undefined);
  const listEnv = getWorktreeList(repoRoot);
  const item = listEnv.items.find((it) => it.branch === branch);
  if (!item || !item.worktree?.path) {
    throw new Error(`No checked-out worktree found for branch '${branch}'`);
  }

  const mergeArgs = ['merge'];
  if (typeof flags.target === 'string' && flags.target) mergeArgs.push(flags.target);
  if (flags['no-remove']) mergeArgs.push('--no-remove');
  if (flags['no-squash']) mergeArgs.push('--no-squash');
  if (flags['no-verify']) mergeArgs.push('--no-verify');

  const out = runWtSync(mergeArgs, { repoCwd: item.worktree.path, timeoutMs: 60000 });
  if (flags['no-remove']) {
    try {
      clearBranchMarker(repoRoot, branch);
    } catch {
      // ignore if branch was removed or cleared
    }
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    branch,
    target: typeof flags.target === 'string' ? flags.target : (listEnv.repo?.default_branch || null),
    removed: !flags['no-remove'],
    output: out.trim(),
  }, null, 2)}\n`);
}

function cmdCleanup(flags) {
  const repoRoot = resolveRepo(typeof flags.repo === 'string' ? flags.repo : undefined);
  const convId = typeof flags['conversation-id'] === 'string'
    ? flags['conversation-id']
    : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  const listEnv = getWorktreeList(repoRoot);
  const varsMap = getBranchVarsMap(repoRoot);
  const swarm = convId ? findSwarmForConversation(convId) : null;
  const { worktrees } = matchWorktreesToSwarm(listEnv.items, varsMap, swarm);

  const removed = [];
  const skipped = [];

  for (const wt of worktrees) {
    if (!wt.swarmBinding && !wt.vars?.['swarm-member']) continue;
    if (wt.worktree?.main || wt.worktree?.current) {
      skipped.push({ branch: wt.branch, reason: 'primary or current worktree' });
      continue;
    }

    const ch = wt.worktree?.changes || {};
    const dirty = Boolean(ch.staged || ch.modified || ch.untracked || ch.conflicted);
    const state = wt.display?.state || '';
    const safeState = state === 'empty' || state === 'integrated';

    if (dirty) {
      skipped.push({ branch: wt.branch, reason: 'uncommitted changes' });
      continue;
    }
    if (!safeState) {
      skipped.push({ branch: wt.branch, reason: `not integrated (state: ${state || 'unknown'})` });
      continue;
    }

    if (flags['dry-run']) {
      removed.push({ branch: wt.branch, path: wt.worktree?.path || null, dryRun: true });
    } else {
      runWtSync(['remove', wt.branch], { repoCwd: repoRoot, timeoutMs: 20000 });
      removed.push({ branch: wt.branch, path: wt.worktree?.path || null, dryRun: false });
    }
  }

  process.stdout.write(`${JSON.stringify({ ok: true, removed, skipped }, null, 2)}\n`);
}

function printHelp() {
  console.log(`wt-swarm.mjs — Worktrunk + Antigravity Swarm orchestration helper

Commands:
  provision <branch> --member <name> [--repo <path>] [--base <ref>] [--swarm-id <id>] [--task <desc>] [--existing] [--no-hooks]
  bind      <branch> --member <name> [--repo <path>] [--swarm-id <id>] [--task <desc>]
  status    [--repo <path>] [--conversation-id <id>] [--json]
  land      <branch> [--repo <path>] [--target <branch>] [--no-remove] [--no-squash] [--no-verify]
  cleanup   [--repo <path>] [--conversation-id <id>] [--dry-run]`);
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  const { positionals, flags } = parseArgs(rest);

  if (!cmd || cmd === '--help' || cmd === '-h' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'provision') cmdProvision(positionals, flags);
  else if (cmd === 'bind') cmdBind(positionals, flags);
  else if (cmd === 'status') cmdStatus(flags);
  else if (cmd === 'land') cmdLand(positionals, flags);
  else if (cmd === 'cleanup') cmdCleanup(flags);
  else throw new Error(`Unknown subcommand '${cmd}'. Run with --help for usage.`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`wt-swarm error: ${err.message}\n`);
  process.exit(1);
}
