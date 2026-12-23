/**
 * TK 多账号隔离工作台 · 服务端
 * ---------------------------------------------------------------
 * 本地运行，不对外暴露。负责：账号档案、代理绑定、浏览器实例、
 * 养号任务、发布队列、出口自检。
 */

import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import {
  load, save, newId, newSeed, addLog, findAccount, findPost,
  PROFILE_ROOT, VIDEO_ROOT, LOG_ROOT, DATA_ROOT
} from './store.js';
import { COUNTRIES, buildFingerprint } from './fingerprint.js';
import {
  launchAccount, closeAccount, closeAll, listSessions, getSession,
  inspectExit, inspectWebrtc, parseProxy, maskProxy, getChromiumMajor
} from './browser.js';
import { runWarmup, WARMUP_PLANS, isLoggedIn } from './warmup.js';
import { publishVideo } from './publisher.js';
import {
  resolveProxyInput, startConverter, replaceConverter, stopConverter, listConverters,
  restoreConverter, stopAllConverters, checkExit, probeGeo, probeHttps
} from './proxyimport.js';
import {
  getAutoReply, updateConfig, publicState, tick, checkAccountPage,
  sendRecord, ignoreRecord, deleteRecord, resetBaseline, dropTab
} from './autoreply.js';

const PORT = Number(process.env.PORT || 7788);
// 「启动」按钮的落地页：直接进 For You 推荐流，和养号引擎刷的是同一个页面
const TIKTOK_FEED_URL = 'https://www.tiktok.com/foryou';
const app = express();
app.use(express.json({ limit: '2mb' }));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  const msg = cleanError(e);
  addLog('error', `接口异常 ${req.method} ${req.path}: ${msg}`);
  res.status(500).json({ error: msg });
});

