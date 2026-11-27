(() => {
  const POLL_MS = 3000;
  const qsParams = new URLSearchParams(location.search);

  const $ = (id) => document.getElementById(id);
  const els = {
    tabs: $('tabs'),
    wtBadge: $('wt-count-badge'),
    swarmBadge: $('swarm-count-badge'),
    liveDot: $('live-dot'),
    repoName: $('repo-name'),
    repoTag: $('repo-tag'),
    refreshBtn: $('refresh-btn'),
    skeleton: $('skeleton'),
    empty: $('empty-state'),
    panelWorktrees: $('panel-worktrees'),
    panelSwarm: $('panel-swarm'),
    panelDiff: $('panel-diff'),
    toast: $('toast'),
  };

  const state = {
    tab: ['worktrees', 'swarm', 'diff'].includes(qsParams.get('tab')) ? qsParams.get('tab') : 'worktrees',
    workspaces: [],
    lastConvId: '',
    etag: '',
    data: null,
    selectedBranch: '',
    diffData: null,
    diffFilter: '',
    collapsedFiles: new Map(), // branch -> Set<path>
    diffLoading: false,
    inFlight: false,
    toastTimer: null,
  };

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  // --- Adaptive Dark/Light Theme Sync ---
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #141518)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  const currentConvId = () => window.sidecar?.conversationId || qsParams.get('conversationId') || '';
  const canOpenFile = () => Boolean(window.sidecar?.ui?.toggleAuxPane);

  function openFileUri(uri) {
    if (uri && window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    }
  }

  function openConversation(convId) {
    if (convId && window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(convId);
    }
  }

  async function apiFetch(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function showToast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 1800);
  }

  async function copyText(text, label = 'Copied') {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(label);
  }

  // --- Syntax Highlighter & Intra-line Diff ---
  const KEYWORDS = {
    js: new Set(['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield']),
    py: new Set(['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield']),
    rs: new Set(['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while']),
    go: new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil', 'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var']),
    sh: new Set(['case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in', 'local', 'readonly', 'return', 'set', 'then', 'unset', 'until', 'while', 'param', 'foreach']),
    sql: new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'ORDER', 'BY', 'GROUP', 'LIMIT', 'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'join', 'on', 'as', 'and', 'or', 'not', 'null']),
    json: new Set(['true', 'false', 'null']),
    toml: new Set(['true', 'false']),
    css: new Set(['@media', '@keyframes', '@import', 'important']),
  };

  function tokenizeLine(text, lang) {
    if (!text) return [{ cls: '', text: ' ' }];
    if (lang === 'plain') return [{ cls: '', text }];

    const tokens = [];
    const kws = KEYWORDS[lang] || KEYWORDS.js;
    const isHashCmt = lang === 'py' || lang === 'sh' || lang === 'toml';
    const isSqlCmt = lang === 'sql';
    let i = 0;

    while (i < text.length) {
      const rest = text.slice(i);

      // Comments
      if (isHashCmt && rest[0] === '#') {
        tokens.push({ cls: 'tok-cmt', text: rest });
        break;
      }
      if (isSqlCmt && rest.startsWith('--')) {
        tokens.push({ cls: 'tok-cmt', text: rest });
        break;
      }
      if (!isHashCmt && !isSqlCmt && (rest.startsWith('//') || rest.startsWith('/*'))) {
        if (rest.startsWith('//')) {
          tokens.push({ cls: 'tok-cmt', text: rest });
          break;
        }
        const end = rest.indexOf('*/', 2);
        const len = end === -1 ? rest.length : end + 2;
        tokens.push({ cls: 'tok-cmt', text: rest.slice(0, len) });
        i += len;
        continue;
      }
      if (lang === 'html' && rest.startsWith('<!--')) {
        const end = rest.indexOf('-->', 4);
        const len = end === -1 ? rest.length : end + 3;
        tokens.push({ cls: 'tok-cmt', text: rest.slice(0, len) });
        i += len;
        continue;
      }

      // Markdown headings
      if (lang === 'md' && i === 0 && /^#{1,6}\s/.test(rest)) {
        tokens.push({ cls: 'tok-kw', text: rest });
        break;
      }

      // Strings
      const q = rest[0];
      if (q === '"' || q === "'" || q === '`') {
        let j = 1;
        while (j < rest.length) {
          if (rest[j] === '\\') { j += 2; continue; }
          if (rest[j] === q) { j++; break; }
          j++;
        }
        tokens.push({ cls: 'tok-str', text: rest.slice(0, j) });
        i += j;
        continue;
      }

      // Numbers
      const numM = /^(?:0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b/.exec(rest);
      if (numM) {
        tokens.push({ cls: 'tok-num', text: numM[0] });
        i += numM[0].length;
        continue;
      }

      // HTML / XML tags
      if (lang === 'html') {
        const tagM = /^<\/?[A-Za-z][\w:-]*/.exec(rest);
        if (tagM) {
          tokens.push({ cls: 'tok-kw', text: tagM[0] });
          i += tagM[0].length;
          continue;
        }
      }

      // Identifiers / keywords / function calls / types
      const idM = /^@?[A-Za-z_$][\w$-]*/.exec(rest);
      if (idM) {
        const word = idM[0];
        let cls = '';
        if (kws.has(word)) cls = 'tok-kw';
        else if (rest[word.length] === '(') cls = 'tok-fn';
        else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) cls = 'tok-type';
        else if (lang === 'json' && /^\s*:/.test(rest.slice(word.length))) cls = 'tok-fn';
        tokens.push({ cls, text: word });
        i += word.length;
        continue;
      }

      // Operators / punctuation
      const opM = /^[=<>!+\-*/%&|^~?:]+/.exec(rest);
      if (opM) {
        tokens.push({ cls: 'tok-op', text: opM[0] });
        i += opM[0].length;
        continue;
      }

      // Plain character run
      let k = 1;
      while (k < rest.length && !/[#"/'`0-9A-Za-z_$@=<>!+\-*/%&|^~?:]/.test(rest[k])) {
        k++;
      }
      tokens.push({ cls: '', text: rest.slice(0, k) });
      i += k;
    }

    return tokens;
  }

  function renderHighlightedLine(text, lang, diffSpan) {
    const tokens = tokenizeLine(text, lang);
    if (!diffSpan || diffSpan.start >= diffSpan.end) {
      return tokens
        .map((t) => (t.cls ? `<span class="${t.cls}">${esc(t.text)}</span>` : esc(t.text)))
        .join('');
    }

    const { start, end, cls: markCls } = diffSpan;
    let pos = 0;
    let out = '';

    for (const tok of tokens) {
      const tStart = pos;
      const tEnd = pos + tok.text.length;
      pos = tEnd;

      const wrap = (str, isMarked) => {
        const inner = tok.cls ? `<span class="${tok.cls}">${esc(str)}</span>` : esc(str);
        return isMarked ? `<mark class="${markCls}">${inner}</mark>` : inner;
      };

      if (tEnd <= start || tStart >= end) {
        out += wrap(tok.text, false);
      } else {
        const relStart = Math.max(0, start - tStart);
        const relEnd = Math.min(tok.text.length, end - tStart);
        if (relStart > 0) out += wrap(tok.text.slice(0, relStart), false);
        out += wrap(tok.text.slice(relStart, relEnd), true);
        if (relEnd < tok.text.length) out += wrap(tok.text.slice(relEnd), false);
      }
    }
    return out || ' ';
  }

  function computeIntraLinePair(oldText, newText) {
    if (oldText === newText) return [null, null];
    let p = 0;
    const minLen = Math.min(oldText.length, newText.length);
    while (p < minLen && oldText[p] === newText[p]) p++;
    let s = 0;
    while (
      s < minLen - p &&
      oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]
    ) {
      s++;
    }
    const delSpan = p < oldText.length - s ? { start: p, end: oldText.length - s, cls: 'diff-word-del' } : null;
    const addSpan = p < newText.length - s ? { start: p, end: newText.length - s, cls: 'diff-word-add' } : null;
    return [delSpan, addSpan];
  }

  function buildHunkSpans(lines) {
    const spans = new Array(lines.length).fill(null);
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type === 'del') {
        const delStart = i;
        while (i < lines.length && lines[i].type === 'del') i++;
        const addStart = i;
        while (i < lines.length && lines[i].type === 'add') i++;
        const delCount = addStart - delStart;
        const addCount = i - addStart;
        if (delCount > 0 && delCount === addCount && delCount <= 25) {
          for (let k = 0; k < delCount; k++) {
            const [ds, as] = computeIntraLinePair(lines[delStart + k].text, lines[addStart + k].text);
            spans[delStart + k] = ds;
            spans[addStart + k] = as;
          }
        }
      } else {
        i++;
      }
    }
    return spans;
  }

  // --- Worktrees & Swarm Panels ---
  function stateBadge(wt) {
    const st = wt.display?.state || '';
    if (wt.worktree?.changes?.conflicted || wt.default_branch?.merge_conflicts) {
      return { text: 'conflict', cls: 'err' };
    }
    if (st === 'is_main') return { text: 'main', cls: 'accent' };
    if (st === 'integrated') return { text: 'integrated', cls: 'ok' };
    if (st === 'empty') return { text: 'empty', cls: '' };
    if (st === 'would_conflict') return { text: 'would conflict', cls: 'err' };
    if (st === 'diverged') return { text: 'diverged', cls: 'warn' };
    if (st === 'ahead') return { text: 'ahead', cls: 'accent' };
    if (st === 'behind') return { text: 'behind', cls: 'warn' };
    if (st === 'same_commit') return { text: 'dirty @ base', cls: 'warn' };
    return st ? { text: st, cls: '' } : null;
  }

  function dirtyFlags(wt) {
    const ch = wt.worktree?.changes || {};
    let flags = '';
    if (ch.staged) flags += '+';
    if (ch.modified) flags += '!';
    if (ch.untracked) flags += '?';
    if (ch.conflicted) flags += '✘';
    return flags;
  }

  function renderWorktreesPanel(data) {
    const items = data.worktrees || [];
    const dirtyCount = items.filter((w) => dirtyFlags(w).length > 0).length;
    const boundCount = items.filter((w) => w.swarmBinding).length;

    const summaryHtml = `
      <div class="summary-bar">
        <div class="summary-pills">
          <span class="pill">${items.length} worktree${items.length === 1 ? '' : 's'}</span>
          ${data.defaultBranch ? `<span class="pill">base: ${esc(data.defaultBranch)}</span>` : ''}
          ${dirtyCount > 0 ? `<span class="pill warn">${dirtyCount} dirty</span>` : ''}
          ${boundCount > 0 ? `<span class="pill accent">${boundCount} swarm bound</span>` : ''}
        </div>
      </div>
    `;

    const cardsHtml = items
      .map((wt) => {
        const branch = wt.branch || '(detached)';
        const isCurrent = Boolean(wt.worktree?.current);
        const st = wt.display?.state || '';
        const isDimmed = st === 'empty' || st === 'integrated';
        const badge = stateBadge(wt);
        const flags = dirtyFlags(wt);
        const ahead = wt.default_branch?.ahead ?? 0;
        const behind = wt.default_branch?.behind ?? 0;
        const addLines = (wt.worktree?.changes?.diff?.added ?? 0) + (wt.default_branch?.diff?.added ?? 0);
        const delLines = (wt.worktree?.changes?.diff?.deleted ?? 0) + (wt.default_branch?.diff?.deleted ?? 0);
        const binding = wt.swarmBinding;
        const canOpenConv = Boolean(binding?.conversationId && window.sidecar?.ui?.toggleConversation);

        const bindingHtml = binding
          ? `<div class="swarm-row">
              <div class="swarm-row-left">
                <span class="dot ${esc(binding.status)}"></span>
                <strong>@${esc(binding.member)}</strong>
                <span class="pill">${esc(binding.status)}</span>
                ${binding.task ? `<span style="color:var(--muted-fg)">${esc(binding.task)}</span>` : ''}
              </div>
              ${canOpenConv ? `<button type="button" class="btn primary" data-open-conv="${esc(binding.conversationId)}">Open</button>` : ''}
            </div>`
          : '';

        const cmdBranch = branch.replace(/"/g, '\\"');
        return `
          <article class="wt-card ${isCurrent ? 'is-current' : ''} ${isDimmed ? 'is-dimmed' : ''}">
            <div class="wt-head">
              <div class="wt-title">
                ${wt.marker ? `<span class="marker-badge" title="Worktrunk marker">${esc(wt.marker)}</span>` : ''}
                <span class="branch-name" title="${esc(branch)}">${esc(branch)}</span>
                ${isCurrent ? '<span class="pill accent">current</span>' : ''}
                ${badge && badge.text !== 'main' ? `<span class="pill ${badge.cls}">${esc(badge.text)}</span>` : ''}
                ${wt.worktree?.main && !isCurrent ? '<span class="pill">primary</span>' : ''}
                ${flags ? `<span class="pill warn" title="Working tree changes">${esc(flags)}</span>` : ''}
              </div>
              <div class="wt-metrics">
                ${ahead > 0 ? `<span>↑${ahead}</span>` : ''}
                ${behind > 0 ? `<span>↓${behind}</span>` : ''}
                ${addLines > 0 ? `<span class="stat-add">+${addLines}</span>` : ''}
                ${delLines > 0 ? `<span class="stat-del">-${delLines}</span>` : ''}
              </div>
            </div>
            ${wt.head?.subject ? `<div class="wt-commit" title="${esc(wt.head.subject)}">${esc(wt.head.short_sha || '')} · ${esc(wt.head.subject)}</div>` : ''}
            ${wt.worktree?.path ? `<div class="wt-path" title="${esc(wt.worktree.path)}">${esc(wt.worktree.path)}</div>` : ''}
            ${bindingHtml}
            <div class="wt-actions">
              ${wt.worktree?.path && wt.branch ? `<button type="button" class="btn primary" data-diff-branch="${esc(wt.branch)}">View Diff</button>` : ''}
              ${wt.branch && !wt.worktree?.main ? `<button type="button" class="btn" data-copy-cmd="git-wt -C &quot;${esc(wt.worktree?.path || data.repoRoot)}&quot; merge">Copy merge</button>` : ''}
              ${wt.branch && !wt.worktree?.main ? `<button type="button" class="btn" data-copy-cmd="git-wt remove &quot;${esc(cmdBranch)}&quot;">Copy remove</button>` : ''}
              ${wt.url ? `<a class="btn" href="${esc(wt.url)}" target="_blank" rel="noreferrer">Open URL</a>` : ''}
            </div>
          </article>
        `;
      })
      .join('');

    els.panelWorktrees.innerHTML = `${summaryHtml}<div class="card-list">${cardsHtml}</div>`;

    els.panelWorktrees.querySelectorAll('[data-open-conv]').forEach((btn) => {
      btn.addEventListener('click', () => openConversation(btn.getAttribute('data-open-conv')));
    });
    els.panelWorktrees.querySelectorAll('[data-diff-branch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedBranch = btn.getAttribute('data-diff-branch') || '';
        state.tab = 'diff';
        syncTabsUI();
        loadDiff(state.selectedBranch);
      });
    });
    els.panelWorktrees.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy-cmd') || '', 'Command copied'));
    });
  }

  function readinessLabel(m) {
    const wt = m.worktree;
    if (!wt) return { text: 'shared / no worktree', cls: '' };
    if (wt.conflicted) return { text: 'conflicted', cls: 'err' };
    if (wt.dirty) return { text: 'uncommitted changes', cls: 'warn' };
    if (wt.displayState === 'integrated' || wt.displayState === 'empty') {
      return { text: 'integrated — safe to kill', cls: 'ok' };
    }
    if (wt.ahead > 0) return { text: `${wt.ahead} commit${wt.ahead === 1 ? '' : 's'} ready to land`, cls: 'accent' };
    return { text: wt.displayState || 'active', cls: '' };
  }

  function renderSwarmPanel(data) {
    const swarm = data.swarm;
    if (!swarm) {
      els.panelSwarm.innerHTML = `
        <div class="empty-state">
          <div class="empty-title">No active Swarm in this conversation</div>
          <p class="empty-sub">Start a <code>/swarm</code> session or load the <code>wt-swarm</code> skill to provision per-worker Worktrunk worktrees.</p>
        </div>
      `;
      return;
    }

    const canOpenConv = Boolean(window.sidecar?.ui?.toggleConversation);
    const cards = (swarm.members || [])
      .map((m) => {
        const ready = readinessLabel(m);
        const wt = m.worktree;
        return `
          <article class="wt-card">
            <div class="wt-head">
              <div class="wt-title">
                <span class="dot ${esc(m.status)}"></span>
                <strong>@${esc(m.name)}</strong>
                <span class="pill">${esc(m.role)}</span>
                <span class="pill">${esc(m.status)}</span>
              </div>
              <span class="pill ${ready.cls}">${esc(ready.text)}</span>
            </div>
            ${m.task ? `<div class="wt-commit">${esc(m.task)}</div>` : ''}
            ${wt ? `<div class="wt-path">${wt.marker ? `${esc(wt.marker)} ` : ''}${esc(wt.branch)} · ${esc(wt.path || '')}</div>` : ''}
            <div class="wt-actions">
              ${canOpenConv && m.conversationId ? `<button type="button" class="btn primary" data-open-conv="${esc(m.conversationId)}">Open conversation</button>` : ''}
              ${wt?.branch ? `<button type="button" class="btn" data-diff-branch="${esc(wt.branch)}">View Diff</button>` : ''}
              ${wt?.branch && m.name !== 'coordinator' ? `<button type="button" class="btn" data-copy-cmd="git-wt -C &quot;${esc(wt.path)}&quot; merge">Copy land</button>` : ''}
            </div>
          </article>
        `;
      })
      .join('');

    els.panelSwarm.innerHTML = `
      <div class="summary-bar">
        <span><strong>${esc(swarm.title)}</strong>${swarm.goalLine ? ` · ${esc(swarm.goalLine)}` : ''}</span>
        <span class="pill">${swarm.postCount || 0} posts</span>
      </div>
      <div class="card-list">${cards}</div>
    `;

    els.panelSwarm.querySelectorAll('[data-open-conv]').forEach((btn) => {
      btn.addEventListener('click', () => openConversation(btn.getAttribute('data-open-conv')));
    });
    els.panelSwarm.querySelectorAll('[data-diff-branch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedBranch = btn.getAttribute('data-diff-branch') || '';
        state.tab = 'diff';
        syncTabsUI();
        loadDiff(state.selectedBranch);
      });
    });
    els.panelSwarm.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy-cmd') || '', 'Command copied'));
    });
  }

  // --- Collapsible Per-File Diff Panel ---
  function getCollapsedSet(branch, files) {
    if (!state.collapsedFiles.has(branch)) {
      const initial = new Set();
      const manyFiles = files.length > 10;
      for (const f of files) {
        const lineCount = f.hunks.reduce((n, h) => n + h.lines.length, 0);
        if (manyFiles || lineCount > 300 || /(?:lock\.json|\.lock|package-lock\.json|pnpm-lock\.yaml)$/i.test(f.path)) {
          initial.add(f.path);
        }
      }
      state.collapsedFiles.set(branch, initial);
    }
    return state.collapsedFiles.get(branch);
  }

  function statusLetter(status) {
    if (status === 'added') return 'A';
    if (status === 'deleted') return 'D';
    if (status === 'renamed') return 'R';
    if (status === 'binary') return 'B';
    return 'M';
  }

  function splitDirFile(path) {
    const idx = path.lastIndexOf('/');
    if (idx === -1) return { dir: '', name: path };
    return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
  }

  function renderFileCard(f, isCollapsed) {
    const letter = statusLetter(f.status);
    const { dir, name } = splitDirFile(f.path);
    const titleLabel = f.status === 'renamed' && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path;
    const showOpen = Boolean(f.fileUri && canOpenFile());

    let bodyHtml = '';
    if (f.status === 'binary') {
      bodyHtml = '<div class="diff-binary-note">Binary file changed.</div>';
    } else if (!f.hunks || f.hunks.length === 0) {
      bodyHtml = '<div class="diff-binary-note">Mode or metadata change only.</div>';
    } else {
      const rows = [];
      for (const h of f.hunks) {
        rows.push(`<tr class="diff-hunk-row"><td colspan="4">${esc(h.header)}</td></tr>`);
        const spans = buildHunkSpans(h.lines);
        for (let idx = 0; idx < h.lines.length; idx++) {
          const l = h.lines[idx];
          const sign = l.type === 'add' ? '+' : (l.type === 'del' ? '-' : ' ');
          const codeHtml = renderHighlightedLine(l.text, f.lang, spans[idx]);
          rows.push(
            `<tr class="diff-tr ${l.type}">` +
              `<td class="diff-ln">${l.oldLine ?? ''}</td>` +
              `<td class="diff-ln">${l.newLine ?? ''}</td>` +
              `<td class="diff-sign">${sign}</td>` +
              `<td class="diff-code">${codeHtml}</td>` +
            `</tr>`
          );
        }
      }
      bodyHtml = `<table class="diff-table"><tbody>${rows.join('')}</tbody></table>`;
    }

    return `
      <section class="diff-file ${isCollapsed ? 'is-collapsed' : ''}" data-file-path="${esc(f.path)}">
        <header class="diff-file-head">
          <button type="button" class="diff-file-toggle" data-toggle-file="${esc(f.path)}" aria-expanded="${!isCollapsed}" title="${esc(titleLabel)}">
            <svg class="diff-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 6.5L8 10l3.5-3.5"/>
            </svg>
            <span class="diff-status ${letter}" title="${esc(f.status)}">${letter}</span>
            <span class="diff-file-path">
              ${dir ? `<span class="diff-file-dir">${esc(dir)}</span>` : ''}<span class="diff-file-name">${esc(name)}</span>
            </span>
          </button>
          <div class="diff-file-right">
            <span class="diff-file-stats">
              ${f.additions > 0 ? `<span class="stat-add">+${f.additions}</span>` : ''}
              ${f.deletions > 0 ? `<span class="stat-del">-${f.deletions}</span>` : ''}
            </span>
            ${showOpen ? `<button type="button" class="btn primary" data-open-file="${esc(f.fileUri)}" title="Open file in Antigravity pane">Open</button>` : ''}
            <button type="button" class="btn" data-copy-path="${esc(f.path)}" title="Copy relative path">Copy</button>
          </div>
        </header>
        <div class="diff-body">${bodyHtml}</div>
      </section>
    `;
  }

  function renderDiffPanel(data) {
    const branches = (data.worktrees || []).filter((w) => w.branch && w.worktree?.path);
    if (branches.length === 0) {
      els.panelDiff.innerHTML = '<div class="empty-state"><div class="empty-title">No checked-out branches to diff</div></div>';
      return;
    }

    if (!state.selectedBranch || !branches.some((b) => b.branch === state.selectedBranch)) {
      const current = branches.find((b) => b.worktree?.current) || branches[0];
      state.selectedBranch = current.branch;
    }

    const options = branches
      .map((b) => `<option value="${esc(b.branch)}" ${b.branch === state.selectedBranch ? 'selected' : ''}>${esc(b.branch)}${b.swarmBinding ? ` (@${esc(b.swarmBinding.member)})` : ''}</option>`)
      .join('');

    const diffRes = state.diffData && state.diffData.branch === state.selectedBranch ? state.diffData : null;
    const allFiles = diffRes?.files || [];
    const filterQ = state.diffFilter.trim().toLowerCase();
    const visibleFiles = filterQ ? allFiles.filter((f) => f.path.toLowerCase().includes(filterQ)) : allFiles;
    const collapsed = getCollapsedSet(state.selectedBranch, allFiles);
    const allCollapsed = visibleFiles.length > 0 && visibleFiles.every((f) => collapsed.has(f.path));

    let bodyHtml = '';
    if (state.diffLoading) {
      bodyHtml = '<div class="empty-state">Loading diff…</div>';
    } else if (diffRes?.error) {
      bodyHtml = `<div class="empty-state"><div class="empty-title">Diff unavailable</div><p class="empty-sub">${esc(diffRes.message || diffRes.error)}</p></div>`;
    } else if (diffRes) {
      if (diffRes.empty || allFiles.length === 0) {
        bodyHtml = '<div class="empty-state"><div class="empty-title">No changes vs base branch</div></div>';
      } else {
        const sum = diffRes.summary || { fileCount: allFiles.length, additions: 0, deletions: 0 };
        const filterRow = `
          <div class="diff-filter-row">
            <div class="summary-pills">
              <span class="pill">${sum.fileCount} file${sum.fileCount === 1 ? '' : 's'}</span>
              ${sum.additions > 0 ? `<span class="pill ok">+${sum.additions}</span>` : ''}
              ${sum.deletions > 0 ? `<span class="pill err">-${sum.deletions}</span>` : ''}
              ${diffRes.truncated ? '<span class="pill warn">Truncated 256 KB</span>' : ''}
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex:1;justify-content:flex-end;">
              ${allFiles.length > 1 ? `<input type="search" id="diff-filter-input" class="filter-input" placeholder="Filter files…" value="${esc(state.diffFilter)}">` : ''}
              <button type="button" class="btn" id="diff-toggle-all">${allCollapsed ? 'Expand all' : 'Collapse all'}</button>
            </div>
          </div>
        `;
        const cards = visibleFiles.length > 0
          ? visibleFiles.map((f) => renderFileCard(f, collapsed.has(f.path))).join('')
          : '<div class="empty-state">No files match filter.</div>';
        bodyHtml = `${filterRow}<div class="diff-files">${cards}</div>`;
      }
    } else {
      bodyHtml = '<div class="empty-state">Select a branch and click Refresh to view its diff.</div>';
    }

    els.panelDiff.innerHTML = `
      <div class="diff-toolbar">
        <select id="diff-branch-select" class="select" aria-label="Select branch for diff">${options}</select>
        <button type="button" class="btn" id="diff-refresh-btn">Refresh</button>
        <button type="button" class="btn" id="diff-copy-btn" ${diffRes?.diff ? '' : 'disabled'}>Copy diff</button>
      </div>
      ${bodyHtml}
    `;

    const sel = $('diff-branch-select');
    if (sel) {
      sel.addEventListener('change', () => {
        state.selectedBranch = sel.value;
        state.diffFilter = '';
        loadDiff(state.selectedBranch);
      });
    }
    const refBtn = $('diff-refresh-btn');
    if (refBtn) refBtn.addEventListener('click', () => loadDiff(state.selectedBranch));
    const cpBtn = $('diff-copy-btn');
    if (cpBtn) cpBtn.addEventListener('click', () => copyText(diffRes?.diff || '', 'Diff copied'));

    const filterInput = $('diff-filter-input');
    if (filterInput) {
      filterInput.addEventListener('input', (e) => {
        state.diffFilter = e.target.value || '';
        const caret = filterInput.selectionStart;
        renderDiffPanel(data);
        const nextInput = $('diff-filter-input');
        if (nextInput) {
          nextInput.focus();
          if (caret !== null) nextInput.setSelectionRange(caret, caret);
        }
      });
    }

    const toggleAllBtn = $('diff-toggle-all');
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener('click', () => {
        const set = getCollapsedSet(state.selectedBranch, allFiles);
        if (allCollapsed) {
          for (const f of visibleFiles) set.delete(f.path);
        } else {
          for (const f of visibleFiles) set.add(f.path);
        }
        renderDiffPanel(data);
      });
    }

    els.panelDiff.querySelectorAll('[data-toggle-file]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-toggle-file');
        const set = getCollapsedSet(state.selectedBranch, allFiles);
        if (set.has(p)) set.delete(p);
        else set.add(p);
        const card = btn.closest('.diff-file');
        if (card) {
          const nowCollapsed = set.has(p);
          card.classList.toggle('is-collapsed', nowCollapsed);
          btn.setAttribute('aria-expanded', String(!nowCollapsed));
        }
      });
    });

    els.panelDiff.querySelectorAll('[data-open-file]').forEach((btn) => {
      btn.addEventListener('click', () => openFileUri(btn.getAttribute('data-open-file')));
    });
    els.panelDiff.querySelectorAll('[data-copy-path]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy-path') || '', 'Path copied'));
    });
  }

  async function loadDiff(branch) {
    if (!branch) return;
    state.diffLoading = true;
    if (state.data) renderDiffPanel(state.data);
    try {
      const qs = new URLSearchParams({ branch });
      if (state.workspaces.length > 0) qs.set('workspaces', state.workspaces.join('|'));
      state.diffData = await apiFetch(`/api/diff?${qs}`);
    } catch (err) {
      state.diffData = { error: 'failed', message: err.message };
    } finally {
      state.diffLoading = false;
      if (state.data) renderDiffPanel(state.data);
    }
  }

  function syncTabsUI() {
    els.tabs.querySelectorAll('.tab').forEach((btn) => {
      const active = btn.getAttribute('data-tab') === state.tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    if (!state.data || state.data.status !== 'ok') return;
    els.panelWorktrees.classList.toggle('hidden', state.tab !== 'worktrees');
    els.panelSwarm.classList.toggle('hidden', state.tab !== 'swarm');
    els.panelDiff.classList.toggle('hidden', state.tab !== 'diff');
    if (state.tab === 'diff' && (!state.diffData || state.diffData.branch !== state.selectedBranch) && !state.diffLoading) {
      loadDiff(state.selectedBranch);
    }
  }

  function renderAll(data) {
    els.skeleton.classList.add('hidden');
    els.empty.classList.add('hidden');
    els.liveDot.className = 'live-dot ok';
    els.liveDot.title = 'Connected';
    els.repoName.textContent = data.repoName || 'Worktrunk';
    els.repoTag.title = data.repoRoot || 'Git repository';

    els.wtBadge.textContent = String((data.worktrees || []).length);
    els.wtBadge.classList.remove('hidden');

    if (data.swarm?.members?.length) {
      els.swarmBadge.textContent = String(data.swarm.members.length);
      els.swarmBadge.classList.remove('hidden');
    } else {
      els.swarmBadge.classList.add('hidden');
    }

    renderWorktreesPanel(data);
    renderSwarmPanel(data);
    renderDiffPanel(data);
    syncTabsUI();
  }

  function showEmpty(title, subtitle) {
    els.skeleton.classList.add('hidden');
    els.panelWorktrees.classList.add('hidden');
    els.panelSwarm.classList.add('hidden');
    els.panelDiff.classList.add('hidden');
    els.wtBadge.classList.add('hidden');
    els.swarmBadge.classList.add('hidden');
    els.empty.classList.remove('hidden');
    els.empty.innerHTML = `<div class="empty-title">${esc(title)}</div><p class="empty-sub">${esc(subtitle)}</p>`;
  }

  async function refresh(force = false) {
    if (document.hidden && !force) return;
    if (state.inFlight) return;
    const convId = currentConvId();
    if (convId !== state.lastConvId) {
      state.lastConvId = convId;
      state.etag = '';
    }
    state.inFlight = true;
    try {
      const qs = new URLSearchParams({ conversationId: convId });
      if (state.workspaces.length > 0) qs.set('workspaces', state.workspaces.join('|'));
      if (state.etag && !force) qs.set('etag', state.etag);

      const data = await apiFetch(`/api/state?${qs}`);
      if (data.unchanged) {
        els.liveDot.className = 'live-dot ok';
        return;
      }
      if (data.status === 'no-repo') {
        state.data = data;
        state.etag = data.etag || '';
        els.liveDot.className = 'live-dot warn';
        els.repoName.textContent = 'No repository';
        showEmpty('No Git repository in active workspace', 'Open a Git workspace to view Worktrunk worktrees, branch diffs, and Swarm worker bindings.');
        return;
      }
      if (data.status === 'no-wt') {
        state.data = data;
        state.etag = '';
        els.liveDot.className = 'live-dot err';
        els.repoName.textContent = data.repoName || 'Worktrunk';
        showEmpty('Worktrunk CLI not found', 'Install git-wt (Windows) or wt (macOS/Linux) from worktrunk.dev to enable live worktree monitoring.');
        return;
      }
      if (data.status !== 'ok') {
        state.etag = '';
        els.liveDot.className = 'live-dot err';
        showEmpty('Unable to inspect worktrees', data.message || 'Unknown error');
        return;
      }

      state.etag = data.etag || '';
      state.data = data;
      renderAll(data);
    } catch {
      els.liveDot.className = 'live-dot warn';
    } finally {
      state.inFlight = false;
    }
  }

  els.tabs.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.getAttribute('data-tab') || 'worktrees';
      syncTabsUI();
    });
  });

  els.refreshBtn.addEventListener('click', () => refresh(true));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });

  async function boot() {
    if (window.sidecar?.getWorkspaceUris) {
      try {
        const uris = await window.sidecar.getWorkspaceUris();
        state.workspaces = Array.isArray(uris) ? uris.filter(Boolean) : [];
      } catch {
        // ignore
      }
      if (window.sidecar.onWorkspaceChange) {
        window.sidecar.onWorkspaceChange((next) => {
          const arr = Array.isArray(next) ? next.filter(Boolean) : [];
          if (arr.join('|') !== state.workspaces.join('|')) {
            state.workspaces = arr;
            state.etag = '';
            state.diffData = null;
            refresh(true);
          }
        });
      }
    }
    refresh(true);
    setInterval(() => refresh(false), POLL_MS);
  }

  boot();
})();
