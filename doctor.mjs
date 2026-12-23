#!/usr/bin/env node
/**
 * TK 工作台 · 环境体检（只读，不改任何东西）
 * ---------------------------------------------------------------
 * 目的：把「这台机器还缺什么、缺的东西怎么装」一次性列清楚，
 * 让另一个 Agent 不用通读文档就能判断能不能装、要装什么。
 *
 * 用法：
 *   node doctor.mjs           人类可读的体检报告（有阻断项时退出码 1）
 *   node doctor.mjs --json    机器可读，给 Agent 解析
 *
 * 退出码：0 = 可以安装/运行；1 = 有阻断项必须处理；2 = 仅非阻断警告
 */

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const JSON_OUT = process.argv.includes('--json');

const MIN_NODE_MAJOR = 18;
const PORT = Number(process.env.PORT || 7788);

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m'
};
const ICON = {
  ok: `${C.green}✓${C.reset}`,
  todo: `${C.cyan}○${C.reset}`,
  fail: `${C.red}✗${C.reset}`,
  warn: `${C.yellow}!${C.reset}`,
  skip: `${C.dim}–${C.reset}`
};

const results = [];
/**
 * @param {'ok'|'todo'|'fail'|'warn'|'skip'} status
 * todo = 还没装但安装脚本会自动装，不算问题
 */
function add(group, key, label, status, detail, fix = '', blocking = false, action = '') {
  results.push({ group, key, label, status, detail, fix, blocking: blocking && status === 'fail', action });
}

/* ---------------- 基础工具 ---------------- */
function exists(p) { try { return fs.existsSync(p); } catch { return false; } }

function have(cmd) {
  const r = spawnSync(IS_WIN ? 'where' : 'which', [cmd], { encoding: 'utf8', shell: IS_WIN });
  return r.status === 0 ? (r.stdout || '').trim().split(/\r?\n/)[0] : null;
}

function npmVersion() {
  const r = spawnSync('npm', ['-v'], { encoding: 'utf8', shell: IS_WIN, timeout: 20000 });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

async function probe(url, ms = 7000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
    return { reachable: true, status: res.status };
  } catch (e) {
    return { reachable: false, error: e.name === 'AbortError' ? '超时' : (e.code || e.message) };
  } finally { clearTimeout(t); }
}

function portBusy(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.setTimeout(1500, () => { sock.destroy(); resolve(false); });
  });
}

function freeGB(dir) {
  try {
    const s = fs.statfsSync(dir);
    return (s.bsize * s.bavail) / 1024 / 1024 / 1024;
  } catch { return null; }
}

function pwBrowsersDir() {
  const env = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (env && env !== '0') return env;
  if (IS_WIN) return path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  return path.join(os.homedir(), '.cache', 'ms-playwright');
}

function findSingBox() {
  const cands = [
    process.env.SINGBOX_PATH,
    path.join(ROOT, 'tools', 'sing-box.exe'),
    path.join(ROOT, 'tools', 'sing-box'),
    have('sing-box.exe'),
    have('sing-box')
  ].filter(Boolean);
  for (const c of cands) if (exists(c)) return c;
  return null;
}

