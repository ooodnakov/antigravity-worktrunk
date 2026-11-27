/**
 * Sidecar backend for the Worktrunk + Swarm Aux Pane UI.
 *
 * Production mode: runs inside Antigravity's sidecar runtime via `sidecar_sdk`.
 * Standalone dev mode (`--standalone [--port 4315]`): runs a local Node HTTP server
 * with a `/preload.js` harness so the UI can be previewed in any browser.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  findGitRoot,
  getBranchVarsMapAsync,
  getPrimaryRepoRoot,
  getWorktreeListAsync,
  resolveWtBin,
  runWtAsync,
} from '../../lib/wt-bin.mjs';
import {
  findSwarmForConversation,
  matchWorktreesToSwarm,
  resolveAppDataDir,
} from '../../lib/swarm-state.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, 'web');
const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_DIFF_BYTES = 256 * 1024;

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

/**
 * Decode a `file://` URI or local path into an OS filesystem path.
 * @param {string} raw
 * @returns {string}
 */
export function decodeFileUri(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    const u = new URL(trimmed);
    let p = decodeURIComponent(u.pathname || '');
    // Windows drive letter URI: file:///C:/foo -> C:\foo
    if (/^\/[A-Za-z]:/.test(p)) {
      p = p.slice(1).replace(/\//g, '\\');
    }
    return p;
  } catch {
    return trimmed.replace(/^file:\/\//, '');
  }
}

function parseWorkspaces(rawWorkspaces, singleWorkspace) {
  const out = [];
  if (rawWorkspaces && typeof rawWorkspaces === 'string') {
    const trimmed = rawWorkspaces.trim();
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) out.push(...arr.map((u) => decodeFileUri(String(u))).filter(Boolean));
      } catch {
        // ignore
      }
    } else if (trimmed) {
      out.push(...trimmed.split('|').map((u) => decodeFileUri(u.trim())).filter(Boolean));
    }
  }
  if (out.length === 0 && singleWorkspace) {
    const single = decodeFileUri(singleWorkspace);
    if (single) out.push(single);
  }
  return out;
}

function resolveRepoFromParams(params = {}, fallbackCwd = '') {
  const candidates = parseWorkspaces(params.workspaces, params.workspace);
  if (fallbackCwd && candidates.length === 0) candidates.push(fallbackCwd);

  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue;
    const root = findGitRoot(dir);
    if (root) {
      return getPrimaryRepoRoot(root) || root;
    }
  }
  return null;
}

const EXT_LANG = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js', '.ts': 'js', '.tsx': 'js',
  '.py': 'py', '.pyw': 'py',
  '.rs': 'rs',
  '.go': 'go',
  '.json': 'json', '.jsonc': 'json',
  '.toml': 'toml', '.yaml': 'toml', '.yml': 'toml',
  '.css': 'css', '.scss': 'css', '.less': 'css',
  '.html': 'html', '.htm': 'html', '.svg': 'html', '.xml': 'html',
  '.sh': 'sh', '.bash': 'sh', '.zsh': 'sh', '.ps1': 'sh', '.psm1': 'sh',
  '.md': 'md', '.mdx': 'md',
  '.sql': 'sql',
};

function detectLang(filePath) {
  const base = basename(filePath || '').toLowerCase();
  if (base === 'dockerfile' || base === 'makefile') return 'sh';
  return EXT_LANG[extname(base)] || 'plain';
}

