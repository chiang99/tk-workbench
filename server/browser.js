/**
 * 隔离浏览器启动器
 * ---------------------------------------------------------------
 * 每个账号 = 一个独立的 Chromium 用户数据目录 + 一条独立代理出口 + 一套独立指纹。
 * 三者绑定后不可混用，这是不关联的物理基础。
 *
 * 关键：绝不使用系统级 VPN。VPN 是全局接管，一台机器同一时刻只能有一个国家出口，
 * 而且商业 VPN 是共享数据中心 IP，ASN 层就被识别。这里走的是浏览器进程级代理，
 * 十几个账号可以同时跑在十几个不同国家。
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fingerprintInitScript, LOCKED_CHROME_MAJOR } from './fingerprint.js';
import { hostingHit } from './hosting.js';

const sessions = new Map();

/* ---------------- 窗口尺寸适配本机屏幕 ---------------- */
// Chromium 有头窗口外框：实测比 innerWidth 宽约 16px、比 innerHeight 高约 134px
// （标签栏 + 地址栏 + 边框）。不算这层，窗口底边会被任务栏压住。
const WIN_FRAME_W = 16;
const WIN_FRAME_H = 134;
const MIN_VIEWPORT = { width: 900, height: 600 };

/** 从 profile 里 Chromium 自己记录的桌面工作区读本机可用尺寸（读不到则用 1080p 兜底） */
export function readWorkArea(profileDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'));
    const wp = j.browser && j.browser.window_placement;
    if (wp && wp.work_area_right > 800 && wp.work_area_bottom > 600) {
      return { width: wp.work_area_right, height: wp.work_area_bottom };
    }
  } catch {}
  return { width: 1920, height: 1040 };
}

/**
 * 把实际启动用的视口钳到本机工作区以内。
 *
 * 指纹里的 screen 是从「真实用户分辨率分布」抽的，可能比本机屏幕大（如 2560x1440）。
 * 若直接拿它当 viewport，Playwright 会把页面 innerWidth 强制成 2554，而 Windows
 * 只给窗口 1940 —— 页面比窗口宽 600 多像素，右侧内容全落在窗口外，
 * 表现就是「整体被放大、组件被遮挡、按钮按不到」。
 *
 * 这里只钳「窗口 / 页面实际尺寸」，账号指纹里的 screen 注入值保持原样：
 * innerWidth < screen.width 等价于用户没把窗口最大化，是真实且自洽的状态，
 * 不会造成指纹漂移（指纹写进账号档案后不该改）。
 */
export function clampViewport(fp, work = readWorkArea('')) {
  const maxW = Math.max(MIN_VIEWPORT.width, work.width - WIN_FRAME_W - 8);
  const maxH = Math.max(MIN_VIEWPORT.height, work.height - WIN_FRAME_H - 6);
  const w = Math.min(Math.max(1, Number(fp.viewport.width) || 0), maxW);
  const h = Math.min(Math.max(1, Number(fp.viewport.height) || 0), maxH);
  return {
    width: Math.round(w),
    height: Math.round(h),
    clamped: w !== fp.viewport.width || h !== fp.viewport.height
  };
}

/**
 * 探测本机 Playwright 实际使用的 Chromium 主版本。
 * UA 里的版本号必须和真实浏览器一致，否则 TLS/JA3 与 UA 对不上，
 * 属于最容易被抓的一类矛盾。探测结果缓存，只在创建新账号时使用。
 */
let chromiumMajorCache = null;
export async function getChromiumMajor() {
  if (chromiumMajorCache) return chromiumMajorCache;
  try {
    const b = await chromium.launch({ headless: true });
    chromiumMajorCache = String(b.version()).split('.')[0];
    await b.close();
  } catch {
    chromiumMajorCache = LOCKED_CHROME_MAJOR;
  }
  return chromiumMajorCache;
}