/** Playwright 抛的错会带 ANSI 颜色码 + 多行 Call log，日志和前端结果都会被弄脏 */
function cleanError(e) {
  const raw = String((e && e.message) || e || '未知错误');
  return raw.split('\n')[0].replace(/\x1b\[[0-9;]*m/g, '').trim() || '未知错误';
}

/** 从账号代理串里取本地出口端口；只对 127.0.0.1 的 sing-box 出口做探测 */
function localProxyPort(raw) {
  try {
    const p = parseProxy(raw);
    if (!p || !p.server) return null;
    const u = new URL(p.server);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port
      ? Number(u.port) : null;
  } catch { return null; }
}

/* ---------------- 节点连通性检测状态 ---------------- */
let exitCheckRunning = false;
let lastExitCheck = null;

/* ---------------- 视频上传 ---------------- */
const storage = multer.diskStorage({
  destination: (req, file, cb) => { fs.mkdirSync(VIDEO_ROOT, { recursive: true }); cb(null, VIDEO_ROOT); },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, `${Date.now()}-${newId()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(mp4|mov|webm|m4v)$/i.test(file.originalname);
    cb(ok ? null : new Error('仅支持 mp4 / mov / webm'), ok);
  }
});

/* ---------------- 串行任务队列 ---------------- */
const queue = [];
let running = false;
let warmupBatch = null; // 一键全部养号的进度状态，重启服务即清空

function enqueue(name, fn, meta = {}) {
  const job = { name, fn, ...meta };
  queue.push(job);
  pump();
  return job;
}

async function pump() {
  if (running || queue.length === 0) return;
  running = true;
  const job = queue.shift();
  addLog('info', `开始任务：${job.name}`);
  try {
    await job.fn();
  } catch (e) {
    addLog('error', `任务失败 ${job.name}: ${cleanError(e)}`);
  } finally {
    running = false;
    setImmediate(pump);
  }
}

/* ---------------- 状态 ---------------- */
app.get('/api/state', wrap(async (req, res) => {
  const db = load();
  const sessions = listSessions();
  res.json({
    countries: Object.entries(COUNTRIES).map(([code, c]) => ({ code, label: c.label })),
    stages: Object.entries(WARMUP_PLANS).map(([k, v]) => ({ key: k, label: v.label })),
    accounts: db.accounts.slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0))
      .map((a) => ({
        ...a,
        proxy: maskProxy(a.proxy),
        running: sessions.some((s) => s.accountId === a.id),
        queueCount: db.posts.filter((p) => p.accountId === a.id && p.status === 'pending').length
      })),
    proxies: db.proxies.map((p) => ({ ...p, masked: maskProxy(p.raw) })),
    posts: db.posts.slice().sort((a, b) => b.createdAt - a.createdAt),
    warmupSchedules: (db.warmupSchedules || []).slice().sort((a, b) => a.at - b.at),
    schedules: (db.schedules || []).slice().sort((a, b) => a.at - b.at).map((s) => {
      const p = s.lastPostId ? db.posts.find((x) => x.id === s.lastPostId) : null;
      return { ...s, lastPostStatus: p ? p.status : null, lastPostResult: p ? p.result : '' };
    }),
    logs: db.logs.slice(-200).reverse(),
    sessions,
    converters: listConverters(),
    exitCheck: lastExitCheck,
    autoReply: publicState(),
    queueLength: queue.length,
    runningNow: running,
    warmupBatch: warmupBatch ? { ...warmupBatch, results: warmupBatch.results.slice() } : null
  });
}));

/* ---------------- 账号 ---------------- */
app.post('/api/accounts', wrap(async (req, res) => {
  const { name, country, proxy, handle, note, stage } = req.body || {};
  if (!name || !COUNTRY_OK(country)) return res.status(400).json({ error: '需要名称和有效国家' });

  if (proxy && proxy.trim()) {
    try { parseProxy(proxy); } catch (e) { return res.status(400).json({ error: e.message }); }
  }

  const db = load();
  const id = newId('acc_');
  const seed = newSeed();
  const major = await getChromiumMajor();
  const fp = buildFingerprint(seed, country, { chromeMajor: major });

  const account = {
    id,
    name: String(name).trim(),
    handle: handle ? String(handle).trim().replace(/^@/, '') : '',
    country: country.toLowerCase(),
    countryLabel: COUNTRIES[country.toLowerCase()].label,
    proxy: proxy ? String(proxy).trim() : '',
    seed,
    fingerprint: fp,
    stage: stage || 'new',
    note: note || '',
    // 自定义排序：新账号排到最后，已有账号的 order 不动
    order: db.accounts.reduce((m, a) => Math.max(m, typeof a.order === 'number' ? a.order : -1), -1) + 1,
    createdAt: Date.now(),
    lastOpenedAt: null,
    lastWarmupAt: null,
    warmupRuns: 0,
    postCount: 0,
    loginVerified: false
  };

  db.accounts.push(account);
  save();
  addLog('info', `创建账号 ${account.name}（${account.countryLabel}）· 时区 ${fp.timezoneId} · 语言 ${fp.locale}`, id);

  res.json({ account: { ...account, proxy: maskProxy(account.proxy) } });
}));

/** 自定义排序：按前端给出的 id 顺序重排并持久化；刷新、重启后依然保持 */
app.post('/api/accounts/reorder', wrap(async (req, res) => {
  const ids = req.body && req.body.ids;
  const db = load();
  const valid = Array.isArray(ids)
    && ids.length === db.accounts.length
    && new Set(ids).size === ids.length
    && ids.every((id) => db.accounts.some((a) => a.id === id));
  if (!valid) return res.status(400).json({ error: '排序列表与当前账号不匹配，请刷新页面后重试' });

  const byId = new Map(db.accounts.map((a) => [a.id, a]));
  db.accounts = ids.map((id, i) => {
    const a = byId.get(id);
    a.order = i;
    return a;
  });
  save();
  addLog('info', `账号顺序已调整（共 ${ids.length} 个）`);
  res.json({ ok: true });
}));

function COUNTRY_OK(c) {
  return c && Object.prototype.hasOwnProperty.call(COUNTRIES, String(c).toLowerCase());
}

app.patch('/api/accounts/:id', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  const { name, handle, note, stage, proxy } = req.body || {};

  if (proxy !== undefined) {
    if (proxy && proxy.trim()) {
      try { parseProxy(proxy); } catch (e) { return res.status(400).json({ error: e.message }); }
    }
    if (getSession(a.id)) return res.status(400).json({ error: '请先关闭浏览器再更换代理' });
    a.proxy = proxy.trim();
  }
  if (name !== undefined) a.name = String(name).trim();
  if (handle !== undefined) a.handle = String(handle).trim().replace(/^@/, '');
  if (note !== undefined) a.note = String(note);
  if (stage !== undefined && WARMUP_PLANS[stage]) a.stage = stage;

  save();
  res.json({ ok: true });
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const db = load();
  const idx = db.accounts.findIndex((a) => a.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '账号不存在' });

  await closeAccount(req.params.id);
  dropTab(req.params.id); // 顺手清掉私信自动回复为该账号保留的监控 tab
  db.autoReply && db.autoReply.baseline && delete db.autoReply.baseline[req.params.id];

  // 只允许删除 PROFILE_ROOT 内部目录，杜绝路径穿越
  const dir = path.resolve(PROFILE_ROOT, req.params.id);
  if (dir.startsWith(path.resolve(PROFILE_ROOT) + path.sep)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const name = db.accounts[idx].name;
  db.accounts.splice(idx, 1);
  db.accounts.forEach((a, i) => { a.order = i; }); // 删掉后把顺序号压紧，不留空洞
  db.posts = db.posts.filter((p) => p.accountId !== req.params.id);
  // 账号没了，它的定时任务也不能留着空转
  db.schedules = (db.schedules || []).filter((s) => s.accountId !== req.params.id);
  save();
  addLog('warn', `已删除账号 ${name} 及其浏览器配置`);
  res.json({ ok: true });
}));

/* ---------------- 浏览器实例 ---------------- */
app.post('/api/accounts/:id/open', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });

  // 记录调用前是否已有实例：复用浏览器时不要打断用户正在看的页面
  const alreadyRunning = !!getSession(a.id);
  const s = await launchAccount(a, PROFILE_ROOT);
  a.lastOpenedAt = Date.now();
  save();

  addLog('info', `启动隔离浏览器 · ${a.name} · 出口 ${maskProxy(a.proxy) || '直连（不建议）'}`, a.id);
  res.json({ ok: true });

  // 新启动的浏览器直接落到 TikTok 推荐页，不再停在 about:blank。
  // 放到后台异步执行：跨境代理下页面可能加载几十秒，不能把接口和界面卡住。
  // 只等 commit（收到响应头即切换 URL/标题），避免代理慢时标签长时间空白。
  // 调用方仍可显式传 url 覆盖（想打开指定页面时）。
  if (!alreadyRunning) {
    const target = (req.body && req.body.url) || TIKTOK_FEED_URL;
    s.page.goto(target, { waitUntil: 'commit', timeout: 45000 })
      .then(() => addLog('info', `已进入 ${target} · ${a.name}`, a.id))
      .catch((e) => addLog('warn', `页面加载失败 ${target}：${e.message} · ${a.name}`, a.id));
  }

  // 启动后顺手在后台探一次真实出口 IP，回填到卡片上。
  // 不阻塞接口返回，失败也不打扰用户（代理不通时自检按钮才该报错）。
  inspectExit(a.id, a)
    .then((r) => {
      if (!r.geo || !r.geo.ip) return;
      const acc = findAccount(a.id);
      if (!acc) return;
      acc.lastGeo = {
        ip: r.geo.ip,
        country: r.geo.country || '',
        city: r.geo.city || '',
        org: r.geo.org || ''
      };
      acc.lastGeoAt = Date.now();
      save();
    })
    .catch(() => {});
}));

app.post('/api/accounts/:id/login', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  const s = await launchAccount(a, PROFILE_ROOT);
  await s.page.goto('https://www.tiktok.com/login', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  addLog('info', `打开登录页，请在弹出的浏览器里手动完成登录 · ${a.name}`, a.id);
  res.json({ ok: true, message: '已打开登录页，请在浏览器窗口内手动登录' });
}));

app.post('/api/accounts/:id/verify-login', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  const s = getSession(a.id);
  if (!s) return res.status(400).json({ error: '浏览器未启动' });
  const ok = await isLoggedIn(s.page);
  a.loginVerified = ok;
  save();
  addLog(ok ? 'info' : 'warn', `登录态检查：${ok ? '已登录' : '未登录'} · ${a.name}`, a.id);
  res.json({ ok });
}));

app.post('/api/accounts/:id/close', wrap(async (req, res) => {
  const done = await closeAccount(req.params.id);
  res.json({ ok: done });
}));

app.post('/api/accounts/:id/check', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  if (!getSession(a.id)) return res.status(400).json({ error: '请先启动浏览器' });
  const result = await inspectExit(a.id, a);

  // 把这次实测到的出口落到账号上，卡片上就能直接看到 IP，
  // 不用每次点自检才知道自己从哪个 IP 出去。
  if (result.geo && result.geo.ip) {
    a.lastGeo = {
      ip: result.geo.ip,
      country: result.geo.country || '',
      city: result.geo.city || '',
      org: result.geo.org || ''
    };
    a.lastGeoAt = Date.now();
    save();
  }

  const warnTxt = result.warnings && result.warnings.length ? ` · 注意 ${result.warnings.join('；')}` : '';
  addLog(result.ok ? 'info' : 'warn',
    `出口自检 ${a.name}：${result.geo && result.geo.ip} ${result.geo && result.geo.country} ${result.geo && result.geo.org || ''}` +
    (result.mismatch.length ? ` · 异常 ${result.mismatch.join('；')}` : ' · 一致') + warnTxt, a.id);
  res.json(result);
}));

app.post('/api/accounts/:id/webrtc', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  if (!getSession(a.id)) return res.status(400).json({ error: '请先启动浏览器' });
  const r = await inspectWebrtc(a.id);
  addLog(r.ok ? 'info' : 'warn', `WebRTC 检测 ${a.name}：${r.note}`, a.id);
  res.json(r);
}));

/* ---------------- 养号 ---------------- */
/**
 * 跑一遍养号。closeAfter=true 时独占浏览器：先关再开，跑完必关。
 * 单账号手动养号沿用旧行为（保持浏览器打开），一键全部养号用 true。
 */
async function performWarmup(acc, stage, closeAfter = false) {
  if (!acc) throw new Error('账号已不存在，可能刚被删除');
  if (closeAfter) await closeAccount(acc.id);
  try {
    const s = await launchAccount(acc, PROFILE_ROOT);
    const r = await runWarmup(s.page, stage, (m) => addLog('info', m, acc.id));
    acc.warmupRuns = (acc.warmupRuns || 0) + 1;
    acc.lastWarmupAt = Date.now();
    // 养够次数自动进入下一阶段，但仍然要求人工确认，不自动放开
    if (acc.stage === 'new' && acc.warmupRuns >= 3) acc.stage = 'warming';
    else if (acc.stage === 'warming' && acc.warmupRuns >= 10) acc.stage = 'ready';
    save();
    addLog('info', `养号完成 · 滚动 ${r.scrollTotal} 次 · 点赞 ${r.likeCount} 次 · 当前阶段 ${acc.stage}`, acc.id);
    return { ok: true, scrollTotal: r.scrollTotal, likeCount: r.likeCount };
  } finally {
    if (closeAfter) {
      const closed = await closeAccount(acc.id).catch(() => false);
      if (closed) addLog('info', '养号结束，浏览器已关闭', acc.id);
    }
  }
}

app.post('/api/accounts/:id/warmup', wrap(async (req, res) => {
  const a = findAccount(req.params.id);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  const stage = req.body && req.body.stage && WARMUP_PLANS[req.body.stage] ? req.body.stage : a.stage;

  enqueue(`养号 · ${a.name} · ${WARMUP_PLANS[stage].label}`, async () => {
    await performWarmup(findAccount(a.id), stage, false);
  });

  res.json({ ok: true, message: '养号任务已入队，浏览器会保持打开' });
}));

/* ---------------- 一键全部养号（串行） ---------------- */
/**
 * 把每个账号排成一个独立队列任务：关闭 → 打开 → 养号 → 关闭。
 * pump() 一次只跑一个任务，天然保证「完成一个、关掉、再开下一个」；
 * 单个账号失败会记录后继续，不会中断整批。
 */
/**
 * 抽成函数是为了让「定时养号」与手动按钮走完全相同的执行链路。
 * meta.sourceScheduleId 用于批次结束后把结果回填到对应的定时计划。
 */
async function startWarmupAllBatch(reqIds = null, meta = {}) {
  if (warmupBatch && warmupBatch.status === 'running') {
    const e = new Error('批量养号正在进行中，请先停止或等待完成');
    e.status = 409;
    throw e;
  }

  const db = load();
  const ordered = db.accounts.slice().sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0)
  );
  const ids = Array.isArray(reqIds) && reqIds.length ? reqIds : null;
  const targets = ids
    ? ids.map((id) => ordered.find((a) => a.id === id)).filter(Boolean)
    : ordered;
  if (!targets.length) {
    const e = new Error('没有可养号的账号');
    e.status = 400;
    throw e;
  }

  // 全程保持「同一时刻只有一个浏览器」：先关掉手工打开的实例
  const opened = listSessions();
  const batch = {
    startedAt: Date.now(),
    status: 'running',
    total: targets.length,
    done: 0,
    current: null,
    currentName: '',
    results: [],
    finishedAt: null,
    skipped: 0,
    closedSessions: opened.length,
    sourceScheduleId: meta.sourceScheduleId || null
  };
  // 同步占位，必须放在第一个 await 之前：两条定时计划同一刻到点时，
  // 后一条会在函数开头的 running 检查被拦下，不会叠加成两个批次。
  warmupBatch = batch;
  await closeAll();
  addLog('info', `一键全部养号启动：共 ${batch.total} 个账号，依次「打开 → 养号 → 关闭」`
    + (opened.length ? `；已先关闭 ${opened.length} 个手工打开的浏览器` : '')
    + (batch.sourceScheduleId ? '（由定时养号触发）' : ''));

  targets.forEach((acc, i) => {
    enqueue(`批量养号 ${i + 1}/${batch.total} · ${acc.name}`, async () => {
      if (batch.status === 'cancelled') return;
      batch.current = acc.id;
      batch.currentName = acc.name;
      addLog('info', `批量养号 ${i + 1}/${batch.total}：${acc.name} 开始`, acc.id);
      try {
        const r = await performWarmup(findAccount(acc.id), acc.stage, true);
        batch.results.push({ id: acc.id, name: acc.name, ok: true, scrollTotal: r.scrollTotal, likeCount: r.likeCount });
        addLog('info', `批量养号 ${i + 1}/${batch.total}：${acc.name} 完成，浏览器已关闭`, acc.id);
      } catch (e) {
        let reason = cleanError(e);
        // 网络类失败时顺手实测一次该账号的本地出口：说清是「节点挂了」还是「页面偶发抖动」
        const port = localProxyPort(acc.proxy);
        if (port && /出口|连接|超时|重置|代理|net::|无法打开|ERR_|波动|导航/.test(reason)) {
          const chk = await checkExit(port).catch(() => ({ ok: false, error: '检测异常' }));
          reason += chk.ok
            ? '（该账号本地出口实测可用，本次为页面连接波动）'
            : `（本地出口 ${port} 实测不通${chk.error ? `：${cleanError(chk.error)}` : ''}，节点可能已失效，建议更换节点或重新导入订阅）`;
        }
        batch.results.push({ id: acc.id, name: acc.name, ok: false, error: reason });
        addLog('warn', `批量养号 ${i + 1}/${batch.total}：${acc.name} 失败（${reason}），继续下一个`, acc.id);
      } finally {
        batch.done++;
        batch.current = null;
        batch.currentName = '';
        if (batch.done >= batch.total && batch.status === 'running') {
          batch.status = 'done';
          batch.finishedAt = Date.now();
          const ok = batch.results.filter((r) => r.ok).length;
          addLog('info', `一键全部养号完成：成功 ${ok} 个 · 失败 ${batch.total - ok} 个 · 共 ${batch.total} 个`);
          recordWarmupBatchResult(batch);
        }
      }
    }, { batchId: batch.startedAt });
  });

  return batch;
}

/** 批次结束后把成功/失败摘要写回触发它的定时养号计划 */
function recordWarmupBatchResult(batch) {
  if (!batch || !batch.sourceScheduleId) return;
  const s = (load().warmupSchedules || []).find((x) => x.id === batch.sourceScheduleId);
  if (!s) return;
  const ok = batch.results.filter((r) => r.ok).length;
  const fail = batch.results.length - ok;
  s.lastResult = batch.status === 'cancelled'
    ? `批次被停止 · 成功 ${ok} · 失败 ${fail} · 跳过 ${batch.skipped || 0}`
    : `成功 ${ok} · 失败 ${fail} · 共 ${batch.total}`;
  s.lastBatchAt = Date.now();
  s.updatedAt = Date.now();
  save();
  addLog('info', `定时养号结果回填 · ${s.name} · ${s.lastResult}`);
}

app.post('/api/warmup-all', wrap(async (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    const batch = await startWarmupAllBatch(ids);
    res.json({ ok: true, total: batch.total, closedSessions: batch.closedSessions });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
}));

app.post('/api/warmup-all/cancel', wrap(async (req, res) => {
  if (!warmupBatch || warmupBatch.status !== 'running') {
    return res.status(400).json({ error: '当前没有进行中的批量养号' });
  }
  let removed = 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].batchId === warmupBatch.startedAt) { queue.splice(i, 1); removed++; }
  }
  warmupBatch.status = 'cancelled';
  warmupBatch.finishedAt = Date.now();
  warmupBatch.skipped = removed;
  addLog('warn', `批量养号已停止：跳过 ${removed} 个未开始的账号`
    + (warmupBatch.currentName ? `；当前 ${warmupBatch.currentName} 会跑完这一轮再关闭` : ''));
  recordWarmupBatchResult(warmupBatch);
  res.json({ ok: true, skipped: removed });
}));

/* ---------------- 代理 ---------------- */
app.post('/api/proxies', wrap(async (req, res) => {
  const { label, raw, country, note } = req.body || {};
  if (!raw) return res.status(400).json({ error: '代理地址不能为空' });
  try { parseProxy(raw); } catch (e) { return res.status(400).json({ error: e.message }); }

  const db = load();
  const p = {
    id: newId('px_'),
    label: label || maskProxy(raw),
    raw: String(raw).trim(),
    country: country || '',
    note: note || '',
    createdAt: Date.now()
  };
  db.proxies.push(p);
  save();
  addLog('info', `新增代理 ${p.label}`);
  res.json({ ok: true, proxy: { ...p, masked: maskProxy(p.raw) } });
}));

app.delete('/api/proxies/:id', wrap(async (req, res) => {
  const db = load();
  const idx = db.proxies.findIndex((p) => p.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '代理不存在' });
  const inUse = db.accounts.some((a) => a.proxy === db.proxies[idx].raw);
  if (inUse) return res.status(400).json({ error: '该代理仍被账号引用，请先解绑' });
  db.proxies.splice(idx, 1);
  save();
  res.json({ ok: true });
}));

/* ---------------- 代理链接导入 ---------------- */
/**
 * 粘一条 ss/tuic/vless/vmess/trojan/订阅 链接进来，返回一个能直接填进
 * 「新建账号」的本地出口：http://127.0.0.1:PORT
 */
app.post('/api/proxy/resolve', wrap(async (req, res) => {
  const { link, index } = req.body || {};
  const resolved = await resolveProxyInput(link);

  const pick = Number.isInteger(index) && resolved.fullNodes[index]
    ? index
    : 0;
  const node = resolved.fullNodes[pick];

  const info = await startConverter(node, { preferredPort: undefined });

  // 出口国家能对上画像表就给出建议国家，账号时区/语言才能自洽
  const cc = info.geo && info.geo.countryCode;
  const suggestCountry = cc && COUNTRY_OK(cc) ? cc : null;
  const countryWarn = [];
  if (!suggestCountry) {
    countryWarn.push(`出口国家 ${(info.geo && info.geo.country) || '未知'}（${cc || '?'}）不在画像表里，账号只能手动选国家，自洽性检查会报错`);
  } else if (info.geo && info.geo.timezone) {
    const tzList = COUNTRIES[suggestCountry].tz;
    if (tzList && !tzList.includes(info.geo.timezone)) {
      countryWarn.push(`出口时区 ${info.geo.timezone} 不在 ${COUNTRIES[suggestCountry].label} 的常用时区表里，建议核对节点位置`);
    }
  }

  // 落库，服务重启后能自动把出口拉起来（否则已绑定该端口的账号会失联）
  const db = load();
  db.converters = (db.converters || []).filter((c) => c.key !== node.key);
  db.converters.push({
    key: node.key,
    nodeName: node.name,
    protocol: node.protocol,
    server: node.server,
    serverPort: node.serverPort,
    port: info.port,
    outbound: node.outbound,
    createdAt: Date.now()
  });
  save();

  addLog('info',
    `代理导入 · ${node.name} · ${node.protocol} ${node.server}:${node.serverPort} → http://127.0.0.1:${info.port}` +
    (info.geo ? ` · 出口 ${info.geo.ip} ${info.geo.country}/${info.geo.city}` : ' · 出口探测失败'));

  res.json({
    ok: true,
    source: resolved.source,
    total: resolved.nodes.length,
    nodes: resolved.nodes,
    active: info,
    suggestCountry,
    countryLabel: suggestCountry ? COUNTRIES[suggestCountry].label : '',
    warn: [...(info.warn || []), ...countryWarn],
    errors: resolved.errors.slice(0, 5)
  });
}));

