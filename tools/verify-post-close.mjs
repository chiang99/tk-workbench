/**
 * 隔离验证：发布任务「返回状态后自动关闭浏览器」
 * ---------------------------------------------------------------
 * 安全措施：
 *  1. 独立 TK_DATA_ROOT + 独立端口，完全不碰正式 db.json / profiles / 7788 服务；
 *  2. 验证账号绑定 127.0.0.1:1（必然连不上），publishVideo 会快速失败，
 *     因此全程不会真的上传视频、更不会发出任何发布请求；
 *  3. 结束后停掉临时服务并删除整个临时数据目录。
 *
 * 覆盖三条路径：
 *  用例1 正常失败（publishVideo 返回 ok:false）
 *  用例2 抛异常（视频文件被删，publishVideo throw）
 *  用例3 发布前已手动打开浏览器（验证「无条件关闭」而非只关自己开的）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'data', '_verify', `post-close-${Date.now()}`);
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

  let accountId = '';
  let exited = false;
  child.on('exit', () => { exited = true; });

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(BASE + '/api/state'); if (r.ok) { ready = true; break; } } catch {}
      if (exited) break;
      await sleep(500);
    }
    ok('隔离服务启动就绪', ready, exited ? '(进程已退出)' : '');
    if (!ready) {
      console.log('  --- server.err.log ---');
      console.log(fs.readFileSync(path.join(TMP, 'server.err.log'), 'utf8').slice(-2000));
      throw new Error('服务未就绪，终止验证');
    }

    // 建立验证账号：不通的代理保证发布不会真的发生
    const created = await api('/api/accounts', {
      method: 'POST',
      body: { name: '验证-发布后关闭', country: 'ph', proxy: '127.0.0.1:1' }
    });
    accountId = created.account.id;
    ok('隔离账号创建成功', !!accountId);
    ok('账号绑定不通代理（不会真发布）', created.account.proxy.includes('127.0.0.1:1'));

    const videoDir = path.join(TMP, 'videos');
    fs.mkdirSync(videoDir, { recursive: true });
    let n = 0;
    const makeVideo = () => {
      const f = path.join(videoDir, `verify-${++n}.mp4`);
      fs.writeFileSync(f, Buffer.from('fake bytes - never a real video'));
      return f;
    };
    const makePost = async (videoPath, caption) => {
      const r = await api('/api/posts', {
        method: 'POST',
        body: { accountId, videoPath, caption, scheduleAt: Date.now() + 3600000 }
      });
      return r.post.id;
    };
    const runPost = (id) => api(`/api/posts/${id}/run`, { method: 'POST', body: {} });

    // 轮询到终态，同时记录「发布期间浏览器确实被打开过」。
    // 注意：findPost 返回的是内存 cache 引用，post.status 一改就立刻对 /api/state 可见，
    // 而关浏览器 / 写日志在 runPost 的 finally 里稍后执行。所以必须等到
    // pump 结束（runningNow=false 且队列空）再取最终状态，否则会读到中间态。
    async function waitTerminal(postId, label, timeout = 180000) {
      let sawRunning = false, sawSession = false, terminalSeen = false;
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        if (exited) throw new Error(`${label}：服务进程意外退出`);
        const st = await api('/api/state');
        const post = st.posts.find((p) => p.id === postId);
        if (post && post.status === 'running') sawRunning = true;
        if (st.sessions.some((s) => s.accountId === accountId)) sawSession = true;
        if (post && (post.status === 'done' || post.status === 'failed')) terminalSeen = true;
        if (terminalSeen && st.runningNow === false && st.queueLength === 0) {
          await sleep(250);
          const final = await api('/api/state');
          return {
            st: final,
            post: final.posts.find((p) => p.id === postId),
            sawRunning, sawSession
          };
        }
        await sleep(300);
      }
      throw new Error(`${label}：等待终态超时`);
    }

    const sessionGone = (st) => !st.sessions.some((s) => s.accountId === accountId);
    const acctRunning = (st) => !!st.accounts.find((a) => a.id === accountId)?.running;
    const hasCloseLog = (st) => st.logs.some((l) => JSON.stringify(l).includes('浏览器已关闭'));

    /* ---------- 用例 1：正常失败路径 ---------- */
    console.log('\n[用例1] publishVideo 返回失败（代理不通）');
    const v1 = makeVideo();
    const p1 = await makePost(v1, 'verify close path 1');
    await runPost(p1);
    const r1 = await waitTerminal(p1, '用例1');
    ok('用例1 观察到「发布中」状态', r1.sawRunning);
    ok('用例1 发布期间浏览器确实被打开', r1.sawSession);
    ok('用例1 返回终态（失败，符合预期）', r1.post.status === 'failed', `实际 ${r1.post.status}`);
    ok('用例1 ★ 发布后浏览器已关闭', sessionGone(r1.st));
    ok('用例1 账号 running=false', !acctRunning(r1.st));
    ok('用例1 finishedAt 已落盘', !!r1.post.finishedAt);
    ok('用例1 日志含「浏览器已关闭」', hasCloseLog(r1.st));

    /* ---------- 用例 2：抛异常路径 ---------- */
    console.log('\n[用例2] publishVideo 抛出异常（视频文件被删）');
    const v2 = makeVideo();
    const p2 = await makePost(v2, 'verify close path 2');
    fs.unlinkSync(v2); // 创建记录后删掉文件，让 publishVideo 抛错
    await runPost(p2);
    const r2 = await waitTerminal(p2, '用例2');
    ok('用例2 返回终态（异常被捕获为失败）', r2.post.status === 'failed', `实际 ${r2.post.status}`);
    ok('用例2 结果含「视频文件不存在」', /视频文件不存在/.test(r2.post.result || ''), r2.post.result);
    ok('用例2 ★ 异常后浏览器同样已关闭', sessionGone(r2.st));
    ok('用例2 账号 running=false', !acctRunning(r2.st));
    ok('用例2 finishedAt 已落盘', !!r2.post.finishedAt);

    /* ---------- 用例 3：发布前浏览器已手动打开 ---------- */
    console.log('\n[用例3] 发布前已手动启动浏览器（验证无条件关闭）');
    await api(`/api/accounts/${accountId}/open`, {
      method: 'POST', body: { url: 'about:blank' }
    });
    let preOpened = false;
    for (let i = 0; i < 40; i++) {
      const st = await api('/api/state');
      if (st.sessions.some((s) => s.accountId === accountId)) { preOpened = true; break; }
      await sleep(300);
    }
    ok('用例3 发布前浏览器已存在', preOpened);
    const v3 = makeVideo();
    const p3 = await makePost(v3, 'verify close path 3');
    await runPost(p3);
    const r3 = await waitTerminal(p3, '用例3');
    ok('用例3 返回终态', r3.post.status === 'failed' || r3.post.status === 'done', `实际 ${r3.post.status}`);
    ok('用例3 ★ 预先打开的浏览器也被关闭', sessionGone(r3.st));
    ok('用例3 账号 running=false', !acctRunning(r3.st));

    /* ---------- 全局 ---------- */
    console.log('\n[全局]');
    const fin = await api('/api/state');
    ok('服务进程全程未崩溃', !exited && child.exitCode === null);
    ok('验证结束后无任何残留浏览器会话', fin.sessions.length === 0, JSON.stringify(fin.sessions));
    ok('队列已清空', fin.queueLength === 0 && fin.runningNow === false);
    try {
      const prod = JSON.parse(fs.readFileSync(PROD_DB, 'utf8'));
      const leaked = JSON.stringify(prod).includes('验证-发布后关闭');
      ok('正式 db.json 未混入验证数据', !leaked);
    } catch (e) {
      ok('正式 db.json 可读', false, e.message);
    }
  } finally {
    // 停服务 + 清理临时目录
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
