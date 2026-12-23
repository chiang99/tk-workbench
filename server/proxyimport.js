/**
 * 代理链接导入器
 * ---------------------------------------------------------------
 * 把机场分享链接（ss / vmess / vless / trojan / tuic / hysteria2）
 * 或订阅地址，转成一个「账号能直接填的本地出口」：http://127.0.0.1:PORT
 *
 * 做法不是我自己实现协议，而是复用本机已有的 sing-box：
 * 一个节点 = 一个 sing-box 进程 + 一个独立本地端口。
 * 这样多个国家可以同时在线，且每个账号的出口互不干扰。
 *
 * 起好之后立刻用 ip-api 走这个端口探一次真实出口，
 * 因为「节点标着马来」和「实际从哪儿出去」经常不是一回事。
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hostingHit } from './hosting.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_ROOT = path.resolve(__dirname, '..', 'data', 'proxy-import');

/* ---------------- 基础工具 ---------------- */

const b64decode = (s) => {
  let t = String(s || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  t += '='.repeat((4 - (t.length % 4)) % 4);
  return Buffer.from(t, 'base64').toString('utf8');
};
const looksBase64 = (s) => /^[A-Za-z0-9+/=_\-\s]+$/.test(s) && s.replace(/\s/g, '').length > 24;

function splitHostPort(hp) {
  const s = String(hp).trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    const host = s.slice(1, end);
    const port = Number(s.slice(end + 1).replace(/^:/, ''));
    return [host, port];
  }
  const i = s.lastIndexOf(':');
  if (i < 0) return [s, NaN];
  return [s.slice(0, i), Number(s.slice(i + 1))];
}

const num = (v, d = NaN) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/* ---------------- 各类协议解析 ---------------- */

function parseShadowsocks(link) {
  let body = link.slice('ss://'.length);
  let label = '';
  const h = body.indexOf('#');
  if (h >= 0) { label = decodeURIComponent(body.slice(h + 1)); body = body.slice(0, h); }
  let query = '';
  const q = body.indexOf('?');
  if (q >= 0) { query = body.slice(q + 1); body = body.slice(0, q); }

  let method, password, host, serverPort;
  if (body.includes('@')) {
    // SIP002: ss://base64(method:pass)@host:port
    const at = body.lastIndexOf('@');
    let userinfo = body.slice(0, at);
    try { userinfo = decodeURIComponent(userinfo); } catch {}
    const decoded = userinfo.includes(':') ? userinfo : b64decode(userinfo);
    const c = decoded.indexOf(':');
    method = decoded.slice(0, c);
    password = decoded.slice(c + 1);
    [host, serverPort] = splitHostPort(body.slice(at + 1));
  } else {
    // 旧格式: ss://base64(method:pass@host:port)
    const decoded = b64decode(body);
    const at = decoded.lastIndexOf('@');
    if (at < 0) throw new Error('ss 链接格式无法识别（缺少 @）');
    const cred = decoded.slice(0, at);
    const c = cred.indexOf(':');
    method = cred.slice(0, c);
    password = cred.slice(c + 1);
    [host, serverPort] = splitHostPort(decoded.slice(at + 1));
  }

  const params = new URLSearchParams(query);
  const plugin = params.get('plugin');
  const outbound = {
    type: 'shadowsocks',
    server: host,
    server_port: serverPort,
    method,
    password
  };
  if (plugin) {
    const [name, ...rest] = plugin.split(';');
    outbound.plugin = name;
    outbound.plugin_opts = rest.join(';');
  }
  return { outbound, name: label || `${method} ${host}`, labelHint: label };
}