app.get('/api/proxy/converters', wrap(async (req, res) => {
  res.json({ converters: listConverters() });
}));

app.post('/api/proxy/converters/:id/stop', wrap(async (req, res) => {
  const before = listConverters().find((c) => c.id === req.params.id);
  const done = stopConverter(req.params.id);
  if (done && before) {
    const db = load();
    db.converters = (db.converters || []).filter((c) => c.key !== before.key);
    save();
    addLog('warn', `已停止本地出口 http://127.0.0.1:${before.port}（${before.nodeName}）`);
  }
  res.json({ ok: done });
}));

/**
 * 原地替换节点的分享链接。本地端口与 converter id 保持不变，
 * 所以绑定该端口的账号一律不用改代理；失败会自动恢复原节点。
 */
app.post('/api/proxy/converters/:id/replace', wrap(async (req, res) => {
  const { link, index } = req.body || {};
  const before = listConverters().find((c) => c.id === req.params.id);
  if (!before) return res.status(404).json({ error: '节点不存在或已停止' });

  const resolved = await resolveProxyInput(link);
  const pick = Number.isInteger(index) && resolved.fullNodes[index] ? index : 0;
  const node = resolved.fullNodes[pick];

  const info = await replaceConverter(req.params.id, node);

  // 落库按端口替换：保持 port 不变，服务重启后 restoreConverter 会用新出站配置拉起
  const db = load();
  db.converters = (db.converters || []).filter((c) => Number(c.port) !== Number(info.port));
  db.converters.push({
    key: node.key,
    nodeName: node.name,
    protocol: node.protocol,
    server: node.server,
    serverPort: node.serverPort,
    port: info.port,
    outbound: node.outbound,
    createdAt: Date.now()
  });
  save();

  const usedBy = db.accounts
    .filter((a) => localProxyPort(a.proxy) === Number(info.port))
    .map((a) => ({ id: a.id, name: a.name }));

  // 旧检测结果里的服务器地址已失效，等下次「测试全部节点」重新生成
  lastExitCheck = null;

  addLog('info',
    `节点替换 · ${before.nodeName} · ${before.server}:${before.serverPort} → ` +
    `${node.server}:${node.serverPort} · 本地出口 ${info.localProxy} 不变 · 影响 ${usedBy.length} 个账号`);

  res.json({
    ok: true,
    before: { id: before.id, nodeName: before.nodeName, server: before.server, serverPort: before.serverPort, port: before.port },
    active: info,
    usedBy,
    warn: info.warn || []
  });
}));

