const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

let STATE = null;
let lastHash = { accounts: '', posts: '', logs: '', schedules: '', warmupSchedules: '', exitCheck: '', autoReply: '' };
let publishTarget = null;
let uploadedVideo = null;
let scheduleVideo = null;

/* 拖拽排序状态：拖拽期间暂停账号区重渲染，避免 5 秒轮询把 DOM 冲掉 */
let dragging = false;
let dragEl = null;
let dragOriginIds = [];
let dragDropped = false;
let dismissedBatchId = null; // 收起面板后不再弹出，换一批次会自动重新显示

const api = async (url, opts = {}) => {
  const r = await fetch(url, {
    headers: opts.body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body instanceof FormData ? opts.body : (opts.body ? JSON.stringify(opts.body) : undefined)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `请求失败 (${r.status})`);
  return j;
};

const toast = (msg, ms = 2600) => {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), ms);
};

const fmtTime = (ts) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
};
const fmtDay = (ts) => {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const fmtFull = (ts) => {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
/** 本地 datetime-local 输入框需要的格式：2026-11-17T20:30 */
const toLocalInput = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtCountdown = (ts) => {
  const diff = ts - Date.now();
  if (diff <= 0) return '即将执行';
  const m = Math.floor(diff / 60000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟后`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时 ${m % 60} 分后`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时后`;
};
/** 计划里的时分，用来显示「每天 09:00」 */
const fmtHourMin = (ts) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/* ---------------- 渲染 ---------------- */
function renderAccounts(state) {
  if (dragging) return; // 拖拽中不重建卡片
  const grid = $('#accountGrid');
  const empty = $('#accountEmpty');
  const accs = state.accounts;

  empty.style.display = accs.length ? 'none' : 'block';
  $('#accountHint').textContent = accs.length
    ? `${accs.length} 个账号 · ${state.sessions.length} 个浏览器实例在跑 · 拖动卡片左侧手柄可调整顺序`
    : '';
  const resetBtn = $('#btnResetOrder');
  if (resetBtn) resetBtn.disabled = !accs.length;

  const hash = JSON.stringify(accs.map((a) => [
    a.id, a.order, a.name, a.note, a.running, a.stage, a.proxy, a.postCount, a.warmupRuns,
    a.loginVerified, a.lastGeo && a.lastGeo.ip
  ]));
  if (hash === lastHash.accounts) return;
  lastHash.accounts = hash;

  grid.innerHTML = accs.map((a) => {
    const fp = a.fingerprint || {};
    const stageCls = `badge-stage-${a.stage || 'new'}`;
    const stageLabel = (state.stages.find((s) => s.key === a.stage) || {}).label || a.stage;
    const proxyText = a.proxy || '本机直连';
    const geo = a.lastGeo || null;
    const ipText = geo && geo.ip ? geo.ip : '未检测';
    const ipTip = geo && geo.ip
      ? [geo.org, geo.city, geo.country].filter(Boolean).join(' · ')
      : '点「自检」或「启动」后自动获取';
    return `
      <article class="card ${a.running ? 'is-running' : ''}" data-id="${esc(a.id)}">
        <div class="card-top">
          <div class="card-title">
            <span class="drag-handle" draggable="true" title="按住拖动，调整账号顺序" aria-label="拖动排序">
              <svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor" aria-hidden="true">
                <circle cx="2.5" cy="3" r="1.15"/><circle cx="7.5" cy="3" r="1.15"/>
                <circle cx="2.5" cy="8" r="1.15"/><circle cx="7.5" cy="8" r="1.15"/>
                <circle cx="2.5" cy="13" r="1.15"/><circle cx="7.5" cy="13" r="1.15"/>
              </svg>
            </span>
            <span class="dot ${a.running ? 'on' : ''}"></span>
            <div style="min-width:0">
              <div class="card-name" data-edit="name" title="点击可改名称">${esc(a.name)}</div>
              <div class="card-handle">${a.handle ? '@' + esc(a.handle) : '未绑定用户名'}</div>
              <div class="card-note${a.note ? '' : ' is-empty'}" data-edit="note" data-value="${esc(a.note || '')}" title="点击编辑备注">${a.note ? esc(a.note) : '＋ 添加备注'}</div>
            </div>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
            <span class="badge badge-country">${esc(a.countryLabel)}</span>
            <span class="badge ${stageCls}">${esc(stageLabel.split(' · ')[0])}</span>
          </div>
        </div>

        <dl class="card-meta">
          <dt>时区</dt><dd>${esc(fp.timezoneId || '-')}</dd>
          <dt>语言</dt><dd>${esc(fp.locale || '-')}</dd>
          <dt>视口</dt><dd>${fp.viewport ? `${fp.viewport.width}×${fp.viewport.height}` : '-'}</dd>
          <dt>出口</dt><dd class="${a.proxy ? '' : 'warn-text'}">${esc(proxyText)}</dd>
          <dt>IP</dt><dd class="ip-cell ${geo && geo.ip ? '' : 'warn-text'}" title="${esc(ipTip)}">${esc(ipText)}</dd>
          <dt>养号</dt><dd>${a.warmupRuns || 0} 次 · 已发 ${a.postCount || 0}</dd>
        </dl>

        <div class="card-actions">
          ${a.running
            ? `<button class="btn btn-xs" data-act="close">关闭</button>`
            : `<button class="btn btn-xs btn-primary" data-act="open">启动</button>`}
          <button class="btn btn-xs" data-act="login">登录</button>
          <button class="btn btn-xs" data-act="check">自检</button>
          <button class="btn btn-xs" data-act="warmup">养号</button>
          <button class="btn btn-xs" data-act="publish">发布</button>
          <button class="btn btn-xs btn-ghost btn-danger" data-act="delete">删除</button>
        </div>
      </article>`;
  }).join('');
}

/* ---------------- 一键全部养号进度 ---------------- */
function renderBatch(state) {
  const b = state.warmupBatch;
  const box = $('#batchWarmup');
  const startBtn = $('#btnWarmupAll');
  if (startBtn) startBtn.disabled = !!(b && b.status === 'running');
  if (!b || dismissedBatchId === b.startedAt) { box.hidden = true; return; }

  box.hidden = false;
  const results = b.results || [];
  const ok = results.filter((r) => r.ok).length;
  const fail = results.length - ok;
  const pct = b.total ? Math.round((b.done / b.total) * 100) : 0;
  const label = { running: '进行中', done: '已完成', cancelled: '已停止' }[b.status] || b.status;

  $('#batchTitle').textContent = `批量养号 · ${label} ${b.done}/${b.total}`;
  $('#batchBarFill').style.width = pct + '%';
  const stoppedTail = b.status === 'cancelled' && b.currentName
    ? ` · ${b.currentName} 跑完这一轮后关闭` : '';
  $('#batchHint').textContent = b.status === 'running'
    ? (b.currentName ? `当前：${b.currentName} · 完成后关闭，再开下一个` : '排队启动中…')
    : `成功 ${ok} · 失败 ${fail}${b.skipped ? ` · 跳过 ${b.skipped}` : ''}${stoppedTail}`;
  $('#btnStopBatch').style.display = b.status === 'running' ? '' : 'none';
  $('#btnDismissBatch').style.display = b.status === 'running' ? 'none' : '';
  $('#batchDetail').textContent = results.slice(-5).map((r) => (
    r.ok ? `✓ ${r.name} · 滚动 ${r.scrollTotal} · 点赞 ${r.likeCount}`
         : `✗ ${r.name} · ${r.error}`
  )).join('　|　');
}

function renderPosts(state) {
  const list = $('#postList');
  const posts = state.posts.slice(0, 20);
  const hash = JSON.stringify(posts.map((p) => [p.id, p.status, p.result]));
  if (hash === lastHash.posts) return;
  lastHash.posts = hash;

  if (!posts.length) {
    list.innerHTML = `<div class="post-item"><span class="post-file">暂无任务。在账号卡片上点「发布」加入队列。</span></div>`;
    return;
  }

  const label = { pending: '待发布', queued: '排队中', running: '发布中', done: '已完成', failed: '失败' };

  list.innerHTML = posts.map((p) => `
    <div class="post-item">
      <div class="post-row">
        <span class="post-acc">${esc(p.accountName)}</span>
        <span class="status-chip st-${esc(p.status)}">${esc(label[p.status] || p.status)}</span>
      </div>
      <div class="post-file">${esc(p.caption ? p.caption.slice(0, 46) : p.videoPath.split(/[\\/]/).pop())}</div>
      <div class="post-file">${fmtDay(p.scheduleAt)} · ${esc(p.videoPath.split(/[\\/]/).pop())}</div>
      ${p.result ? `<div class="post-result">${esc(p.result)}</div>` : ''}
      <div class="post-actions">
        ${p.status === 'pending' ? `<button class="btn btn-xs" data-post="run" data-id="${esc(p.id)}">立即执行</button>` : ''}
        ${p.status === 'failed' ? `<button class="btn btn-xs" data-post="retry" data-id="${esc(p.id)}">重试</button>` : ''}
        ${p.screenshot ? `<button class="btn btn-xs btn-ghost" data-post="shot" data-path="${esc(p.screenshot)}">失败截图</button>` : ''}
        ${p.status !== 'running' ? `<button class="btn btn-xs btn-ghost btn-danger" data-post="del" data-id="${esc(p.id)}">移除</button>` : ''}
      </div>
    </div>`).join('');
}

/* ---------------- 节点连通性 ---------------- */
function nodeItemHtml(r) {
  const g = r.geo;
  const t = r.tiktok || {};
  const ttText = t.ok ? `HTTP ${t.status} · ${t.ms}ms` : (t.error || '不可达');
  return `
    <div class="node-item ${r.ok ? '' : 'is-bad'}">
      <div class="node-top">
        <span class="node-name">${esc(r.nodeName)}</span>
        <span class="node-port">${esc(r.localProxy)}</span>
        ${r.server ? `<span class="node-upstream">${esc(r.server)}:${esc(r.serverPort)}${r.protocol ? ' · ' + esc(r.protocol) : ''}</span>` : ''}
        <span class="node-state ${r.ok ? 'ok' : 'bad'}">${r.ok ? '正常' : '异常'}</span>
      </div>
      <div class="node-grid">
        <div><span class="k">出口 IP </span><span class="v ${g ? 'ok' : ''}" title="${esc(r.geoError || '')}">${esc(g ? g.ip : '未取得')}</span></div>
        <div><span class="k">归属 </span><span class="v">${esc(g ? [g.country, g.city].filter(Boolean).join(' / ') : '-')}</span></div>
        <div><span class="k">运营商 </span><span class="v" title="${esc(g ? (g.org || '') : '')}">${esc(g ? (g.org || '-') : '-')}</span></div>
        <div><span class="k">TikTok </span><span class="v ${t.ok ? 'ok' : 'bad'}">${esc(ttText)}</span></div>
      </div>
      <div class="node-used">${r.usedBy && r.usedBy.length
        ? `绑定 ${r.usedBy.length} 个账号：${esc(r.usedBy.map((u) => u.name).join('、'))}`
        : '暂无账号绑定'}</div>
      ${r.error ? `<div class="node-err">${esc(r.error)}</div>` : ''}
      ${r.warnings && r.warnings.length ? `<div class="node-warn">${esc(r.warnings.join('；'))}</div>` : ''}
    </div>`;
}

function renderNodeCheck(state) {
  const box = $('#nodeCheck');
  const chk = state.exitCheck;
  const hash = chk ? `${chk.checkedAt}|${chk.total}|${chk.okCount}|${chk.badCount}` : 'none';
  if (hash === lastHash.exitCheck) return;
  lastHash.exitCheck = hash;

  $('#nodeHint').textContent = chk
    ? `上次检测 ${fmtTime(chk.checkedAt)} · 正常 ${chk.okCount}/${chk.total}`
    : '一键实测全部出口：链路、出口归属、TikTok 可达性';

  if (!chk) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if (!chk.total) {
    box.innerHTML = '<div class="node-pending">当前没有已启用的本地出口。先在「新建账号」里解析代理链接生成出口后再测。</div>';
    return;
  }
  box.innerHTML = `
    <div class="node-summary">
      <span>共 <b>${chk.total}</b> 个节点</span>
      <span class="ok-n">正常 ${chk.okCount}</span>
      <span class="bad-n">异常 ${chk.badCount}</span>
      <span>耗时 ${(chk.durationMs / 1000).toFixed(1)}s</span>
      <span class="node-ts">${esc(fmtTime(chk.checkedAt))}</span>
    </div>
    <div class="node-list">${chk.results.map(nodeItemHtml).join('')}</div>`;
}

/* ---------------- 私信自动回复 ---------------- */
let arTab = 'pending';

const AR_STATUS = { pending: '待发送', sent: '已发送', ignored: '已忽略', failed: '失败' };

function renderAutoReply(state) {
  const ar = state.autoReply;
  if (!ar) return;
  const cfg = ar.config || {};
  const rt = ar.runtime || {};
  const pending = ar.pending || [];
  const records = ar.records || [];
  const ids = cfg.accountIds || [];

  $('#arHint').textContent = cfg.enabled
    ? `${cfg.dryRun ? '试跑中' : '正式发送中'} · 监控 ${ids.length} 个账号`
    : '未启用 · 默认试跑只记录不发送';
  $('#arPendingCount').textContent = ar.pendingCount || 0;

  $('#arStatus').innerHTML = `
    <div class="ar-status-row">
      <span class="ar-mode ${cfg.dryRun ? 'is-dry' : 'is-live'}">${cfg.dryRun ? '试跑（不发送）' : '正式发送'}</span>
      <span class="ar-kv">${cfg.enabled ? '已启用' : '已停用'}</span>
      <span class="ar-kv">账号 <b>${ids.length}</b></span>
      <span class="ar-kv">链接 <b>${(cfg.links || []).length}</b></span>
      <span class="ar-kv">今日已发 <b>${ar.sentToday || 0}</b></span>
      <span class="ar-kv">轮询 <b>${cfg.pollSeconds || 60}s</b></span>
      <span class="ar-kv">消息请求 <b>${cfg.includeRequests === false ? '不含' : '含'}</b></span>
      <span class="ar-kv">上次扫描 ${rt.lastTickAt ? fmtTime(rt.lastTickAt) : '尚未扫描'}</span>
    </div>
    ${rt.lastError ? `<div class="ar-err">${esc(rt.lastError)}</div>` : ''}
    ${!ids.length ? '<div class="ar-tip">还没勾选账号。点「配置」选择要监控的账号，再点「立即扫描」。</div>' : ''}
    ${cfg.dryRun
      ? '<div class="ar-tip">试跑模式：新私信只进入下面的待发送清单，不会真的发给客户。核对无误后可在配置里切到正式发送，或逐条点「发送」。</div>'
      : '<div class="ar-live-tip">正式发送已开启：匹配到新私信会自动把带链接的回复发出去，消息不可撤回。</div>'}
  `;

  const hash = JSON.stringify([
    cfg.enabled, cfg.dryRun, cfg.includeRequests, ids, cfg.links, cfg.pollSeconds, cfg.dailyLimit,
    ar.pendingCount, ar.sentToday, rt.lastTickAt, rt.lastError,
    records.map((r) => [r.id, r.status, r.sentAt, r.error]), arTab
  ]);
  if (hash === lastHash.autoReply) return;
  lastHash.autoReply = hash;

  const list = arTab === 'pending'
    ? pending.slice().reverse()
    : records.filter((r) => r.status !== 'pending').slice(0, 40);

  if (!list.length) {
    $('#arList').innerHTML = `<div class="ar-empty">${arTab === 'pending'
      ? '暂无待发送。启用并勾选账号后点「立即扫描」，试跑模式下新私信会出现在这里。'
      : '暂无历史记录。'}</div>`;
    return;
  }

  $('#arList').innerHTML = list.map((r) => `
    <div class="ar-item" data-id="${esc(r.id)}">
      <div class="ar-row">
        <span class="ar-acc">${esc(r.accountName || '-')}</span>
        <span class="ar-cust">${esc(r.nickname || '-')}</span>
        ${r.source === 'requests' ? '<span class="ar-src" title="来自 Message requests（陌生人私信）">消息请求</span>' : ''}
        <span class="status-chip ar-st-${esc(r.status)}">${esc(AR_STATUS[r.status] || r.status)}</span>
        <span class="ar-time">${esc(fmtDay(r.createdAt))}</span>
      </div>
      <div class="ar-text">${esc(r.text || '')}</div>
      ${r.preview ? `<div class="ar-preview">来信摘要：${esc(String(r.preview).slice(0, 70))}</div>` : ''}
      ${r.error ? `<div class="ar-err">${esc(r.error)}</div>` : ''}
      <div class="ar-actions">
        ${r.status === 'pending' || r.status === 'failed' || r.status === 'ignored'
          ? `<button class="btn btn-xs btn-primary" data-ar-act="send">${r.status === 'pending' ? '发送' : '重试发送'}</button>` : ''}
        ${r.status === 'pending'
          ? `<button class="btn btn-xs" data-ar-act="ignore">忽略</button>
             <button class="btn btn-xs btn-ghost btn-danger" data-ar-act="del">移除</button>` : ''}
        ${r.status === 'sent'
          ? `<span class="ar-sent-at">${r.sentAt ? esc(fmtDay(r.sentAt)) : ''}${r.confirmed === false ? ' · 已发出（未在页面确认到气泡）' : ''}</span>` : ''}
      </div>
    </div>`).join('');
}

function renderWarmupSchedules(state) {
  const list = $('#wsList');
  const empty = $('#wsEmpty');
  const items = state.warmupSchedules || [];

  empty.style.display = items.length ? 'none' : 'block';
  const on = items.filter((s) => s.enabled && s.status !== 'done').length;
  $('#wsHint').textContent = items.length ? `${on} 个启用 · 共 ${items.length} 个` : '';

  // 倒计时按分钟变化，进 hash 才能跟着刷新
  const hash = JSON.stringify(items.map((s) => [
    s.id, s.name, s.enabled, s.status, s.at, Math.floor((s.at - Date.now()) / 60000),
    s.repeat, s.intervalHours, s.lastResult, s.runs, s.lastRunAt, (s.accountIds || []).length
  ]));
  if (hash === lastHash.warmupSchedules) return;
  lastHash.warmupSchedules = hash;

  const label = {
    pending: '待执行', paused: '已暂停', done: '已完成',
    failed: '失败', missed: '已跳过'
  };
  const total = state.accounts.length;

  list.innerHTML = items.map((s) => {
    const ids = s.accountIds || [];
    const scope = ids.length ? `指定 ${ids.length} 个账号` : `全部账号（${total} 个）`;
    let when;
    if (s.repeat === 'daily') {
      when = `每天 ${fmtHourMin(s.at)} · 下次 ${fmtFull(s.at)}（${fmtCountdown(s.at)}）`;
    } else if (s.repeat === 'interval') {
      when = `每 ${s.intervalHours} 小时 · 下次 ${fmtFull(s.at)}（${fmtCountdown(s.at)}）`;
    } else {
      when = `${fmtFull(s.at)}（${s.status === 'done' ? '已执行' : fmtCountdown(s.at)}）`;
    }
    const resultOk = /^成功/.test(s.lastResult || '');
    const canToggle = s.repeat !== 'once' || s.at > Date.now();

    return `
      <div class="sch-item ${s.enabled ? '' : 'is-off'}" data-id="${esc(s.id)}">
        <div class="sch-row">
          <div class="sch-title">
            <span class="sch-acc">${esc(s.name)}</span>
            <span class="badge badge-country">${s.repeat === 'daily' ? '每天' : s.repeat === 'interval' ? '间隔' : '一次'}</span>
          </div>
          <span class="status-chip st-${esc(s.status)}">${esc(label[s.status] || s.status)}</span>
        </div>
        <div class="sch-time">${esc(when)}</div>
        <div class="sch-file"><span class="sch-scope">${esc(scope)}</span> · 逐个「打开 → 养号 → 关闭」，同时只开 1 个浏览器</div>
        ${s.lastResult ? `<div class="sch-result ${resultOk ? 'is-ok' : ''}">${esc(s.lastResult)}</div>` : ''}
        <div class="sch-actions">
          <button class="btn btn-xs" data-ws="run" data-id="${esc(s.id)}">立即执行</button>
          ${canToggle
            ? (s.enabled
              ? `<button class="btn btn-xs" data-ws="pause" data-id="${esc(s.id)}">暂停</button>`
              : `<button class="btn btn-xs" data-ws="resume" data-id="${esc(s.id)}">启用</button>`)
            : ''}
          <span class="sch-runs">已执行 ${s.runs || 0} 次${s.lastRunAt ? ` · 上次 ${fmtFull(s.lastRunAt)}` : ''}</span>
          <button class="btn btn-xs btn-ghost btn-danger" data-ws="del" data-id="${esc(s.id)}">删除</button>
        </div>
      </div>`;
  }).join('');
}

function renderSchedules(state) {
  const list = $('#scheduleList');
  const empty = $('#scheduleEmpty');
  const items = state.schedules || [];

  empty.style.display = items.length ? 'none' : 'block';
  const soon = items.filter((s) => s.enabled && s.status === 'pending').length;
  $('#scheduleHint').textContent = items.length
    ? `${soon} 个待执行 · 共 ${items.length} 个`
    : '';

  // 倒计时按分钟变化，进 hash 才能跟着刷新
  const hash = JSON.stringify(items.map((s) => [
    s.id, s.enabled, s.status, s.at, Math.floor((s.at - Date.now()) / 60000),
    s.repeat, s.lastPostStatus, s.lastResult
  ]));
  if (hash === lastHash.schedules) return;
  lastHash.schedules = hash;

  const label = {
    pending: '待执行', paused: '已暂停', running: '执行中',
    done: '已完成', failed: '失败', missed: '已跳过'
  };
  const chipOf = (s) => {
    if (s.status === 'pending' && s.lastPostStatus && s.lastPostStatus !== 'done') return s.lastPostStatus;
    return s.status;
  };

  list.innerHTML = items.map((s) => {
    const chip = chipOf(s);
    const file = s.videoPath.split(/[\\/]/).pop();
    const when = s.repeat === 'daily'
      ? `每天 ${fmtHourMin(s.at)} · 下次 ${fmtFull(s.at)}（${fmtCountdown(s.at)}）`
      : `${fmtFull(s.at)}（${fmtCountdown(s.at)}）`;
    const resultText = s.lastResult || (s.lastPostResult && s.lastPostStatus !== 'done' ? s.lastPostResult : '');
    const canRun = s.status !== 'running';
    const canToggle = s.repeat === 'daily' || s.at > Date.now();

    return `
      <div class="sch-item ${s.enabled ? '' : 'is-off'}" data-id="${esc(s.id)}">
        <div class="sch-row">
          <div class="sch-title">
            <span class="sch-acc">${esc(s.accountName)}</span>
            <span class="badge badge-country">${s.repeat === 'daily' ? '每天' : '一次'}</span>
          </div>
          <span class="status-chip st-${esc(chip)}">${esc(label[chip] || chip)}</span>
        </div>
        <div class="sch-time">${esc(when)}</div>
        <div class="sch-file">${esc(file)}${s.caption ? ` · ${esc(s.caption.slice(0, 40))}` : ''}</div>
        ${resultText ? `<div class="sch-result">${esc(resultText)}</div>` : ''}
        <div class="sch-actions">
          ${canRun ? `<button class="btn btn-xs" data-sch="run" data-id="${esc(s.id)}">立即执行</button>` : ''}
          ${canToggle
            ? (s.enabled
              ? `<button class="btn btn-xs" data-sch="pause" data-id="${esc(s.id)}">暂停</button>`
              : `<button class="btn btn-xs" data-sch="resume" data-id="${esc(s.id)}">启用</button>`)
            : ''}
          <span class="sch-runs">已执行 ${s.runs || 0} 次${s.lastRunAt ? ` · 上次 ${fmtFull(s.lastRunAt)}` : ''}</span>
          <button class="btn btn-xs btn-ghost btn-danger" data-sch="del" data-id="${esc(s.id)}">删除</button>
        </div>
      </div>`;
  }).join('');
}

function renderLogs(state) {
  const el = $('#logList');
  const logs = state.logs.slice(0, 80);
  const hash = logs.length + '|' + (logs[0] ? logs[0].t : 0);
  if (hash === lastHash.logs) return;
  lastHash.logs = hash;

  el.innerHTML = logs.map((l) => `
    <div class="log-line log-${esc(l.level)}">
      <span class="log-time">${fmtTime(l.t)}</span>
      <span class="log-msg">${esc(l.msg)}</span>
    </div>`).join('');
}

async function refresh() {
  try {
    const s = await api('/api/state');
    STATE = s;
    $('#statRunning').textContent = s.sessions.length;
    $('#statAccounts').textContent = s.accounts.length;
    $('#statQueue').textContent = s.queueLength
      + s.posts.filter((p) => p.status === 'pending').length
      + (s.schedules || []).filter((x) => x.enabled && x.status === 'pending').length;
    renderAccounts(s);
    renderBatch(s);
    renderNodeCheck(s);
    renderAutoReply(s);
    renderPosts(s);
    renderWarmupSchedules(s);
    renderSchedules(s);
    renderLogs(s);
  } catch (e) {
    // 服务没起来时静默，避免刷屏
  }
}

/* ---------------- 账号操作 ---------------- */
async function accountAction(id, act, btn) {
  const acc = STATE.accounts.find((a) => a.id === id);
  if (btn) btn.disabled = true;
  try {
    if (act === 'open') {
      await api(`/api/accounts/${id}/open`, { method: 'POST', body: {} });
      toast('浏览器已启动，正在打开 TikTok 推荐页…', 3600);
    } else if (act === 'close') {
      await api(`/api/accounts/${id}/close`, { method: 'POST', body: {} });
      toast('已关闭');
    } else if (act === 'login') {
      await api(`/api/accounts/${id}/login`, { method: 'POST', body: {} });
      toast('已打开登录页，请在浏览器窗口内手动登录（扫码或账号密码）', 4200);
    } else if (act === 'check') {
      toast('正在检测出口...');
      const r = await api(`/api/accounts/${id}/check`, { method: 'POST', body: {} });
      showCheck(acc, r);
    } else if (act === 'warmup') {
      await api(`/api/accounts/${id}/warmup`, { method: 'POST', body: {} });
      toast('养号任务已入队，浏览器会保持打开并自动浏览', 3600);
    } else if (act === 'publish') {
      openPublish(acc);
    } else if (act === 'delete') {
      if (!confirm(`确认删除账号「${acc.name}」？\n\n会一并删除它的浏览器配置目录和所有发布任务，此操作不可撤销。`)) return;
      await api(`/api/accounts/${id}`, { method: 'DELETE' });
      toast('已删除');
    }
    setTimeout(refresh, 600);
  } catch (e) {
    toast(e.message, 4200);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------------- 自检结果 ---------------- */
function showCheck(acc, r) {
  const geo = r.geo || {};
  const local = r.local || {};
  const warns = r.warnings || [];
  $('#checkBody').innerHTML = `
    <div class="check-verdict ${r.ok ? 'ok' : 'bad'}">
      ${r.ok ? '出口与账号画像一致。' : '发现不一致，先修好再操作账号：'}
      ${r.mismatch.length ? `<ul>${r.mismatch.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
    </div>
    ${warns.length ? `<div class="check-verdict warn">
      <strong>需要注意</strong>
      <ul>${warns.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>
    </div>` : ''}
    <div class="check-block">
      <div class="check-row"><span class="k">出口 IP</span><span class="v">${esc(geo.ip || '-')}</span></div>
      <div class="check-row"><span class="k">IP 归属</span><span class="v">${esc([geo.country, geo.city].filter(Boolean).join(' / ') || '-')}</span></div>
      <div class="check-row"><span class="k">运营商</span><span class="v">${esc(geo.org || '-')}</span></div>
      <div class="check-row"><span class="k">IP 时区</span><span class="v">${esc(geo.timezone || '-')}</span></div>
    </div>
    <div class="check-block">
      <div class="check-row"><span class="k">浏览器时区</span><span class="v">${esc(local.tz || '-')}</span></div>
      <div class="check-row"><span class="k">浏览器语言</span><span class="v">${esc(local.lang || '-')}</span></div>
      <div class="check-row"><span class="k">平台</span><span class="v">${esc(local.platform || '-')}</span></div>
      <div class="check-row"><span class="k">webdriver</span><span class="v">${esc(String(local.webdriver))}</span></div>
      <div class="check-row"><span class="k">分辨率</span><span class="v">${esc(local.screenW + '×' + local.screenH)}</span></div>
      <div class="check-row"><span class="k">UA</span><span class="v" style="max-width:230px">${esc(local.ua || '-')}</span></div>
    </div>`;
  $('#modalCheck').classList.add('open');
}

/* ---------------- 发布 ---------------- */
function openPublish(acc) {
  publishTarget = acc;
  uploadedVideo = null;
  $('#publishAccount').innerHTML = `<span class="badge badge-country">${esc(acc.countryLabel)}</span> <strong>${esc(acc.name)}</strong> <span style="color:var(--muted)">${esc(acc.fingerprint?.timezoneId || '')}</span>`;
  $('#fVideo').value = '';
  $('#fCaption').value = '';
  $('#uploadTip').textContent = '支持 mp4 / mov / webm，建议竖版 1080×1920。';
  $('#fSchedule').value = 'now';
  $('#scheduleField').style.display = 'none';
  $('#modalPublish').classList.add('open');
}

$('#fVideo').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  $('#uploadTip').textContent = `正在上传 ${(file.size / 1024 / 1024).toFixed(1)} MB...`;
  try {
    const r = await api('/api/upload', { method: 'POST', body: fd });
    uploadedVideo = r;
    $('#uploadTip').textContent = `已入库：${r.name}（${(r.size / 1024 / 1024).toFixed(1)} MB）`;
  } catch (err) {
    $('#uploadTip').textContent = '上传失败：' + err.message;
  }
});

$('#fSchedule').addEventListener('change', (e) => {
  $('#scheduleField').style.display = e.target.value === 'custom' ? 'flex' : 'none';
});

$('#btnSubmitPost').addEventListener('click', async () => {
  if (!publishTarget) return;
  if (!uploadedVideo) return toast('请先选择视频文件');
  const mode = $('#fSchedule').value;
  let scheduleAt = Date.now();
  if (mode === 'custom') {
    const v = $('#fScheduleAt').value;
    if (!v) return toast('请选择定时时间');
    scheduleAt = new Date(v).getTime();
    if (!Number.isFinite(scheduleAt) || scheduleAt < Date.now() + 1000) {
      return toast('定时时间要晚于当前时间');
    }
  }
  try {
    // 指定时间 → 建一条定时任务，和「定时任务」面板同一套机制，方便后续暂停/改期
    if (mode === 'custom') {
      await api('/api/schedules', {
        method: 'POST',
        body: {
          accountId: publishTarget.id,
          videoPath: uploadedVideo.path,
          caption: $('#fCaption').value,
          at: scheduleAt,
          repeat: 'once'
        }
      });
    } else {
      await api('/api/posts', {
        method: 'POST',
        body: {
          accountId: publishTarget.id,
          videoPath: uploadedVideo.path,
          caption: $('#fCaption').value,
          scheduleAt
        }
      });
    }
    $('#modalPublish').classList.remove('open');
    toast(mode === 'custom' ? '已加入定时任务，发布后自动关闭浏览器' : '已加入发布队列，完成后自动关闭浏览器');
    lastHash.schedules = '';
    refresh();
  } catch (e) {
    toast(e.message, 4000);
  }
});

/* ---------------- 定时养号 ---------------- */
function syncWsFields() {
  const rep = $('#wsRepeat').value;
  $('#wsAtField').style.display = rep === 'interval' ? 'none' : 'flex';
  $('#wsIntervalField').style.display = rep === 'interval' ? 'flex' : 'none';
  $('#wsAccountsField').style.display = $('#wsScope').value === 'pick' ? 'flex' : 'none';
}

$('#btnNewWs').addEventListener('click', () => {
  if (!STATE) return;
  if (!STATE.accounts.length) return toast('先建一个账号，定时养号需要至少一个账号');
  $('#wsName').value = '';
  $('#wsRepeat').value = 'daily';
  $('#wsScope').value = 'all';
  $('#wsIntervalHours').value = '6';
  // 默认给下一个整点，省得手输
  const next = new Date(Math.ceil((Date.now() + 5 * 60000) / 3600000) * 3600000);
  $('#wsAt').value = toLocalInput(next.getTime());
  $('#wsAccounts').innerHTML = STATE.accounts
    .map((a) => `<label><input type="checkbox" value="${esc(a.id)}" />${esc(a.name)}</label>`)
    .join('');
  syncWsFields();
  $('#modalWs').classList.add('open');
});

$('#wsRepeat').addEventListener('change', syncWsFields);
$('#wsScope').addEventListener('change', syncWsFields);

$('#btnCreateWs').addEventListener('click', async () => {
  const rep = $('#wsRepeat').value;
  const hours = Math.min(168, Math.max(1, Number($('#wsIntervalHours').value) || 6));
  let at;
  if (rep === 'interval') {
    at = Date.now() + hours * 3600000;
  } else {
    const v = $('#wsAt').value;
    if (!v) return toast('请选择执行时间');
    at = new Date(v).getTime();
    if (!Number.isFinite(at) || at < Date.now() + 1000) return toast('执行时间要晚于当前时间');
  }
  const pick = $('#wsScope').value === 'pick';
  const accountIds = pick
    ? [...document.querySelectorAll('#wsAccounts input:checked')].map((i) => i.value)
    : [];
  if (pick && !accountIds.length) return toast('请至少选一个账号');

  const btn = $('#btnCreateWs');
  btn.disabled = true;
  try {
    await api('/api/warmup-schedules', {
      method: 'POST',
      body: {
        name: $('#wsName').value.trim() || undefined,
        at,
        repeat: rep,
        intervalHours: hours,
        accountIds
      }
    });
    $('#modalWs').classList.remove('open');
    toast(rep === 'daily' ? '每天定时养号已创建'
      : rep === 'interval' ? `每 ${hours} 小时养号已创建` : '定时养号已创建');
    lastHash.warmupSchedules = '';
    refresh();
  } catch (e) {
    toast(e.message, 4200);
  } finally {
    btn.disabled = false;
  }
});

$('#wsList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-ws]');
  if (!btn) return;
  const { ws, id } = btn.dataset;
  btn.disabled = true;
  try {
    if (ws === 'run') {
      const r = await api(`/api/warmup-schedules/${id}/run`, { method: 'POST', body: {} });
      toast(`已启动定时养号，共 ${r.total} 个账号`);
    } else if (ws === 'pause') {
      await api(`/api/warmup-schedules/${id}`, { method: 'PATCH', body: { enabled: false } });
      toast('已暂停，到点不会执行');
    } else if (ws === 'resume') {
      await api(`/api/warmup-schedules/${id}`, { method: 'PATCH', body: { enabled: true } });
      toast('已启用');
    } else if (ws === 'del') {
      if (!confirm('删除这条定时养号？正在跑的批次不受影响。')) { btn.disabled = false; return; }
      await api(`/api/warmup-schedules/${id}`, { method: 'DELETE' });
      toast('已删除');
    }
    lastHash.warmupSchedules = '';
    refresh();
  } catch (err) {
    toast(err.message, 4200);
    btn.disabled = false;
  }
});

/* ---------------- 定时任务 ---------------- */
$('#btnNewSchedule').addEventListener('click', () => {
  if (!STATE) return;
  if (!STATE.accounts.length) return toast('先建一个账号，定时任务必须绑定账号');
  $('#sAccount').innerHTML = STATE.accounts
    .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}（${esc(a.countryLabel)}）</option>`)
    .join('');
  $('#sVideo').value = '';
  $('#sCaption').value = '';
  $('#sRepeat').value = 'once';
  $('#sUploadTip').textContent = '支持 mp4 / mov / webm，建议竖版 1080×1920。';
  // 默认给下一个整点，省得手输
  const next = new Date(Math.ceil((Date.now() + 5 * 60000) / 3600000) * 3600000);
  $('#sAt').value = toLocalInput(next.getTime());
  scheduleVideo = null;
  $('#modalSchedule').classList.add('open');
});

$('#sVideo').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  $('#sUploadTip').textContent = `正在上传 ${(file.size / 1024 / 1024).toFixed(1)} MB...`;
  try {
    const r = await api('/api/upload', { method: 'POST', body: fd });
    scheduleVideo = r;
    $('#sUploadTip').textContent = `已入库：${r.name}（${(r.size / 1024 / 1024).toFixed(1)} MB）`;
  } catch (err) {
    scheduleVideo = null;
    $('#sUploadTip').textContent = '上传失败：' + err.message;
  }
});

$('#btnCreateSchedule').addEventListener('click', async () => {
  if (!scheduleVideo) return toast('请先选择视频文件');
  const accountId = $('#sAccount').value;
  const v = $('#sAt').value;
  if (!v) return toast('请选择执行时间');
  const at = new Date(v).getTime();
  if (!Number.isFinite(at) || at < Date.now() + 1000) return toast('执行时间要晚于当前时间');

  const btn = $('#btnCreateSchedule');
  btn.disabled = true;
  try {
    await api('/api/schedules', {
      method: 'POST',
      body: {
        accountId,
        videoPath: scheduleVideo.path,
        caption: $('#sCaption').value,
        at,
        repeat: $('#sRepeat').value
      }
    });
    $('#modalSchedule').classList.remove('open');
    toast($('#sRepeat').value === 'daily' ? '每天定时任务已创建' : '定时任务已创建');
    lastHash.schedules = '';
    refresh();
  } catch (e) {
    toast(e.message, 4200);
  } finally {
    btn.disabled = false;
  }
});

$('#scheduleList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-sch]');
  if (!btn) return;
  const { sch, id } = btn.dataset;
  btn.disabled = true;
  try {
    if (sch === 'run') {
      await api(`/api/schedules/${id}/run`, { method: 'POST', body: {} });
      toast('已开始执行，浏览器会在本机打开');
    } else if (sch === 'pause') {
      await api(`/api/schedules/${id}`, { method: 'PATCH', body: { enabled: false } });
      toast('已暂停，到点不会执行');
    } else if (sch === 'resume') {
      await api(`/api/schedules/${id}`, { method: 'PATCH', body: { enabled: true } });
      toast('已启用');
    } else if (sch === 'del') {
      if (!confirm('删除这条定时任务？已经发布的内容不受影响。')) { btn.disabled = false; return; }
      await api(`/api/schedules/${id}`, { method: 'DELETE' });
      toast('已删除');
    }
    lastHash.schedules = '';
    refresh();
  } catch (err) {
    toast(err.message, 4200);
    btn.disabled = false;
  }
});

/* ---------------- 代理链接 → 本地出口 ---------------- */
let linkNodes = [];
let linkActive = null;

function renderLinkResult(r) {
  const a = r.active || {};
  const g = a.geo || {};
  linkActive = a;

  const geoLine = g.ip
    ? `${g.ip} · ${[g.country, g.city].filter(Boolean).join(' / ')} · ${g.org || g.isp || ''}`
    : '出口探测失败（节点可能不通）';

  const warns = (r.warn || []).map((w) => `<li>${esc(w)}</li>`).join('');
  const errs = (r.errors && r.errors.length)
    ? `<div class="link-err">另有 ${r.errors.length} 条链接解析失败：${esc(r.errors.join('；'))}</div>`
    : '';

  let picker = '';
  if (r.total > 1) {
    const cur = r.nodes.find((n) => n.key === a.key) || r.nodes[0] || {};
    picker = `
      <label class="link-pick">
        <span>订阅内有 ${r.total} 个节点，当前用 #${(cur.index ?? 0) + 1}</span>
        <select id="linkNodePick">
          ${r.nodes.map((n) => `<option value="${n.index}" ${n.key === a.key ? 'selected' : ''}>
            #${n.index + 1} ${esc(n.name)}（${esc(n.protocol)} ${esc(n.server)}）
          </option>`).join('')}
        </select>
      </label>`;
  }

  $('#linkResult').innerHTML = `
    <div class="link-ok">
      <div class="link-line"><span>节点</span><b>${esc(a.nodeName || '-')}</b> <em>${esc(String(a.protocol || '').toUpperCase())}</em></div>
      <div class="link-line"><span>本地出口</span><b class="mono">${esc(a.localProxy || '-')}</b></div>
      <div class="link-line"><span>真实出口</span><b class="mono ${g.ip ? '' : 'warn-text'}">${esc(geoLine)}</b></div>
      ${warns ? `<ul class="link-warn">${warns}</ul>` : ''}
      ${picker}
      <div class="link-actions">
        <button class="btn btn-xs btn-ghost btn-danger" id="btnStopConv" type="button">停用该出口</button>
      </div>
    </div>
    ${errs}`;

  // 自动填进「代理出口」，并按真实出口国家选好国家
  $('#fProxy').value = a.localProxy || '';
  if (r.suggestCountry) {
    const sel = $('#fCountry');
    if ([...sel.options].some((o) => o.value === r.suggestCountry)) {
      sel.value = r.suggestCountry;
    }
  }
  if (!$('#fName').value.trim() && r.countryLabel) {
    $('#fName').value = `${r.countryLabel}-${String(new Date().getMonth() + 1).padStart(2, '0')}${String(new Date().getDate()).padStart(2, '0')}-01`;
  }
}

async function resolveLink(index) {
  const link = $('#fLink').value.trim();
  if (!link) return toast('请先粘贴代理链接或订阅地址');
  const btn = $('#btnResolveLink');
  btn.disabled = true;
  $('#linkResult').innerHTML = '<div class="link-pending">正在解析并启动本地出口，通常 3–10 秒…</div>';
  try {
    const body = { link };
    if (Number.isInteger(index)) body.index = index;
    const r = await api('/api/proxy/resolve', { method: 'POST', body });
    linkNodes = r.nodes;
    renderLinkResult(r);
    toast(`已生成出口 ${r.active.localProxy}`, 3600);
  } catch (e) {
    linkActive = null;
    $('#linkResult').innerHTML = `<div class="link-err">${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

$('#btnResolveLink').addEventListener('click', () => resolveLink());

$('#fLink').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); resolveLink(); }
});