function parseVmess(link) {
  const raw = link.slice('vmess://'.length).split('#')[0];
  let j;
  try { j = JSON.parse(b64decode(raw)); }
  catch { throw new Error('vmess 链接不是合法的 base64-JSON'); }

  const server = j.add;
  const serverPort = num(j.port);
  const uuid = j.id;
  if (!server || !serverPort || !uuid) throw new Error('vmess 缺少 add / port / id');

  const netType = String(j.net || 'tcp').toLowerCase();
  const outbound = {
    type: 'vmess',
    server,
    server_port: serverPort,
    uuid,
    security: j.scy || 'auto',
    alter_id: num(j.aid, 0)
  };

  const transport = buildTransport(netType, j.path, j.host, j.type);
  if (transport) outbound.transport = transport;

  if (String(j.tls || '').toLowerCase() === 'tls') {
    outbound.tls = {
      enabled: true,
      server_name: j.sni || j.host || undefined,
      insecure: false
    };
    if (j.alpn) outbound.tls.alpn = String(j.alpn).split(',').map((s) => s.trim()).filter(Boolean);
  }
  return { outbound, name: j.ps || `${server}`, labelHint: j.ps || '' };
}

function buildTransport(netType, pathVal, hostVal, headerType) {
  switch (netType) {
    case 'ws': {
      const t = { type: 'ws', path: pathVal || '/' };
      if (hostVal) t.headers = { Host: hostVal };
      return t;
    }
    case 'grpc':
      return { type: 'grpc', service_name: pathVal || '' };
    case 'h2':
    case 'http':
      if (netType === 'http' && headerType !== 'none' && !pathVal) {
        return hostVal ? { type: 'http', host: [hostVal] } : { type: 'http' };
      }
      return { type: 'http', path: pathVal || '/', ...(hostVal ? { host: [hostVal] } : {}) };
    case 'tcp':
      return undefined;
    default:
      return undefined;
  }
}