/* ---------------- 节点连通性一键检测 ---------------- */
/**
 * 单个出口同时做三件事：链路是否通（ip-api）、真实出口归属、能否打开 TikTok 推荐页。
 * 三者并行，任何一项失败都只记录原因、绝不抛错，保证一批节点全都能测完。
 */
async function checkOneConverter(c, db) {
  const port = Number(c.port);
  const tGeo = Date.now();
  const [geoR, ttR] = await Promise.all([
    probeGeo(port, 8000)
      .then((geo) => ({ ok: true, geo, ms: Date.now() - tGeo }))
      .catch((e) => ({ ok: false, error: cleanError(e), ms: Date.now() - tGeo })),
    probeHttps(port, TIKTOK_FEED_URL, 12000)
  ]);

  const usedBy = db.accounts
    .filter((a) => localProxyPort(a.proxy) === port)
    .map((a) => ({ id: a.id, name: a.name }));

  // 判定只以「能不能真的打开 TikTok」为准。ip-api 是第三方接口，
  // 限流/故障时拿不到出口归属是常事，不能因此把一条好节点误判成坏的。
  const warnings = [];
  if (!geoR.ok) {
    warnings.push(`出口归属探测失败：${geoR.error}（第三方 IP 接口暂不可用，不影响连通性判定）`);
  }
  for (const w of c.warn || []) warnings.push(w);

  return {
    id: c.id, key: c.key, nodeName: c.nodeName, protocol: c.protocol || '',
    server: c.server || '', serverPort: c.serverPort || '', port,
    localProxy: c.localProxy || `http://127.0.0.1:${port}`,
    ok: ttR.ok,
    geo: geoR.ok ? { ...geoR.geo, ms: geoR.ms } : null,
    geoError: geoR.ok ? '' : geoR.error,
    tiktok: { ok: ttR.ok, status: ttR.status || 0, ms: ttR.ms, error: ttR.error || '' },
    warnings,
    usedBy,
    error: ttR.ok ? '' : `TikTok 不可达：${ttR.error || `HTTP ${ttR.status || 0}`}`
  };
}

