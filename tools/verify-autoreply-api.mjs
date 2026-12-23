/**
 * 私信自动回复 · 隔离端到端 API 验证
 * 自己拉起一个临时端口的服务（独立 TK_DATA_ROOT），测完即关。
 * 全程不启动任何浏览器、不发送任何消息、不影响正式 7788 服务。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ar-api-'));
const PORT = 17889;
const BASE = `http://127.0.0.1:${PORT}`;

const env = { ...process.env, PORT: String(PORT), TK_DATA_ROOT: tmp };
for (const k of ['NODE_OPTIONS', 'CODEBUDDY_SESSION_ID', 'CLAUDE_SESSION_ID',
  'CODEBUDDY_TOOL_CALL_ID', 'CODEBUDDY_SAFE_DELETE_BULK_STATE_DIR']) delete env[k];

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
});
let serverOut = '';
child.stdout.on('data', (d) => { serverOut += d.toString(); });
child.stderr.on('data', (d) => { serverOut += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const req = async (url, opts = {}) => {
  const r = await fetch(BASE + url, {
    ...opts,
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

try {
  // 等服务就绪
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(BASE + '/api/state'); if (r.ok) { ready = true; break; } } catch {}
    await sleep(500);
  }
  ok('隔离服务启动成功', ready, serverOut.slice(-400));
  if (!ready) throw new Error('服务未就绪');

  /* 1. 静态资源已更新 */
  const html = await (await fetch(BASE + '/')).text();
  ok('首页含私信自动回复面板', html.includes('id="btnArConfig"') && html.includes('id="arList"'));
  const js = await (await fetch(BASE + '/app.js')).text();
  ok('app.js 含 renderAutoReply', js.includes('function renderAutoReply'));
  const css = await (await fetch(BASE + '/style.css')).text();
  ok('style.css 含 .ar-panel', css.includes('.ar-panel'));
  ok('配置弹窗含 Message requests 开关', html.includes('id="arIncludeRequests"'));
  ok('app.js 会收集 includeRequests', js.includes("includeRequests: $('#arIncludeRequests')"));

  /* 2. state 输出 */
  const st = await req('/api/state');
  ok('/api/state 返回 autoReply', !!st.json.autoReply);
  ok('默认试跑 / 未启用', st.json.autoReply.config.dryRun === true && st.json.autoReply.config.enabled === false);
  ok('默认链接已预置', st.json.autoReply.config.links[0] === 'https://vt.tiktok.com/ZSskCHq1s/?page=TikTokShop');
  ok('默认待发送 0', st.json.autoReply.pendingCount === 0);
  ok('默认覆盖 Message requests', st.json.autoReply.config.includeRequests === true);

  /* 3. 配置读写 */
  const cfg = {
    enabled: true, dryRun: true,
    links: ['https://vt.tiktok.com/ZSskCHq1s/?page=TikTokShop'],
    template: 'Hi {name}! Check here 👉 {link}',
    linkMode: 'first', includeExisting: true, includeRequests: false, keywords: [],
    accountIds: ['acc_missing'], pollSeconds: 20, dailyLimit: 30,
    minDelayMs: 1000, maxDelayMs: 2000
  };
  const c1 = await req('/api/auto-reply/config', { method: 'PATCH', body: cfg });
  ok('PATCH 配置返回 200', c1.status === 200 && c1.json.ok === true);
  ok('配置按预期保存', c1.json.config.enabled === true && c1.json.config.pollSeconds === 20);
  ok('includeRequests=false 被保存', c1.json.config.includeRequests === false);
  const c2 = await req('/api/auto-reply');
  ok('GET 读到同一份配置', c2.json.config.accountIds[0] === 'acc_missing');
  ok('GET 读到 includeRequests=false', c2.json.config.includeRequests === false);
  const c3 = await req('/api/auto-reply/config', { method: 'PATCH', body: { includeRequests: true } });
  ok('includeRequests 可恢复为开启', c3.json.config.includeRequests === true);

  /* 4. 扫描：账号不存在 → 只记录错误，绝不启动浏览器 */
  const scan = await req('/api/auto-reply/scan', { method: 'POST', body: {} });
  ok('手动扫描接口可用', scan.status === 200 && scan.json.ok === true);
  ok('不存在账号被安全跳过', scan.json.accounts === 0 && scan.json.errors.length === 1,
    JSON.stringify(scan.json));
  ok('扫描未产生任何待发送记录', (await req('/api/auto-reply')).json.pendingCount === 0);

  /* 5. 只读检测：不存在的账号给出明确失败，不启动浏览器 */
  const chk = await req('/api/auto-reply/check', { method: 'POST', body: {} });
  ok('只读检测接口可用', chk.status === 200 && chk.json.ok === true);
  ok('检测结果说明账号不存在', chk.json.results[0].ok === false && /不存在/.test(chk.json.results[0].error),
    JSON.stringify(chk.json.results[0]));

  /* 6. 正式发送模式必须先开总开关（防误发） */
  await req('/api/auto-reply/config', { method: 'PATCH', body: { enabled: false, dryRun: false } });
  const guard = await req('/api/auto-reply/scan', { method: 'POST', body: {} });
  ok('正式模式未启用总开关时拒绝扫描', guard.status === 400 && /总开关/.test(guard.json.error),
    JSON.stringify(guard.json));
  await req('/api/auto-reply/config', { method: 'PATCH', body: { dryRun: true } });

  /* 7. 记录接口错误路径 */
  const s1 = await req('/api/auto-reply/records/nope/send', { method: 'POST', body: {} });
  ok('发送不存在记录返回 404', s1.status === 404);
  const i1 = await req('/api/auto-reply/records/nope/ignore', { method: 'POST', body: {} });
  ok('忽略不存在记录返回错误', i1.status >= 400 && !!i1.json.error);
  const d1 = await req('/api/auto-reply/records/nope', { method: 'DELETE' });
  ok('删除不存在记录返回错误', d1.status >= 400 && !!d1.json.error);

  /* 8. 重置与关停 */
  const rst = await req('/api/auto-reply/reset', { method: 'POST', body: {} });
  ok('重置记录与基线成功', rst.status === 200 && rst.json.ok === true);
  const off = await req('/api/auto-reply/config', { method: 'PATCH', body: { enabled: false, accountIds: [] } });
  ok('恢复为未启用 / 无账号', off.json.config.enabled === false && off.json.config.accountIds.length === 0);

  /* 9. 日志落盘 */
  const logFile = path.join(tmp, 'logs', new Date().toISOString().slice(0, 10) + '.log');
  ok('配置变更写入运行日志', fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('私信自动回复配置已更新'));

  /* 10. 数据隔离确认：临时库里没有真实账号 */
  const db = JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf8'));
  ok('隔离库不含真实账号', db.accounts.length === 0);
  ok('隔离库持久化了 autoReply 容器', !!db.autoReply && Array.isArray(db.autoReply.records));
} catch (e) {
  fail++;
  console.log('  FAIL  异常：' + e.message);
  console.log('  --- 服务输出 ---\n' + serverOut.slice(-1200));
} finally {
  child.kill('SIGTERM');
  await Promise.race([new Promise((r) => child.on('exit', r)), sleep(4000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  console.log('隔离数据目录:', tmp);
}
process.exit(fail ? 1 : 0);
