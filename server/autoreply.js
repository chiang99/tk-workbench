/**
 * 私信自动回复引擎
 * ---------------------------------------------------------------
 * 场景：TikTok Shop 商家账号（Business Suite）收到客户私信问价，
 * 自动回一条带店铺/商品链接的引导消息，对方点链接即可进商品页。
 *
 * 页面实测结论（2026-11，菲律宾商家号）：
 *  · https://www.tiktok.com/messages 会重定向到
 *    https://www.tiktok.com/business-suite/messages（外壳）+ 一个 iframe
 *    https://www.tiktok.com/messages?allow_label=true&...&scene=business
 *    真正的会话列表在 iframe 里，所以一律遍历 page.frames() 找目标 frame。
 *  · 会话项 [data-e2e="dm-new-conversation-item"] 带稳定的 data-conv-id，
 *    这是「每个会话只回一次」最可靠的去重键（昵称会变、class hash 会变）。
 *  · 输入框是 Draft.js：div[contenteditable="true"][role="textbox"]，
 *    位于 [data-e2e="dm-new-input-editor"] 内，没有独立发送按钮 → 按 Enter 发送。
 *  · 网页端常把客户发的商品咨询卡片渲染成
 *    "This message type isn't supported..."，读不到文字，
 *    因此不依赖解析消息内容，只认「会话出现 / 会话摘要变化」。
 *
 * 安全：默认 dryRun=true（试跑），只生成待发送清单，不真发消息。
 * 切到正式模式前，界面会让用户核对清单；消息发给真实客户后不可撤回。
 */

import {
  load, save, addLog, newId, PROFILE_ROOT
} from './store.js';
import { launchAccount, getSession } from './browser.js';

const MESSAGES_URL = 'https://www.tiktok.com/messages';