app.post('/api/proxy/converters/check', wrap(async (req, res) => {
  if (exitCheckRunning) return res.status(409).json({ error: '检测正在进行中，请稍候' });

  const db = load();
  let list = listConverters();
  // 可选：只复测指定端口（便于单独验证某个出口，不影响界面默认「全部」行为）
  const reqPorts = req.body && Array.isArray(req.body.ports) ? req.body.ports : null;
  if (reqPorts) {
    const wanted = reqPorts.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
    if (!wanted.length) return res.status(400).json({ error: 'ports 需要是有效端口数组' });
    list = wanted.map((p) => list.find((c) => Number(c.port) === p) || {
      id: `adhoc_${p}`, key: `adhoc_${p}`, nodeName: `端口 ${p}`,
      protocol: '', server: '', serverPort: '', port: p,
      localProxy: `http://127.0.0.1:${p}`, warn: []
    });
  }

  if (!list.length) {
    const empty = {
      checkedAt: Date.now(), durationMs: 0,
      total: 0, okCount: 0, badCount: 0, results: []
    };
    lastExitCheck = empty;
    return res.json({ ok: true, ...empty });
  }

  exitCheckRunning = true;
  const t0 = Date.now();
  addLog('info', `节点连通性检测开始：共 ${list.length} 个出口（链路 / 出口归属 / TikTok 可达性）`);
  try {
    const results = await Promise.all(list.map((c) => checkOneConverter(c, db)));
    results.sort((a, b) => a.port - b.port);
    const summary = {
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
      total: results.length,
      okCount: results.filter((r) => r.ok).length,
      badCount: results.filter((r) => !r.ok).length,
      results
    };
    lastExitCheck = summary;
    addLog(summary.badCount ? 'warn' : 'info',
      `节点连通性检测完成：正常 ${summary.okCount} · 异常 ${summary.badCount} · 耗时 ${(summary.durationMs / 1000).toFixed(1)}s`);
    for (const r of results.filter((x) => !x.ok)) {
      addLog('warn', `节点异常 ${r.nodeName}（${r.localProxy}）：${r.error}` +
        (r.usedBy.length ? ` · 影响 ${r.usedBy.length} 个账号` : ''));
    }
    const geoWarn = results.filter((r) => r.geoError).length;
    if (geoWarn) {
      addLog('warn', `另有 ${geoWarn} 个节点出口归属未取得（第三方 IP 接口限流/暂不可用），不影响 TikTok 连通性判定`);
    }
    res.json({ ok: true, ...summary });
  } finally {
    exitCheckRunning = false;
  }
}));

/* ---------------- 私信自动回复 ---------------- */
/**
 * 客户私信（尤其问价）自动回一条带店铺/商品链接的引导消息。
 * 默认「试跑」：只生成待发送清单，不真发；切到正式模式才会自动发送。
 * 每个会话（data-conv-id）只处理一次，不重复骚扰。
 */
app.get('/api/auto-reply', wrap(async (req, res) => {
  res.json({ ok: true, ...publicState() });
}));

app.patch('/api/auto-reply/config', wrap(async (req, res) => {
  const cfg = updateConfig(req.body || {});
  addLog('info', `私信自动回复配置已更新 · ${cfg.enabled ? '已启用' : '已停用'} · ` +
    `${cfg.dryRun ? '试跑（不发送）' : '正式发送'} · ${cfg.accountIds.length} 个账号 · ${cfg.links.length} 个链接`);
  res.json({ ok: true, config: cfg });
}));

/** 手动立即扫描一轮。试跑模式随时可用；正式发送模式必须先开总开关，防误发 */
app.post('/api/auto-reply/scan', wrap(async (req, res) => {
  const cfg = getAutoReply().config;
  if (!cfg.enabled && !cfg.dryRun) {
    return res.status(400).json({ error: '正式发送模式下请先启用总开关，再手动扫描' });
  }
  if (!cfg.accountIds.length) {
    return res.status(400).json({ error: '请先在配置里勾选要监控的账号' });
  }
  const r = await tick(true);
  res.json({ ok: true, ...r });
}));

/** 只读检测私信页结构：打开页面看会话列表，不点击会话、不发送任何消息 */
app.post('/api/auto-reply/check', wrap(async (req, res) => {
  const db = load();
  const cfg = getAutoReply().config;
  const raw = req.body && Array.isArray(req.body.accountIds) ? req.body.accountIds : null;
  const ids = (raw && raw.length ? raw : cfg.accountIds).slice(0, 6);
  if (!ids.length) {
    return res.status(400).json({ error: '请先在配置里勾选至少一个账号，或传入 accountIds' });
  }
  const results = [];
  for (const id of ids) {
    const acc = db.accounts.find((a) => a.id === id);
    if (!acc) { results.push({ accountId: id, ok: false, error: '账号不存在' }); continue; }
    results.push(await checkAccountPage(acc));
  }
  addLog('info', `私信页只读检测完成：共 ${results.length} 个账号（全程未发送任何消息）`);
  res.json({ ok: true, results });
}));

/** 手动发送待发送清单里的一条（用户明确点击才发） */
app.post('/api/auto-reply/records/:id/send', wrap(async (req, res) => {
  const ar = getAutoReply();
  const rec = ar.records.find((r) => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: '记录不存在' });
  const acc = findAccount(rec.accountId);
  if (!acc) return res.status(404).json({ error: '账号不存在或已被删除' });
  const out = await sendRecord(rec.id, acc);
  res.json({ ok: true, record: out });
}));

app.post('/api/auto-reply/records/:id/ignore', wrap(async (req, res) => {
  res.json({ ok: true, record: ignoreRecord(req.params.id) });
}));

app.delete('/api/auto-reply/records/:id', wrap(async (req, res) => {
  res.json(deleteRecord(req.params.id));
}));