function parseUrlStyle(link, expected) {
  const u = new URL(link);
  const host = u.hostname;
  const serverPort = num(u.port) || expected.defaultPort;
  const params = u.searchParams;
  const label = decodeURIComponent(u.hash.replace(/^#/, ''));
  return { u, host, serverPort, params, label };
}

function parseVless(link) {
  const { u, host, serverPort, params, label } = parseUrlStyle(link, { defaultPort: 443 });
  const uuid = decodeURIComponent(u.username || '');
  if (!uuid) throw new Error('vless 缺少 uuid');

  const outbound = {
    type: 'vless',
    server: host,
    server_port: serverPort,
    uuid
  };
  const flow = params.get('flow');
  if (flow) outbound.flow = flow;

  const netType = (params.get('type') || 'tcp').toLowerCase();
  const transport = buildTransport(netType, params.get('path') || params.get('serviceName'), params.get('host'), params.get('headerType'));
  if (transport) outbound.transport = transport;

  const security = (params.get('security') || 'none').toLowerCase();
  if (security === 'tls' || security === 'reality') {
    const tls = { enabled: true, server_name: params.get('sni') || params.get('host') || undefined };
    const insecure = params.get('allowInsecure') || params.get('insecure');
    if (insecure === '1' || insecure === 'true') tls.insecure = true;
    if (params.get('alpn')) tls.alpn = params.get('alpn').split(',').map((s) => s.trim()).filter(Boolean);
    if (params.get('fp')) tls.utls = { enabled: true, fingerprint: params.get('fp') };

    if (security === 'reality') {
      tls.reality = {
        enabled: true,
        public_key: params.get('pbk') || '',
        short_id: params.get('sid') || ''
      };
    }
    outbound.tls = tls;
  }
  return { outbound, name: label || `${host}`, labelHint: label };
}

function parseTrojan(link) {
  const { u, host, serverPort, params, label } = parseUrlStyle(link, { defaultPort: 443 });
  const password = decodeURIComponent(u.password || u.username || '');
  if (!password) throw new Error('trojan 缺少密码');

  const outbound = {
    type: 'trojan',
    server: host,
    server_port: serverPort,
    password,
    tls: {
      enabled: true,
      server_name: params.get('sni') || params.get('peer') || host
    }
  };
  const insecure = params.get('allowInsecure') || params.get('insecure');
  if (insecure === '1' || insecure === 'true') outbound.tls.insecure = true;
  const netType = (params.get('type') || 'tcp').toLowerCase();
  const transport = buildTransport(netType, params.get('path'), params.get('host'), params.get('headerType'));
  if (transport) outbound.transport = transport;
  return { outbound, name: label || `${host}`, labelHint: label };
}

function parseTuic(link) {
  const { u, host, serverPort, params, label } = parseUrlStyle(link, { defaultPort: 443 });
  const uuid = decodeURIComponent(u.username || '');
  const password = decodeURIComponent(u.password || '');
  if (!uuid) throw new Error('tuic 缺少 uuid');

  const tls = { enabled: true, server_name: params.get('sni') || host };
  const alpn = params.get('alpn');
  if (alpn) tls.alpn = alpn.split(',').map((s) => s.trim()).filter(Boolean);
  const sni = params.get('insecure') || params.get('allow_insecure');
  if (sni === '1' || sni === 'true') tls.insecure = true;

  const outbound = {
    type: 'tuic',
    server: host,
    server_port: serverPort,
    uuid,
    password,
    tls
  };
  const cc = params.get('congestion_control');
  if (cc) outbound.congestion_control = cc;
  const mode = params.get('udp_relay_mode');
  if (mode) outbound.udp_relay_mode = mode;
  return { outbound, name: label || `${host}`, labelHint: label };
}

function parseHysteria2(link) {
  const { u, host, serverPort, params, label } = parseUrlStyle(link, { defaultPort: 443 });
  const password = decodeURIComponent(u.password || u.username || '');
  if (!password) throw new Error('hysteria2 缺少密码');

  const tls = { enabled: true, server_name: params.get('sni') || host };
  const insecure = params.get('insecure') || params.get('allowInsecure');
  if (insecure === '1' || insecure === 'true') tls.insecure = true;

  const outbound = { type: 'hysteria2', server: host, server_port: serverPort, password, tls };
  const obfs = params.get('obfs');
  if (obfs === 'salamander' && params.get('obfs-password')) {
    outbound.obfs = { type: 'salamander', password: params.get('obfs-password') };
  }
  return { outbound, name: label || `${host}`, labelHint: label };
}

const PARSERS = {
  'ss': parseShadowsocks,
  'vmess': parseVmess,
  'vless': parseVless,
  'trojan': parseTrojan,
  'tuic': parseTuic,
  'hysteria2': parseHysteria2,
  'hy2': parseHysteria2
};

function parseNode(line) {
  const m = String(line).trim().match(/^([a-z0-9]+):\/\//i);
  if (!m) throw new Error('不是分享链接');
  const scheme = m[1].toLowerCase();
  const fn = PARSERS[scheme];
  if (!fn) throw new Error(`暂不支持 ${scheme}:// 协议`);
  const { outbound, name, labelHint } = fn(line.trim());
  if (!outbound.server || !Number.isFinite(outbound.server_port)) {
    throw new Error('缺少服务器地址或端口');
  }
  const key = crypto.createHash('sha1').update(JSON.stringify(outbound)).digest('hex').slice(0, 12);
  return {
    key,
    protocol: scheme === 'hy2' ? 'hysteria2' : scheme,
    server: outbound.server,
    serverPort: outbound.server_port,
    name: String(name || '').trim().slice(0, 40) || `${scheme} ${outbound.server}`,
    labelHint: String(labelHint || '').trim().slice(0, 20),
    outbound
  };
}

/* ---------------- 订阅地址 ---------------- */

async function fetchSubscription(url) {
  let text;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'v2rayN/6.45' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
    });
    if (!r.ok) throw new Error(`订阅返回 HTTP ${r.status}`);
    text = await r.text();
  } catch (e) {
    throw new Error(`订阅拉取失败：${e.message}（如果这个地址本身要翻墙，先手动下载再用）`);
  }

  // 订阅可能是 base64，也可能是明文多行
  if (!/:\/\//.test(text) && looksBase64(text)) {
    try { text = b64decode(text); } catch {}
  }
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[a-z0-9]+:\/\//i.test(s));
  if (!lines.length) {
    throw new Error('订阅里没有解析出节点（可能不是节点订阅，或格式是 Clash/YAML）');
  }
  return lines;
}

/**
 * 解析输入：可以是单条分享链接、多行链接，或订阅地址。
 * 返回节点列表（不启动进程）。
 */