/* ---------------- 1. 运行时 ---------------- */
function checkRuntime() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= MIN_NODE_MAJOR) {
    add('runtime', 'node', 'Node.js', 'ok', `v${process.versions.node}（${process.platform}/${process.arch}）`);
  } else {
    add('runtime', 'node', 'Node.js', 'fail', `v${process.versions.node}，低于要求的 ${MIN_NODE_MAJOR}`,
      '装 Node 20 或 22 LTS：https://nodejs.org/zh-cn/download（Windows 选 .msi，装完重开终端）', true);
  }

  const npm = npmVersion();
  if (npm) add('runtime', 'npm', 'npm', 'ok', `v${npm}`);
  else add('runtime', 'npm', 'npm', 'fail', '未找到 npm（通常随 Node 一起安装）',
    '重装 Node LTS 即可带回 npm：https://nodejs.org/zh-cn/download', true);

  const gb = freeGB(ROOT);
  if (gb === null) add('runtime', 'disk', '磁盘空间', 'skip', '无法读取（不影响）');
  else if (gb < 1.5) add('runtime', 'disk', '磁盘空间', 'fail', `${gb.toFixed(1)} GB 可用，不够（约需 2 GB）`,
    '清理磁盘，或把项目换到空间更大的分区', true);
  else add('runtime', 'disk', '磁盘空间', 'ok', `${gb.toFixed(1)} GB 可用`);

  const p = ROOT.toLowerCase();
  const syncDir = ['onedrive', 'dropbox', 'google drive', '坚果云', 'nutstore', 'icloud drive', 'baidunetdisk'].find((k) => p.includes(k));
  if (syncDir) {
    add('runtime', 'path', '安装路径', 'warn', `位于同步盘（${syncDir}）内`,
      `同步盘会锁住 Chromium 的 Profile 文件导致浏览器起不来。请挪到本机目录，例如 ${IS_WIN ? 'C:\\Users\\<用户名>\\tk-workbench' : '~/tk-workbench'}`);
  } else {
    add('runtime', 'path', '安装路径', 'ok', ROOT.replace(os.homedir(), '~'));
  }

  const writable = (() => { try { fs.accessSync(ROOT, fs.constants.W_OK); return true; } catch { return false; } })();
  add('runtime', 'write', '目录可写', writable ? 'ok' : 'fail',
    writable ? '可写' : '当前用户对该目录没有写权限',
    IS_WIN ? '换到用户目录（C:\\Users\\<用户名>\\tk-workbench），不要放 C:\\Program Files'
      : '换到用户目录，或 chown 给当前用户', !writable);
}

/* ---------------- 2. 依赖 ---------------- */
function checkDeps() {
  const missing = [];
  for (const m of ['express', 'multer', 'playwright']) {
    const p = path.join(ROOT, 'node_modules', m, 'package.json');
    if (!exists(p)) { missing.push(m); continue; }
    let v = '?';
    try { v = JSON.parse(fs.readFileSync(p, 'utf8')).version; } catch {}
    add('deps', `mod:${m}`, `依赖 ${m}`, 'ok', v);
  }
  if (missing.length) {
    add('deps', 'modules', 'npm 依赖', 'todo', `尚未安装（缺 ${missing.join(' / ')}，约 90 MB）`,
      `跑 node setup.mjs 会自动执行 ${exists(path.join(ROOT, 'package-lock.json')) ? 'npm ci' : 'npm install'}` +
      '；也可手动装，国内网络慢先 npm config set registry https://registry.npmmirror.com',
      false, 'node setup.mjs 会自动 npm ci');
  }

  const dir = pwBrowsersDir();
  let chromium = null;
  try {
    chromium = fs.readdirSync(dir).filter((n) => /^chromium-\d+/.test(n)).sort().pop() || null;
  } catch {}
  if (chromium) add('deps', 'chromium', 'Chromium 内核', 'ok', `${chromium}  ·  ${dir}`);
  else {
    add('deps', 'chromium', 'Chromium 内核', 'todo', `尚未安装（约 120 MB）· 将装到 ${dir}`,
      '跑 node setup.mjs 会自动执行 npx playwright install chromium\n'
      + '    下载卡住时换镜像：PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright',
      false, 'node setup.mjs 会自动 npx playwright install chromium');
  }

  if (process.platform === 'linux') {
    const r = spawnSync('bash', ['-lc', 'ldconfig -p 2>/dev/null | grep -c libnss3'], { encoding: 'utf8' });
    const found = Number((r.stdout || '0').trim()) > 0;
    if (found) add('deps', 'linuxlibs', 'Linux 系统库', 'ok', 'libnss3 已存在');
    else add('deps', 'linuxlibs', 'Linux 系统库', 'fail', '缺 libnss3 等 Chromium 运行库',
      'sudo npx playwright install-deps chromium   （Debian/Ubuntu；Fedora 用 dnf）', true);
  }
}

/* ---------------- 3. 代理转换器 ---------------- */
function checkSingBox() {
  const p = findSingBox();
  if (!p) {
    add('proxy', 'singbox', 'sing-box', 'warn', '未找到（仅影响 ss:// tuic:// vless:// 链接自动转本地出口）',
      '装正式版时会自动下载到 tools/；失败可手动下载后放进去：\n'
      + '     https://github.com/SagerNet/sing-box/releases\n'
      + '     或设环境变量 SINGBOX_PATH 指向已有可执行文件');
    return;
  }
  let ver = '';
  try {
    const r = spawnSync(p, ['version'], { encoding: 'utf8', timeout: 10000 });
    ver = (r.stdout || '').split('\n')[0].trim();
  } catch {}
  add('proxy', 'singbox', 'sing-box', 'ok', `${ver || '已找到'}  ·  ${path.relative(ROOT, p) || p}`);
}

