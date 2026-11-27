import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  findGitRoot,
  getBranchVarsMap,
  getWorktreeList,
  parseWorktrunkStateLines,
  resetWtBinCache,
  resolveWtBin,
} from '../lib/wt-bin.mjs';
import {
  findSwarmForConversation,
  matchWorktreesToSwarm,
} from '../lib/swarm-state.mjs';
import { createWorktrunkService, decodeFileUri, parseUnifiedDiff } from '../sidecars/worktrunk/main.mjs';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(prefix = 'wt-test-repo-') {
  const repo = makeTempDir(prefix);
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  writeFileSync(join(repo, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'initial commit'], { stdio: 'ignore' });
  return repo;
}

function cleanupWorktreeSibling(repo, branch) {
  const sibling = `${repo}.${branch.replace(/[/\\]/g, '-')}`;
  if (existsSync(sibling)) {
    rmSync(sibling, { recursive: true, force: true });
  }
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe('Plugin structure & manifests', () => {
  it('has a valid plugin.json with only allowed Antigravity top-level fields', () => {
    const allowed = new Set([
      'name', 'displayName', 'description', 'version', 'author',
      'homepage', 'repository', 'logo', 'disabled', 'suggestedPrompts',
    ]);
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'worktrunk');
    assert.equal(manifest.logo, 'assets/logo.svg');
    assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
    for (const key of Object.keys(manifest)) {
      assert.ok(allowed.has(key), `Unexpected top-level field in plugin.json: ${key}`);
    }
    assert.ok(existsSync(join(PLUGIN_ROOT, manifest.logo)));
  });

  it('has valid square SVG logo, root hooks.json, sidecar.json, and skills', () => {
    const svg = readFileSync(join(PLUGIN_ROOT, 'assets', 'logo.svg'), 'utf8');
    assert.match(svg, /<svg[^>]*viewBox="0 0 128 128"/);

    const hooks = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks.json'), 'utf8'));
    const cfg = hooks['worktrunk-activity'];
    assert.ok(cfg);
    assert.ok(Array.isArray(cfg.SessionStart));
    assert.ok(Array.isArray(cfg.PreInvocation));
    assert.ok(Array.isArray(cfg.PreToolUse));
    assert.ok(Array.isArray(cfg.PostToolUse));
    assert.ok(Array.isArray(cfg.Stop));

    const sidecar = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'sidecars', 'worktrunk', 'sidecar.json'), 'utf8'));
    assert.equal(sidecar.has_web_ui, true);
    assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

    for (const skill of ['worktrunk', 'wt-swarm', 'wt-switch-create']) {
      const text = readFileSync(join(PLUGIN_ROOT, 'skills', skill, 'SKILL.md'), 'utf8');
      assert.match(text, /^---\r?\nname:\s*[\w-]+\r?\ndescription:/);
    }

    const refs = readdirSync(join(PLUGIN_ROOT, 'skills', 'worktrunk', 'reference'));
    assert.ok(refs.length >= 15, `Expected synced reference docs, found ${refs.length}`);
  });
});