export async function resolveProxyInput(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('请粘贴代理链接或订阅地址');

  let lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let source = 'link';

  if (lines.length === 1 && /^https?:\/\//i.test(lines[0])) {
    source = 'subscription';
    lines = await fetchSubscription(lines[0]);
  } else if (lines.length === 1 && !/^[a-z0-9]+:\/\//i.test(lines[0])) {
    // 用户可能粘了一整段 base64（订阅内容本体）
    if (looksBase64(lines[0])) {
      const dec = b64decode(lines[0]);
      const sub = dec.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[a-z0-9]+:\/\//i.test(s));
      if (sub.length) { lines = sub; source = 'base64'; }
    }
  }

  const nodes = [];      // 给前端看的（不含凭据）
  const fullNodes = [];  // 内部用（含 outbound）

  const errors = [];
  const seen = new Set();
  for (const line of lines) {
    try {
      const n = parseNode(line);
      if (seen.has(n.key)) continue;
      seen.add(n.key);
      fullNodes.push(n);
      nodes.push({
        index: nodes.length,
        key: n.key,
        name: n.name,
        protocol: n.protocol,
        server: n.server,
        serverPort: n.serverPort,
        labelHint: n.labelHint
      });
    } catch (e) {
      errors.push(`${line.slice(0, 28)}… ${e.message}`);
    }
  }

  if (!nodes.length) {
    throw new Error(`没有可用节点。${errors.slice(0, 2).join('；')}`);
  }
  return { source, nodes, fullNodes, errors };
}

/* ---------------- sing-box 进程管理 ---------------- */

// 顺序：环境变量 → 包内 tools/ → PATH。不放任何本机绝对路径，换机器才能直接用。
const SB_CANDIDATES = [
  process.env.SINGBOX_PATH,
  path.resolve(__dirname, '..', 'tools', 'sing-box.exe'),
  path.resolve(__dirname, '..', 'tools', 'sing-box')
].filter(Boolean);

function findSingBox() {
  for (const c of SB_CANDIDATES) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  // PATH 里找
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    for (const name of ['sing-box.exe', 'sing-box']) {
      const f = path.join(dir, name);
      try { if (fs.existsSync(f)) return f; } catch {}
    }
  }
  throw new Error(
    '找不到 sing-box。三种解决方式：① 运行 node setup.mjs 自动下载；' +
    '② 手动把 sing-box(.exe) 放进 tools/ 目录；③ 设置环境变量 SINGBOX_PATH 指向它'
  );
}

const converters = new Map(); // id -> { id, key, node, port, proc, geo, stderr, createdAt }

const isPortFree = (port) => new Promise((resolve) => {
  const srv = net.createServer();
  srv.once('error', () => resolve(false));
  srv.once('listening', () => srv.close(() => resolve(true)));
  srv.listen(port, '127.0.0.1');
});

const canConnect = (port) => new Promise((resolve) => {
  const sock = net.connect({ host: '127.0.0.1', port });
  const done = (v) => { sock.destroy(); resolve(v); };
  sock.setTimeout(1200);
  sock.once('connect', () => done(true));
  sock.once('error', () => done(false));
  sock.once('timeout', () => done(false));
});

async function pickPort(preferred) {
  const used = new Set([...converters.values()].map((c) => c.port));
  if (preferred && !used.has(preferred) && await isPortFree(preferred)) return preferred;
  for (let p = 12000; p < 12200; p++) {
    if (used.has(p)) continue;
    if (await isPortFree(p)) return p;
  }
  throw new Error('本地端口 12000-12200 全部占用，无法再起节点');
}