export const SEL = {
  list: '[data-e2e="dm-new-conversation-list"]',
  item: '[data-e2e="dm-new-conversation-item"]',
  nickname: '[data-e2e="dm-new-conversation-nickname"]',
  strangerEntry: '[data-stranger-entry]',
  editor: 'div[contenteditable="true"][role="textbox"]',
  editorBox: '[data-e2e="dm-new-input-editor"]',
  msgList: '[data-e2e="dm-new-message-list"]',
  chatItem: '[data-e2e="dm-new-chat-item"]',
  unread: '[data-e2e="dm-total-unread-count"]'
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);
const clean = (e) => String((e && e.message) || e || '未知错误').split('\n')[0].replace(/\x1b\[[0-9;]*m/g, '').trim();
const today = () => new Date().toISOString().slice(0, 10);

/* ---------------- 配置 ---------------- */
export const DEFAULT_CONFIG = {
  enabled: false,                 // 总开关
  dryRun: true,                   // 试跑：只记录不发送（默认开，防误发）
  links: ['https://vt.tiktok.com/ZSskCHq1s/?page=TikTokShop'],
  template: [
    'Hi {name}! Thanks for reaching out 😊',
    'You can check the price, details and place an order here 👇',
    '{link}',
    'Feel free to message me if you have any questions!'
  ].join('\n'),
  keywords: [],                   // 空 = 所有新私信都回；填了则只回命中关键词的
  linkMode: 'first',              // first | rotate | random
  includeExisting: true,          // 首次启用时是否把当前已有会话也纳入
  includeRequests: true,          // 是否同时扫描「Message requests」陌生人私信（问价私信常在这里）
  accountIds: [],                 // 启用自动回复的账号；空 = 不监控任何账号
  pollSeconds: 60,                // 轮询间隔
  dailyLimit: 50,                 // 每个自然日正式发送上限
  minDelayMs: 3000,               // 正式发送前随机延迟（模拟人工）
  maxDelayMs: 9000
};

const LINK_MODES = new Set(['first', 'rotate', 'random']);

/** 配置归一化：任何来自前端的值都先夹到安全范围，避免一次误填把服务拖垮 */
export function normalizeConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const links = [...new Set((Array.isArray(r.links) ? r.links : [])
    .map((s) => String(s || '').trim())
    .filter((s) => /^https?:\/\//i.test(s)))].slice(0, 20);
  const keywords = (Array.isArray(r.keywords) ? r.keywords : [])
    .map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40);
  const accountIds = [...new Set((Array.isArray(r.accountIds) ? r.accountIds : [])
    .map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 100);

  const pollSeconds = clampNum(r.pollSeconds, 20, 3600, 60);
  const dailyLimit = clampNum(r.dailyLimit, 0, 1000, 50);
  const minDelayMs = clampNum(r.minDelayMs, 0, 60000, 3000);
  const maxDelayMs = clampNum(r.maxDelayMs, minDelayMs, 120000, 9000);

  return {
    enabled: !!r.enabled,
    dryRun: r.dryRun !== false, // 未显式关掉就保持试跑，默认安全
    links: links.length ? links : [...DEFAULT_CONFIG.links],
    template: String(r.template ?? DEFAULT_CONFIG.template).slice(0, 1000),
    keywords,
    linkMode: LINK_MODES.has(r.linkMode) ? r.linkMode : 'first',
    includeExisting: r.includeExisting !== false,
    includeRequests: r.includeRequests !== false,
    accountIds,
    pollSeconds,
    dailyLimit,
    minDelayMs,
    maxDelayMs
  };
}

function clampNum(v, min, max, dft) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dft;
}

/** 读取数据并补全配置；首次会把归一化结果写回，保证落库的是完整配置 */
export function getAutoReply() {
  const db = load();
  if (!db.autoReply) db.autoReply = { config: {}, records: [], baseline: {}, stats: { date: '', sent: 0 } };
  const normalized = normalizeConfig(db.autoReply.config);
  if (JSON.stringify(normalized) !== JSON.stringify(db.autoReply.config)) {
    db.autoReply.config = normalized;
    save();
  }
  return db.autoReply;
}

export function updateConfig(patch = {}) {
  const ar = getAutoReply();
  const merged = normalizeConfig({ ...ar.config, ...patch });
  ar.config = merged;
  save();
  return merged;
}

/* ---------------- 运行状态（内存态，重启即清空） ---------------- */
const dmTabs = new Map(); // accountId -> { page, startedAt }
export const runtime = {
  running: false,
  lastTickAt: null,
  lastTickResult: null,
  lastError: '',
  perAccount: {}
};

const acctRt = (id) => (runtime.perAccount[id] ||= {
  lastScanAt: null, convCount: 0, inboxCount: 0, requestCount: 0,
  newCount: 0, lastError: '', requestsError: '', pageUrl: ''
});

/* ---------------- 页面定位 ---------------- */
/**
 * 在 page 的所有 frame（含 iframe）里找第一个含目标选择器的 frame。
 * TikTok 把会话列表放在 iframe 里，且点开会话后 frame 可能重建，
 * 所以每一步都要重新定位，不能缓存 frame 对象。
 */
async function findFrame(page, selector) {
  for (const f of page.frames()) {
    try {
      if (await f.locator(selector).first().count()) return f;
    } catch { /* frame 正在 detach，跳过 */ }
  }
  return null;
}

/** 在页面上下文里执行的会话列表提取逻辑（导出以便离线用真实 DOM 做回归测试） */
export function conversationProbe(sel) {
  const pick = (el, s) => (el && el.querySelector(s) || {}).innerText || '';
  return [...document.querySelectorAll(sel.item)].map((el) => {
    const text = (el.innerText || '').trim().slice(0, 200);
    const preview = String(pick(el, '[class*="SpanInfoExtract"]') || '').trim();
    let nickname = String(pick(el, sel.nickname)).trim();
    if (!nickname) {
      // 切进 Message requests 的瞬间列表常先渲染骨架，昵称元素 innerText 为空。
      // 退回会话项首行，避免回复变成 "Hi there!" / 清单里显示「(未命名)」。
      const first = text.split('\n').map((s) => s.trim()).find(Boolean) || '';
      nickname = first && first !== preview ? first : '';
    }
    return {
      convId: el.getAttribute('data-conv-id') || '',
      nickname, preview,
      time: String(pick(el, '[class*="SpanInfoTime"]') || '').trim(),
      text,
      selected: el.getAttribute('aria-selected') === 'true'
    };
  }).filter((c) => c.convId && /^[\w:.\-]+$/.test(c.convId));
}

/**
 * 判定本轮哪些会话算「新私信」。规则：
 *  · 每个 convId 只要已处理过（records 里有记录）就永远不再回 —— 用户选的「每个会话只回一次」
 *  · 首次看到该账号：建立基线；includeExisting=true 时把当前已有会话也纳入，否则只回之后的
 *  · 之后：新出现的 convId，或已有会话的摘要变了（说明客户又发了消息），都算新私信
 */
export function pickCandidates(convs, { baseline, handledIds, includeExisting }) {
  if (!baseline) {
    return { candidates: includeExisting ? convs.slice() : [], seeded: true };
  }
  return {
    candidates: convs.filter((c) =>
      !handledIds.has(c.convId) &&
      (!baseline.ids[c.convId] || baseline.ids[c.convId] !== c.preview)
    ),
    seeded: false
  };
}

/** 只读扫描会话列表，不点击、不改变已读状态 */
async function scanConversations(page) {
  const frame = await findFrame(page, SEL.item) || await findFrame(page, SEL.list);
  if (!frame) {
    throw new Error(
      '未找到私信会话列表：可能该账号未登录、页面还在加载，或 TikTok 改版。' +
      '点「检测私信页」可查看页面实际结构'
    );
  }
  const convs = await frame.evaluate(conversationProbe, SEL)
    .catch((e) => { throw new Error('读取会话列表失败：' + clean(e)); });

  return { frame, convs, frameUrl: frame.url() };
}

/* ---------------- 双视图：主收件箱 + Message requests ---------------- */
/**
 * TikTok 把陌生人私信折叠在「Message requests」里，不点入口就完全看不到，
 * 而真正问价的客户（"Mangkano po" / "Magkanu po"）往往都在这里。
 * 页面实测（2026-11）：
 *  · 入口 div[data-stranger-entry][aria-label="Message requests"] 在主收件箱列表顶部
 *  · 点击后同一个 iframe 的会话列表原地切成请求列表，
 *    dm-new-conversation-item / data-conv-id / 输入框全部一致，iframe URL 不变
 *  · 点开请求会话后 Draft.js 输入框直接可用，不需要先 Accept
 * 所以两个视图复用同一套 scanConversations，只是切换 + 合并。
 */
async function currentView(page) {
  // 列表标题在 inbox 是 "Messages"、在请求视图是 "Message requests"，
  // 比「入口元素是否存在」可靠得多：没有请求私信的账号永远没有入口，
  // 而页面刚加载时入口又比列表晚渲染，用存在性判定会误判成 requests 视图。
  const f = await findFrame(page, SEL.list) || await findFrame(page, SEL.item);
  if (f) {
    try {
      const title = await f.evaluate(() => String(
        (document.querySelector('[data-e2e="message-title"]') || {}).innerText || ''
      ).trim());
      if (/message requests/i.test(title)) return 'requests';
      if (/^messages/i.test(title)) return 'inbox';
    } catch { /* frame 正在 detach，走下面的兜底 */ }
  }
  return (await findFrame(page, SEL.strangerEntry)) ? 'inbox' : 'requests';
}

async function waitForList(page, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await findFrame(page, SEL.item)) return true;
    await sleep(500);
  }
  return false;
}