/**
 * 解析代理串，兼容市面常见的四种写法：
 *   http://user:pass@host:port
 *   socks5://user:pass@host:port
 *   host:port:user:pass        （代理商后台最常见的导出格式）
 *   host:port                  （无认证）
 */
export function parseProxy(raw) {
  if (!raw || !String(raw).trim()) return null;
  const s = String(raw).trim();

  if (/^(https?|socks5):\/\//i.test(s)) {
    const u = new URL(s);
    const scheme = u.protocol.replace(':', '');
    const server = `${scheme === 'socks5' ? 'socks5' : 'http'}://${u.hostname}:${u.port}`;
    return {
      server,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined
    };
  }

  const parts = s.split(':');
  if (parts.length === 4) {
    return { server: `http://${parts[0]}:${parts[1]}`, username: parts[2], password: parts[3] };
  }
  if (parts.length === 2) {
    return { server: `http://${parts[0]}:${parts[1]}` };
  }
  throw new Error(`无法识别的代理格式：${s}`);
}

/** 把代理串脱敏后再展示，避免密码出现在日志和前端 */
export function maskProxy(raw) {
  if (!raw) return '';
  try {
    const p = parseProxy(raw);
    if (!p) return '';
    return p.username ? `${p.server} (已认证)` : p.server;
  } catch {
    return '格式错误';
  }
}

/**
 * 启动（或复用）某个账号的隔离浏览器。
 */
export async function launchAccount(account, profileRoot) {
  if (sessions.has(account.id)) return sessions.get(account.id);

  const fp = account.fingerprint;
  if (!fp) throw new Error('账号缺少指纹，请先重建指纹');

  const profileDir = path.join(profileRoot, account.id);
  fs.mkdirSync(profileDir, { recursive: true });

  // 只钳实际窗口；fp.screen 注入值保持原样，避免指纹漂移
  const work = readWorkArea(profileDir);
  const vp = clampViewport(fp, work);
  const oversizedScreen =
    fp.screen.width > work.width || fp.screen.height > work.height + 60; // +60 = 把任务栏算回物理屏高
  const proxy = parseProxy(account.proxy);

  const args = [
    // 去掉自动化特征
    '--disable-blink-features=AutomationControlled',
    '--no-default-browser-check',
    '--no-first-run',
    // WebRTC 封堵：禁止绕开代理直连 UDP，否则真实本机 IP 会漏出去
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    // 关闭 DNS 预取，避免解析请求绕过代理
    '--dns-prefetch-disable',
    '--disable-features=Translate,OptimizationHints'
  ];

  // 只有被钳过的账号才需要把窗口钉回左上角：这些 profile 记住的位置
  // （如 left=161/top=61、left=-21/top=28）会把本来已缩小的窗口再推出屏幕
  if (oversizedScreen) args.push('--window-position=0,0');

  // 没有绑定代理时必须显式禁用系统代理。
  // 本机如果开着 Clash / v2rayN / TUN，Chromium 会静默继承系统出口，
  // 看起来"直连"其实走的是节点 —— 这种隐性出口最容易在排查时被漏掉。
  if (!proxy) {
    args.push('--no-proxy-server');
  }

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    proxy: proxy || undefined,
    userAgent: fp.userAgent,
    viewport: { width: vp.width, height: vp.height },
    locale: fp.locale,
    timezoneId: fp.timezoneId,
    deviceScaleFactor: fp.pixelRatio,
    colorScheme: 'light',
    args
  });

  // 补 Playwright 管不到的维度
  await context.addInitScript(fingerprintInitScript(fp));

  // persistent context 不支持 screen 参数，这里手动对齐，否则内外分辨率不一致会被采集到
  await context.addInitScript(`
    (() => {
      const W = ${fp.screen.width}, H = ${fp.screen.height};
      try {
        Object.defineProperty(window.screen, 'width',       { get: () => W, configurable: true });
        Object.defineProperty(window.screen, 'height',      { get: () => H, configurable: true });
        Object.defineProperty(window.screen, 'availWidth',  { get: () => W, configurable: true });
        Object.defineProperty(window.screen, 'availHeight', { get: () => H - 40, configurable: true });
        Object.defineProperty(window.screen, 'colorDepth',  { get: () => ${fp.colorDepth}, configurable: true });
        Object.defineProperty(window.screen, 'pixelDepth',  { get: () => ${fp.colorDepth}, configurable: true });
      } catch (e) {}
    })();
  `);

  const pages = context.pages();
  const page = pages.length ? pages[0] : await context.newPage();

  const session = {
    accountId: account.id,
    context,
    page,
    profileDir,
    startedAt: Date.now(),
    proxyLabel: maskProxy(account.proxy)
  };
  sessions.set(account.id, session);

  context.on('close', () => {
    sessions.delete(account.id);
  });

  return session;
}

