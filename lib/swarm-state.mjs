/**
 * Read-only Antigravity native Swarm discovery and Worktrunk worktree↔member matcher.
 * Mirrors the on-disk layout read by Antigravity's built-in swarm_board sidecar.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const ID_RE = /^[0-9a-f-]{8,}$/i;

/**
 * Resolve Antigravity's active appData directory (`~/.gemini/antigravity` or equivalent).
 * @returns {string}
 */
export function resolveAppDataDir() {
  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        const candidate = dirname(d);
        if (existsSync(join(candidate, 'brain')) || existsSync(join(candidate, 'conversations'))) {
          return candidate;
        }
      }
    }
  }
  if (process.env.ANTIGRAVITY_APP_DATA_DIR && existsSync(process.env.ANTIGRAVITY_APP_DATA_DIR)) {
    return process.env.ANTIGRAVITY_APP_DATA_DIR;
  }
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
  return join(geminiDir, 'antigravity');
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readLastNonEmptyLine(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.trimEnd().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) return lines[i];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Derive a swarm member's status (`killed` | `waiting` | `working`) from members.json + transcript.
 * @param {object} member
 * @param {string} appDataDir
 */
function deriveMemberStatus(member, appDataDir) {
  if (member?.killed) return 'killed';
  const convId = member?.conversation_id;
  if (convId && ID_RE.test(convId) && appDataDir) {
    const transcriptPath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(transcriptPath)) {
      const lastLine = readLastNonEmptyLine(transcriptPath);
      if (lastLine) {
        try {
          const step = JSON.parse(lastLine);
          // Match board.StateOf: stopped when turn ended on response without tool calls,
          // or on a tool batch with swarm_wait DONE.
          const type = String(step?.type || step?.stepType || '');
          const hasToolCalls = Array.isArray(step?.toolCalls) && step.toolCalls.length > 0;
          if (/RESPONSE|PLANNER_RESPONSE/i.test(type) && !hasToolCalls) {
            return 'waiting';
          }
          if (Array.isArray(step?.toolResults)) {
            const waitedDone = step.toolResults.some(
              (r) => String(r?.name || '').includes('swarm_wait') && String(r?.status || '').toUpperCase() === 'DONE'
            );
            if (waitedDone) return 'waiting';
          }
          return 'working';
        } catch {
          // fall through to wake_mode
        }
      }
    }
  }
  return member?.wake_mode === 'mentions' || member?.wake_mode === 'any' ? 'waiting' : 'working';
}

/**
 * Find the native swarm associated with `conversationId` (either coordinator or worker).
 * @param {string} conversationId
 * @param {string} [appDataDir]
 */
export function findSwarmForConversation(conversationId, appDataDir = resolveAppDataDir()) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  const brainDir = join(appDataDir, 'brain');
  if (!existsSync(brainDir)) return null;

  // 1. Coordinator check
  const directSwarmDir = join(brainDir, conversationId, '.system_generated', 'swarm');
  if (existsSync(join(directSwarmDir, 'members.json'))) {
    return readSwarmSnapshot(directSwarmDir, appDataDir, conversationId);
  }

  // 2. Worker scan across brain/<id>/.system_generated/swarm/members.json
  let entries;
  try {
    entries = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  // Prefer newest swarm directories if multiple exist
  const candidates = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !ID_RE.test(ent.name)) continue;
    const membersPath = join(brainDir, ent.name, '.system_generated', 'swarm', 'members.json');
    if (!existsSync(membersPath)) continue;
    try {
      const mtimeMs = statSync(membersPath).mtimeMs;
      candidates.push({ coordinatorId: ent.name, membersPath, swarmDir: dirname(membersPath), mtimeMs });
    } catch {
      // ignore
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const c of candidates) {
    const data = readJsonSafe(c.membersPath);
    const members = data?.members;
    if (!members || typeof members !== 'object') continue;
    for (const m of Object.values(members)) {
      if (m && m.conversation_id === conversationId) {
        return readSwarmSnapshot(c.swarmDir, appDataDir, c.coordinatorId);
      }
    }
  }
  return null;
}

/**
 * Read a full read-only snapshot of a swarm directory.
 * @param {string} swarmDir
 * @param {string} [appDataDir]
 * @param {string} [coordinatorId]
 */