/** 等顶部「Message requests」入口渲染完成（它比会话列表晚一点出现） */
async function waitForEntry(page, timeout = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await findFrame(page, SEL.strangerEntry)) return true;
    await sleep(400);
  }
  return false;
}

/** 切换视图：回主收件箱用重新加载（不依赖 TikTok 的返回按钮），进 requests 用点入口 */
async function ensureView(page, want) {
  const cur = await currentView(page);
  if (cur === want) return cur;

  if (want === 'requests') {
    const f = await findFrame(page, SEL.strangerEntry);
    if (!f) throw new Error('未找到 Message requests 入口，无法切换视图');
    await f.locator(SEL.strangerEntry).first().click({ timeout: 15000 });
    // 列表元素是原地替换的，等入口消失才算真正切过去，避免扫到旧的主收件箱
    for (let i = 0; i < 30; i++) {
      if (!(await findFrame(page, SEL.strangerEntry))) break;
      await sleep(400);
    }
    await waitForList(page);
    await sleep(1500); // 列表骨架屏之后昵称等文本才渲染完整
    if (await findFrame(page, SEL.strangerEntry)) {
      throw new Error('Message requests 视图切换未完成');
    }
  } else {
    await page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitForList(page);
  }
  return want;
}

/** 合并两个视图并按 convId 去重（纯函数，便于离线用真实 DOM 回归） */
export function mergeViews(inbox, requests) {
  const seen = new Set();
  const convs = [];
  for (const c of [...inbox, ...requests]) {
    if (!c || !c.convId || seen.has(c.convId)) continue;
    seen.add(c.convId);
    convs.push(c);
  }
  return convs;
}