export async function closeAccount(accountId) {
  const s = sessions.get(accountId);
  if (!s) return false;
  try {
    await s.context.close();
  } catch {}
  sessions.delete(accountId);
  return true;
}

export async function closeAll() {
  for (const id of [...sessions.keys()]) {
    await closeAccount(id);
  }
}

export const getSession = (id) => sessions.get(id);
export const listSessions = () =>
  [...sessions.values()].map((s) => ({
    accountId: s.accountId,
    startedAt: s.startedAt,
    proxyLabel: s.proxyLabel,
    url: s.page && !s.page.isClosed() ? s.page.url() : ''
  }));

/**
 * 出口自检：确认这个浏览器进程真的从代理出去了，
 * 并且出口国家、时区、语言三者和账号画像一致。
 * 这一步不做，账号被关联了你都不知道是哪个环节漏的。
 */
export async function inspectExit(accountId, account = {}) {
  const s = sessions.get(accountId);
  if (!s) throw new Error('该账号浏览器未启动');

  const page = await s.context.newPage();
  let geo = null;
  try {
    await page.goto('https://ipinfo.io/json', { waitUntil: 'domcontentloaded', timeout: 25000 });
    const txt = await page.evaluate(() => document.body.innerText);
    const j = JSON.parse(txt);
    geo = {
      ip: j.ip,
      country: j.country,
      city: j.city,
      org: j.org,
      hostname: j.hostname || '',
      timezone: j.timezone
    };
  } catch {
    try {
      await page.goto('https://ipwho.is/', { waitUntil: 'domcontentloaded', timeout: 25000 });
      const j = await page.evaluate(() => JSON.parse(document.body.innerText));
      geo = {
        ip: j.ip,
        country: j.country_code,
        city: j.city,
        org: j.connection && j.connection.isp,
        timezone: j.timezone && j.timezone.id
      };
    } catch (e) {
      await page.close();
      throw new Error('出口检测失败，代理可能不通：' + e.message);
    }
  }

  // 页面内环境自检
  const local = await page.evaluate(() => {
    // 用同一段绘制算一个 canvas 摘要，两个账号的摘要只要不同，
    // 就说明每个号的 Canvas 噪声确实各自独立，而不是共用同一个值
    let canvasHash = 0;
    try {
      const c = document.createElement('canvas');
      c.width = 200; c.height = 50;
      const ctx = c.getContext('2d');
      ctx.textBaseline = 'top';
      ctx.font = '14px Arial';
      ctx.fillStyle = '#f60';
      ctx.fillRect(125, 1, 62, 20);
      ctx.fillStyle = '#069';
      ctx.fillText('fingerprint probe', 2, 15);
      const data = ctx.getImageData(0, 0, 200, 50).data;
      let h = 2166136261;
      for (let i = 0; i < data.length; i += 17) {
        h = Math.imul(h ^ data[i], 16777619) >>> 0;
      }
      canvasHash = h;
    } catch (e) {}

    return {
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      lang: navigator.language,
      langs: navigator.languages,
      ua: navigator.userAgent,
      webdriver: navigator.webdriver,
      platform: navigator.platform,
      screenW: window.screen.width,
      screenH: window.screen.height,
      cores: navigator.hardwareConcurrency,
      canvasHash,
      chrome: navigator.userAgent.match(/Chrome\/(\d+)/)?.[1]
    };
  });

  await page.close();

  const mismatch = [];
  const expectCountry = (account.country || '').toUpperCase();
  if (geo.country && expectCountry && geo.country !== expectCountry) {
    mismatch.push(`出口国家 ${geo.country} 与账号国家 ${expectCountry} 不一致`);
  }
  if (local.webdriver !== undefined && local.webdriver !== null && local.webdriver !== false) {
    mismatch.push('navigator.webdriver 仍为 true');
  }
  if (account.fingerprint && account.fingerprint.timezoneId && local.tz !== account.fingerprint.timezoneId) {
    mismatch.push(`浏览器时区 ${local.tz} 与账号设定 ${account.fingerprint.timezoneId} 不一致`);
  }
  if (account.fingerprint && account.fingerprint.locale && local.lang !== account.fingerprint.locale) {
    mismatch.push(`浏览器语言 ${local.lang} 与账号设定 ${account.fingerprint.locale} 不一致`);
  }
  if (account.fingerprint && local.chrome && account.fingerprint.chromeMajor &&
      local.chrome !== String(account.fingerprint.chromeMajor)) {
    mismatch.push(`实际浏览器版本 ${local.chrome} 与 UA 声明 ${account.fingerprint.chromeMajor} 不一致`);
  }

  // 出口 IP 质量检测：机房里跑出来的 IP 也能「国家正确、时区一致」，
  // 但它是共享数据中心地址，本身就会被平台降权。这不算自洽性问题，但必须提醒。
  const warnings = [];
  const hit = hostingHit(geo.org, geo.hostname);
  if (hit) {
    warnings.push(`出口运营商 ${geo.org}${geo.hostname ? ' / ' + geo.hostname : ''} 属于机房或 VPS（命中 ${hit}），不是住宅 IP`);
  }
  if (!account.proxy) {
    warnings.push('该账号未绑定代理，浏览器走的是本机出口（本机若开 TUN 则为本机节点 IP）');
  }

  return { geo, local, mismatch, warnings, ok: mismatch.length === 0 };
}