export function readSwarmSnapshot(swarmDir, appDataDir = resolveAppDataDir(), coordinatorId) {
  const membersData = readJsonSafe(join(swarmDir, 'members.json'));
  if (!membersData || typeof membersData.members !== 'object') return null;

  const inferredCoordId = coordinatorId || basename(dirname(dirname(swarmDir)));
  const planData = readJsonSafe(join(swarmDir, 'plan.json'));

  let postCount = 0;
  let lastPost = null;
  const boardPath = join(swarmDir, 'board.jsonl');
  if (existsSync(boardPath)) {
    try {
      const lines = readFileSync(boardPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim());
      postCount = lines.length;
      if (lines.length > 0) {
        lastPost = JSON.parse(lines[lines.length - 1]);
      }
    } catch {
      // ignore malformed board lines
    }
  }

  const members = Object.entries(membersData.members).map(([name, m]) => {
    const status = deriveMemberStatus(m, appDataDir);
    const task = planData?.tasks?.[name] || null;
    return {
      name,
      conversationId: m.conversation_id || null,
      role: m.role || (name === 'coordinator' ? 'coordinator' : 'worker'),
      model: m.model || null,
      wakeMode: m.wake_mode || null,
      killed: Boolean(m.killed),
      status,
      task,
    };
  });

  // Sort: coordinator first, then working, waiting, killed, alphabetical
  const rank = { working: 0, waiting: 1, killed: 2 };
  members.sort((a, b) => {
    if (a.name === 'coordinator') return -1;
    if (b.name === 'coordinator') return 1;
    const ra = rank[a.status] ?? 3;
    const rb = rank[b.status] ?? 3;
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name);
  });

  return {
    coordinatorId: inferredCoordId,
    swarmDir,
    title: membersData.title || planData?.goal?.title || 'Swarm',
    goalLine: planData?.goal?.line || null,
    postCount,
    lastPost,
    members,
  };
}

/**
 * Match Worktrunk worktrees + branch vars against the active swarm snapshot.
 * @param {Array<object>} worktrees
 * @param {Record<string, { marker: string | null, vars: Record<string, string> }>} branchVarsMap
 * @param {ReturnType<typeof readSwarmSnapshot> | null} swarm
 */
export function matchWorktreesToSwarm(worktrees, branchVarsMap = {}, swarm = null) {
  const memberByName = new Map();
  if (swarm?.members) {
    for (const m of swarm.members) {
      memberByName.set(m.name.toLowerCase(), m);
    }
  }

  const enriched = worktrees.map((item) => {
    const branch = item.branch || '';
    const stateEntry = branchVarsMap[branch] || { marker: null, vars: {} };
    const vars = stateEntry.vars || {};
    const marker = item.marker ?? stateEntry.marker ?? null;

    let swarmBinding = null;

    // 1. Primary binding via Worktrunk branch vars (`swarm-member`)
    const varMember = vars['swarm-member'];
    if (varMember) {
      const m = memberByName.get(varMember.toLowerCase()) || null;
      const varSwarmId = vars['swarm-id'] || null;
      const matchesSwarm = !swarm || !varSwarmId || varSwarmId === swarm.coordinatorId;
      if (matchesSwarm) {
        swarmBinding = {
          member: m?.name || varMember,
          role: m?.role || vars['swarm-role'] || 'worker',
          status: m?.status || (m ? 'waiting' : 'unlinked'),
          conversationId: m?.conversationId || null,
          model: m?.model || null,
          task: vars['swarm-task'] || m?.task || null,
          swarmId: varSwarmId || swarm?.coordinatorId || null,
          source: 'vars',
        };
      }
    }

    // 2. Heuristic match for native `swarm(workspace: "share")` / branch naming
    if (!swarmBinding && swarm?.members?.length) {
      const wtPathName = item.worktree?.path ? basename(item.worktree.path).toLowerCase() : '';
      const branchLower = branch.toLowerCase();
      for (const m of swarm.members) {
        if (m.name === 'coordinator') continue;
        const mLower = m.name.toLowerCase();
        const convPrefix = m.conversationId ? m.conversationId.slice(0, 8).toLowerCase() : '';
        if (
          branchLower === mLower ||
          branchLower.endsWith(`/${mLower}`) ||
          branchLower.endsWith(`-${mLower}`) ||
          (convPrefix && (wtPathName.includes(convPrefix) || branchLower.includes(convPrefix)))
        ) {
          swarmBinding = {
            member: m.name,
            role: m.role,
            status: m.status,
            conversationId: m.conversationId,
            model: m.model,
            task: m.task,
            swarmId: swarm.coordinatorId,
            source: 'heuristic',
          };
          break;
        }
      }
    }

    return {
      ...item,
      marker,
      vars,
      swarmBinding,
    };
  });

  const memberWorktreeMap = new Map();
  for (const wt of enriched) {
    if (wt.swarmBinding?.member) {
      memberWorktreeMap.set(wt.swarmBinding.member, wt);
    }
  }

  const swarmView = swarm
    ? {
        ...swarm,
        members: swarm.members.map((m) => {
          const wt = memberWorktreeMap.get(m.name) || null;
          return {
            ...m,
            worktree: wt
              ? {
                  branch: wt.branch,
                  path: wt.worktree?.path || null,
                  marker: wt.marker,
                  displayState: wt.display?.state || null,
                  ahead: wt.default_branch?.ahead ?? 0,
                  behind: wt.default_branch?.behind ?? 0,
                  dirty: Boolean(
                    wt.worktree?.changes?.staged ||
                      wt.worktree?.changes?.modified ||
                      wt.worktree?.changes?.untracked ||
                      wt.worktree?.changes?.conflicted
                  ),
                  conflicted: Boolean(
                    wt.worktree?.changes?.conflicted || wt.default_branch?.merge_conflicts
                  ),
                }
              : null,
          };
        }),
      }
    : null;

  return { worktrees: enriched, swarm: swarmView };
}