/** 扫描主收件箱 + Message requests，返回合并后的会话（每条带 source） */
export async function scanAllViews(page, cfg = {}) {
  await ensureView(page, 'inbox');
  if (!await waitForList(page)) {
    throw new Error('私信会话列表加载超时：可能未登录、网络异常或 TikTok 改版。点「检测私信页」可查看页面结构');
  }
  const inboxScan = await scanConversations(page);
  const inbox = inboxScan.convs.map((c) => ({ ...c, source: 'inbox' }));

  // 刚加载 / 刚切回 inbox 时，列表先出现、顶部的 Message requests 入口稍后才渲染。
  // 不等这一下会让首轮漏掉全部请求私信（实测首轮只出 7 条、第二轮才补 2 条）。
  if (cfg.includeRequests !== false) await waitForEntry(page, 6000);

  let requests = [];
  let requestsError = '';
  let requestsFrameUrl = '';
  const hasEntry = !!(await findFrame(page, SEL.strangerEntry));
  if (cfg.includeRequests !== false && hasEntry) {
    try {
      await ensureView(page, 'requests');
      if (!await waitForList(page)) throw new Error('Message requests 列表加载超时');
      const reqScan = await scanConversations(page);
      requests = reqScan.convs.map((c) => ({ ...c, source: 'requests' }));
      requestsFrameUrl = reqScan.frameUrl;
    } catch (e) {
      // 请求视图失败不拖垮主收件箱，只记录原因，下一轮会重试
      requestsError = clean(e);
    }
  }

  return {
    convs: mergeViews(inbox, requests),
    inbox, requests,
    hasEntry, requestsError,
    frameUrl: inboxScan.frameUrl,
    requestsFrameUrl
  };
}

/**
 * 为该账号准备一个常驻的私信 tab。
 * 复用已启动的浏览器会话；没有就自己启动。用户正在看的 For You 主 tab 不受影响。
 * 一键全部养号会 closeAll() 关掉这些 tab，下一轮会自动重建。
 */
async function ensureDmPage(acc) {
  let s = getSession(acc.id);
  if (!s) s = await launchAccount(acc, PROFILE_ROOT);

  let entry = dmTabs.get(acc.id);
  if (entry && !entry.page.isClosed()) {
    const url = entry.page.url();
    if (!/tiktok\.com\/(messages|business-suite\/messages)/i.test(url)) {
      await entry.page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(4000);
    }
    return entry.page;
  }

  const page = await s.context.newPage();
  dmTabs.set(acc.id, { page, startedAt: Date.now() });
  await page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(7000); // 等 Business Suite 外壳 + iframe 渲染
  return page;
}