$('#linkResult').addEventListener('change', (e) => {
  if (e.target.id === 'linkNodePick') resolveLink(Number(e.target.value));
});

$('#linkResult').addEventListener('click', async (e) => {
  const stop = e.target.closest('#btnStopConv');
  if (!stop || !linkActive) return;
  stop.disabled = true;
  try {
    await api(`/api/proxy/converters/${linkActive.id}/stop`, { method: 'POST', body: {} });
    toast('已停止该出口，端口已释放');
    linkActive = null;
    $('#linkResult').innerHTML = '<div class="link-pending">出口已停止。重新解析可再起一个。</div>';
  } catch (err) {
    toast(err.message, 4000);
    stop.disabled = false;
  }
});

/* ---------------- 新建账号 ---------------- */
$('#btnNewAccount').addEventListener('click', () => {
  if (!STATE) return;
  const sel = $('#fCountry');
  sel.innerHTML = STATE.countries.map((c) => `<option value="${esc(c.code)}">${esc(c.label)}</option>`).join('');
  $('#fName').value = '';
  $('#fHandle').value = '';
  $('#fProxy').value = '';
  $('#fNote').value = '';
  $('#fLink').value = '';
  $('#linkResult').innerHTML = '';
  linkNodes = [];
  linkActive = null;
  $('#fpPreview').textContent =
    '创建时会根据国家固化这套指纹：时区、语言、分辨率、GPU、Canvas 噪声。\n' +
    '指纹与账号绑定后不可更改 —— 换指纹等于换设备，反而触发风控。';
  $('#modalAccount').classList.add('open');
});

