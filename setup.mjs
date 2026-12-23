#!/usr/bin/env node
/**
 * TK 工作台 · 一键部署
 * ---------------------------------------------------------------
 * 目标：把本目录变成一台新机器上能直接跑起来的完整工作台。
 * 幂等：重复执行不会破坏已有数据；已装好的依赖会跳过。
 *
 * 用法：
 *   node setup.mjs               全部装好，然后提示启动命令
 *   node setup.mjs --check       只体检，不安装（给 agent 判断环境用）
 *   node setup.mjs --smoke       装完顺带启动一次做冒烟测试
 *   node setup.mjs --skip-browser   不下载 Chromium（已单独装过时用）
 *   node setup.mjs --skip-singbox   不下载 sing-box（只用手动代理时用）
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const argv = new Set(process.argv.slice(2));
const has = (n) => argv.has('--' + n);

// 与本机验证过的版本对齐，避免新版 sing-box 改配置字段导致转换器起不来
const SINGBOX_VERSION = process.env.SINGBOX_VERSION || '1.13.19';

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m'
};
const ok = (m) => console.log(`${C.green}✓${C.reset} ${m}`);
const bad = (m) => console.log(`${C.red}✗${C.reset} ${m}`);
const warn = (m) => console.log(`${C.yellow}!${C.reset} ${m}`);
const info = (m) => console.log(`${C.dim}·${C.reset} ${m}`);
const head = (m) => console.log(`\n${C.bold}${m}${C.reset}`);

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, {
  cwd: ROOT, stdio: 'inherit', shell: IS_WIN, ...opts
});

const problems = [];

/* ---------------- 1. Node ---------------- */
function checkNode() {
  head('1/6 运行环境');
  const major = Number(process.versions.node.split('.')[0]);
  info(`Node ${process.versions.node} · ${process.platform}/${process.arch}`);
  if (major < 18) {
    bad(`Node 版本过低（需要 18+，建议 20 或 22）`);
    problems.push('Node 版本 < 18');
    return false;
  }
  ok('Node 版本满足要求');
  return true;
}

/* ---------------- 2. 依赖 ---------------- */
function ensureDeps() {
  head('2/6 npm 依赖');
  const needExpress = !fs.existsSync(path.join(ROOT, 'node_modules', 'express'));
  const needPw = !fs.existsSync(path.join(ROOT, 'node_modules', 'playwright'));
  if (!needExpress && !needPw) {
    ok('依赖已就绪，跳过安装');
    return true;
  }
  if (has('check')) {
    warn('依赖未安装（node_modules 缺失）');
    problems.push('npm 依赖未安装');
    return false;
  }
  const hasLock = fs.existsSync(path.join(ROOT, 'package-lock.json'));
  info(hasLock ? 'npm ci（按 lock 精确安装）' : 'npm install');
  const r = hasLock ? run('npm', ['ci', '--no-audit', '--no-fund']) : run('npm', ['install', '--no-audit', '--no-fund']);
  if (r.status !== 0) {
    bad('依赖安装失败。检查网络或换 npm 镜像：npm config set registry https://registry.npmmirror.com');
    problems.push('npm 依赖安装失败');
    return false;
  }
  ok('依赖安装完成');
  return true;
}