/** 清空去重记录与基线：之后会把当前会话重新当成新私信 */
app.post('/api/auto-reply/reset', wrap(async (req, res) => {
  res.json(resetBaseline());
}));

/* ---------------- 视频与发布 ---------------- */
app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到文件' });
  addLog('info', `视频已入库 ${req.file.filename}`);
  res.json({ ok: true, path: req.file.path, name: req.file.originalname, size: req.file.size });
});

/** 建一条发布记录（posts 与 schedules 共用，避免两处结构漂移） */
function createPost({ accountId, videoPath, caption, scheduleAt, status = 'pending' }) {
  const db = load();
  const a = findAccount(accountId);
  const post = {
    id: newId('post_'),
    accountId,
    accountName: a ? a.name : '账号已删除',
    videoPath,
    caption: caption || '',
    scheduleAt: scheduleAt ? Number(scheduleAt) : Date.now(),
    status,
    result: '',
    screenshot: null,
    createdAt: Date.now(),
    finishedAt: null
  };
  db.posts.push(post);
  save();
  return post;
}

app.post('/api/posts', wrap(async (req, res) => {
  const { accountId, videoPath, caption, scheduleAt } = req.body || {};
  const a = findAccount(accountId);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  if (!videoPath || !fs.existsSync(videoPath)) return res.status(400).json({ error: '视频文件不存在' });

  const post = createPost({ accountId, videoPath, caption, scheduleAt });
  addLog('info', `发布任务入队 · ${a.name} · ${path.basename(videoPath)}`, a.id);
  res.json({ post });
}));

/**
 * 跑一条发布任务。发布状态返回后一律关闭该账号的浏览器（成功 / 失败 / 异常都关）。
 *
 * 为什么可以无条件关：发布任务会把 session.page 导航到上传页，再到内容管理页，
 * 用户原先打开的页面本来就被改写了，关掉不会损失正在看的内容；反而能避免
 * 批量发布后十几个浏览器实例一直挂着。私信自动回复的常驻 tab 会随 context
 * 一起关闭，下一轮 tick 自动重建（与「一键全部养号」closeAll() 的行为一致）。
 */
async function runPost(postId) {
  const post = findPost(postId);
  if (!post || post.status === 'running') return;
  const a = findAccount(post.accountId);
  if (!a) { post.status = 'failed'; post.result = '账号已删除'; save(); return; }

  post.status = 'running';
  save();

  try {
    const s = await launchAccount(a, PROFILE_ROOT);
    const r = await publishVideo(s, a, post, (m) => addLog('info', m, a.id));
    post.status = r.ok ? 'done' : 'failed';
    post.result = r.message;
    post.screenshot = r.screenshot || null;
    if (r.ok) { a.postCount = (a.postCount || 0) + 1; }
    addLog(r.ok ? 'info' : 'error', `发布${r.ok ? '完成' : '失败'} · ${a.name} · ${r.message}`, a.id);
  } catch (e) {
    post.status = 'failed';
    post.result = e.message;
    addLog('error', `发布异常 · ${a.name} · ${e.message}`, a.id);
  } finally {
    // 先把发布状态落盘，再关浏览器：前端轮询到「已完成 / 失败」时窗口已在收尾
    post.finishedAt = Date.now();
    try { save(); } catch (e) {
      addLog('error', `发布状态写盘失败 · ${a.name} · ${e.message}`, a.id);
    }
    const closed = await closeAccount(a.id).catch(() => false);
    dropTab(a.id); // 清掉私信自动回复缓存的 tab 引用，避免下次拿到已关闭的 page
    addLog('info', closed
      ? `发布状态已返回（${post.status}），浏览器已关闭`
      : `发布状态已返回（${post.status}），无浏览器实例需关闭`, a.id);
  }
}

app.post('/api/posts/:id/run', wrap(async (req, res) => {
  const post = findPost(req.params.id);
  if (!post) return res.status(404).json({ error: '任务不存在' });
  enqueue(`发布 · ${post.accountName}`, () => runPost(post.id));
  res.json({ ok: true });
}));

app.post('/api/posts/:id/retry', wrap(async (req, res) => {
  const post = findPost(req.params.id);
  if (!post) return res.status(404).json({ error: '任务不存在' });
  post.status = 'pending';
  post.result = '';
  save();
  enqueue(`重试发布 · ${post.accountName}`, () => runPost(post.id));
  res.json({ ok: true });
}));

app.delete('/api/posts/:id', wrap(async (req, res) => {
  const db = load();
  const idx = db.posts.findIndex((p) => p.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '任务不存在' });
  if (db.posts[idx].status === 'running') return res.status(400).json({ error: '任务执行中，不能删除' });
  db.posts.splice(idx, 1);
  save();
  res.json({ ok: true });
}));

/* ---------------- 定时养号 ---------------- */
/**
 * 独立于「定时发布」的 schedules：发布计划要带视频/文案，养号计划只带时间与账号范围。
 * 触发时复用 startWarmupAllBatch()，串行、失败不中断、结果文案等行为完全一致。
 * 计划落库，服务重启不丢；批次进度 warmupBatch 仍是内存态，重启即清空。
 */
const WS_REPEAT = new Set(['once', 'daily', 'interval']);
const WS_MISS_GRACE = 30 * 60 * 1000;

const wsHours = (s) => Math.min(168, Math.max(1, Number(s.intervalHours) || 6));
const wsRepeatLabel = (s) => ({
  once: '仅一次',
  daily: `每天 ${fmtHourMinLocal(s.at)}`,
  interval: `每 ${wsHours(s)} 小时`
}[s.repeat] || s.repeat);