$('#btnCreateAccount').addEventListener('click', async () => {
  const name = $('#fName').value.trim();
  if (!name) return toast('请填写账号名称');
  const btn = $('#btnCreateAccount');
  btn.disabled = true;
  try {
    await api('/api/accounts', {
      method: 'POST',
      body: {
        name,
        handle: $('#fHandle').value.trim(),
        country: $('#fCountry').value,
        proxy: $('#fProxy').value.trim(),
        note: $('#fNote').value.trim()
      }
    });
    $('#modalAccount').classList.remove('open');
    toast('账号已创建，指纹已固化');
    lastHash.accounts = '';
    refresh();
  } catch (e) {
    toast(e.message, 4000);
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- 就地编辑（名称 / 备注） ---------------- */
/**
 * 同一个交互复用到两个字段：
 *   data-edit="name" → 改账号名称，不允许为空
 *   data-edit="note" → 改备注，允许清空（等于删掉备注）
 * 备注为空时卡片上显示的是占位文案，真实值放在 data-value 上，避免把「＋ 添加备注」当成原值。
 */
function beginRename(el) {
  if (el.dataset.editing) return;
  const card = el.closest('.card');
  const id = card.dataset.id;
  const field = el.dataset.edit || 'name';
  const isNote = field === 'note';
  const old = isNote ? (el.dataset.value || '') : el.textContent.trim();

  const input = document.createElement('input');
  input.className = isNote ? 'card-note-input' : 'card-name-input';
  input.value = old;
  input.maxLength = isNote ? 80 : 40;
  input.spellcheck = false;
  if (isNote) input.placeholder = '例如：菲律宾-女装-主号 / 已实名 / 来源XX';
  el.dataset.editing = '1';
  el.replaceWith(input);
  input.focus();
  if (old) input.select();

  const revert = () => { lastHash.accounts = ''; refresh(); };

  let done = false;
  const finish = async (shouldSave) => {
    if (done) return;
    done = true;
    const val = input.value.trim().replace(/\s+/g, ' ');
    // 名称不能为空；备注可以清空
    if (!shouldSave || (!isNote && !val) || val === old) return revert();
    try {
      await api(`/api/accounts/${id}`, { method: 'PATCH', body: { [field]: val } });
      toast(isNote ? (val ? '备注已保存' : '备注已清空') : '名称已更新');
    } catch (e) {
      toast(e.message, 4000);
    }
    revert();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/* ---------------- 事件委托 ---------------- */
/* 账号拖拽排序：只有左侧手柄可拖，实时调整 DOM，松手后把顺序存到服务端 */
const gridEl = $('#accountGrid');

const cardIds = () => [...gridEl.querySelectorAll('.card')].map((c) => c.dataset.id);

function restoreOrder(ids) {
  const cards = new Map([...gridEl.querySelectorAll('.card')].map((c) => [c.dataset.id, c]));
  ids.forEach((id) => { const c = cards.get(id); if (c) gridEl.appendChild(c); });
}

gridEl.addEventListener('dragstart', (e) => {
  const handle = e.target.closest && e.target.closest('.drag-handle');
  if (!handle) { e.preventDefault(); return; }
  dragEl = handle.closest('.card');
  if (!dragEl) return;
  dragging = true;
  dragDropped = false;
  dragOriginIds = cardIds();
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragEl.dataset.id);
  setTimeout(() => { if (dragEl) dragEl.classList.add('is-dragging'); }, 0);
});

gridEl.addEventListener('dragover', (e) => {
  if (!dragEl) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const target = e.target.closest && e.target.closest('.card');
  if (!target) {
    if (e.target === gridEl) gridEl.appendChild(dragEl); // 拖到空白处置底
    return;
  }
  if (target === dragEl) return;
  const rect = target.getBoundingClientRect();
  const cards = [...gridEl.querySelectorAll('.card')];
  const multiColumn = cards.length > 1 && cards[0].offsetTop === cards[1].offsetTop;
  const before = multiColumn
    ? e.clientX < rect.left + rect.width / 2
    : e.clientY < rect.top + rect.height / 2;
  gridEl.insertBefore(dragEl, before ? target : target.nextSibling);
});

gridEl.addEventListener('drop', (e) => {
  if (!dragEl) return;
  e.preventDefault();
  dragDropped = true;
});

gridEl.addEventListener('dragend', async () => {
  if (!dragEl) return;
  dragEl.classList.remove('is-dragging');
  dragEl = null;
  dragging = false;
  if (!dragDropped) { restoreOrder(dragOriginIds); return; } // Esc / 拖出窗口 → 还原

  const ids = cardIds();
  if (ids.join('|') === dragOriginIds.join('|')) return; // 顺序没变，不写盘
  try {
    await api('/api/accounts/reorder', { method: 'POST', body: { ids } });
    toast('账号顺序已保存');
    lastHash.accounts = '';
    refresh();
  } catch (err) {
    restoreOrder(dragOriginIds);
    toast(err.message, 4000);
  }
});

$('#btnWarmupAll').addEventListener('click', async () => {
  if (!STATE || !STATE.accounts.length) return toast('先建一个账号');
  if (STATE.warmupBatch && STATE.warmupBatch.status === 'running') return toast('批量养号正在进行中');
  const opened = STATE.sessions.length;
  const msg = `将对全部 ${STATE.accounts.length} 个账号依次养号：\n`
    + '打开 → 养号 → 关闭，完成一个再开下一个，全程只开一个浏览器。\n'
    + (opened ? `\n当前有 ${opened} 个浏览器开着，会先被关闭。\n` : '')
    + '\n单个账号失败会跳过并继续，直到全部跑完一遍。耗时较长，确认开始？';
  if (!confirm(msg)) return;
  dismissedBatchId = null;
  try {
    const r = await api('/api/warmup-all', { method: 'POST', body: {} });
    toast(`批量养号已启动：共 ${r.total} 个账号，串行执行`, 3600);
    refresh();
  } catch (e) { toast(e.message, 4200); }
});

$('#btnStopBatch').addEventListener('click', async () => {
  try {
    const r = await api('/api/warmup-all/cancel', { method: 'POST', body: {} });
    toast(`已停止，跳过 ${r.skipped} 个未开始的账号；当前账号跑完这一轮后关闭`, 4600);
    refresh();
  } catch (e) { toast(e.message, 4000); }
});

$('#btnDismissBatch').addEventListener('click', () => {
  dismissedBatchId = STATE && STATE.warmupBatch ? STATE.warmupBatch.startedAt : null;
  $('#batchWarmup').hidden = true;
});

$('#btnResetOrder').addEventListener('click', async () => {
  if (!STATE || !STATE.accounts.length) return;
  const ids = STATE.accounts.slice()
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .map((a) => a.id);
  try {
    await api('/api/accounts/reorder', { method: 'POST', body: { ids } });
    lastHash.accounts = '';
    refresh();
    toast('已按创建时间恢复默认顺序');
  } catch (e) { toast(e.message, 4000); }
});

$('#accountGrid').addEventListener('click', (e) => {
  const editEl = e.target.closest('[data-edit]');
  if (editEl) { beginRename(editEl); return; }
  if (e.target.closest('.card-name-input, .card-note-input')) return;

  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const card = btn.closest('.card');
  accountAction(card.dataset.id, btn.dataset.act, btn);
});

$('#postList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-post]');
  if (!btn) return;
  const { post: act, id, path: shotPath } = btn.dataset;
  try {
    if (act === 'run') { await api(`/api/posts/${id}/run`, { method: 'POST', body: {} }); toast('已开始执行'); }
    else if (act === 'retry') { await api(`/api/posts/${id}/retry`, { method: 'POST', body: {} }); toast('已重新入队'); }
    else if (act === 'del') { await api(`/api/posts/${id}`, { method: 'DELETE' }); toast('已移除'); }
    else if (act === 'shot') { window.open('/api/logs/file/' + encodeURIComponent(shotPath.split(/[\\/]/).pop()), '_blank'); }
    lastHash.posts = '';
    refresh();
  } catch (err) { toast(err.message, 4000); }
});

document.addEventListener('click', (e) => {
  if (e.target.matches('[data-close]') || e.target.classList.contains('modal-mask')) {
    e.target.closest('.modal-mask').classList.remove('open');
  }
});

$('#btnClearLog').addEventListener('click', () => {
  const el = $('#logList');
  el.scrollTop = 0;
});

/* ---------------- 节点替换（端口不变） ---------------- */
let rnNodes = [];

function rnFill() {
  rnNodes = ((STATE && STATE.converters) || []).slice().sort((a, b) => a.port - b.port);
  $('#rnNode').innerHTML = rnNodes.length
    ? rnNodes.map((c) => `<option value="${esc(c.id)}">${esc(c.nodeName)} · ${esc(c.localProxy)} · ${esc(c.server)}:${esc(c.serverPort)}</option>`).join('')
    : '<option value="">（当前没有已启用的节点）</option>';
  rnShowCur();
}

function rnShowCur() {
  const c = rnNodes.find((x) => x.id === $('#rnNode').value);
  if (!c) { $('#rnCur').textContent = ''; return; }
  const used = ((STATE && STATE.accounts) || [])
    .filter((a) => String(a.proxy || '').includes(`127.0.0.1:${c.port}`)).length;
  $('#rnCur').textContent =
    `当前：${c.nodeName} · ${c.protocol || ''} ${c.server}:${c.serverPort} → ${c.localProxy}；` +
    `绑定 ${used} 个账号（端口不变，账号无需改动）`;
}

$('#btnReplaceNode').addEventListener('click', () => {
  rnFill();
  $('#rnLink').value = '';
  $('#modalReplaceNode').classList.add('open');
});
$('#rnNode').addEventListener('change', rnShowCur);

$('#btnRnSubmit').addEventListener('click', async () => {
  const id = $('#rnNode').value;
  const link = $('#rnLink').value.trim();
  if (!id) return toast('当前没有可替换的节点');
  if (!link) return toast('请粘贴新的分享链接', 3500);
  const btn = $('#btnRnSubmit');
  btn.disabled = true;
  btn.textContent = '替换中…';
  try {
    const r = await api(`/api/proxy/converters/${encodeURIComponent(id)}/replace`, {
      method: 'POST', body: { link }
    });
    $('#modalReplaceNode').classList.remove('open');
    $('#rnLink').value = '';
    lastHash.exitCheck = '';
    await refresh();
    toast(`已替换 ${r.active.nodeName} → ${r.active.server}:${r.active.serverPort}，` +
      `端口 ${r.active.port} 不变，${r.usedBy.length} 个账号自动生效。建议点「测试全部节点」复测`, 6500);
  } catch (e) {
    toast(e.message, 5500);
  } finally {
    btn.disabled = false;
    btn.textContent = '确认替换';
  }
});

/* ---------------- 节点连通性检测按钮 ---------------- */
$('#btnCheckNodes').addEventListener('click', async () => {
  const btn = $('#btnCheckNodes');
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = '检测中…';
  const box = $('#nodeCheck');
  box.hidden = false;
  box.innerHTML = '<div class="node-pending">正在并行实测全部出口（链路 / 出口 IP / TikTok 可达性），通常需要 5–15 秒…</div>';
  try {
    const r = await api('/api/proxy/converters/check', { method: 'POST', body: {} });
    if (STATE) STATE.exitCheck = r;
    lastHash.exitCheck = '';
    renderNodeCheck(STATE || { exitCheck: r });
    toast(r.badCount
      ? `检测完成：正常 ${r.okCount} · 异常 ${r.badCount}，展开「节点连通性」看原因`
      : `检测完成：${r.okCount} 个节点全部正常`, 4200);
  } catch (e) {
    toast(e.message, 4200);
    if (!STATE || !STATE.exitCheck) box.hidden = true;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

/* ---------------- 私信自动回复交互 ---------------- */
const withBusy = async (btn, label, fn) => {
  if (btn.disabled) return;
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = label;
  try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; }
};

function openArConfig() {
  const cfg = (STATE && STATE.autoReply && STATE.autoReply.config) || {};
  const ids = cfg.accountIds || [];
  $('#arEnabled').value = cfg.enabled ? '1' : '0';
  $('#arDryRun').value = cfg.dryRun === false ? '0' : '1';
  $('#arLinks').value = (cfg.links || []).join('\n');
  $('#arTemplate').value = cfg.template || '';
  $('#arLinkMode').value = cfg.linkMode || 'first';
  $('#arIncludeExisting').value = cfg.includeExisting === false ? '0' : '1';
  $('#arIncludeRequests').value = cfg.includeRequests === false ? '0' : '1';
  $('#arKeywords').value = (cfg.keywords || []).join('\n');
  $('#arPoll').value = cfg.pollSeconds ?? 60;
  $('#arDaily').value = cfg.dailyLimit ?? 50;
  $('#arMinDelay').value = cfg.minDelayMs ?? 3000;
  $('#arMaxDelay').value = cfg.maxDelayMs ?? 9000;

  const accs = (STATE && STATE.accounts) || [];
  $('#arAccounts').innerHTML = accs.length
    ? accs.map((a) => `
        <label class="ar-acct">
          <input type="checkbox" value="${esc(a.id)}" ${ids.includes(a.id) ? 'checked' : ''} />
          <span>${esc(a.name)}</span>
        </label>`).join('')
    : '<span class="ar-tip">还没有账号，请先新建账号。</span>';
  $('#modalAr').classList.add('open');
}

function collectArConfig() {
  return {
    enabled: $('#arEnabled').value === '1',
    dryRun: $('#arDryRun').value !== '0',
    links: $('#arLinks').value.split('\n').map((s) => s.trim()).filter(Boolean),
    template: $('#arTemplate').value,
    linkMode: $('#arLinkMode').value,
    includeExisting: $('#arIncludeExisting').value !== '0',
    includeRequests: $('#arIncludeRequests').value !== '0',
    keywords: $('#arKeywords').value.split('\n').map((s) => s.trim()).filter(Boolean),
    accountIds: [...$('#arAccounts').querySelectorAll('input:checked')].map((i) => i.value),
    pollSeconds: Number($('#arPoll').value),
    dailyLimit: Number($('#arDaily').value),
    minDelayMs: Number($('#arMinDelay').value),
    maxDelayMs: Number($('#arMaxDelay').value)
  };
}

$('#btnArConfig').addEventListener('click', openArConfig);

$('#btnArSave').addEventListener('click', async () => {
  const data = collectArConfig();
  if (!data.links.length) { toast('至少填一个商品/店铺链接', 3600); return; }
  if (!data.dryRun && !confirm(
    '确认切换到「正式发送」吗？\n\n开启后，匹配到新私信会真的把带链接的消息发给客户，发出后不可撤回。\n建议先保持试跑、核对清单里的文案无误再切换。'
  )) return;
  if (data.enabled && !data.accountIds.length) {
    toast('启用了总开关，但没勾选任何账号，请先在下方勾选', 4000); return;
  }
  await withBusy($('#btnArSave'), '保存中…', async () => {
    try {
      await api('/api/auto-reply/config', { method: 'PATCH', body: data });
      $('#modalAr').classList.remove('open');
      lastHash.autoReply = '';
      await refresh();
      toast(data.dryRun ? '已保存（试跑模式，不会真发消息）' : '已保存（正式发送模式已开启）', 4200);
    } catch (e) { toast(e.message, 4200); }
  });
});

$('#btnArScan').addEventListener('click', async (e) => {
  await withBusy(e.currentTarget, '扫描中…', async () => {
    try {
      const r = await api('/api/auto-reply/scan', { method: 'POST', body: {} });
      lastHash.autoReply = '';
      await refresh();
      toast(r.errors && r.errors.length
        ? `扫描完成：新增 ${r.newCount || 0} 条，${r.errors.length} 个账号异常（看运行日志）`
        : `扫描完成：${r.accounts || 0} 个账号，新增 ${r.newCount || 0} 条待发送`, 4200);
    } catch (err) { toast(err.message, 4600); }
  });
});

$('#btnArCheck').addEventListener('click', async (e) => {
  const box = $('#arCheckResult');
  box.hidden = false;
  box.innerHTML = '<div class="node-pending">正在只读核对主收件箱与 Message requests（不点发送、不发出任何消息），可能需要 20–60 秒…</div>';
  await withBusy(e.currentTarget, '检测中…', async () => {
    try {
      const r = await api('/api/auto-reply/check', { method: 'POST', body: {} });
      box.innerHTML = (r.results || []).map((x) => {
        if (!x.ok) return `<div class="ar-check-item is-bad"><b>${esc(x.accountName || x.accountId)}</b> · 检测失败：${esc(x.error || '未知原因')}</div>`;
        const convs = x.conversations || [];
        const names = convs.slice(0, 6).map((c) =>
          esc(c.nickname || '(未命名)') +
          (c.source === 'requests' ? '〔请求〕' : '') +
          (c.preview ? `（${esc(String(c.preview).slice(0, 24))}）` : '')
        ).join('、');
        const reqLine = x.includeRequests === false
          ? '<span class="ar-check-warn">配置已关闭 Message requests 监控</span>'
          : `Message requests <b>${x.requestCount ?? 0}</b> 个${x.hasRequestsEntry ? '' : ' · 该账号暂无请求入口'}`;
        return `<div class="ar-check-item">
          <b>${esc(x.accountName)}</b> · 主收件箱 <b>${x.inboxCount ?? x.convCount}</b> 个 · <span class="ar-check-ok">${reqLine}</span><br />
          <span>页面 ${esc(x.pageUrl)}</span><br />
          <span>会话页 ${esc(x.frameUrl)}</span><br />
          <span>会话示例：${names || '（空）'}${convs.length > 6 ? ' …' : ''}</span>
          ${x.requestsError ? `<div class="ar-check-warn">请求视图读取失败：${esc(x.requestsError)}</div>` : ''}
          <div class="ar-check-note">${esc(x.note || '')}</div>
        </div>`;
      }).join('') || '<div class="node-pending">没有可检测的账号。</div>';
    } catch (err) {
      box.innerHTML = `<div class="ar-check-item is-bad">检测失败：${esc(err.message)}</div>`;
    }
  });
});

$('#btnArReset').addEventListener('click', async () => {
  if (!confirm('确认清空全部自动回复记录与基线吗？\n\n清空后下一轮会把当前所有会话重新当成新私信，可能在试跑清单里再次出现。')) return;
  try {
    await api('/api/auto-reply/reset', { method: 'POST', body: {} });
    lastHash.autoReply = '';
    await refresh();
    toast('已清空记录与基线');
  } catch (e) { toast(e.message, 4000); }
});

$('#arList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-ar-act]');
  if (!btn) return;
  const item = btn.closest('.ar-item');
  const id = item && item.dataset.id;
  if (!id) return;
  const act = btn.dataset.arAct;
  const cust = (item.querySelector('.ar-cust') || {}).textContent || '该客户';
  if (act === 'send' && !confirm(`确认把这条回复真的发送给 ${cust} 吗？\n\n消息发出后不可撤回。`)) return;
  btn.disabled = true;
  try {
    if (act === 'send') await api(`/api/auto-reply/records/${id}/send`, { method: 'POST', body: {} });
    else if (act === 'ignore') await api(`/api/auto-reply/records/${id}/ignore`, { method: 'POST', body: {} });
    else if (act === 'del') await api(`/api/auto-reply/records/${id}`, { method: 'DELETE' });
    lastHash.autoReply = '';
    await refresh();
    toast(act === 'send' ? '已发送' : act === 'ignore' ? '已忽略' : '已移除');
  } catch (err) { toast(err.message, 4200); btn.disabled = false; }
});

document.querySelectorAll('.ar-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    arTab = tab.dataset.arTab;
    document.querySelectorAll('.ar-tab').forEach((t) => t.classList.toggle('is-active', t === tab));
    lastHash.autoReply = '';
    renderAutoReply(STATE || { autoReply: null });
  });
});

/* ---------------- 启动 ---------------- */
refresh();
setInterval(refresh, 5000);