/** WebRTC 泄漏检测：如果配置生效，不应收集到非代理的公网 candidate */
export async function inspectWebrtc(accountId) {
  const s = sessions.get(accountId);
  if (!s) throw new Error('该账号浏览器未启动');

  const page = await s.context.newPage();
  try {
    await page.goto('about:blank');
    const candidates = await page.evaluate(async () => {
      return await new Promise((resolve) => {
        const out = [];
        let pc;
        try {
          pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        } catch (e) {
          return resolve(['RTCPeerConnection 不可用']);
        }
        const done = () => { try { pc.close(); } catch (e) {} resolve(out); };
        pc.onicecandidate = (e) => {
          if (e.candidate && e.candidate.candidate) out.push(e.candidate.candidate);
        };
        pc.createDataChannel('x');
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
        setTimeout(done, 4000);
      });
    });
    await page.close();

    const publicIpv4 = candidates.filter(
      (c) => /typ srflx/.test(c) && /(\d{1,3}\.){3}\d{1,3}/.test(c)
    );
    return {
      candidates,
      leaked: publicIpv4,
      ok: publicIpv4.length === 0,
      note: publicIpv4.length === 0
        ? '未发现公网穿透 candidate，WebRTC 已封堵'
        : '检测到 srflx 公网 candidate，存在真实 IP 泄漏风险'
    };
  } catch (e) {
    await page.close().catch(() => {});
    return { candidates: [], leaked: [], ok: false, note: '检测失败: ' + e.message };
  }
}