/** 通过指定本地端口发一次纯 HTTP 请求（走代理的 absolute-form） */
function httpViaProxy(port, url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: url,
      headers: { Host: u.host, 'User-Agent': 'tk-workbench/1.0', Accept: 'application/json' },
      timeout: timeoutMs
    }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('timeout', () => req.destroy(new Error('出口探测超时')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 轻量出口连通性检测：只判断本地代理能否把请求送到上游。
 * 用于养号失败时区分「节点挂了」和「页面偶发抖动」，不改变任何配置。
 */
export async function checkExit(port, timeoutMs = 6000) {
  try {
    const { status } = await httpViaProxy(
      port, 'http://ip-api.com/json/?fields=status,query', timeoutMs
    );
    return { ok: status === 200 };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 探测某个本地端口的真实出口。
 * 用 ip-api 的纯 HTTP 接口 —— 走代理时不需要 CONNECT 握手，最省事也最稳。
 */
export async function probeGeo(port, timeoutMs = 15000) {
  const url = 'http://ip-api.com/json/?fields=status,message,country,countryCode,city,isp,org,as,timezone,query&lang=en';
  const { status, body } = await httpViaProxy(port, url, timeoutMs);
  if (status !== 200) throw new Error(`出口探测返回 HTTP ${status}`);
  let j;
  try { j = JSON.parse(body); } catch { throw new Error('出口探测返回的不是 JSON'); }
  if (j.status !== 'success') throw new Error(j.message || '出口探测失败');

  return {
    ip: j.query,
    country: j.country,
    countryCode: String(j.countryCode || '').toLowerCase(),
    city: j.city,
    isp: j.isp,
    org: j.org || j.isp,
    asn: j.as,
    timezone: j.timezone
  };
}

/**
 * 通过本地 HTTP 代理做一次 CONNECT 隧道的 HTTPS GET，只读首个响应行就断开。
 * 用来回答「这个节点能不能真的打开目标站点」——ip-api 通不代表 TikTok 通，
 * 而这恰恰是养号能不能跑起来的关键。不启浏览器、不依赖外部命令，可以并发跑。
 *
 * 返回 { ok, status, ms, error }；任何网络异常都 resolve，不会 reject。
 */
export function probeHttps(port, target, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(target); } catch { return resolve({ ok: false, error: '目标地址无效' }); }
    const authority = `${u.hostname}:${u.port || 443}`;
    const t0 = Date.now();
    let settled = false;
    let req = null;
    let tlsSock = null;

    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ms: Date.now() - t0, ...r });
    };
    const timer = setTimeout(() => {
      try { if (tlsSock) tlsSock.destroy(); } catch {}
      try { if (req) req.destroy(); } catch {}
      finish({ ok: false, error: '检测超时' });
    }, timeoutMs);

    try {
      req = http.request({
        host: '127.0.0.1', port, method: 'CONNECT', path: authority,
        headers: { Host: authority }, timeout: timeoutMs
      });
    } catch (e) {
      return finish({ ok: false, error: String((e && e.message) || e) });
    }

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        return finish({ ok: false, error: `代理 CONNECT 返回 ${res.statusCode}` });
      }
      try {
        tlsSock = tls.connect({ socket, servername: u.hostname }, () => {
          tlsSock.write(
            `GET ${u.pathname || '/'}${u.search || ''} HTTP/1.1\r\n` +
            `Host: ${u.host}\r\n` +
            'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n' +
            'Accept: */*\r\nAccept-Language: en-US,en;q=0.9\r\nConnection: close\r\n\r\n'
          );
        });
      } catch (e) {
        return finish({ ok: false, error: String((e && e.message) || e) });
      }

      let buf = '';
      tlsSock.setEncoding('utf8');
      tlsSock.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\r\n\r\n') || buf.length > 65536) {
          const first = buf.split('\r\n', 1)[0] || '';
          const m = /^HTTP\/[\d.]+\s+(\d{3})/.exec(first);
          const status = m ? Number(m[1]) : 0;
          try { tlsSock.destroy(); } catch {}
          finish({
            ok: status >= 200 && status < 400,
            status,
            error: status ? '' : '未收到有效 HTTP 响应'
          });
        }
      });
      tlsSock.on('error', (e) => finish({ ok: false, error: String((e && e.message) || e) }));
      tlsSock.on('end', () => finish({ ok: false, error: '连接提前关闭' }));
    });
    req.on('error', (e) => finish({ ok: false, error: String((e && e.message) || e) }));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ ok: false, error: '连接超时' });
    });
    req.end();
  });
}