/* ---------------- 回复文案 ---------------- */
export function composeReply(cfg, ctx = {}) {
  const links = cfg.links.length ? cfg.links : DEFAULT_CONFIG.links;
  let link = links[0];
  if (cfg.linkMode === 'random') link = links[Math.floor(Math.random() * links.length)];
  else if (cfg.linkMode === 'rotate') link = links[(ctx.seq || 0) % links.length];

  // 会话列表里偶尔会出现 "." 之类的占位昵称，别让回复变成 "Hi .!"
  const rawName = String(ctx.nickname || '').trim();
  const name = rawName && !/^[.\-_\s\d]+$/.test(rawName) ? rawName : 'there';

  let text = String(cfg.template || DEFAULT_CONFIG.template)
    .replace(/\{link\}/gi, link)
    .replace(/\{name\}/gi, name)
    .replace(/\{account\}/gi, ctx.accountName || '')
    .replace(/\{shop\}/gi, link)
    .trim();

  // 模板里没写 {link} 时兜底追加，保证对方一定能点到商品页
  if (!/https?:\/\//i.test(text)) text += `\n${link}`;
  return { text, link };
}

/** 关键词过滤：留空 = 所有新私信都回（用户当前选择） */
function matchKeywords(cfg, conv) {
  if (!cfg.keywords.length) return true;
  const hay = `${conv.preview || ''} ${conv.text || ''} ${conv.nickname || ''}`.toLowerCase();
  return cfg.keywords.some((k) => hay.includes(String(k).toLowerCase()));
}

/* ---------------- 发送 ---------------- */
/** 点开会话 → 在 Draft.js 编辑器输入 → Enter 发送 → 校验是否真的发出 */
async function sendText(page, convId, text) {
  if (!/^[\w:.\-]+$/.test(convId)) throw new Error('会话 ID 不合法，已跳过');

  const listFrame = await findFrame(page, SEL.item);
  if (!listFrame) throw new Error('会话列表不可用，无法点开会话');
  const item = listFrame.locator(`${SEL.item}[data-conv-id="${convId}"]`).first();
  if (!await item.count()) throw new Error('会话已不在列表中（可能已被删除）');
  await item.click({ timeout: 15000 });
  await sleep(1600);

  const chatFrame = await findFrame(page, SEL.editor) || await findFrame(page, SEL.editorBox);
  if (!chatFrame) throw new Error('未找到聊天输入框（页面结构可能已变化）');
  const editor = chatFrame.locator(SEL.editor).first();
  if (!await editor.count()) throw new Error('未找到可输入的消息编辑器');

  await editor.click({ timeout: 10000 });
  try {
    await page.keyboard.insertText(text);
  } catch {
    await editor.fill(text);
  }
  await sleep(450);

  let typed = (await editor.innerText().catch(() => '')) || '';
  if (!typed.includes(text.slice(0, 12))) {
    // Draft.js 偶尔吞掉 insertText，退回 fill 再校验一次
    await editor.fill(text).catch(() => {});
    await sleep(400);
    typed = (await editor.innerText().catch(() => '')) || '';
  }
  if (!typed.includes(text.slice(0, 12))) {
    throw new Error('文字未能写入输入框，已放弃发送（不会发出空白消息）');
  }

  await editor.press('Enter');
  await sleep(2000);

  const snippet = text.slice(0, 18);
  const confirmed = await findFrame(page, SEL.msgList)
    .then((f) => f ? f.evaluate(({ sel, snippet }) => {
      const list = document.querySelector(sel);
      if (!list) return false;
      const items = [...list.querySelectorAll('[data-e2e="dm-new-chat-item"]')];
      return items.slice(-5).some((el) => (el.innerText || '').includes(snippet));
    }, { sel: SEL.msgList, snippet }) : false)
    .catch(() => false);

  return { confirmed };
}

/* ---------------- 单账号扫描 ---------------- */
/**
 * @param {object} acc 账号
 * @param {object} opts { checkOnly:true } 时只读检测，不写记录、不点会话、不发送
 */
export async function scanAccount(acc, opts = {}) {
  const cfg = getAutoReply().config;
  const rt = acctRt(acc.id);
  const page = await ensureDmPage(acc);
  rt.pageUrl = page.url();

  const view = await scanAllViews(page, cfg);
  const convs = view.convs;
  rt.lastScanAt = Date.now();
  rt.convCount = convs.length;
  rt.inboxCount = view.inbox.length;
  rt.requestCount = view.requests.length;
  rt.requestsError = view.requestsError;
  rt.lastError = '';

  if (opts.checkOnly) {
    return {
      ok: true, accountId: acc.id, accountName: acc.name,
      pageUrl: page.url(), frameUrl: view.frameUrl,
      convCount: convs.length,
      inboxCount: view.inbox.length,
      requestCount: view.requests.length,
      hasRequestsEntry: view.hasEntry,
      includeRequests: cfg.includeRequests !== false,
      requestsError: view.requestsError,
      conversations: convs.slice(0, 14).map((c) => ({
        convId: c.convId, nickname: c.nickname, preview: c.preview,
        time: c.time, source: c.source
      })),
      frames: page.frames().map((f) => f.url()).slice(0, 8),
      hasEditor: !!(await findFrame(page, SEL.editor)),
      note: '只读检测完成：已核对主收件箱与 Message requests，' +
        '未点击发送、未发出任何消息。请求会话输入框已实测可用（Draft.js，Enter 发送）。'
    };
  }

  const ar = getAutoReply();
  const handled = new Set(ar.records.map((r) => r.convId));
  const { candidates } = pickCandidates(convs, {
    baseline: ar.baseline[acc.id],
    handledIds: handled,
    includeExisting: cfg.includeExisting
  });

  // 首轮建立基线；之后每轮都把快照推进到当前状态
  let baseline = ar.baseline[acc.id];
  if (!baseline) {
    baseline = { ids: {}, at: Date.now(), seeded: true };
    ar.baseline[acc.id] = baseline;
  }
  for (const c of convs) baseline.ids[c.convId] = c.preview;
  baseline.at = Date.now();

  const results = [];
  for (const conv of candidates) {
    if (handled.has(conv.convId)) continue;
    if (!matchKeywords(cfg, conv)) continue;

    const { text, link } = composeReply(cfg, {
      nickname: conv.nickname || 'there',
      accountName: acc.name,
      seq: ar.records.length
    });

    const rec = {
      id: newId('dmr_'),
      convId: conv.convId,
      accountId: acc.id,
      accountName: acc.name,
      nickname: conv.nickname || '(未命名)',
      preview: conv.preview || conv.text || '',
      source: conv.source || 'inbox',
      text, link,
      status: 'pending',
      mode: cfg.dryRun ? 'dry-run' : 'live',
      createdAt: Date.now(),
      sentAt: null,
      error: ''
    };

    if (cfg.dryRun) {
      rec.status = 'pending';
      rec.error = '';
    } else {
      // 正式模式：每日上限保护
      if (ar.stats.date !== today()) { ar.stats.date = today(); ar.stats.sent = 0; }
      if (cfg.dailyLimit > 0 && ar.stats.sent >= cfg.dailyLimit) {
        rec.status = 'failed';
        rec.error = `已达今日发送上限 ${cfg.dailyLimit} 条，未发送`;
      } else {
        await sleep(rand(cfg.minDelayMs, cfg.maxDelayMs));
        try {
          // 会话可能在 Message requests 视图里，发送前先切回它所在的视图
          await ensureView(page, conv.source || 'inbox');
          const r = await sendText(page, conv.convId, text);
          rec.status = 'sent';
          rec.sentAt = Date.now();
          rec.confirmed = r.confirmed;
          ar.stats.sent++;
        } catch (e) {
          rec.status = 'failed';
          rec.error = clean(e);
        }
      }
    }

    ar.records.push(rec);
    handled.add(conv.convId);
    results.push(rec);
    save();
    addLog(rec.status === 'failed' ? 'warn' : 'info',
      `私信自动回复${cfg.dryRun ? '（试跑）' : ''} · ${acc.name} · ${rec.nickname} · ` +
      (cfg.dryRun ? '已加入待发送清单' : rec.status === 'sent' ? '已发送' : `失败：${rec.error}`),
      acc.id);
  }

  // 记录条数设上限，避免长期运行把 db.json 撑大
  if (ar.records.length > 500) ar.records.splice(0, ar.records.length - 500);
  save();
  rt.newCount = results.length;
  return { ok: true, accountId: acc.id, convCount: convs.length, newCount: results.length, results };
}

/* ---------------- 手动发送 / 忽略 ---------------- */
export async function sendRecord(recordId, acc) {
  const ar = getAutoReply();
  const rec = ar.records.find((r) => r.id === recordId);
  if (!rec) throw new Error('记录不存在');
  if (rec.status === 'sent') throw new Error('这条已经发送过了');
  if (!acc) throw new Error('账号不存在或已被删除');

  const page = await ensureDmPage(acc);
  await ensureView(page, rec.source || 'inbox');
  const r = await sendText(page, rec.convId, rec.text);
  rec.status = 'sent';
  rec.mode = 'live';
  rec.sentAt = Date.now();
  rec.confirmed = r.confirmed;
  rec.error = '';
  if (ar.stats.date !== today()) { ar.stats.date = today(); ar.stats.sent = 0; }
  ar.stats.sent++;
  save();
  addLog('info', `私信自动回复 · 手动发送 · ${acc.name} · ${rec.nickname}`, acc.id);
  return rec;
}

export function ignoreRecord(recordId) {
  const ar = getAutoReply();
  const rec = ar.records.find((r) => r.id === recordId);
  if (!rec) throw new Error('记录不存在');
  if (rec.status === 'sent') throw new Error('已发送的记录不能忽略');
  rec.status = 'ignored';
  save();
  return rec;
}

export function deleteRecord(recordId) {
  const ar = getAutoReply();
  const idx = ar.records.findIndex((r) => r.id === recordId);
  if (idx < 0) throw new Error('记录不存在');
  if (ar.records[idx].status === 'sent') throw new Error('已发送记录保留用于回溯，不能删除');
  ar.records.splice(idx, 1);
  save();
  return { ok: true };
}

/** 重置去重基线：清掉记录后会重新把当前会话当作「新私信」，谨慎使用 */
export function resetBaseline() {
  const ar = getAutoReply();
  ar.records = [];
  ar.baseline = {};
  ar.stats = { date: today(), sent: 0 };
  save();
  addLog('warn', '私信自动回复记录与基线已清空，下一轮会重新扫描当前会话');
  return { ok: true };
}

/* ---------------- 轮询调度 ---------------- */
let lastScanAt = 0;
let tickRunning = false;

/** 由 index.js 每 10 秒调用一次；内部按 pollSeconds 节流 + 防重入 */
export async function tick(force = false) {
  const cfg = getAutoReply().config;
  if (tickRunning) return { skipped: true, reason: '上一轮仍在执行' };
  if (!force && !cfg.enabled) return { skipped: true, reason: '未启用' };
  if (!force && Date.now() - lastScanAt < cfg.pollSeconds * 1000) {
    return { skipped: true, reason: '未到轮询间隔' };
  }
  if (!cfg.accountIds.length) {
    lastScanAt = Date.now();
    return { ok: true, accounts: 0, note: '尚未勾选要监控的账号' };
  }

  tickRunning = true;
  runtime.running = true;
  lastScanAt = Date.now();
  runtime.lastTickAt = Date.now();
  const db = load();
  const out = { ok: true, accounts: 0, newCount: 0, errors: [] };

  try {
    for (const id of cfg.accountIds) {
      const acc = db.accounts.find((a) => a.id === id);
      if (!acc) { out.errors.push(`${id} 账号不存在，已跳过`); continue; }
      try {
        const r = await scanAccount(acc);
        out.accounts++;
        out.newCount += r.newCount || 0;
      } catch (e) {
        const msg = clean(e);
        acctRt(id).lastError = msg;
        out.errors.push(`${acc.name}：${msg}`);
        addLog('warn', `私信自动回复扫描失败 · ${acc.name} · ${msg}`, id);
      }
    }
    runtime.lastTickResult = out;
    runtime.lastError = out.errors.length ? out.errors.join('；') : '';
  } finally {
    tickRunning = false;
    runtime.running = false;
  }
  return out;
}

/** 只读检测：用户点「检测私信页」时用，不发消息、不写记录 */
export async function checkAccountPage(acc) {
  try {
    const r = await scanAccount(acc, { checkOnly: true });
    return r;
  } catch (e) {
    return {
      ok: false, accountId: acc.id, accountName: acc.name,
      error: clean(e),
      note: '只读检测失败，未发送任何消息'
    };
  }
}

/** 关掉监控 tab（账号被删除 / 浏览器被外部关闭时） */
export function dropTab(accountId) {
  dmTabs.delete(accountId);
  delete runtime.perAccount[accountId];
}

/** 供 /api/state 输出的摘要 */
export function publicState() {
  const ar = getAutoReply();
  const pending = ar.records.filter((r) => r.status === 'pending');
  const sentToday = ar.stats.date === today() ? ar.stats.sent : 0;
  return {
    config: ar.config,
    records: ar.records.slice(-120).reverse(),
    pending,
    pendingCount: pending.length,
    sentToday,
    totalRecords: ar.records.length,
    runtime: {
      running: runtime.running,
      lastTickAt: runtime.lastTickAt,
      lastTickResult: runtime.lastTickResult,
      lastError: runtime.lastError,
      perAccount: runtime.perAccount
    }
  };
}