/* ---------------- 3. Chromium ---------------- */
function ensureBrowser() {
  head('3/6 Chromium 内核');
  if (has('skip-browser')) { warn('按参数跳过 Chromium 下载'); return true; }
  if (has('check')) {
    const r = spawnSync('npx', ['--yes', 'playwright', 'install', '--list'], {
      cwd: ROOT, encoding: 'utf8', shell: IS_WIN
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (/chromium/i.test(out)) { ok('Chromium 已安装'); return true; }
    warn('Chromium 未安装');
    problems.push('Playwright Chromium 未安装');
    return false;
  }
  info('npx playwright install chromium（首次约 120MB，已装则秒过）');
  const r = run('npx', ['--yes', 'playwright', 'install', 'chromium']);
  if (r.status !== 0) {
    bad('Chromium 下载失败。可换国内镜像后重试：');
    info('  set PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright   (Windows)');
    info('  export PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright  (mac/Linux)');
    problems.push('Chromium 下载失败');
    return false;
  }
  ok('Chromium 就绪');
  return true;
}

/* ---------------- 4. sing-box ---------------- */
function existingSingBox() {
  const cands = [
    process.env.SINGBOX_PATH,
    path.join(ROOT, 'tools', 'sing-box.exe'),
    path.join(ROOT, 'tools', 'sing-box')
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

function archName() {
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'arm64') return 'arm64';
  return process.arch;
}

function assetName() {
  const a = archName();
  if (IS_WIN) return `sing-box-${SINGBOX_VERSION}-windows-${a}.zip`;
  if (process.platform === 'darwin') return `sing-box-${SINGBOX_VERSION}-darwin-${a}.tar.gz`;
  return `sing-box-${SINGBOX_VERSION}-linux-${a}.tar.gz`;
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'tk-workbench-setup' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

function unarchive(file, outDir) {
  // Windows 上 PATH 里的 tar 常被 Git 自带的 GNU tar 抢占，会把 C:\ 当成远程主机
  // （报 "Cannot connect to C: resolve failed"），所以 Windows 直接用系统自带的 Expand-Archive。
  if (IS_WIN) {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${file}' -DestinationPath '${outDir}' -Force`
    ], { stdio: 'inherit' });
    return ps.status === 0;
  }
  const r = spawnSync('tar', ['-xzf', file, '-C', outDir], { stdio: 'inherit' });
  return r.status === 0;
}

async function ensureSingBox() {
  head('4/6 sing-box（代理链接转出口用）');
  const found = existingSingBox();
  if (found) { ok(`已找到 ${path.relative(ROOT, found) || found}`); return true; }
  if (has('skip-singbox')) {
    warn('按参数跳过 sing-box。工作台可用，但 ss:// tuic:// vless:// 等链接无法自动转本地出口');
    return true;
  }
  if (has('check')) {
    warn('sing-box 未找到');
    problems.push('sing-box 未找到（仅影响代理链接自动转换）');
    return false;
  }
  const asset = assetName();
  const url = `https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/${asset}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'singbox-'));
  const archive = path.join(tmp, asset);
  info(`下载 ${asset}`);
  try {
    await download(url, archive);
    if (!unarchive(archive, tmp)) throw new Error('解压失败');
    const target = path.join(ROOT, 'tools', IS_WIN ? 'sing-box.exe' : 'sing-box');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const stack = [tmp];
    let copied = false;
    while (stack.length && !copied) {
      const dir = stack.pop();
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) { stack.push(p); continue; }
        if (name === 'sing-box.exe' || name === 'sing-box') {
          fs.copyFileSync(p, target);
          if (!IS_WIN) fs.chmodSync(target, 0o755);
          copied = true;
          break;
        }
      }
    }
    if (!copied) throw new Error('压缩包里没找到可执行文件');
    ok(`已安装 tools/${IS_WIN ? 'sing-box.exe' : 'sing-box'}（v${SINGBOX_VERSION}）`);
    return true;
  } catch (e) {
    warn(`自动下载失败：${e.message}`);
    info('不影响主功能。需要转换 ss:// tuic:// vless:// 等链接时，手动下载后放到 tools/ 目录：');
    info(`  ${url}`);
    info('  或用环境变量 SINGBOX_PATH 指向已有的 sing-box');
    problems.push('sing-box 未安装（代理链接自动转换不可用）');
    return false;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/* ---------------- 5. 数据目录 ---------------- */
function ensureData() {
  head('5/6 数据目录');
  const dbFile = path.join(ROOT, 'data', 'db.json');
  if (has('check')) {
    if (fs.existsSync(dbFile)) ok('data/db.json 已存在');
    else { warn('data/ 尚未初始化（正式安装时自动创建）'); problems.push('data/ 未初始化'); }
    return;
  }
  for (const d of ['data', 'data/profiles', 'data/videos', 'data/logs']) {
    fs.mkdirSync(path.join(ROOT, d), { recursive: true });
  }
  if (fs.existsSync(dbFile)) {
    let count = 0;
    try { count = (JSON.parse(fs.readFileSync(dbFile, 'utf8')).accounts || []).length; } catch {}
    ok(`data/db.json 已存在（${count} 个账号），不覆盖`);
  } else {
    fs.writeFileSync(dbFile, JSON.stringify(
      { accounts: [], proxies: [], posts: [], logs: [], converters: [], schedules: [] }, null, 2
    ), 'utf8');
    ok('已初始化空数据库 data/db.json');
  }
  info('登录态保存在 data/profiles/，属本机私有，不要拷给别人');
}

/* ---------------- 6. 冒烟测试 ---------------- */
async function smoke() {
  head('6/6 启动冒烟测试（端口 7799）');
  const port = 7799;
  const { spawn } = await import('node:child_process');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const deadline = Date.now() + 25000;
  let state = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`);
      if (res.ok) { state = await res.json(); break; }
    } catch {}
    if (proc.exitCode !== null) break;
  }
  proc.kill();
  await new Promise((r) => setTimeout(r, 300));
  if (!state) {
    bad('服务未能启动，输出如下：');
    console.log(out.slice(-1200));
    problems.push('冒烟测试失败');
    return false;
  }
  ok(`/api/state 正常返回（账号 ${state.accounts?.length ?? 0} 个，出口 ${state.converters?.length ?? 0} 条）`);
  return true;
}

/* ---------------- main ---------------- */
(async () => {
  // --check 交给 doctor.mjs 统一负责（那边检查更全，还能给出确切修复命令）
  if (has('check')) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'doctor.mjs')], { cwd: ROOT, stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }

  console.log(`${C.cyan}${C.bold}TK 多账号隔离工作台 · 部署${C.reset}  ${C.dim}${ROOT}${C.reset}`);

  const nodeOk = checkNode();
  if (!nodeOk) { summarize(); process.exit(1); }

  ensureDeps();
  ensureBrowser();
  await ensureSingBox();
  ensureData();
  if (has('smoke')) await smoke();

  summarize();
})();

function summarize() {
  head('结果');
  if (problems.length === 0) {
    ok('全部就绪');
  } else {
    for (const p of problems) warn(p);
  }
  console.log(`
${C.bold}启动${C.reset}
  npm start
  打开 http://localhost:7788    （端口被占用时：PORT=7800 npm start）

${C.bold}下一步${C.reset}
  1. 新建账号，填名称 + 选国家（国家决定时区/语言/UA，选错等于白养）
  2. 粘贴代理链接（http:// / socks5:// / ss:// / tuic:// / vless:// / 订阅链接）
     → 解析出节点 → 生成 http://127.0.0.1:120xx → 填进账号的代理地址
  3. 打开浏览器 → 扫码或账号密码登录 → 做一次出口自检
  4. 上传视频 → 填文案 → 发布
`);
}