describe('lib/wt-bin.mjs', () => {
  it('resolves real git-wt/wt binary without picking WindowsApps wt.exe', () => {
    resetWtBinCache();
    const resolved = resolveWtBin();
    assert.ok(resolved, 'Expected git-wt / wt to be resolved');
    assert.doesNotMatch(resolved.bin, /WindowsApps/i);
  });

  it('parses Worktrunk state config lines including slash branches', () => {
    const sample = [
      'worktrunk.state.feat/auth.vars.swarm-member auth-worker',
      'worktrunk.state.feat/auth.vars.swarm-id 11111111-1111-1111-1111-111111111111',
      'worktrunk.state.feat/auth.marker {"marker":"🐝","set_at":1700000000}',
      'worktrunk.state.main.marker {"marker":"🤖","set_at":1700000001}',
    ].join('\n');
    const parsed = parseWorktrunkStateLines(sample);
    assert.equal(parsed['feat/auth'].vars['swarm-member'], 'auth-worker');
    assert.equal(parsed['feat/auth'].vars['swarm-id'], '11111111-1111-1111-1111-111111111111');
    assert.equal(parsed['feat/auth'].marker, '🐝');
    assert.equal(parsed.main.marker, '🤖');
  });

  it('finds git root from nested subdirectory and returns null outside git', () => {
    const repo = initTempGitRepo();
    const nested = join(repo, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    assert.equal(findGitRoot(nested), repo);

    const nonRepo = makeTempDir('wt-nonrepo-');
    assert.equal(findGitRoot(nonRepo), null);
  });
});

describe('hooks/worktrunk-hook.mjs', () => {
  const hookScript = join(PLUGIN_ROOT, 'hooks', 'worktrunk-hook.mjs');

  function runHook(payload, env = {}) {
    const out = execFileSync(process.execPath, [hookScript], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 8000,
    });
    return JSON.parse(out.trim());
  }

  it('exits cleanly outside a git repository for all hook events', () => {
    const nonRepo = makeTempDir('wt-hook-nonrepo-');
    const cacheDir = makeTempDir('wt-hook-cache-');
    const env = { PLUGIN_DATA: cacheDir };

    assert.deepEqual(runHook({ hookEventName: 'SessionStart', cwd: nonRepo, conversationId: 'c1' }, env), {});
    assert.deepEqual(runHook({ hookEventName: 'PreInvocation', cwd: nonRepo, conversationId: 'c1' }, env), {});
    assert.deepEqual(runHook({ hookEventName: 'PreToolUse', toolCall: { name: 'ask_question' }, cwd: nonRepo, conversationId: 'c1' }, env), { decision: 'allow' });
    assert.deepEqual(runHook({ hookEventName: 'PostToolUse', toolCall: { name: 'run_command' }, cwd: nonRepo, conversationId: 'c1' }, env), {});
    assert.deepEqual(runHook({ hookEventName: 'Stop', cwd: nonRepo, conversationId: 'c1' }, env), { decision: 'stop' });
  });

  it('sets 🤖 and 💬 markers in a real git repo and tracks swarm markers', () => {
    const repo = initTempGitRepo('wt-hook-repo-');
    const cacheDir = makeTempDir('wt-hook-cache2-');
    const env = { PLUGIN_DATA: cacheDir };
    const convId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    runHook({ hookEventName: 'SessionStart', cwd: repo, conversationId: convId }, env);
    let list = getWorktreeList(repo);
    assert.equal(list.items[0].marker, '🤖');

    runHook({ hookEventName: 'Stop', cwd: repo, conversationId: convId }, env);
    list = getWorktreeList(repo);
    assert.equal(list.items[0].marker, '💬');

    runHook({ hookEventName: 'PreInvocation', cwd: repo, conversationId: convId }, env);
    list = getWorktreeList(repo);
    assert.equal(list.items[0].marker, '🤖');
  });
});

