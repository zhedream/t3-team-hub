const TOKEN_KEY = 't3_team_hub_token';

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  authRole: 'readwrite',
  view: 'overview',
  selectedTeam: null,
  info: null,
};

// Support one-click open with ?token=... and immediately remove from URL bar
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('token')) {
  state.token = urlParams.get('token');
  localStorage.setItem(TOKEN_KEY, state.token);
  urlParams.delete('token');
  const nextUrl = `${window.location.pathname}${urlParams.toString() ? '?' + urlParams.toString() : ''}`;
  window.history.replaceState({}, '', nextUrl);
}

const elAuthOverlay = document.getElementById('auth-overlay');
const elAuthForm = document.getElementById('auth-form');
const elTokenInput = document.getElementById('token-input');
const elAuthError = document.getElementById('auth-error');
const elAuthBadge = document.getElementById('auth-badge');
const elSidebarTeams = document.getElementById('sidebar-teams');
const elMain = document.getElementById('main-content');
const elModalBackdrop = document.getElementById('modal-backdrop');
const elModalTitle = document.getElementById('modal-title');
const elModalBody = document.getElementById('modal-body');
const elSearch = document.getElementById('global-search');

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toast(msg) {
  const div = document.createElement('div');
  div.className = 'toast';
  div.textContent = msg;
  document.body.appendChild(div);
  setTimeout(() => div.remove(), 2600);
}

