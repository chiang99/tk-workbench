/**
 * 隔离验证：账号卡片「备注」显示 + 就地编辑
 * ---------------------------------------------------------------
 * 独立 TK_DATA_ROOT + 独立端口，不碰正式 db.json 与 7788 服务。
 * 用真实 Chromium 打开工作台页面，验证渲染与交互整条链路。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'data', '_verify', `account-note-${Date.now()}`);
const PROD_DB = path.join(ROOT, 'data', 'db.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  [OK] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name} ${extra}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

let BASE = '';
async function api(p, opts = {}) {
  const r = await fetch(BASE + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${r.status} ${JSON.stringify(j)}`);
  return j;
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;

  const env = { ...process.env };
  for (const k of [
    'NODE_OPTIONS', 'CODEBUDDY_SESSION_ID', 'CLAUDE_SESSION_ID',
    'CODEBUDDY_TOOL_CALL_ID', 'CODEBUDDY_SAFE_DELETE_BULK_STATE_DIR'
  ]) delete env[k];
  env.PORT = String(PORT);
  env.TK_DATA_ROOT = TMP;

  const outFd = fs.openSync(path.join(TMP, 'server.out.log'), 'w');
  const errFd = fs.openSync(path.join(TMP, 'server.err.log'), 'w');
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, env, windowsHide: true, stdio: ['ignore', outFd, errFd]
  });
  let exited = false;
  child.on('exit', () => { exited = true; });

  let browser = null;
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(BASE + '/api/state'); if (r.ok) { ready = true; break; } } catch {}
      if (exited) break;
      await sleep(500);
    }
    ok('隔离服务启动就绪', ready);
    if (!ready) throw new Error('服务未就绪');

    /* ---------- 后端：建账号带备注 ---------- */
    const A = (await api('/api/accounts', {
      method: 'POST',
      body: { name: '验证-备注A', country: 'ph', note: '菲律宾-女装-主号' }
    })).account;
    const B = (await api('/api/accounts', {
      method: 'POST',
      body: { name: '验证-备注B', country: 'ph' }
    })).account;
    ok('创建账号时备注已写入', A.note === '菲律宾-女装-主号', A.note);
    ok('未填备注的账号 note 为空串', B.note === '', JSON.stringify(B.note));

    const st0 = await api('/api/state');
    ok('state 返回账号 note', st0.accounts.find((a) => a.id === A.id).note === '菲律宾-女装-主号');

    /* ---------- 前端：渲染 ---------- */
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#accountGrid .card', { timeout: 20000 });

    const cardA = page.locator(`.card[data-id="${A.id}"]`);
    const cardB = page.locator(`.card[data-id="${B.id}"]`);

    const noteTextA = (await cardA.locator('.card-note').textContent() || '').trim();
    ok('卡片显示已填备注', noteTextA === '菲律宾-女装-主号', JSON.stringify(noteTextA));

    const noteB = cardB.locator('.card-note');
    const noteTextB = (await noteB.textContent() || '').trim();
    ok('无备注时显示「＋ 添加备注」占位', noteTextB.includes('添加备注'), JSON.stringify(noteTextB));
    ok('无备注时带 is-empty 样式', ((await noteB.getAttribute('class')) || '').includes('is-empty'));

    const clamp = await cardA.locator('.card-note').evaluate(
      (el) => getComputedStyle(el).webkitLineClamp
    );
    ok('备注最多显示两行（line-clamp=2）', clamp === '2', clamp);

    /* ---------- 前端：点击编辑备注 ---------- */
    await noteB.click();
    await page.locator('.card-note-input').waitFor({ state: 'visible', timeout: 5000 });
    ok('点击备注后出现编辑框', await page.locator('.card-note-input').isVisible());
    ok('编辑框 maxlength=80', (await page.locator('.card-note-input').getAttribute('maxlength')) === '80');

    await page.locator('.card-note-input').fill('手动填写-已实名');
    await page.locator('.card-note-input').press('Enter');
    await page.waitForFunction(
      (id) => (document.querySelector(`.card[data-id="${id}"] .card-note`)?.textContent || '').includes('手动填写-已实名'),
      B.id, { timeout: 15000 }
    );
    ok('★ 新填的备注立即显示在卡片上', true);
    const stB = await api('/api/state');
    ok('★ 备注已持久化到服务端', stB.accounts.find((a) => a.id === B.id).note === '手动填写-已实名');

    /* ---------- 前端：编辑框回显真实值而非占位文案 ---------- */
    await cardA.locator('.card-note').click();
    await page.locator('.card-note-input').waitFor({ state: 'visible', timeout: 5000 });
    ok('已有备注点击后回显原值', (await page.locator('.card-note-input').inputValue()) === '菲律宾-女装-主号');

    /* ---------- 前端：清空备注 ---------- */
    await page.locator('.card-note-input').fill('');
    await page.locator('.card-note-input').press('Enter');
    await page.waitForFunction(
      (id) => (document.querySelector(`.card[data-id="${id}"] .card-note`)?.textContent || '').includes('添加备注'),
      A.id, { timeout: 15000 }
    );
    ok('★ 清空后备注回到占位状态', true);
    const stA = await api('/api/state');
    ok('★ 清空已持久化（note 为空串）', stA.accounts.find((a) => a.id === A.id).note === '');

    /* ---------- 回归：名称就地编辑仍正常 ---------- */
    await cardB.locator('.card-name').click();
    await page.locator('.card-name-input').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('.card-name-input').fill('验证-备注B-改名');
    await page.locator('.card-name-input').press('Enter');
    await page.waitForFunction(
      (id) => (document.querySelector(`.card[data-id="${id}"] .card-name`)?.textContent || '').includes('改名'),
      B.id, { timeout: 15000 }
    );
    ok('名称就地编辑未受影响', (await api('/api/state')).accounts.find((a) => a.id === B.id).name === '验证-备注B-改名');

    /* ---------- 静态资源与安全 ---------- */
    const html = await (await fetch(BASE + '/index.html')).text();
    ok('新建弹窗备注提示已更新', html.includes('会显示在账号卡片上'));
    const css = await (await fetch(BASE + '/style.css')).text();
    ok('style.css 含 .card-note', css.includes('.card-note'));
    try {
      const prod = JSON.parse(fs.readFileSync(PROD_DB, 'utf8'));
      ok('正式 db.json 未混入验证数据', !JSON.stringify(prod).includes('验证-备注'));
    } catch (e) {
      ok('正式 db.json 可读', false, e.message);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (!exited && child.exitCode === null) {
      child.kill('SIGTERM');
      for (let i = 0; i < 20 && !exited; i++) await sleep(200);
      if (!exited) child.kill('SIGKILL');
    }
    try { fs.closeSync(outFd); } catch {}
    try { fs.closeSync(errFd); } catch {}
    await sleep(300);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {
      console.log(`  [WARN] 临时目录清理失败：${e.message}`);
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  console.error('验证异常：', e.stack || e.message);
  process.exitCode = 1;
});