function unquoteGitPath(p) {
  if (!p) return '';
  if (p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return p;
}

/**
 * Parse unified `git diff` / `wt step diff` output into structured per-file objects
 * with line numbers, change status, language hint, and native `file://` URIs.
 * @param {string} rawDiff
 * @param {string} [worktreePath]
 */
export function parseUnifiedDiff(rawDiff, worktreePath = '') {
  if (!rawDiff || !rawDiff.trim()) return [];
  const lines = rawDiff.split(/\r?\n/);
  const files = [];
  let cur = null;
  let hunk = null;
  let oldLn = 0;
  let newLn = 0;

  const finalizeFile = () => {
    if (!cur) return;
    if (cur.status !== 'deleted' && worktreePath) {
      const abs = join(worktreePath, cur.path);
      if (existsSync(abs)) {
        cur.fileUri = pathToFileURL(abs).href;
      }
    }
    cur.lang = detectLang(cur.path);
    files.push(cur);
    cur = null;
    hunk = null;
  };

  for (const line of lines) {
    const hdrMatch = /^diff --git ("?a\/.+?"?) ("?b\/.+?"?)$/.exec(line);
    if (hdrMatch) {
      finalizeFile();
      const oldP = unquoteGitPath(hdrMatch[1]).replace(/^a\//, '');
      const newP = unquoteGitPath(hdrMatch[2]).replace(/^b\//, '');
      cur = {
        path: newP,
        oldPath: oldP,
        status: 'modified',
        lang: 'plain',
        additions: 0,
        deletions: 0,
        fileUri: null,
        hunks: [],
      };
      continue;
    }

    if (!cur) continue;

    if (!hunk) {
      if (line.startsWith('new file mode ')) {
        cur.status = 'added';
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        cur.status = 'deleted';
        continue;
      }
      if (line.startsWith('rename from ')) {
        cur.status = 'renamed';
        cur.oldPath = unquoteGitPath(line.slice(12));
        continue;
      }
      if (line.startsWith('rename to ')) {
        cur.status = 'renamed';
        cur.path = unquoteGitPath(line.slice(10));
        continue;
      }
      if (line === 'GIT binary patch' || /^Binary files .+ differ$/.test(line)) {
        cur.status = 'binary';
        continue;
      }
      if (line.startsWith('--- ')) {
        const p = unquoteGitPath(line.slice(4));
        if (p !== '/dev/null') cur.oldPath = p.replace(/^a\//, '');
        continue;
      }
      if (line.startsWith('+++ ')) {
        const p = unquoteGitPath(line.slice(4));
        if (p !== '/dev/null') cur.path = p.replace(/^b\//, '');
        continue;
      }
    }

    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunkMatch) {
      oldLn = Number(hunkMatch[1]);
      newLn = Number(hunkMatch[2]);
      hunk = {
        header: line,
        oldStart: oldLn,
        newStart: newLn,
        lines: [],
      };
      cur.hunks.push(hunk);
      continue;
    }

    if (hunk) {
      if (line === '\\ No newline at end of file') continue;
      if (line.startsWith('+')) {
        hunk.lines.push({ type: 'add', oldLine: null, newLine: newLn++, text: line.slice(1) });
        cur.additions++;
      } else if (line.startsWith('-')) {
        hunk.lines.push({ type: 'del', oldLine: oldLn++, newLine: null, text: line.slice(1) });
        cur.deletions++;
      } else {
        hunk.lines.push({
          type: 'ctx',
          oldLine: oldLn++,
          newLine: newLn++,
          text: line.startsWith(' ') ? line.slice(1) : line,
        });
      }
    }
  }

  finalizeFile();
  return files;
}

/**
 * Create the Worktrunk sidecar service (isolated and unit-testable).
 * @param {{ appDataDir?: string, fallbackCwd?: string }} [opts]
 */
export function createWorktrunkService(opts = {}) {
  const appDataDir = opts.appDataDir || resolveAppDataDir();
  const fallbackCwd = opts.fallbackCwd || '';

  async function getState(params = {}) {
    const conversationId = (params.conversationId || '').trim();
    const repoRoot = resolveRepoFromParams(params, fallbackCwd);
    const swarmOnly = conversationId ? findSwarmForConversation(conversationId, appDataDir) : null;

    if (!repoRoot) {
      const payload = {
        status: 'no-repo',
        conversationId,
        repoRoot: null,
        repoName: null,
        defaultBranch: null,
        wtVersion: resolveWtBin() ? true : false,
        worktrees: [],
        swarm: swarmOnly,
        updatedAt: new Date().toISOString(),
      };
      const etag = createHash('sha1')
        .update(JSON.stringify({ status: 'no-repo', conversationId, swarm: swarmOnly }))
        .digest('hex');
      if (params.etag && params.etag === etag) {
        return { unchanged: true, etag };
      }
      return { ...payload, etag };
    }

    const wtBin = resolveWtBin();
    if (!wtBin) {
      return {
        status: 'no-wt',
        conversationId,
        repoRoot,
        repoName: basename(repoRoot),
        defaultBranch: null,
        wtVersion: false,
        worktrees: [],
        swarm: swarmOnly,
        updatedAt: new Date().toISOString(),
      };
    }

    const [listEnv, branchVarsMap] = await Promise.all([
      getWorktreeListAsync(repoRoot, { full: Boolean(params.full), branches: Boolean(params.branches) }),
      getBranchVarsMapAsync(repoRoot),
    ]);
    const matched = matchWorktreesToSwarm(listEnv.items, branchVarsMap, swarmOnly);

    const digestInput = {
      repoRoot,
      defaultBranch: listEnv.repo?.default_branch || null,
      worktrees: matched.worktrees.map((w) => ({
        branch: w.branch,
        sha: w.head?.sha,
        marker: w.marker,
        state: w.display?.state,
        symbols: w.display?.symbols,
        changes: w.worktree?.changes,
        default_branch: w.default_branch,
        vars: w.vars,
        swarmBinding: w.swarmBinding,
      })),
      swarm: matched.swarm,
    };
    const etag = createHash('sha1').update(JSON.stringify(digestInput)).digest('hex');
    if (params.etag && params.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      status: 'ok',
      etag,
      conversationId,
      repoRoot,
      repoName: basename(repoRoot),
      defaultBranch: listEnv.repo?.default_branch || null,
      wtBinSource: wtBin.source,
      worktrees: matched.worktrees,
      swarm: matched.swarm,
      updatedAt: new Date().toISOString(),
    };
  }

  async function getDiff(params = {}) {
    const branch = (params.branch || '').trim();
    if (!branch) {
      return { error: 'missing-branch', message: 'Branch parameter is required.' };
    }
    const repoRoot = resolveRepoFromParams(params, fallbackCwd);
    if (!repoRoot) {
      return { error: 'no-repo', message: 'No git repository found in active workspace.' };
    }
    if (!resolveWtBin()) {
      return { error: 'no-wt', message: 'Worktrunk CLI (git-wt / wt) not found.' };
    }

    // Validate branch against live repo worktrees to prevent arbitrary flags/injection
    const listEnv = await getWorktreeListAsync(repoRoot);
    const match = listEnv.items.find((it) => it.branch === branch && it.worktree?.path);
    if (!match) {
      return { error: 'unknown-branch', message: `No checked-out worktree for branch '${branch}'.` };
    }

    const { stdout } = await runWtAsync(['step', 'diff', '--branch', branch], {
      repoCwd: repoRoot,
      timeoutMs: 12000,
    });

    const buf = Buffer.from(stdout || '', 'utf8');
    const truncated = buf.byteLength > MAX_DIFF_BYTES;
    const diff = truncated ? buf.subarray(0, MAX_DIFF_BYTES).toString('utf8') : (stdout || '');
    const files = parseUnifiedDiff(diff, match.worktree.path);
    const additions = files.reduce((acc, f) => acc + f.additions, 0);
    const deletions = files.reduce((acc, f) => acc + f.deletions, 0);

    return {
      status: 'ok',
      branch,
      defaultBranch: listEnv.repo?.default_branch || null,
      worktreePath: match.worktree.path,
      diff,
      files,
      summary: { fileCount: files.length, additions, deletions },
      empty: !diff.trim(),
      truncated,
    };
  }

  return { getState, getDiff };
}

function readWebAsset(fileName) {
  return readFileSync(join(WEB_DIR, fileName), 'utf8');
}

function buildStandalonePreload(defaultWorkspace, defaultConvId) {
  return `// Standalone dev harness for window.sidecar
(() => {
  const qs = new URLSearchParams(location.search);
  const dark = qs.get('theme') !== 'light';
  const root = document.documentElement.style;
  const tokens = dark ? {
    '--background': '#141518',
    '--foreground': '#e6e7eb',
    '--card': '#1b1d22',
    '--card-border': 'rgba(255,255,255,0.08)',
    '--secondary': '#23262d',
    '--secondary-foreground': '#c8ccd4',
    '--muted': '#1f2228',
    '--muted-foreground': '#8e95a2',
    '--placeholder': '#666d7a',
    '--border': 'rgba(255,255,255,0.09)',
    '--primary': '#6ba5ff',
    '--primary-foreground': '#0c111d',
    '--error': '#f27874',
    '--code-foreground': '#d6dce6',
  } : {
    '--background': '#f7f7f8',
    '--foreground': '#1d1f21',
    '--card': '#ffffff',
    '--card-border': 'rgba(0,0,0,0.09)',
    '--secondary': '#e9eaed',
    '--secondary-foreground': '#3d4348',
    '--muted': '#eff0f2',
    '--muted-foreground': '#5d676f',
    '--placeholder': '#9da5ab',
    '--border': 'rgba(0,0,0,0.08)',
    '--primary': '#0066cc',
    '--primary-foreground': '#ffffff',
    '--error': '#cb3d3d',
    '--code-foreground': '#2d333b',
  };
  for (const [k, v] of Object.entries(tokens)) root.setProperty(k, v);
  const ws = qs.get('workspace') || ${JSON.stringify(defaultWorkspace || '')};
  window.sidecar = {
    conversationId: qs.get('conversationId') || ${JSON.stringify(defaultConvId || '')},
    fetch: (url, init) => fetch(url, init),
    getWorkspaceUris: async () => (ws ? [ws] : []),
    onWorkspaceChange: () => {},
    ui: {
      toggleConversation: (id) => console.info('[standalone] toggleConversation:', id),
      toggleAuxPane: (opts) => console.info('[standalone] toggleAuxPane:', opts),
    },
  };
})();
`;
}

async function startStandalone(service, port, defaultWorkspace, defaultConvId) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    try {
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
        res.end(readWebAsset('index.html'));
        return;
      }
      if (url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
        res.end(buildStandalonePreload(defaultWorkspace, defaultConvId));
        return;
      }
      if (STATIC_FILES[url.pathname]) {
        const [file, type] = STATIC_FILES[url.pathname];
        res.writeHead(200, { 'Content-Type': type, ...NO_STORE });
        res.end(readWebAsset(file));
        return;
      }
      if (url.pathname === '/api/state') {
        const data = await service.getState({
          conversationId: url.searchParams.get('conversationId') || defaultConvId || '',
          workspace: url.searchParams.get('workspace') || defaultWorkspace || '',
          workspaces: url.searchParams.get('workspaces') || '',
          etag: url.searchParams.get('etag') || '',
          full: url.searchParams.get('full') === '1',
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(data));
        return;
      }
      if (url.pathname === '/api/diff') {
        const data = await service.getDiff({
          workspace: url.searchParams.get('workspace') || defaultWorkspace || '',
          workspaces: url.searchParams.get('workspaces') || '',
          branch: url.searchParams.get('branch') || '',
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(data));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'failed', message: err.message }));
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`[worktrunk-sidecar] standalone preview at http://127.0.0.1:${port}/`);
  return server;
}

async function startSidecar(service) {
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => new Response(readWebAsset('index.html'), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE,
  }));

  for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
    app.api(route, () => new Response(readWebAsset(file), {
      contentType,
      headers: NO_STORE,
    }), 'GET');
  }

  app.api('/api/state', async (data = {}) => {
    try {
      const conversationId = data.conversationId || app.config?.conversationId || '';
      return await service.getState({
        conversationId,
        workspace: data.workspace || '',
        workspaces: data.workspaces || '',
        etag: data.etag || '',
        full: data.full === '1' || data.full === true,
      });
    } catch (err) {
      return { status: 'error', message: err.message };
    }
  }, 'GET');

  app.api('/api/diff', async (data = {}) => {
    try {
      return await service.getDiff({
        workspace: data.workspace || '',
        workspaces: data.workspaces || '',
        branch: data.branch || '',
      });
    } catch (err) {
      return { error: 'failed', message: err.message };
    }
  }, 'GET');

  app.run();
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntry) {
  const standalone = process.argv.includes('--standalone');
  const portIdx = process.argv.indexOf('--port');
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) || 4315 : 4315;
  const wsIdx = process.argv.indexOf('--workspace');
  const defaultWorkspace = wsIdx >= 0 ? process.argv[wsIdx + 1] : process.cwd();
  const convIdx = process.argv.indexOf('--conversation-id');
  const defaultConvId = convIdx >= 0 ? process.argv[convIdx + 1] : '';

  const service = createWorktrunkService({ fallbackCwd: standalone ? defaultWorkspace : '' });
  if (standalone) {
    startStandalone(service, port, defaultWorkspace, defaultConvId);
  } else {
    startSidecar(service);
  }
}