function renderMarkdownLite(md) {
  const safe = esc(md || '');
  const lines = safe.split(/\r?\n/);
  let html = '';
  let inCode = false;
  for (const line of lines) {
    if (line.startsWith('```')) {
      html += inCode ? '</code></pre>' : '<pre><code>';
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      html += line + '\n';
      continue;
    }
    if (/^###\s+/.test(line)) html += `<h3>${inlineMd(line.slice(4))}</h3>`;
    else if (/^##\s+/.test(line)) html += `<h2>${inlineMd(line.slice(3))}</h2>`;
    else if (/^#\s+/.test(line)) html += `<h1>${inlineMd(line.slice(2))}</h1>`;
    else if (/^[-*]\s+/.test(line)) html += `<div style="padding-left:14px">• ${inlineMd(line.slice(2))}</div>`;
    else if (line.trim() === '---') html += '<hr style="border:none;border-top:1px solid var(--border);margin:12px 0">';
    else if (line.trim() === '') html += '<div style="height:8px"></div>';
    else html += `<div>${inlineMd(line)}</div>`;
  }
  if (inCode) html += '</code></pre>';
  return `<div class="md-view">${html}</div>`;
}

function inlineMd(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function statusPill(status) {
  const map = {
    open: 'pill-yellow',
    acked: 'pill-blue',
    resolved: 'pill-green',
    closed: 'pill-muted',
    active: 'pill-green',
    standby: 'pill-blue',
    retired: 'pill-muted',
    merged: 'pill-purple',
    pass: 'pill-green',
    changes_requested: 'pill-yellow',
    blocked: 'pill-red',
    todo: 'pill-muted',
    in_progress: 'pill-blue',
    review: 'pill-yellow',
    done: 'pill-green',
  };
  return `<span class="pill ${map[status] || 'pill-muted'}">${esc(status)}</span>`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${state.token}`,
      ...(opts.body && !(opts.body instanceof File) ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (res.status === 401) {
    showAuth('Token 无效或已过期，请重新输入');
    throw new Error('UNAUTHORIZED');
  }
  if (!res.ok) {
    throw new Error(data.message || `HTTP ${res.status}`);
  }
  return data;
}

function showAuth(errorMsg = '') {
  elAuthOverlay.classList.remove('hidden');
  if (errorMsg) {
    elAuthError.textContent = errorMsg;
    elAuthError.classList.remove('hidden');
  } else {
    elAuthError.classList.add('hidden');
  }
  elTokenInput.focus();
}

function hideAuth() {
  elAuthOverlay.classList.add('hidden');
}

function openModal(title, html) {
  elModalTitle.textContent = title;
  elModalBody.innerHTML = html;
  elModalBackdrop.classList.remove('hidden');
}

function closeModal() {
  elModalBackdrop.classList.add('hidden');
}

document.getElementById('modal-close').addEventListener('click', closeModal);
elModalBackdrop.addEventListener('click', (e) => {
  if (e.target === elModalBackdrop) closeModal();
});

document.getElementById('btn-refresh').addEventListener('click', () => loadCurrentView());
document.getElementById('btn-logout').addEventListener('click', () => {
  localStorage.removeItem(TOKEN_KEY);
  state.token = '';
  showAuth('');
});

elAuthForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const tok = elTokenInput.value.trim();
  if (!tok) return;
  state.token = tok;
  localStorage.setItem(TOKEN_KEY, tok);
  try {
    await bootstrap();
    hideAuth();
  } catch (err) {
    if (err.message !== 'UNAUTHORIZED') showAuth(err.message);
  }
});

document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.view = btn.dataset.view;
    state.selectedTeam = null;
    updateNavActive();
    loadCurrentView();
  });
});

elSearch.addEventListener('keydown', async (e) => {
  if (e.key === 'Enter') {
    const q = elSearch.value.trim();
    if (!q) return;
    await renderSearchResults(q);
  }
});

function updateNavActive() {
  document.querySelectorAll('.nav-item').forEach((el) => {
    const isTeam = Boolean(el.dataset.team);
    const active = isTeam
      ? state.view === 'team' && state.selectedTeam === el.dataset.team
      : el.dataset.view === state.view;
    el.classList.toggle('active', active);
  });
}

async function bootstrap() {
  const info = await api('/api/v1/info');
  state.info = info;
  state.authRole = info.authRole || 'readwrite';
  elAuthBadge.textContent = state.authRole === 'readonly' ? '只读连接' : '已连接 (读写)';
  elAuthBadge.className = `pill ${state.authRole === 'readonly' ? 'pill-yellow' : 'pill-green'}`;
  renderSidebarTeams(info.teams || []);
  await loadCurrentView();
}

function renderSidebarTeams(teams) {
  if (!teams.length) {
    elSidebarTeams.innerHTML = '<div class="muted" style="padding:8px 10px;font-size:12px">暂无活跃小队</div>';
    return;
  }
  elSidebarTeams.innerHTML = teams
    .map(
      (t) =>
        `<button class="nav-item ${state.view === 'team' && state.selectedTeam === t.slug ? 'active' : ''}" data-team="${esc(t.slug)}">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.slug)}</span>
          <span class="pill pill-muted">${t.mode === 'pair' ? '二人' : '完整'}</span>
        </button>`,
    )
    .join('');
  elSidebarTeams.querySelectorAll('.nav-item[data-team]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = 'team';
      state.selectedTeam = btn.dataset.team;
      updateNavActive();
      loadCurrentView();
    });
  });
}

async function loadCurrentView() {
  try {
    const info = await api('/api/v1/info');
    state.info = info;
    renderSidebarTeams(info.teams || []);

    if (state.view === 'overview') return renderOverview(info);
    if (state.view === 'team' && state.selectedTeam) return await renderTeamView(state.selectedTeam);
    if (state.view === 'handoffs') return await renderAllHandoffs();
    if (state.view === 'timeline') return await renderTimeline();
    if (state.view === 'global-docs') return await renderGlobalDocs();
    if (state.view === 'leases') return await renderLeasesAndAssets();
    if (state.view === 'oauth') return await renderOAuthPanel();
  } catch (err) {
    if (err.message !== 'UNAUTHORIZED') {
      elMain.innerHTML = `<div class="card"><div class="error-text">加载失败：${esc(err.message)}</div></div>`;
    }
  }
}

function renderOverview(info) {
  const c = info.counts;
  elMain.innerHTML = `
    <div class="page-header">
      <h2>全局总览</h2>
      <span class="mono muted">${esc(info.baseUrl)}/mcp</span>
    </div>
    <div class="stats-grid">
      <div class="stat-card"><div class="stat-label">登记项目</div><div class="stat-value">${c.projects}</div></div>
      <div class="stat-card"><div class="stat-label">活跃小队</div><div class="stat-value">${c.activeTeams}</div></div>
      <div class="stat-card"><div class="stat-label">未闭环交接单</div><div class="stat-value">${c.openHandoffs}</div></div>
      <div class="stat-card"><div class="stat-label">累计交接单</div><div class="stat-value">${c.totalHandoffs}</div></div>
      <div class="stat-card"><div class="stat-label">中心文档</div><div class="stat-value">${c.docs}</div></div>
      <div class="stat-card"><div class="stat-label">附件 / 写租约</div><div class="stat-value">${c.assets} / ${c.branchLeases}</div></div>
    </div>

    <div class="card">
      <div class="card-header"><h3>项目清单</h3></div>
      ${
        info.projects.length === 0
          ? '<div class="muted">暂无项目。Agent 使用 project_upsert 或 CLI import-local 导入后会显示在这里。</div>'
          : `<table class="table">
              <thead><tr><th>Slug</th><th>名称</th><th>默认分支</th><th>简介</th><th>更新时间</th></tr></thead>
              <tbody>
                ${info.projects
                  .map(
                    (p) => `<tr>
                      <td class="mono">${esc(p.slug)}</td>
                      <td><strong>${esc(p.name)}</strong></td>
                      <td class="mono">${esc(p.defaultBranch)}</td>
                      <td class="muted">${esc(p.description || p.repoHint || '-')}</td>
                      <td class="muted">${fmtTime(p.updatedAt)}</td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>`
      }
    </div>

    <div class="card">
      <div class="card-header"><h3>活跃小队</h3></div>
      ${
        info.teams.length === 0
          ? '<div class="muted">暂无活跃小队。</div>'
          : `<table class="table">
              <thead><tr><th>Team Slug</th><th>名称</th><th>模式</th><th>关联项目</th><th>默认分支</th></tr></thead>
              <tbody>
                ${info.teams
                  .map(
                    (t) => `<tr class="clickable" data-open-team="${esc(t.slug)}">
                      <td class="mono">${esc(t.slug)}</td>
                      <td><strong>${esc(t.name)}</strong></td>
                      <td>${t.mode === 'pair' ? '<span class="pill pill-blue">二人轻量</span>' : '<span class="pill pill-purple">完整团队</span>'}</td>
                      <td class="mono">${esc(t.projectSlugs.join(', ') || '-')}</td>
                      <td class="mono">${esc(t.defaultBranch || '-')}</td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>`
      }
    </div>
  `;
  elMain.querySelectorAll('[data-open-team]').forEach((tr) => {
    tr.addEventListener('click', () => {
      state.view = 'team';
      state.selectedTeam = tr.dataset.openTeam;
      updateNavActive();
      loadCurrentView();
    });
  });
}

async function renderTeamView(slug) {
  const detail = await api(`/api/v1/teams/detail?slug=${encodeURIComponent(slug)}`);
  const { team, permanentRoles, ephemeralRoles, archivedRoles, branchLeases, docs, ruleAcks, openHandoffs, board } = detail;

  const renderRoleRow = (r) => {
    const b = r.currentBinding;
    return `<tr>
      <td><strong>${esc(r.roleKey)}</strong> <div class="muted" style="font-size:12px">${esc(r.displayName)}</div></td>
      <td>${statusPill(r.status)}${r.replacedByRole ? `<div class="muted" style="font-size:11px">→ ${esc(r.replacedByRole)}</div>` : ''}${r.sponsoredBy ? `<div class="muted" style="font-size:11px">by ${esc(r.sponsoredBy)}</div>` : ''}</td>
      <td class="mono">${b ? `${esc(b.deviceLabel || b.environmentId || '-')}<br/><span class="muted">${esc(b.branch || '-')}</span>` : '-'}</td>
      <td class="mono">${b?.threadId ? `<span title="${esc(b.threadId)}">${esc(b.threadId.slice(0, 22))}${b.threadId.length > 22 ? '…' : ''}</span>${b.threadLink ? `<br/><button class="btn btn-sm" data-copy="${esc(b.threadLink)}">复制 Link</button>` : ''}` : '-'}</td>
      <td class="mono" style="font-size:12px">${esc(b?.modelConfig || '-')}</td>
      <td class="muted" style="font-size:12px">${esc(r.writableScope || b?.workspacePath || '-')}</td>
    </tr>`;
  };

  elMain.innerHTML = `
    <div class="page-header">
      <div>
        <h2>${esc(team.name)} <span class="mono muted" style="font-size:14px">(${esc(team.slug)})</span></h2>
        <div class="muted" style="font-size:12px">URI: <code class="mono">${esc(detail.uri)}</code> · 项目: ${esc(team.projectSlugs.join(', ') || '-')} · 分支: ${esc(team.defaultBranch || '-')}</div>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn" id="btn-binding-history">换班历史</button>
        ${state.authRole === 'readwrite' ? '<button class="btn btn-primary" id="btn-new-team-doc">新建/编辑文档</button>' : ''}
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h3>正式岗位成员 (${permanentRoles.length})</h3></div>
      ${
        permanentRoles.length === 0
          ? '<div class="muted">尚未登记正式岗位。</div>'
          : `<table class="table">
              <thead><tr><th>岗位</th><th>状态</th><th>设备 / 分支</th><th>执勤会话</th><th>模型配置</th><th>工作范围</th></tr></thead>
              <tbody>${permanentRoles.map(renderRoleRow).join('')}</tbody>
            </table>`
      }
      ${
        ephemeralRoles.length > 0
          ? `<details style="margin-top:14px"><summary style="cursor:pointer;color:var(--muted)">临时协作者 (${ephemeralRoles.length})</summary>
              <table class="table" style="margin-top:8px"><tbody>${ephemeralRoles.map(renderRoleRow).join('')}</tbody></table>
            </details>`
          : ''
      }
      ${
        archivedRoles.length > 0
          ? `<details style="margin-top:10px"><summary style="cursor:pointer;color:var(--muted)">已合并/已退休岗位 (${archivedRoles.length})</summary>
              <table class="table" style="margin-top:8px"><tbody>${archivedRoles.map(renderRoleRow).join('')}</tbody></table>
            </details>`
          : ''
      }
    </div>

    <div class="card">
      <div class="card-header"><h3>未闭环交接单 (${openHandoffs.length})</h3></div>
      ${renderHandoffTable(openHandoffs)}
    </div>

    <div class="card">
      <div class="card-header"><h3>团队与项目文档</h3></div>
      ${renderDocTable([...docs.team, ...docs.project])}
      ${
        ruleAcks.length > 0
          ? `<div style="margin-top:12px;font-size:12px" class="muted"><strong>规则已读回执：</strong> ${ruleAcks
              .map((a) => `${esc(a.roleKey)}@${esc(a.docUri)} v${a.ackedVersion}${a.stale ? ' <span class="pill pill-red">需重读</span>' : ' <span class="pill pill-green">最新</span>'}`)
              .join(' · ')}</div>`
          : ''
      }
    </div>

    <div class="card">
      <div class="card-header"><h3>看板任务 (${board.items.length}) & 文件锁 (${board.fileClaims.length}) & 分支租约 (${branchLeases.length})</h3></div>
      ${
        board.items.length > 0
          ? `<table class="table">
              <thead><tr><th>ID</th><th>标题</th><th>状态</th><th>负责人</th><th>版本</th></tr></thead>
              <tbody>${board.items
                .map((i) => `<tr><td class="mono">${esc(i.id)}</td><td>${esc(i.title)}</td><td>${statusPill(i.status)}</td><td class="mono">${esc(i.assigneeRole || '-')}</td><td class="mono">v${i.version}</td></tr>`)
                .join('')}</tbody>
            </table>`
          : '<div class="muted" style="margin-bottom:8px">暂无看板任务。</div>'
      }
      ${
        board.fileClaims.length > 0
          ? `<div style="margin-top:10px"><strong>共享文件认领：</strong>${board.fileClaims
              .map((c) => `<span class="pill pill-yellow" style="margin:4px">${esc(c.projectSlug)}/${esc(c.filePath)} (${esc(c.ownerRole)})</span>`)
              .join('')}</div>`
          : ''
      }
      ${
        branchLeases.length > 0
          ? `<div style="margin-top:10px"><strong>分支活跃写租约：</strong>${branchLeases
              .map((l) => `<span class="pill pill-blue" style="margin:4px">${esc(l.projectSlug)}:${esc(l.branch)} → ${esc(l.deviceLabel || l.environmentId || l.teamSlug)} (${esc(l.headCommit || 'no-sha')})</span>`)
              .join('')}</div>`
          : ''
      }
    </div>
  `;

  bindCommonInteractions(elMain);
  document.getElementById('btn-binding-history')?.addEventListener('click', async () => {
    const res = await api(`/api/v1/members/history?teamSlug=${encodeURIComponent(slug)}`);
    openModal(
      `岗位换班历史 · ${slug}`,
      res.history.length === 0
        ? '<div class="muted">暂无绑定历史</div>'
        : `<table class="table">
            <thead><tr><th>岗位</th><th>状态</th><th>设备</th><th>Thread ID</th><th>分支</th><th>交接单</th><th>绑定时间</th></tr></thead>
            <tbody>${res.history
              .map(
                (b) => `<tr>
                  <td class="mono">${esc(b.roleKey)}</td>
                  <td>${statusPill(b.status)}</td>
                  <td>${esc(b.deviceLabel || b.environmentId || '-')}</td>
                  <td class="mono">${esc(b.threadId || '-')}</td>
                  <td class="mono">${esc(b.branch || '-')}</td>
                  <td class="mono">${esc(b.rotatedFromHandoffId || '-')}</td>
                  <td class="muted">${fmtTime(b.boundAt)}</td>
                </tr>`,
              )
              .join('')}</tbody>
          </table>`,
    );
  });

  document.getElementById('btn-new-team-doc')?.addEventListener('click', () => {
    openDocEditorModal({ scope: 'team', scopeKey: slug, docKey: 'decisions/main', title: '决策记录', content: '# 决策记录\n\n' });
  });
}

function renderHandoffTable(items) {
  if (!items || items.length === 0) {
    return '<div class="muted">暂无交接单。</div>';
  }
  return `<table class="table">
    <thead><tr><th>ID / 轮次</th><th>类型</th><th>状态 / 结论</th><th>流向</th><th>摘要</th><th>时间</th></tr></thead>
    <tbody>
      ${items
        .map(
          (h) => `<tr class="clickable" data-open-handoff="${esc(h.id)}">
            <td class="mono"><strong>${esc(h.id)}</strong>${h.round > 1 ? ` <span class="pill pill-muted">R${h.round}</span>` : ''}</td>
            <td><span class="pill pill-blue">${esc(h.type)}</span></td>
            <td>${statusPill(h.status)} ${h.verdict ? statusPill(h.verdict) : ''}</td>
            <td class="mono" style="font-size:12px">${esc(h.fromTeamSlug || 'guest')}/${esc(h.fromRoleKey)} → ${esc(h.toTeamSlug)}/${esc(h.toRoleKey)}</td>
            <td>${esc(h.summary)}${h.assetIds?.length ? ` <span class="pill pill-purple">📎${h.assetIds.length}</span>` : ''}</td>
            <td class="muted" style="white-space:nowrap">${fmtTime(h.createdAt)}</td>
          </tr>`,
        )
        .join('')}
    </tbody>
  </table>`;
}

function renderDocTable(docs) {
  if (!docs || docs.length === 0) {
    return '<div class="muted">暂无文档。</div>';
  }
  return `<table class="table">
    <thead><tr><th>作用域</th><th>URI / Key</th><th>标题</th><th>版本</th><th>大小</th><th>更新</th></tr></thead>
    <tbody>
      ${docs
        .map(
          (d) => `<tr class="clickable" data-open-doc-uri="${esc(d.uri)}">
            <td><span class="pill pill-muted">${esc(d.scope)}</span></td>
            <td class="mono" style="font-size:12px">${esc(d.docKey)}</td>
            <td><strong>${esc(d.title)}</strong><div class="muted" style="font-size:12px">${esc(d.summary)}</div></td>
            <td class="mono">v${d.version}</td>
            <td class="mono muted">${fmtSize(d.sizeBytes)}</td>
            <td class="muted" style="white-space:nowrap">${fmtTime(d.updatedAt)}</td>
          </tr>`,
        )
        .join('')}
    </tbody>
  </table>`;
}

async function renderAllHandoffs(filterStatus = '') {
  const query = filterStatus ? `?status=${encodeURIComponent(filterStatus)}&limit=100` : '?limit=100';
  const res = await api(`/api/v1/handoffs${query}`);
  elMain.innerHTML = `
    <div class="page-header">
      <h2>全部交接单</h2>
      <div class="filters-row" style="margin:0">
        <button class="btn btn-sm ${filterStatus === '' ? 'btn-primary' : ''}" data-hf="">全部</button>
        <button class="btn btn-sm ${filterStatus === 'open,acked' ? 'btn-primary' : ''}" data-hf="open,acked">未闭环</button>
        <button class="btn btn-sm ${filterStatus === 'resolved,closed' ? 'btn-primary' : ''}" data-hf="resolved,closed">已闭环</button>
      </div>
    </div>
    <div class="card">${renderHandoffTable(res.handoffs)}</div>
  `;
  elMain.querySelectorAll('[data-hf]').forEach((btn) => {
    btn.addEventListener('click', () => renderAllHandoffs(btn.dataset.hf));
  });
  bindCommonInteractions(elMain);
}

async function renderTimeline(fromVal, untilVal) {
  const today = new Date();
  const weekAgo = new Date(Date.now() - 7 * 86400 * 1000);
  const from = fromVal ?? weekAgo.toISOString().slice(0, 10);
  const until = untilVal ?? today.toISOString().slice(0, 10);
  const data = await api(`/api/v1/timeline?from=${encodeURIComponent(from)}&until=${encodeURIComponent(until)}`);

  const mdExport = data.byProject
    .map((group) => {
      const lines = [`### ${group.projectSlug}`];
      for (const h of group.handoffs) {
        lines.push(`- [${h.type}/${h.status}] ${h.summary} (${h.id})`);
      }
      for (const d of group.docUpdates) {
        lines.push(`- [文档:${d.kind}] ${d.title} (${d.uri} v${d.version})`);
      }
      return lines.join('\n');
    })
    .join('\n\n');

  elMain.innerHTML = `
    <div class="page-header">
      <h2>跨项目周报时间线</h2>
      <div class="filters-row" style="margin:0">
        <input type="date" id="tl-from" value="${esc(from)}" />
        <span class="muted">至</span>
        <input type="date" id="tl-until" value="${esc(until)}" />
        <button class="btn btn-primary btn-sm" id="tl-go">查询</button>
        <button class="btn btn-sm" id="tl-copy">复制 Markdown 汇总</button>
      </div>
    </div>
    <div class="stats-grid">
      <div class="stat-card"><div class="stat-label">期间交接单</div><div class="stat-value">${data.totals.handoffs}</div></div>
      <div class="stat-card"><div class="stat-label">已闭环</div><div class="stat-value">${data.totals.closedOrResolved}</div></div>
      <div class="stat-card"><div class="stat-label">进行中</div><div class="stat-value">${data.totals.openOrAcked}</div></div>
      <div class="stat-card"><div class="stat-label">决策/知识更新</div><div class="stat-value">${data.totals.docUpdates}</div></div>
    </div>
    ${
      data.byProject.length === 0
        ? '<div class="card"><div class="muted">该时间段内暂无记录。</div></div>'
        : data.byProject
            .map(
              (g) => `<div class="card">
                <div class="card-header"><h3>项目：${esc(g.projectSlug)}</h3><span class="muted">${g.handoffs.length} 单 · ${g.docUpdates.length} 文档更新</span></div>
                ${renderHandoffTable(g.handoffs)}
                ${g.docUpdates.length > 0 ? `<div style="margin-top:12px">${renderDocTable(g.docUpdates.map((d) => ({ ...d, sizeBytes: 0 })))}</div>` : ''}
              </div>`,
            )
            .join('')
    }
  `;

  document.getElementById('tl-go')?.addEventListener('click', () => {
    renderTimeline(document.getElementById('tl-from').value, document.getElementById('tl-until').value);
  });
  document.getElementById('tl-copy')?.addEventListener('click', async () => {
    await navigator.clipboard.writeText(mdExport || '暂无记录');
    toast('已复制跨项目 Markdown 周报草稿');
  });
  bindCommonInteractions(elMain);
}

async function renderGlobalDocs() {
  const res = await api('/api/v1/docs?scope=global');
  elMain.innerHTML = `
    <div class="page-header">
      <h2>全局规则 & 岗位模板</h2>
      ${state.authRole === 'readwrite' ? '<button class="btn btn-primary" id="btn-new-global-doc">新建全局文档</button>' : ''}
    </div>
    <div class="card">${renderDocTable(res.docs)}</div>
  `;
  document.getElementById('btn-new-global-doc')?.addEventListener('click', () => {
    openDocEditorModal({ scope: 'global', scopeKey: 'global', docKey: 'knowledge/new-note', title: '新全局知识', content: '# 标题\n\n' });
  });
  bindCommonInteractions(elMain);
}

async function renderLeasesAndAssets() {
  const [leasesRes, assetsRes] = await Promise.all([api('/api/v1/leases'), api('/api/v1/assets')]);
  elMain.innerHTML = `
    <div class="page-header">
      <h2>分支活跃写租约 & 中心附件</h2>
      ${state.authRole === 'readwrite' ? '<label class="btn btn-primary" style="cursor:pointer">上传附件<input id="asset-upload-input" type="file" style="display:none" /></label>' : ''}
    </div>
    <div class="card">
      <div class="card-header"><h3>分支单活跃写租约 (${leasesRes.leases.length})</h3></div>
      ${
        leasesRes.leases.length === 0
          ? '<div class="muted">当前无活跃分支写租约。</div>'
          : `<table class="table">
              <thead><tr><th>项目 : 分支</th><th>持有小队 / 岗位</th><th>设备 / 目录</th><th>最后 Commit</th><th>更新时间</th></tr></thead>
              <tbody>${leasesRes.leases
                .map(
                  (l) => `<tr>
                    <td class="mono"><strong>${esc(l.projectSlug)}:${esc(l.branch)}</strong></td>
                    <td class="mono">${esc(l.teamSlug)}/${esc(l.roleKey)}</td>
                    <td class="mono" style="font-size:12px">${esc(l.deviceLabel || l.environmentId || '-')}<br/><span class="muted">${esc(l.workspacePath || '-')}</span></td>
                    <td class="mono">${esc(l.headCommit || '-')}</td>
                    <td class="muted">${fmtTime(l.updatedAt)}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table>`
      }
    </div>
    <div class="card">
      <div class="card-header"><h3>中心附件库 (${assetsRes.assets.length})</h3></div>
      ${
        assetsRes.assets.length === 0
          ? '<div class="muted">暂无附件。可通过 Web 上传或 CLI teamhub upload 上传大文件与截图。</div>'
          : `<table class="table">
              <thead><tr><th>ID</th><th>文件名</th><th>类型 / 大小</th><th>关联</th><th>摘要</th><th>操作</th></tr></thead>
              <tbody>${assetsRes.assets
                .map(
                  (a) => `<tr>
                    <td class="mono">${esc(a.id)}</td>
                    <td><strong>${esc(a.filename)}</strong></td>
                    <td class="mono muted">${esc(a.mimeType)} · ${fmtSize(a.sizeBytes)}</td>
                    <td class="mono">${esc(a.handoffId || a.projectSlug || '-')}</td>
                    <td class="muted">${esc(a.summary || '-')}</td>
                    <td><button class="btn btn-sm" data-preview-asset="${esc(a.id)}">预览 / 下载</button></td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table>`
      }
    </div>
  `;

  document.getElementById('asset-upload-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const summary = window.prompt('附件简短摘要（可选）：', file.name) || '';
    const res = await fetch('/api/v1/assets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state.token}`,
        'Content-Type': file.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
        'X-Summary': encodeURIComponent(summary),
      },
      body: file,
    });
    if (!res.ok) {
      toast('上传失败');
      return;
    }
    const data = await res.json();
    toast(`上传成功：${data.asset.id} (${data.asset.filename})`);
    await renderLeasesAndAssets();
  });

  bindCommonInteractions(elMain);
}

async function renderOAuthPanel() {
  const data = await api('/api/v1/oauth/clients');
  elMain.innerHTML = `
    <div class="page-header">
      <h2>OAuth 2.1 授权管理</h2>
      <span class="mono muted">双模式：静态 Bearer Token + MCP OAuth 2.1 (PKCE + DCR)</span>
    </div>
    <div class="card">
      <div class="card-header"><h3>已授权会话 (${data.sessions.length})</h3></div>
      ${
        data.sessions.length === 0
          ? '<div class="muted">暂无 OAuth 授权会话。MCP 客户端只填 URL（不填 Header）发起连接时会自动弹出浏览器批准授权。</div>'
          : `<table class="table">
              <thead><tr><th>客户端</th><th>权限</th><th>状态</th><th>最后使用</th><th>刷新票据有效期</th><th>操作</th></tr></thead>
              <tbody>${data.sessions
                .map(
                  (s) => `<tr>
                    <td><strong>${esc(s.clientName || s.clientId)}</strong><div class="mono muted" style="font-size:11px">${esc(s.clientId)}</div></td>
                    <td><span class="pill ${s.scope === 'readonly' ? 'pill-yellow' : 'pill-green'}">${esc(s.scope)}</span></td>
                    <td>${s.revoked ? '<span class="pill pill-muted">已撤销</span>' : '<span class="pill pill-green">活跃</span>'}</td>
                    <td class="muted">${fmtTime(s.lastUsedAt)}</td>
                    <td class="muted">${fmtTime(s.refreshExpiresAt)}</td>
                    <td>${!s.revoked && state.authRole === 'readwrite' ? `<button class="btn btn-sm" data-revoke-family="${esc(s.familyId)}">撤销授权</button>` : '-'}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table>`
      }
    </div>
    <div class="card">
      <div class="card-header"><h3>动态注册客户端 (${data.clients.length})</h3></div>
      ${
        data.clients.length === 0
          ? '<div class="muted">尚无动态注册的客户端。</div>'
          : `<table class="table">
              <thead><tr><th>名称</th><th>Client ID</th><th>认证方式</th><th>回调地址</th><th>注册时间</th></tr></thead>
              <tbody>${data.clients
                .map(
                  (c) => `<tr>
                    <td><strong>${esc(c.clientName)}</strong></td>
                    <td class="mono">${esc(c.clientId)}</td>
                    <td class="mono">${esc(c.tokenEndpointAuthMethod)}</td>
                    <td class="mono" style="font-size:12px">${esc(c.redirectUris.join(', '))}</td>
                    <td class="muted">${fmtTime(c.createdAt)}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table>`
      }
    </div>
  `;

  elMain.querySelectorAll('[data-revoke-family]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/v1/oauth/revoke-family', {
        method: 'POST',
        body: JSON.stringify({ familyId: btn.dataset.revokeFamily }),
      });
      toast('已撤销该 OAuth 会话授权');
      await renderOAuthPanel();
    });
  });
}