function publicInfo(c) {
  const geo = c.geo || {};
  const warn = [];
  const hit = hostingHit(geo.org, geo.asn);
  if (hit) {
    warn.push(`出口 ${geo.org} 命中机房关键词「${hit}」，是 VPS/机房 IP，不是住宅宽带。能验证链路，不适合养真号`);
  }
  return {
    id: c.id,
    key: c.key,
    nodeName: c.node.name,
    protocol: c.node.protocol,
    server: c.node.server,
    serverPort: c.node.serverPort,
    port: c.port,
    localProxy: `http://127.0.0.1:${c.port}`,
    geo: c.geo || null,
    warn,
    startedAt: c.createdAt
  };
}

/**
 * 起一个本地出口（同一节点复用已有进程）。
 * @param {object} node resolveProxyInput 返回的节点（带 node 本体）
 * @param {object} opts { preferredPort }
 */
export async function startConverter(node, opts = {}) {
  // 复用：同一份 outbound 只起一个进程
  for (const c of converters.values()) {
    if (c.key === node.key && c.proc && c.proc.exitCode === null) {
      return publicInfo(c);
    }
  }

  const exe = findSingBox();
  const port = await pickPort(opts.preferredPort);
  fs.mkdirSync(CONFIG_ROOT, { recursive: true });

  const cfg = {
    log: { level: 'warn', timestamp: true },
    inbounds: [
      { type: 'mixed', tag: 'local-in', listen: '127.0.0.1', listen_port: port }
    ],
    outbounds: [{ ...node.outbound, tag: 'proxy' }]
  };

  const cfgPath = path.join(CONFIG_ROOT, `node-${port}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

  const proc = spawn(exe, ['run', '-c', cfgPath], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const entry = {
    id: `cv_${crypto.randomBytes(4).toString('hex')}`,
    key: node.key,
    node,
    port,
    proc,
    geo: null,
    stderr: '',
    createdAt: Date.now(),
    cfgPath
  };

  proc.stderr.on('data', (d) => { entry.stderr = (entry.stderr + d.toString()).slice(-2000); });
  proc.stdout.on('data', (d) => { entry.stderr = (entry.stderr + d.toString()).slice(-2000); });
  proc.on('exit', () => { if (converters.get(entry.id) === entry) converters.delete(entry.id); });

  converters.set(entry.id, entry);

  // 等端口监听；进程提前退出就带 stderr 报错
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      converters.delete(entry.id);
      throw new Error(`sing-box 启动失败：${(entry.stderr || '无输出').trim().split('\n').slice(-3).join(' / ')}`);
    }
    if (await canConnect(port)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (proc.exitCode !== null) {
    converters.delete(entry.id);
    throw new Error('sing-box 退出，端口未监听');
  }

  // 探真实出口
  try {
    entry.geo = await probeGeo(port);
  } catch (e) {
    entry.geo = null;
    entry.probeError = e.message;
  }

  const info = publicInfo(entry);
  if (!entry.geo) {
    info.warn.push(`端口已起，但出口探测失败：${entry.probeError}。节点可能不通，也可能是这个节点禁止访问 ip-api`);
  }
  return info;
}

/* ---------------- 原地替换节点（端口不变） ---------------- */
/**
 * 把某个已启用节点的出站配置换成新链接，保持 converter id 与本地端口都不变。
 * 端口不变 → 所有绑定 http://127.0.0.1:PORT 的账号无需改代理，重启后也能按新配置恢复。
 * 任何一步失败都会把原节点按原配置重新拉起，绝不留下「节点凭空消失」。
 */
const cfgForPort = (outbound, port) => JSON.stringify({
  log: { level: 'warn', timestamp: true },
  inbounds: [{ type: 'mixed', tag: 'local-in', listen: '127.0.0.1', listen_port: port }],
  outbounds: [{ ...outbound, tag: 'proxy' }]
}, null, 2);

const waitProcExit = (proc, timeout = 5000) => new Promise((resolve, reject) => {
  if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
  const t = setTimeout(() => reject(new Error('进程退出超时')), timeout);
  proc.once('exit', () => { clearTimeout(t); resolve(); });
});

async function waitPortFree(port, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await isPortFree(port)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`端口 ${port} 未释放`);
}

function startLocal(exe, cfgPath, port, id, key, node) {
  const proc = spawn(exe, ['run', '-c', cfgPath], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const entry = { id, key, node, port, proc, geo: null, stderr: '', createdAt: Date.now(), cfgPath };
  const onData = (d) => { entry.stderr = (entry.stderr + d.toString()).slice(-2000); };
  proc.stderr.on('data', onData);
  proc.stdout.on('data', onData);
  return entry;
}

async function waitListening(entry, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (entry.proc.exitCode !== null) {
      throw new Error(`sing-box 启动失败：${(entry.stderr || '无输出').trim().split('\n').slice(-3).join(' / ')}`);
    }
    if (await canConnect(entry.port)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`sing-box 启动超时：端口 ${entry.port} 未监听`);
}

const shortErr = (e) => String((e && e.message) || e || '未知错误').split('\n')[0].trim();

export async function replaceConverter(id, node) {
  const old = converters.get(id);
  if (!old) throw new Error('节点不存在或已停止');
  const { port, cfgPath } = old;
  const exe = findSingBox();
  const oldCfg = cfgForPort(old.node.outbound, port);
  const newCfg = cfgForPort(node.outbound, port);

  // 先从内存摘掉：否则旧进程 exit 回调可能误删刚装上的新节点（两者 id 相同）
  converters.delete(id);
  let fresh = null;
  let swapped = false;
  try {
    try { old.proc.kill(); } catch {}
    await waitProcExit(old.proc).catch(async () => {
      try { old.proc.kill('SIGKILL'); } catch {}
      await waitProcExit(old.proc, 3000).catch(() => {});
    });
    await waitPortFree(port);

    fs.writeFileSync(cfgPath, newCfg, 'utf8');
    fresh = startLocal(exe, cfgPath, port, id, node.key, node);
    await waitListening(fresh);
    fresh.proc.on('exit', () => { if (converters.get(id) === fresh) converters.delete(id); });
    converters.set(id, fresh); // 同一个 id、同一个端口
    swapped = true;

    try { fresh.geo = await probeGeo(port); }
    catch (e) { fresh.geo = null; fresh.probeError = e.message; }
    const info = publicInfo(fresh);
    if (!fresh.geo) {
      info.warn.push(`端口已起，但出口探测失败：${fresh.probeError}。节点可能不通，也可能是这个节点禁止访问 ip-api`);
    }
    return info;
  } catch (e) {
    const reason = shortErr(e);
    // 回滚：停掉半启动的新进程，写回旧配置，把原节点重新拉起
    if (fresh) {
      try { fresh.proc.kill(); } catch {}
      await waitProcExit(fresh.proc, 3000).catch(() => {});
    }
    if (swapped) converters.delete(id);
    await waitPortFree(port).catch(() => {});
    try {
      fs.writeFileSync(cfgPath, oldCfg, 'utf8');
      const restored = startLocal(exe, cfgPath, port, id, old.key, old.node);
      await waitListening(restored);
      restored.geo = old.geo || null;
      restored.proc.on('exit', () => { if (converters.get(id) === restored) converters.delete(id); });
      converters.set(id, restored);
    } catch (e2) {
      throw new Error(
        `节点替换失败（${reason}），且恢复原节点也失败：${shortErr(e2)}。` +
        `端口 ${port} 可能暂时不可用，重启服务可恢复`
      );
    }
    throw new Error(`节点替换失败，已恢复原节点：${reason}`);
  }
}

export function stopConverter(id) {
  const c = converters.get(id);
  if (!c) return false;
  try { c.proc.kill(); } catch {}
  converters.delete(id);
  return true;
}

export function listConverters() {
  return [...converters.values()].map(publicInfo);
}

export function stopAllConverters() {
  for (const id of [...converters.keys()]) stopConverter(id);
}

/** 服务启动时恢复上次的出口（尽量沿用原端口，避免已绑定的账号失联） */
export async function restoreConverter(saved) {
  const node = {
    key: saved.key,
    protocol: saved.protocol,
    server: saved.server,
    serverPort: saved.serverPort,
    name: saved.nodeName,
    outbound: saved.outbound
  };
  const info = await startConverter(node, { preferredPort: saved.port });
  return { ...info, portChanged: info.port !== saved.port };
}
