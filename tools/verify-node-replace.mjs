/**
 * 节点原地替换 · 隔离端到端验证
 * 独立端口 + 独立 TK_DATA_ROOT；节点上游故意用 loopback 保留地址，
 * 不连接任何真实机场、不启动浏览器、不影响正式 7788 服务与真实数据。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-node-replace-'));
const PORT = 17891;
const BASE = `http://127.0.0.1:${PORT}`;

const env = { ...process.env, PORT: String(PORT), TK_DATA_ROOT: tmp };
for (const k of ['NODE_OPTIONS', 'CODEBUDDY_SESSION_ID', 'CLAUDE_SESSION_ID',
  'CODEBUDDY_TOOL_CALL_ID', 'CODEBUDDY_SAFE_DELETE_BULK_STATE_DIR']) delete env[k];

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const mkLink = (server, port, uuid, ps) => 'vmess://' + Buffer.from(JSON.stringify({
  v: '2', ps, add: server, port: String(port), id: uuid, aid: '0', scy: 'auto',
  net: 'ws', type: 'none', host: '', path: '/', tls: '', sni: '', alpn: '', fp: ''
})).toString('base64');

const LINK_A = mkLink('127.0.0.1', 9, '11111111-1111-1111-1111-111111111111', '测试节点A');
const LINK_B = mkLink('127.0.0.2', 10, '22222222-2222-2222-2222-222222222222', '测试节点B');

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
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (await req('/api/state').then((r) => r.status === 200).catch(() => false)) { ready = true; break; }
    await sleep(300);
  }
  ok('隔离服务启动就绪', ready, serverOut.slice(-400));
  if (!ready) throw new Error('服务未就绪');

  /* 1. 前端静态资源 */
  const html = await (await fetch(BASE + '/index.html')).text();
  const js = await (await fetch(BASE + '/app.js')).text();
  const css = await (await fetch(BASE + '/style.css')).text();
  ok('index.html 含「替换节点」按钮', html.includes('btnReplaceNode'));
  ok('index.html 含节点替换弹窗', html.includes('modalReplaceNode') && html.includes('rnLink'));
  ok('app.js 调用 replace 接口', js.includes('/replace'));
  ok('style.css 含 .rn-tip', css.includes('.rn-tip'));

  /* 2. 起一个节点 A 并绑定一个账号 */
  const a = await req('/api/proxy/resolve', { method: 'POST', body: { link: LINK_A } });
  ok('解析并启动节点 A', a.status === 200 && a.json.ok === true, JSON.stringify(a.json).slice(0, 300));
  const nodeA = a.json.active;
  ok('节点 A 有 id/本地端口/服务器', !!(nodeA && nodeA.id && nodeA.port && nodeA.server === '127.0.0.1'));

  const countries = (await req('/api/state')).json.countries || [];
  const cc = (countries.find((c) => c.code === 'ph') || countries[0] || {}).code;
  const acc = await req('/api/accounts', {
    method: 'POST',
    body: { name: '节点替换验证账号', country: cc, proxy: nodeA.localProxy }
  });
  ok('创建账号并绑定节点 A 端口', acc.status === 200 && !!(acc.json.account && acc.json.account.id), JSON.stringify(acc.json).slice(0, 200));

  /* 3. 替换为节点 B —— 核心：端口与 id 都不变 */
  const rep = await req(`/api/proxy/converters/${nodeA.id}/replace`, {
    method: 'POST', body: { link: LINK_B }
  });
  ok('替换接口返回成功', rep.status === 200 && rep.json.ok === true, JSON.stringify(rep.json).slice(0, 400));
  const activeB = rep.json.active || {};
  ok('本地端口保持不变（账号无需改代理）', activeB.port === nodeA.port, `${nodeA.port} -> ${activeB.port}`);
  ok('converter id 保持不变', activeB.id === nodeA.id, `${nodeA.id} -> ${activeB.id}`);
  ok('服务器地址已更新', activeB.server === '127.0.0.2' && activeB.serverPort === 10, JSON.stringify(activeB));
  ok('节点名称已更新', activeB.nodeName === '测试节点B');
  ok('返回替换前信息', (rep.json.before || {}).server === '127.0.0.1');
  ok('返回受影响的账号', (rep.json.usedBy || []).length === 1 && rep.json.usedBy[0].name === '节点替换验证账号');

  /* 4. 服务状态与落库一致 */
  const st = (await req('/api/state')).json;
  const conv = (st.converters || []).find((c) => c.port === nodeA.port);
  ok('state 中仍只有 1 个该端口节点', (st.converters || []).filter((c) => c.port === nodeA.port).length === 1);
  ok('state 中节点已指向新服务器', !!conv && conv.server === '127.0.0.2');
  ok('账号 proxy 未被改动', (st.accounts || [])[0].proxy === nodeA.localProxy);

  const db = JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf8'));
  const saved = (db.converters || []).find((c) => c.port === nodeA.port);
  ok('db 中只有 1 条该端口记录', (db.converters || []).length === 1);
  ok('db 记录 server 已更新', !!saved && saved.server === '127.0.0.2');
  ok('db 记录 outbound.server 已更新', !!saved && saved.outbound.server === '127.0.0.2');
  ok('db 记录 uuid 已更新', !!saved && saved.outbound.uuid === '22222222-2222-2222-2222-222222222222');
  ok('db 记录 key 已更新', !!saved && saved.key === activeB.key);
  ok('db 记录 port 不变', !!saved && saved.port === nodeA.port);

  /* 5. 非法链接：必须报错且原节点完好（回滚/不落库） */
  const bad = await req(`/api/proxy/converters/${nodeA.id}/replace`, {
    method: 'POST', body: { link: 'not-a-proxy-link' }
  });
  ok('非法链接返回错误', bad.status >= 400, JSON.stringify(bad.json).slice(0, 200));
  const stAfterBad = (await req('/api/state')).json;
  const stillB = (stAfterBad.converters || []).find((c) => c.port === nodeA.port);
  ok('失败后节点仍在且未被改动', !!stillB && stillB.id === nodeA.id && stillB.server === '127.0.0.2');
  const dbAfterBad = JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf8'));
  ok('失败后 db 未被写坏', (dbAfterBad.converters || []).length === 1 && dbAfterBad.converters[0].server === '127.0.0.2');

  /* 6. 不存在的 id */
  const missing = await req('/api/proxy/converters/cv_notexist/replace', {
    method: 'POST', body: { link: LINK_A }
  });
  ok('替换不存在的节点返回 404', missing.status === 404, JSON.stringify(missing.json));

  /* 7. 二次替换回 A —— 证明可反复换 */
  const back = await req(`/api/proxy/converters/${nodeA.id}/replace`, {
    method: 'POST', body: { link: LINK_A }
  });
  ok('可再次替换回原节点', back.status === 200 && (back.json.active || {}).server === '127.0.0.1', JSON.stringify(back.json).slice(0, 300));
  ok('二次替换端口仍不变', (back.json.active || {}).port === nodeA.port);

  /* 8. 清理节点进程，避免残留 sing-box */
  const stopR = await req(`/api/proxy/converters/${nodeA.id}/stop`, { method: 'POST', body: {} });
  ok('可正常停止节点', stopR.json.ok === true);
  const stEnd = (await req('/api/state')).json;
  ok('停止后节点列表为空', (stEnd.converters || []).length === 0);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) process.exitCode = 1;
} catch (e) {
  console.error('\n验证异常:', e.message);
  console.error('服务输出:\n', serverOut.slice(-1500));
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  console.log(`\n临时数据目录：${tmp}（已清理）`);
}