/* ---------------- 4. 数据与端口 ---------------- */
async function checkData() {
  const db = path.join(ROOT, 'data', 'db.json');
  if (exists(db)) {
    let n = 0, keys = [];
    try { const j = JSON.parse(fs.readFileSync(db, 'utf8')); n = (j.accounts || []).length; keys = Object.keys(j); } catch {}
    add('data', 'db', 'data/ 目录', 'ok', `已有数据库（${n} 个账号）· 不会被覆盖`);
    if (!keys.includes('schedules')) {
      add('data', 'schema', '数据结构', 'warn', '缺少 schedules 字段（旧版数据库）',
        '首次 npm start 会自动补齐，无需手动处理');
    }
  } else {
    add('data', 'db', 'data/ 目录', 'ok', '未初始化（安装时自动创建空库）');
  }

  const busy = await portBusy(PORT);
  if (!busy) {
    add('data', 'port', `端口 ${PORT}`, 'ok', '空闲');
    return;
  }
  // 端口被占：区分「就是本工作台在跑」还是「别人占了」
  const r = await probe(`http://127.0.0.1:${PORT}/api/state`, 3000);
  if (r.reachable) {
    let ours = false;
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/state`);
      const j = await res.json();
      ours = Array.isArray(j.accounts) && Array.isArray(j.posts);
    } catch {}
    if (ours) add('data', 'port', `端口 ${PORT}`, 'ok', '已被本工作台占用（服务正在运行）');
    else add('data', 'port', `端口 ${PORT}`, 'warn', '被其他程序占用', `换个端口启动：PORT=7800 npm start（Windows：set PORT=7800 && npm start）`);
  } else {
    add('data', 'port', `端口 ${PORT}`, 'warn', '被其他程序占用', `换个端口启动：PORT=7800 npm start`);
  }
}

/* ---------------- 5. 网络 ---------------- */
async function checkNet() {
  if (typeof fetch !== 'function') {
    // Node 16 及以下没有全局 fetch，联网项目测不了；此时 Node 版本那一项已经报了阻断
    add('net', 'npm', '网络检测', 'skip', 'Node 版本过低（无 fetch），跳过联网检查');
    return;
  }
  const npmRegistry = (() => {
    const r = spawnSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8', shell: IS_WIN, timeout: 15000 });
    return (r.stdout || 'https://registry.npmjs.org/').trim();
  })();
  const npmProbe = await probe(npmRegistry.replace(/\/$/, '') + '/express', 8000);
  if (npmProbe.reachable) add('net', 'npm', 'npm 源', 'ok', `${npmRegistry} 可达`);
  else add('net', 'npm', 'npm 源', 'fail', `${npmRegistry} 不可达（${npmProbe.error || 'HTTP ' + npmProbe.status}）`,
    '换国内镜像：npm config set registry https://registry.npmmirror.com', true);

  const gh = await probe('https://github.com/SagerNet/sing-box/releases/latest', 8000);
  if (gh.reachable) add('net', 'github', 'GitHub', 'ok', '可达（sing-box 下载源）');
  else add('net', 'github', 'GitHub', 'warn', `不可达（${gh.error || 'HTTP ' + gh.status}）`,
    '不影响主功能，只是装不了 sing-box。可手动下载后放 tools/，或忽略（只用手动 http/socks5 代理时不需要）');

  const pw = await probe('https://cdn.playwright.dev/', 8000);
  if (pw.reachable) add('net', 'playwright', 'Playwright CDN', 'ok', '可达（Chromium 下载源）');
  else add('net', 'playwright', 'Playwright CDN', 'warn', `不可达（${pw.error || 'HTTP ' + pw.status}）`,
    'Chromium 可能装不上。可换镜像：PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright');
}

/* ---------------- 输出 ---------------- */
function render() {
  const groups = { runtime: '运行环境', deps: '依赖', proxy: '代理转换', data: '数据与端口', net: '网络' };
  const fails = results.filter((r) => r.status === 'fail');
  const blocks = fails.filter((r) => r.blocking);
  const warns = results.filter((r) => r.status === 'warn');

  console.log(`${C.cyan}${C.bold}TK 多账号隔离工作台 · 环境体检${C.reset}`);
  console.log(`${C.dim}${ROOT}${C.reset}`);
  console.log(`${C.dim}${process.platform}/${process.arch} · Node v${process.versions.node}${C.reset}`);

  // 中文占两个字符宽，按显示宽度补齐，别用 padEnd
  const dw = (s) => [...s].reduce((n, ch) => n + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1), 0);
  const w = Math.max(...results.map((r) => dw(r.label)), 8);
  const pad = (s) => s + ' '.repeat(Math.max(0, w - dw(s)));

  for (const [g, title] of Object.entries(groups)) {
    const rows = results.filter((r) => r.group === g);
    if (!rows.length) continue;
    console.log(`\n${C.bold}${title}${C.reset}`);
    for (const r of rows) {
      console.log(` ${ICON[r.status]} ${pad(r.label)}  ${r.detail}`);
    }
  }

  const todos = results.filter((r) => r.status === 'todo');
  const todo = [...blocks, ...fails.filter((r) => !r.blocking)];
  if (todo.length) {
    console.log(`\n${C.bold}${C.red}必须处理（${todo.length} 项）${C.reset}`);
    todo.forEach((r, i) => {
      console.log(`\n ${C.bold}${i + 1}) ${r.label} · ${r.detail}${C.reset}`);
      for (const line of r.fix.split('\n')) console.log(`    ${line}`);
    });
  }
  if (todos.length) {
    console.log(`\n${C.bold}${C.cyan}安装时自动完成（${todos.length} 项，无需手动）${C.reset}`);
    todos.forEach((r) => console.log(` ${ICON.todo} ${r.label} —— ${r.action || r.detail}`));
  }
  if (warns.length) {
    console.log(`\n${C.bold}${C.yellow}可选优化（不影响启动，${warns.length} 项）${C.reset}`);
    warns.forEach((r, i) => {
      console.log(`\n ${C.bold}${i + 1}) ${r.label} · ${r.detail}${C.reset}`);
      for (const line of r.fix.split('\n')) console.log(`    ${line}`);
    });
  }

  console.log('');
  if (blocks.length) {
    console.log(`${C.red}${C.bold}结论：还不能装。先处理上面 ${blocks.length} 项阻断问题。${C.reset}`);
  } else if (fails.length) {
    console.log(`${C.yellow}${C.bold}结论：可以启动，但有 ${fails.length} 项功能会缺失（见上）。${C.reset}`);
    console.log(`${C.dim}下一步：node setup.mjs${C.reset}`);
  } else if (todos.length) {
    console.log(`${C.green}${C.bold}结论：环境就绪，可以安装。${C.reset} ${C.dim}（${todos.length} 项依赖会在安装时自动补齐）${C.reset}`);
    console.log(`${C.dim}下一步：node setup.mjs   （Windows 也可 powershell -ExecutionPolicy Bypass -File install.ps1）${C.reset}`);
  } else {
    console.log(`${C.green}${C.bold}结论：环境齐全，可以直接启动。${C.reset}`);
    console.log(`${C.dim}下一步：npm start   然后打开 http://localhost:${PORT}${C.reset}`);
  }
  console.log('');
}

/* ---------------- main ---------------- */
(async () => {
  checkRuntime();
  checkDeps();
  checkSingBox();
  await checkData();
  await checkNet();

  if (JSON_OUT) {
    const blocks = results.filter((r) => r.blocking);
    console.log(JSON.stringify({
      root: ROOT,
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      ready: blocks.length === 0,
      blocking: blocks.map((r) => ({ key: r.key, label: r.label, detail: r.detail, fix: r.fix })),
      pending: results.filter((r) => r.status === 'todo').map((r) => ({ key: r.key, label: r.label, detail: r.detail, action: r.action })),
      warnings: results.filter((r) => r.status === 'warn').map((r) => ({ key: r.key, label: r.label, detail: r.detail, fix: r.fix })),
      checks: results
    }, null, 2));
  } else {
    render();
  }

  const blocks = results.filter((r) => r.blocking);
  const fails = results.filter((r) => r.status === 'fail');
  process.exit(blocks.length ? 1 : fails.length ? 2 : 0);
})();