/** 服务端按本机时区算 HH:MM，用于「每天 09:00」这类文案 */
function fmtHourMinLocal(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 把计划推进到下一次；一次性任务直接结束 */
function advanceWarmupSchedule(s) {
  const now = Date.now();
  if (s.repeat === 'once') {
    s.status = 'done';
    s.enabled = false;
  } else if (s.repeat === 'interval') {
    s.at = now + wsHours(s) * 3600000;
    s.status = 'pending';
  } else {
    s.at = nextDailyTime(s.at, now);
    s.status = 'pending';
  }
}

/** 触发一条定时养号。manual=true 时只跑一次、不改动排期 */
async function fireWarmupSchedule(s, manual = false) {
  const tag = manual ? '（手动）' : '';

  // 不叠加：已有批次或队列里还有任务时跳过，重复型顺延到下一次
  if ((warmupBatch && warmupBatch.status === 'running') || queue.length > 0) {
    s.lastResult = '跳过：已有养号/发布任务在进行中';
    s.updatedAt = Date.now();
    // 重复型顺延到下一次；一次性任务保持 pending，下个 tick 会重试，不丢任务
    if (!manual && s.repeat !== 'once') advanceWarmupSchedule(s);
    save();
    addLog('warn', `定时养号跳过${tag} · ${s.name} · 已有任务在进行中${s.repeat === 'once' ? '，稍后重试' : '，顺延到下次'}`);
    return { ok: false, reason: s.lastResult };
  }

  let batch;
  try {
    batch = await startWarmupAllBatch(
      s.accountIds && s.accountIds.length ? s.accountIds : null,
      { sourceScheduleId: s.id }
    );
  } catch (e) {
    s.lastResult = `启动失败：${cleanError(e)}`;
    s.status = 'failed';
    s.enabled = false;
    s.updatedAt = Date.now();
    save();
    addLog('error', `定时养号失败${tag} · ${s.name} · ${cleanError(e)}`);
    return { ok: false, reason: s.lastResult };
  }

  s.runs = (s.runs || 0) + 1;
  s.lastRunAt = Date.now();
  s.lastResult = `批次已启动，正在执行 ${batch.total} 个账号…`;
  s.updatedAt = Date.now();
  if (!manual) advanceWarmupSchedule(s);
  save();
  addLog('info', `定时养号触发${tag} · ${s.name} · ${batch.total} 个账号`
    + (s.repeat === 'once' ? '（仅一次）' : ` · 下次 ${fmtWhen(s.at)}`));
  return { ok: true, total: batch.total, at: s.at };
}

const wsPickIds = (raw, db) => {
  if (!Array.isArray(raw) || !raw.length) return [];
  return [...new Set(raw)].filter((id) => db.accounts.some((a) => a.id === id));
};

app.post('/api/warmup-schedules', wrap(async (req, res) => {
  const { name, at, repeat, intervalHours, accountIds } = req.body || {};
  const when = Number(at);
  if (!Number.isFinite(when) || when < Date.now() - 60000) {
    return res.status(400).json({ error: '执行时间必须晚于当前时间' });
  }
  const rep = WS_REPEAT.has(repeat) ? repeat : 'daily';
  const db = load();
  const ids = wsPickIds(accountIds, db);
  if (Array.isArray(accountIds) && accountIds.length && !ids.length) {
    return res.status(400).json({ error: '所选账号均不存在' });
  }
  const s = {
    id: newId('wsch_'),
    name: String(name || '定时养号').slice(0, 60),
    at: when,
    repeat: rep,
    intervalHours: Math.min(168, Math.max(1, Number(intervalHours) || 6)),
    accountIds: ids, // 空数组 = 全部账号
    enabled: true,
    status: 'pending',
    runs: 0,
    lastRunAt: null,
    lastBatchAt: null,
    lastResult: '',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  db.warmupSchedules.push(s);
  save();
  addLog('info', `定时养号创建 · ${s.name} · ${fmtWhen(when)} · ${wsRepeatLabel(s)} · ${ids.length ? `${ids.length} 个账号` : '全部账号'}`);
  res.json({ schedule: s });
}));

app.patch('/api/warmup-schedules/:id', wrap(async (req, res) => {
  const db = load();
  const s = (db.warmupSchedules || []).find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: '定时养号任务不存在' });
  const { enabled, at, repeat, intervalHours, accountIds, name } = req.body || {};

  if (at !== undefined) {
    const when = Number(at);
    if (!Number.isFinite(when) || when < Date.now() - 60000) {
      return res.status(400).json({ error: '执行时间必须晚于当前时间' });
    }
    s.at = when;
    s.status = 'pending';
    s.enabled = true;
    s.lastResult = '';
  }
  if (repeat !== undefined && WS_REPEAT.has(repeat)) s.repeat = repeat;
  if (intervalHours !== undefined) s.intervalHours = Math.min(168, Math.max(1, Number(intervalHours) || 6));
  if (accountIds !== undefined) {
    const ids = wsPickIds(accountIds, db);
    if (Array.isArray(accountIds) && accountIds.length && !ids.length) {
      return res.status(400).json({ error: '所选账号均不存在' });
    }
    s.accountIds = ids;
  }
  if (name !== undefined) s.name = String(name || '定时养号').slice(0, 60);
  if (enabled !== undefined) {
    if (enabled) {
      if (s.at <= Date.now()) {
        if (s.repeat === 'once') return res.status(400).json({ error: '这条任务的时间已过，请先重新设定执行时间' });
        advanceWarmupSchedule(s);
      }
      s.status = 'pending';
    } else {
      s.status = 'paused';
    }
    s.enabled = !!enabled;
  }
  s.updatedAt = Date.now();
  save();
  res.json({ schedule: s });
}));

app.post('/api/warmup-schedules/:id/run', wrap(async (req, res) => {
  const s = (load().warmupSchedules || []).find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: '定时养号任务不存在' });
  const r = await fireWarmupSchedule(s, true);
  if (!r.ok) return res.status(409).json({ error: r.reason });
  res.json({ ok: true, total: r.total });
}));

app.delete('/api/warmup-schedules/:id', wrap(async (req, res) => {
  const db = load();
  const idx = (db.warmupSchedules || []).findIndex((x) => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '定时养号任务不存在' });
  const [s] = db.warmupSchedules.splice(idx, 1);
  save();
  addLog('info', `定时养号已删除 · ${s.name}`);
  res.json({ ok: true });
}));

/** 每 15 秒扫一次：到点就触发。串行 await + 防重入，避免同一刻多条计划并发抢批次 */
let wsTickRunning = false;
setInterval(async () => {
  if (wsTickRunning) return;
  wsTickRunning = true;
  try {
    const db = load();
    const now = Date.now();
    for (const s of db.warmupSchedules || []) {
      if (!s.enabled || s.at > now) continue;
      if (s.repeat === 'once' && now - s.at > WS_MISS_GRACE) {
        s.status = 'missed';
        s.enabled = false;
        s.lastResult = '已错过执行时间（超过 30 分钟），未自动补跑';
        s.updatedAt = now;
        addLog('warn', `定时养号错过 · ${s.name} · 原定 ${fmtWhen(s.at)}`);
        save();
        continue;
      }
      try {
        await fireWarmupSchedule(s);
      } catch (e) {
        addLog('error', `定时养号异常 · ${s.name} · ${cleanError(e)}`);
      }
    }
  } finally {
    wsTickRunning = false;
  }
}, 15000);

/* ---------------- 定时任务 ---------------- */
/**
 * schedules 与 posts 的区别：
 *   posts      一次性执行记录（点一下就发，或指定时间发一次）
 *   schedules  计划：可每天重复、可暂停、可手动触发，触发时生成一条 post 复用发布链路
 * 拆开的原因：重复任务不能堆出无限多条 post 记录，执行结果仍要能回溯。
 */
const REPEAT = new Set(['once', 'daily']);
const MISS_GRACE = 30 * 60 * 1000; // 迟到超过 30 分钟的一次性任务不补发，避免半夜挂掉早上醒来连发一串

function nextDailyTime(at, now) {
  const d = new Date(at);
  while (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

const fmtWhen = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });

/** 触发一条计划：生成 post 入队，并把计划推进到下一次 */
function fireSchedule(s, manual = false) {
  const a = findAccount(s.accountId);
  if (!a) {
    s.status = 'failed'; s.enabled = false; s.lastResult = '账号已删除'; s.updatedAt = Date.now();
    save(); return null;
  }
  if (!fs.existsSync(s.videoPath)) {
    s.status = 'failed'; s.enabled = false; s.lastResult = '视频文件已不存在，请重新指定'; s.updatedAt = Date.now();
    save();
    addLog('error', `定时任务失败 · ${a.name} · 视频文件丢失`, a.id);
    return null;
  }

  const post = createPost({
    accountId: s.accountId,
    videoPath: s.videoPath,
    caption: s.caption,
    scheduleAt: Date.now(),
    status: 'queued'
  });

  s.lastPostId = post.id;
  s.lastRunAt = Date.now();
  s.runs = (s.runs || 0) + 1;
  s.lastResult = '';
  s.updatedAt = Date.now();
  if (s.repeat === 'daily') {
    s.at = nextDailyTime(s.at, Date.now());
    s.status = 'pending';
  } else {
    s.status = 'done';
    s.enabled = false;
  }
  save();
  enqueue(`定时发布 · ${a.name}`, () => runPost(post.id));
  addLog('info', `定时任务触发${manual ? '（手动）' : ''} · ${a.name} · ${path.basename(s.videoPath)}`, a.id);
  return post;
}