async function renderSearchResults(q) {
  const res = await api(`/api/v1/search?q=${encodeURIComponent(q)}`);
  elMain.innerHTML = `
    <div class="page-header">
      <h2>搜索结果：${esc(q)}</h2>
      <span class="muted">共命中 ${res.results.length} 条</span>
    </div>
    <div class="card">
      ${
        res.results.length === 0
          ? '<div class="muted">未找到匹配内容。</div>'
          : `<table class="table">
              <thead><tr><th>类型</th><th>URI</th><th>标题 / 摘要</th><th>命中片段</th></tr></thead>
              <tbody>${res.results
                .map(
                  (r) => `<tr class="clickable" ${r.entityType === 'handoff' ? `data-open-handoff="${esc(r.entityId)}"` : `data-open-doc-uri="${esc(r.uri)}"`}>
                    <td><span class="pill ${r.entityType === 'handoff' ? 'pill-blue' : 'pill-purple'}">${esc(r.entityType)}</span></td>
                    <td class="mono" style="font-size:12px">${esc(r.uri)}</td>
                    <td><strong>${esc(r.title)}</strong></td>
                    <td class="muted" style="font-size:12px">${esc(r.snippet)}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table>`
      }
    </div>
  `;
  bindCommonInteractions(elMain);
}

function bindCommonInteractions(root) {
  root.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await navigator.clipboard.writeText(btn.dataset.copy);
      toast('已复制');
    });
  });

  root.querySelectorAll('[data-open-handoff]').forEach((el) => {
    el.addEventListener('click', () => openHandoffModal(el.dataset.openHandoff));
  });

  root.querySelectorAll('[data-open-doc-uri]').forEach((el) => {
    el.addEventListener('click', () => openDocModal(el.dataset.openDocUri));
  });

  root.querySelectorAll('[data-preview-asset]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      openAssetModal(el.dataset.previewAsset);
    });
  });
}

async function openHandoffModal(id) {
  const data = await api(`/api/v1/handoffs/${encodeURIComponent(id)}?includeChain=true&full=true`);
  const h = data.handoff;
  const gitHtml = h.gitRef
    ? `<div class="pill pill-muted" style="margin-bottom:10px">Git: ${esc(h.gitRef.branch || '-')} @ ${esc(h.gitRef.commit || '-')} (${h.gitRef.pushed ? '已 push' : '本地'}) ${esc(h.gitRef.dirtyNote || '')}</div>`
    : '';
  const chainHtml =
    data.chain && data.chain.length > 1
      ? `<div style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap;align-items:center"><span class="muted" style="font-size:12px">审查/交接链：</span>${data.chain
          .map(
            (c) =>
              `<button class="btn btn-sm ${c.id === h.id ? 'btn-primary' : ''}" data-open-handoff="${esc(c.id)}">R${c.round} ${esc(c.id)} (${esc(c.type)})</button>`,
          )
          .join('')}</div>`
      : '';
  const assetsHtml =
    data.assets && data.assets.length > 0
      ? `<div style="margin-top:14px;border-top:1px solid var(--border);padding-top:12px">
          <strong>附件 (${data.assets.length})</strong>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
            ${data.assets
              .map(
                (a) => `<div style="display:flex;align-items:center;justify-content:space-between;background:var(--bg);padding:8px 12px;border-radius:8px;border:1px solid var(--border)">
                  <div><span class="mono">${esc(a.id)}</span> <strong>${esc(a.filename)}</strong> <span class="muted">(${fmtSize(a.sizeBytes)})</span> ${esc(a.summary)}</div>
                  <div style="display:flex;gap:6px">
                    <button class="btn btn-sm" data-preview-asset="${esc(a.id)}">预览</button>
                    <a class="btn btn-sm btn-primary" href="${esc(a.downloadUrl)}" target="_blank" rel="noopener">下载</a>
                  </div>
                </div>`,
              )
              .join('')}
          </div>
        </div>`
      : '';

  openModal(
    `${h.id} · ${h.title}`,
    `
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
        <span class="pill pill-blue">${esc(h.type)}</span>
        ${statusPill(h.status)}
        ${h.verdict ? statusPill(h.verdict) : ''}
        <span class="mono muted">${esc(h.uri)}</span>
        <span class="mono muted">${esc(h.fromTeamSlug || 'guest')}/${esc(h.fromRoleKey)} → ${esc(h.toTeamSlug)}/${esc(h.toRoleKey)}</span>
      </div>
      ${gitHtml}
      ${chainHtml}
      <div class="card" style="background:var(--bg)">${renderMarkdownLite(data.view.content || '')}</div>
      ${h.resolutionNote ? `<div class="muted" style="margin-top:8px"><strong>收口备注：</strong>${esc(h.resolutionNote)}</div>` : ''}
      ${assetsHtml}
    `,
  );
  bindCommonInteractions(elModalBody);
}

async function openDocModal(uri) {
  const data = await api(`/api/v1/docs/read?uri=${encodeURIComponent(uri)}&full=true&inheritGlobal=false`);
  const d = data.doc;
  openModal(
    `${d.title} (v${d.version})`,
    `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:8px;flex-wrap:wrap">
        <div class="mono muted">${esc(d.uri)} · ${fmtSize(d.sizeBytes)} · 更新人: ${esc(d.updatedByRole)} · ${fmtTime(d.updatedAt)}</div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-sm" id="btn-doc-versions">历史版本</button>
          ${state.authRole === 'readwrite' ? '<button class="btn btn-sm btn-primary" id="btn-doc-edit">在线编辑</button>' : ''}
        </div>
      </div>
      <div class="card" style="background:var(--bg)">${renderMarkdownLite(data.view.content || '')}</div>
    `,
  );
  document.getElementById('btn-doc-edit')?.addEventListener('click', () => {
    openDocEditorModal({
      scope: d.scope,
      scopeKey: d.scopeKey,
      docKey: d.docKey,
      title: d.title,
      summary: d.summary,
      content: data.view.content || '',
      expectedVersion: d.version,
    });
  });
  document.getElementById('btn-doc-versions')?.addEventListener('click', async () => {
    const vRes = await api(`/api/v1/docs/versions?docId=${encodeURIComponent(d.id)}`);
    openModal(
      `历史版本 · ${d.uri}`,
      vRes.versions
        .map(
          (v) => `<div class="card"><div class="card-header"><strong>v${v.version} · ${esc(v.title)}</strong><span class="muted">${esc(v.updatedByRole)} · ${fmtTime(v.createdAt)}</span></div><pre>${esc(v.content)}</pre></div>`,
        )
        .join(''),
    );
  });
}

function openDocEditorModal(init) {
  openModal(
    init.expectedVersion ? `编辑文档 (${init.docKey} · v${init.expectedVersion})` : `新建文档 (${init.scope})`,
    `
      <div class="field-row">
        <div><label class="muted">docKey</label><input id="ed-key" value="${esc(init.docKey || '')}" ${init.expectedVersion ? 'readonly' : ''} /></div>
        <div><label class="muted">标题</label><input id="ed-title" value="${esc(init.title || '')}" /></div>
      </div>
      <div style="margin-bottom:10px"><label class="muted">一句话摘要</label><input id="ed-summary" style="width:100%;padding:8px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text)" value="${esc(init.summary || '')}" /></div>
      <textarea id="ed-content" class="editor-textarea">${esc(init.content || '')}</textarea>
      <div style="margin-top:12px;display:flex;justify-content:flex-end;gap:8px">
        <button class="btn" id="ed-cancel">取消</button>
        <button class="btn btn-primary" id="ed-save">保存文档</button>
      </div>
    `,
  );
  document.getElementById('ed-cancel')?.addEventListener('click', closeModal);
  document.getElementById('ed-save')?.addEventListener('click', async () => {
    try {
      await api('/api/v1/docs/put', {
        method: 'POST',
        body: JSON.stringify({
          scope: init.scope,
          scopeKey: init.scopeKey,
          docKey: document.getElementById('ed-key').value.trim(),
          title: document.getElementById('ed-title').value.trim(),
          summary: document.getElementById('ed-summary').value.trim(),
          content: document.getElementById('ed-content').value,
          expectedVersion: init.expectedVersion,
          actor: { roleKey: 'admin', adminOverride: true },
        }),
      });
      toast('文档已保存');
      closeModal();
      await loadCurrentView();
    } catch (err) {
      toast(`保存失败：${err.message}`);
    }
  });
}

async function openAssetModal(id) {
  const data = await api(`/api/v1/assets/${encodeURIComponent(id)}/preview`);
  const { asset, preview, downloadUrl } = data;
  let bodyHtml = '';
  if (asset.mimeType.startsWith('image/')) {
    bodyHtml = `<img class="asset-preview-img" src="${esc(downloadUrl)}" alt="${esc(asset.filename)}" />`;
  } else if (preview.kind === 'csv' && preview.csv) {
    bodyHtml = `
      <div class="muted" style="margin-bottom:8px">估算总行数：${preview.csv.estimatedTotalLines} · 表头 ${preview.csv.headers.length} 列</div>
      <div style="overflow-x:auto"><table class="table">
        <thead><tr>${preview.csv.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${preview.csv.sampleRows.map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>`;
  } else if (preview.kind === 'json' && preview.json) {
    bodyHtml = `<div class="muted">类型: ${esc(preview.json.topLevelType)} ${preview.json.topLevelKeys ? `· Keys: ${esc(preview.json.topLevelKeys.join(', '))}` : ''}</div><pre>${esc(preview.json.sample)}</pre>`;
  } else if (preview.lines) {
    bodyHtml = `<pre>${esc(preview.lines.join('\n'))}</pre>`;
  } else {
    bodyHtml = `<div class="muted">${esc(preview.hint || '二进制文件，请直接下载查看。')}</div>`;
  }

  openModal(
    `附件 ${asset.id} · ${asset.filename}`,
    `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:8px;flex-wrap:wrap">
        <div class="mono muted">${esc(asset.uri)} · ${esc(asset.mimeType)} · ${fmtSize(asset.sizeBytes)}</div>
        <a class="btn btn-primary btn-sm" href="${esc(downloadUrl)}" target="_blank" rel="noopener">下载原始文件（5 分钟签名链接）</a>
      </div>
      ${preview.hint ? `<div class="pill pill-yellow" style="margin-bottom:10px">${esc(preview.hint)}</div>` : ''}
      ${bodyHtml}
    `,
  );
}

if (!state.token) {
  showAuth('');
} else {
  bootstrap().catch(() => {});
}
