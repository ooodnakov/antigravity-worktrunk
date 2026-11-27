#!/usr/bin/env node
/**
 * Antigravity lifecycle hook for Worktrunk (`git-wt` / `wt`) activity tracking
 * and Swarm worker branch marker synchronization.
 *
 * Always exits 0 and emits valid hook JSON on stdout so hooks never block the agent loop.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  clearBranchMarker,
  findGitRoot,
  getBranchVarsMap,
  getCurrentBranch,
  resolveWtBin,
  setBranchMarker,
  setBranchVar,
} from '../lib/wt-bin.mjs';
import { findSwarmForConversation } from '../lib/swarm-state.mjs';

function defaultResponse(eventName) {
  if (eventName === 'PreToolUse') return { decision: 'allow' };
  if (eventName === 'Stop') return { decision: 'stop' };
  return {};
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function getCachePath() {
  const base = process.env.PLUGIN_DATA || join(tmpdir(), 'antigravity-worktrunk-hook');
  return join(base, 'marker-cache.json');
}

function readCache(cachePath) {
  try {
    if (!existsSync(cachePath)) return {};
    return JSON.parse(readFileSync(cachePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeCache(cachePath, cache) {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const entries = Object.entries(cache);
    // Keep cache bounded to recent 128 conversation/repo pairs
    const trimmed = entries.length > 128 ? Object.fromEntries(entries.slice(-128)) : cache;
    writeFileSync(cachePath, JSON.stringify(trimmed), 'utf8');
  } catch {
    // best-effort cache
  }
}

function resolveSwarmContext(conversationId, gitRoot) {
  if (!conversationId) return { inSwarm: false, memberName: null, role: null, swarmId: null, boundBranch: null };
  const swarm = findSwarmForConversation(conversationId);
  if (!swarm) return { inSwarm: false, memberName: null, role: null, swarmId: null, boundBranch: null };

  const self = swarm.members.find((m) => m.conversationId === conversationId) || null;
  if (!self) {
    return {
      inSwarm: true,
      memberName: conversationId === swarm.coordinatorId ? 'coordinator' : null,
      role: conversationId === swarm.coordinatorId ? 'coordinator' : null,
      swarmId: swarm.coordinatorId,
      boundBranch: null,
    };
  }

  let boundBranch = null;
  if (self.name !== 'coordinator') {
    const varsMap = getBranchVarsMap(gitRoot);
    for (const [branch, entry] of Object.entries(varsMap)) {
      const m = entry?.vars?.['swarm-member'];
      const sid = entry?.vars?.['swarm-id'];
      if (m && m.toLowerCase() === self.name.toLowerCase() && (!sid || sid === swarm.coordinatorId)) {
        boundBranch = branch;
        break;
      }
    }
  }

  return {
    inSwarm: true,
    memberName: self.name,
    role: self.role,
    swarmId: swarm.coordinatorId,
    boundBranch,
  };
}

function safeSetMarker(gitRoot, marker, targetBranch) {
  try {
    setBranchMarker(gitRoot, marker, targetBranch || undefined);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const raw = readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const eventName = payload.hookEventName || '';
  const response = defaultResponse(eventName);

  try {
    const startDir = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '');
    const gitRoot = findGitRoot(startDir);
    if (!gitRoot || !resolveWtBin()) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
      return;
    }

    const conversationId = payload.conversationId || 'unknown';
    const cachePath = getCachePath();
    const cache = readCache(cachePath);
    const cacheKey = `${conversationId}::${gitRoot}`;
    const prev = cache[cacheKey] || {};

    const swarmCtx = resolveSwarmContext(conversationId, gitRoot);
    const currentBranch = getCurrentBranch(gitRoot);
    const targetBranch = swarmCtx.boundBranch || currentBranch;
    const workingMarker = swarmCtx.inSwarm ? '🐝' : '🤖';

    if (eventName === 'SessionStart') {
      if (targetBranch && safeSetMarker(gitRoot, workingMarker, targetBranch)) {
        cache[cacheKey] = { marker: workingMarker, branch: targetBranch, ts: Date.now() };
        writeCache(cachePath, cache);
      }
      // If a swarm worker is running directly in its own branch/worktree (without pre-provisioned vars),
      // auto-record its swarm metadata on that non-default branch.
      if (swarmCtx.inSwarm && swarmCtx.memberName && swarmCtx.memberName !== 'coordinator' && targetBranch) {
        const varsMap = getBranchVarsMap(gitRoot);
        const existingVars = varsMap[targetBranch]?.vars || {};
        if (!existingVars['swarm-member'] && targetBranch !== 'main' && targetBranch !== 'master') {
          try {
            setBranchVar(gitRoot, 'swarm-member', swarmCtx.memberName, targetBranch);
            if (swarmCtx.swarmId) setBranchVar(gitRoot, 'swarm-id', swarmCtx.swarmId, targetBranch);
            if (swarmCtx.role) setBranchVar(gitRoot, 'swarm-role', swarmCtx.role, targetBranch);
          } catch {
            // non-fatal
          }
        }
      }
    } else if (eventName === 'PreInvocation') {
      if (targetBranch && (prev.marker !== workingMarker || prev.branch !== targetBranch)) {
        if (safeSetMarker(gitRoot, workingMarker, targetBranch)) {
          cache[cacheKey] = { marker: workingMarker, branch: targetBranch, ts: Date.now() };
          writeCache(cachePath, cache);
        }
      }
    } else if (eventName === 'PreToolUse') {
      const toolName = payload.toolCall?.name || '';
      if (toolName === 'ask_question' && targetBranch && prev.marker !== '💬') {
        if (safeSetMarker(gitRoot, '💬', targetBranch)) {
          cache[cacheKey] = { marker: '💬', branch: targetBranch, ts: Date.now() };
          writeCache(cachePath, cache);
        }
      }
    } else if (eventName === 'PostToolUse') {
      const toolName = payload.toolCall?.name || '';
      if (toolName === 'swarm') {
        const action = payload.toolCall?.args?.action;
        const killedName = payload.toolCall?.args?.name;
        if (action === 'kill' && killedName) {
          const varsMap = getBranchVarsMap(gitRoot);
          for (const [branch, entry] of Object.entries(varsMap)) {
            if (entry?.vars?.['swarm-member']?.toLowerCase() === String(killedName).toLowerCase()) {
              try {
                clearBranchMarker(gitRoot, branch);
              } catch {
                // ignore
              }
            }
          }
        }
        if (targetBranch && prev.marker !== workingMarker) {
          if (safeSetMarker(gitRoot, workingMarker, targetBranch)) {
            cache[cacheKey] = { marker: workingMarker, branch: targetBranch, ts: Date.now() };
            writeCache(cachePath, cache);
          }
        }
      } else if (toolName === 'run_command' && targetBranch && prev.marker === '💬') {
        if (safeSetMarker(gitRoot, workingMarker, targetBranch)) {
          cache[cacheKey] = { marker: workingMarker, branch: targetBranch, ts: Date.now() };
          writeCache(cachePath, cache);
        }
      }
    } else if (eventName === 'Stop') {
      if (targetBranch && prev.marker !== '💬') {
        if (safeSetMarker(gitRoot, '💬', targetBranch)) {
          cache[cacheKey] = { marker: '💬', branch: targetBranch, ts: Date.now() };
          writeCache(cachePath, cache);
        }
      }
    }
  } catch {
    // Markers are strictly best-effort; never fail a hook.
  }

  process.stdout.write(`${JSON.stringify(response)}\n`);
}

main();