app.post('/api/schedules', wrap(async (req, res) => {
  const { accountId, videoPath, caption, at, repeat } = req.body || {};
  const a = findAccount(accountId);
  if (!a) return res.status(404).json({ error: '账号不存在' });
  if (!videoPath || !fs.existsSync(videoPath)) return res.status(400).json({ error: '视频文件不存在' });
  const when = Number(at);
  if (!Number.isFinite(when) || when < Date.now() - 60000) {
    return res.status(400).json({ error: '执行时间必须晚于当前时间' });
  }

  const db = load();
  const s = {
    id: newId('sch_'),
    accountId,
    accountName: a.name,
    videoPath,
    caption: caption || '',
    at: when,
    repeat: REPEAT.has(repeat) ? repeat : 'once',
    enabled: true,
    status: 'pending',
    runs: 0,
    lastRunAt: null,
    lastPostId: null,
    lastResult: '',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  db.schedules.push(s);
  save();
  addLog('info', `定时任务创建 · ${a.name} · ${fmtWhen(when)} · ${s.repeat === 'daily' ? '每天' : '仅一次'}`, a.id);
  res.json({ schedule: s });
}));

app.patch('/api/schedules/:id', wrap(async (req, res) => {
  const db = load();
  const s = (db.schedules || []).find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: '定时任务不存在' });
  const { enabled, at, caption, repeat } = req.body || {};

  if (at !== undefined) {
    const when = Number(at);
    if (!Number.isFinite(when) || when < Date.now() - 60000) {
      return res.status(400).json({ error: '执行时间必须晚于当前时间' });
    }
    s.at = when;
    s.status = 'pending';
    s.enabled = true;
    s.lastResult = '';
  }
  if (repeat !== undefined && REPEAT.has(repeat)) s.repeat = repeat;
  if (caption !== undefined) s.caption = String(caption);
  if (enabled !== undefined) {
    if (enabled) {
      if (s.at <= Date.now()) {
        if (s.repeat === 'daily') s.at = nextDailyTime(s.at, Date.now());
        else return res.status(400).json({ error: '这条任务的时间已过，请先重新设定执行时间' });
      }
      s.status = 'pending';
    } else {
      s.status = 'paused';
    }
    s.enabled = !!enabled;
  }
  s.updatedAt = Date.now();
  save();
  res.json({ schedule: s });
}));

app.post('/api/schedules/:id/run', wrap(async (req, res) => {
  const db = load();
  const s = (db.schedules || []).find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: '定时任务不存在' });
  const post = fireSchedule(s, true);
  if (!post) return res.status(400).json({ error: s.lastResult || '触发失败' });
  res.json({ ok: true, post });
}));

app.delete('/api/schedules/:id', wrap(async (req, res) => {
  const db = load();
  const idx = (db.schedules || []).findIndex((x) => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '定时任务不存在' });
  const [s] = db.schedules.splice(idx, 1);
  save();
  addLog('info', `定时任务已删除 · ${s.accountName} · ${fmtWhen(s.at)}`);
  res.json({ ok: true });
}));

/** 每 15 秒扫一次：到点就触发。日重复自动推进到明天，一次性任务错过太久则标记跳过 */
setInterval(() => {
  const db = load();
  const now = Date.now();
  for (const s of db.schedules || []) {
    if (!s.enabled || s.status === 'running' || s.at > now) continue;

    if (s.repeat !== 'daily' && now - s.at > MISS_GRACE) {
      s.status = 'missed';
      s.enabled = false;
      s.lastResult = '已错过执行时间（超过 30 分钟），未自动补发';
      s.updatedAt = now;
      addLog('warn', `定时任务错过 · ${s.accountName} · 原定 ${fmtWhen(s.at)}`);
      save();
      continue;
    }

    s.status = 'running';
    save();
    try {
      fireSchedule(s);
    } catch (e) {
      s.status = 'failed';
      s.enabled = false;
      s.lastResult = e.message;
      s.updatedAt = Date.now();
      save();
      addLog('error', `定时任务异常 · ${s.accountName} · ${e.message}`);
    }
  }
}, 15000);

/** 到点自动执行：每 20 秒扫一次待执行任务 */
setInterval(() => {
  const db = load();
  const now = Date.now();
  const due = db.posts.filter((p) => p.status === 'pending' && p.scheduleAt <= now);
  for (const p of due) {
    p.status = 'queued';
    save();
    enqueue(`定时发布 · ${p.accountName}`, () => runPost(p.id));
  }
}, 20000);

/** 私信自动回复：每 10 秒醒一次，内部按配置里的 pollSeconds 节流 + 防重入 */
setInterval(() => {
  tick(false).catch((e) => addLog('warn', `私信自动回复轮询异常：${cleanError(e)}`));
}, 10000);

/* ---------------- 服务 ---------------- */
app.use(express.static(path.resolve(import.meta.dirname, '..', 'public')));

app.get('/api/logs/file/:name', (req, res) => {
  const f = path.resolve(LOG_ROOT, path.basename(req.params.name));
  if (!fs.existsSync(f)) return res.status(404).end();
  res.type('text/plain').send(fs.readFileSync(f, 'utf8'));
});

const server = app.listen(PORT, () => {
  const major = getChromiumMajor();
  addLog('info', `工作台已启动 http://localhost:${PORT}`);
  console.log(`\n  TK 工作台已启动:  http://localhost:${PORT}\n  数据目录: ${DATA_ROOT}\n`);
  major.then((v) => addLog('info', `检测到 Chromium 主版本 ${v}，新账号 UA 将与之对齐`)).catch(() => {});

  // 把上次的本地出口重新拉起来。不做这步，服务一重启，
  // 所有绑了 http://127.0.0.1:1xxxx 的账号会集体失联。
  const saved = load().converters || [];
  if (saved.length) {
    (async () => {
      for (const c of saved) {
        try {
          const r = await restoreConverter(c);
          if (r.portChanged) {
            const db = load();
            const rec = (db.converters || []).find((x) => x.key === c.key);
            if (rec) rec.port = r.port;
            save();
            addLog('warn',
              `出口恢复时端口冲突：${c.nodeName} 原为 ${c.port}，改到 ${r.port}。` +
              `绑了旧端口的账号需要改代理（PATCH /api/accounts/:id）`);
          } else {
            addLog('info', `出口已恢复 http://127.0.0.1:${r.port} · ${c.nodeName}`);
          }
        } catch (e) {
          addLog('error', `出口恢复失败 ${c.nodeName}: ${e.message}`);
        }
      }
    })();
  }
});

async function shutdown() {
  console.log('\n正在关闭所有浏览器实例与本地出口...');
  stopAllConverters();
  await closeAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