describe('scripts/wt-swarm.mjs & sidecar service end-to-end', () => {
  const swarmCli = join(PLUGIN_ROOT, 'scripts', 'wt-swarm.mjs');

  it('provisions, matches swarm roster, returns diff/ETag, lands, and cleans up', async () => {
    const repo = initTempGitRepo('wt-swarm-repo-');
    const appDataDir = makeTempDir('wt-appdata-');
    const coordConvId = '11111111-1111-1111-1111-111111111111';
    const workerConvId = '22222222-2222-2222-2222-222222222222';
    const branch = 'feat/worker-one';

    // Mock native Antigravity swarm directory
    const swarmDir = join(appDataDir, 'brain', coordConvId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Auth Refactor Swarm',
      members: {
        coordinator: { conversation_id: coordConvId, role: 'coordinator', wake_mode: 'mentions', killed: false },
        'coder-1': { conversation_id: workerConvId, role: 'worker', model: 'gemini-pro', wake_mode: 'always', killed: false },
      },
    }), 'utf8');
    writeFileSync(join(swarmDir, 'plan.json'), JSON.stringify({
      goal: { title: 'Auth Refactor Swarm', line: 'Implement token helper' },
      tasks: { 'coder-1': 'Build token helper' },
    }), 'utf8');

    try {
      // 1. Provision worktree
      const provOut = execFileSync(process.execPath, [
        swarmCli, 'provision', branch,
        '--member', 'coder-1',
        '--repo', repo,
        '--swarm-id', coordConvId,
        '--task', 'Build token helper',
      ], { encoding: 'utf8', timeout: 20000 });
      const provJson = JSON.parse(provOut);
      assert.equal(provJson.ok, true);
      assert.equal(provJson.branch, branch);
      assert.ok(existsSync(provJson.path), 'Provisioned worktree path should exist');

      // 2. Make a commit in the provisioned worktree
      writeFileSync(join(provJson.path, 'token.js'), 'export const token = 42;\n', 'utf8');
      execFileSync('git', ['-C', provJson.path, 'add', 'token.js'], { stdio: 'ignore' });
      execFileSync('git', ['-C', provJson.path, 'commit', '-m', 'add token helper'], { stdio: 'ignore' });

      // 3. Verify swarm matching + sidecar service state, ETag, and diff
      const swarm = findSwarmForConversation(workerConvId, appDataDir);
      assert.ok(swarm);
      assert.equal(swarm.coordinatorId, coordConvId);

      const listEnv = getWorktreeList(repo);
      const varsMap = getBranchVarsMap(repo);
      const matched = matchWorktreesToSwarm(listEnv.items, varsMap, swarm);
      const boundWt = matched.worktrees.find((w) => w.branch === branch);
      assert.equal(boundWt.marker, '🐝');
      assert.equal(boundWt.swarmBinding.member, 'coder-1');
      assert.equal(boundWt.swarmBinding.conversationId, workerConvId);
      assert.equal(boundWt.swarmBinding.source, 'vars');

      const service = createWorktrunkService({ appDataDir });
      const wsUri = pathToFileURL(repo).href;
      assert.equal(decodeFileUri(wsUri).toLowerCase(), repo.toLowerCase());

      const state1 = await service.getState({ conversationId: coordConvId, workspace: wsUri });
      assert.equal(state1.status, 'ok');
      assert.ok(state1.etag);
      assert.equal(state1.swarm.members.find((m) => m.name === 'coder-1').worktree.branch, branch);

      const state2 = await service.getState({ conversationId: coordConvId, workspace: wsUri, etag: state1.etag });
      assert.deepEqual(state2, { unchanged: true, etag: state1.etag });

      const diffRes = await service.getDiff({ workspace: wsUri, branch });
      assert.equal(diffRes.status, 'ok');
      assert.match(diffRes.diff, /token\.js/);
      assert.equal(diffRes.summary.fileCount, 1);
      assert.equal(diffRes.summary.additions, 1);
      assert.equal(diffRes.files[0].path, 'token.js');
      assert.equal(diffRes.files[0].status, 'added');
      assert.equal(diffRes.files[0].lang, 'js');
      assert.match(diffRes.files[0].fileUri, /^file:\/\//);

      const parsedMulti = parseUnifiedDiff([
        'diff --git a/src/app.ts b/src/app.ts',
        'index 111..222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -10,2 +10,2 @@ export function run() {',
        '-  const x = 1;',
        '+  const x = 2;',
        '   return x;',
        'diff --git a/old.txt b/new.txt',
        'similarity index 100%',
        'rename from old.txt',
        'rename to new.txt',
        'diff --git a/dead.py b/dead.py',
        'deleted file mode 100644',
        '--- a/dead.py',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-print("bye")',
      ].join('\n'));
      assert.equal(parsedMulti.length, 3);
      assert.equal(parsedMulti[0].status, 'modified');
      assert.equal(parsedMulti[0].lang, 'js');
      assert.equal(parsedMulti[0].hunks[0].lines[0].oldLine, 10);
      assert.equal(parsedMulti[0].hunks[0].lines[1].newLine, 10);
      assert.equal(parsedMulti[1].status, 'renamed');
      assert.equal(parsedMulti[1].oldPath, 'old.txt');
      assert.equal(parsedMulti[2].status, 'deleted');
      assert.equal(parsedMulti[2].lang, 'py');
      assert.equal(parsedMulti[2].deletions, 1);

      const badDiff = await service.getDiff({ workspace: wsUri, branch: 'nonexistent-branch-xyz' });
      assert.equal(badDiff.error, 'unknown-branch');

      // 4. Dry-run cleanup should SKIP unmerged branch
      const dryOut = execFileSync(process.execPath, [swarmCli, 'cleanup', '--repo', repo, '--dry-run'], { encoding: 'utf8' });
      const dryJson = JSON.parse(dryOut);
      assert.equal(dryJson.removed.length, 0);
      assert.equal(dryJson.skipped.some((s) => s.branch === branch), true);

      // 5. Land the branch cleanly into main
      const landOut = execFileSync(process.execPath, [swarmCli, 'land', branch, '--repo', repo], {
        encoding: 'utf8',
        timeout: 30000,
      });
      const landJson = JSON.parse(landOut);
      assert.equal(landJson.ok, true);
      assert.ok(existsSync(join(repo, 'token.js')), 'Merged file should exist on main');
    } finally {
      cleanupWorktreeSibling(repo, branch);
    }
  });
});
