/**
 * 端到端发布链路验证
 * ---------------------------------------------------------------
 * 用法：
 *   node verify-publish.js --account "US-母婴-01" --video "D:/v/a.mp4" --caption "test #fyp"
 *
 * 只读数据库，不写入。可以在工作台运行的同时执行（但该账号的浏览器必须先关闭）。
 *
 * 这个脚本存在的意义：工作台 UI 适合日常操作，但排查问题时需要看到每一步的
 * 原始返回。终端里跑一遍，卡在哪一层一目了然。
 */

import fs from 'node:fs';
import path from 'node:path';
import { load, PROFILE_ROOT, VIDEO_ROOT, LOG_ROOT } from './server/store.js';
import { launchAccount, inspectExit, closeAccount, parseProxy } from './server/browser.js';
import { publishVideo } from './server/publisher.js';

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', blue: '\x1b[36m'
};
const ok = (m) => console.log(`${C.green}✓${C.reset} ${m}`);
const bad = (m) => console.log(`${C.red}✗${C.reset} ${m}`);
const warn = (m) => console.log(`${C.yellow}!${C.reset} ${m}`);
const info = (m) => console.log(`${C.dim}·${C.reset} ${m}`);
const step = (n, m) => console.log(`\n${C.bold}[${n}] ${m}${C.reset}`);

/* ---------- 参数 ---------- */
const argv = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const accountKey = arg('account');
let videoPath = arg('video');
const caption = arg('caption', 'linking test #fyp');
const loginTimeout = Number(arg('login-timeout', '360')) * 1000;
// 登录方式：password = 直接落在邮箱密码表单；qr = 二维码；auto = 登录方式选择页
const loginMode = arg('login-mode', 'auto');
// 只验证到登录成功就停，不发布。调账号时先用这个，别白扔一条视频。
const loginOnly = argv.includes('--login-only');
// 跑完后是否留着浏览器窗口（默认关掉，脚本才能正常退出）
const keepOpen = argv.includes('--keep-open');

const LOGIN_URLS = {
  password: 'https://www.tiktok.com/login/phone-or-email/email',
  phone: 'https://www.tiktok.com/login/phone-or-email/phone',
  forgot: 'https://www.tiktok.com/login/phone-or-email/email',
  qr: 'https://www.tiktok.com/login/qrcode',
  auto: 'https://www.tiktok.com/login'
};

/**
 * 登录页异常提示。命中任意一条就立刻中止 —— 密码试错是有次数上限的，
 * 用户在界面上看不出还剩几次，脚本必须替他踩刹车。
 */
const LOGIN_ALERTS = [
  ['kata laluan salah', '账号或密码错误'],
  ['password is incorrect', '账号或密码错误'],
  ['incorrect password', '账号或密码错误'],
  ['wrong password', '账号或密码错误'],
  ['密码错误', '账号或密码错误'],
  ['maximum number of attempts', '密码尝试次数已达上限'],
  ['too many attempts', '尝试次数过多'],
  ['baki percubaan', '页面已提示剩余尝试次数'],
  ['try again later', '被要求稍后再试'],
  ['验证身份', '要求身份验证']
];

/**
 * 滑块 / 图形验证。这类不是失败，是等人操作的中转站 —— 不能中止，
 * 只提示一次，然后继续等。中止会把窗口关掉，用户反而没机会点完。
 */
const CAPTCHA_HINTS = [
  'slide to', 'drag the slider', 'verify to continue', 'security check',
  'captcha', '拖动滑块', '完成验证', '滑动验证'
];

/**
 * 只认页面上真正可见的文案。
 * 不能用 body.innerText —— 页面里存在 opacity:0 的隐藏容器，预置了
 * "Try again later" 之类文案，正常登录会被误判成限流。
 */
async function visibleTextHit(page, needles) {
  return page.evaluate((list) => {
    const pairs = list.map((n) => (Array.isArray(n) ? n : [n, n]));
    const visible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      if (Number(st.opacity) < 0.05) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      if (r.bottom < -20 || r.top > window.innerHeight + 200) return false;
      return true;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || '').toLowerCase().trim();
      if (!text || text.length > 300) continue;
      if (!visible(node.parentElement)) continue;
      for (const [needle, label] of pairs) {
        if (text.includes(needle)) return label;
      }
    }
    return null;
  }, needles).catch(() => null);
}

if (!accountKey) {
  console.log('用法: node verify-publish.js --account <账号名或ID> [--video <路径>] [--caption <文案>]');
  console.log('      [--login-mode password|qr|auto] [--login-only] [--login-timeout 秒]');
  process.exit(1);
}

/* ---------- 准备 ---------- */
const db = load();
const account = db.accounts.find((a) => a.id === accountKey || a.name === accountKey);
if (!account) {
  bad(`找不到账号: ${accountKey}`);
  console.log('现有账号:');
  db.accounts.forEach((a) => console.log(`  - ${a.name}  (${a.id})  ${a.countryLabel}`));
  process.exit(1);
}

if (!videoPath) {
  const files = fs.existsSync(VIDEO_ROOT)
    ? fs.readdirSync(VIDEO_ROOT).filter((f) => /\.(mp4|mov|webm)$/i.test(f))
    : [];
  if (!files.length) {
    bad('没有指定视频，data/videos 里也没有可用文件');
    console.log('  用 --video 指定一个 mp4 文件路径');
    process.exit(1);
  }
  videoPath = path.join(VIDEO_ROOT, files[files.length - 1]);
}

if (!fs.existsSync(videoPath)) {
  bad(`视频不存在: ${videoPath}`);
  process.exit(1);
}

console.log(`${C.bold}TK 发布链路验证${C.reset}`);
console.log(`  账号    ${account.name}  (${account.countryLabel} / ${account.fingerprint.timezoneId})`);
console.log(`  代理    ${account.proxy || `${C.yellow}未绑定（本机出口）${C.reset}`}`);
console.log(`  视频    ${videoPath}  ${(fs.statSync(videoPath).size / 1024 / 1024).toFixed(1)} MB`);

/* ---------- 执行 ---------- */
let session;
let failed = false;

try {
  /* 1. 启动隔离浏览器 */
  step(1, '启动隔离浏览器');
  session = await launchAccount(account, PROFILE_ROOT);
  ok(`已启动，Profile: ${session.profileDir}`);
  info(`UA: ${account.fingerprint.userAgent}`);
  info(`视口: ${account.fingerprint.viewport.width}×${account.fingerprint.viewport.height}  时区: ${account.fingerprint.timezoneId}  语言: ${account.fingerprint.locale}`);

  /* 2. 出口自检 */
  step(2, '出口自检');
  const chk = await inspectExit(account.id, account);
  console.log(`  IP      ${chk.geo.ip}`);
  console.log(`  归属    ${chk.geo.country} / ${chk.geo.city}`);
  console.log(`  运营商  ${chk.geo.org}`);
  console.log(`  时区    IP=${chk.geo.timezone}  浏览器=${chk.local.tz}`);
  console.log(`  语言    ${chk.local.lang}`);
  console.log(`  指纹    canvas=${chk.local.canvasHash}  cores=${chk.local.cores}  webdriver=${chk.local.webdriver}`);

  if (chk.mismatch.length) {
    chk.mismatch.forEach((m) => bad(m));
    failed = true;
  } else {
    ok('自洽性检查通过');
  }
  (chk.warnings || []).forEach((w) => warn(w));

  if (failed) {
    bad('自洽性不通过，继续发布会污染这个账号，已中止');
    console.log('\n修好出口再重跑。');
    await closeAccount(account.id);
    process.exit(2);
  }

  /* 3. 登录态 */
  step(3, '检查登录态');
  const cookies = await session.context.cookies(['https://www.tiktok.com']);
  const hasSession = cookies.some((c) => /sessionid/i.test(c.name) && c.value);
  if (hasSession) {
    ok(`已登录（找到 ${cookies.filter((c) => /sessionid/i.test(c.name)).length} 个会话 cookie）`);
  } else {
    warn('未登录。浏览器窗口已经打开，请在窗口里手动完成登录。');
    console.log(`${C.yellow}  等你在浏览器里登录完成后，脚本会自动继续（最多等 ${loginTimeout / 60000} 分钟）。${C.reset}`);

    const loginUrl = LOGIN_URLS[loginMode] || LOGIN_URLS.auto;
    info(`登录方式: ${loginMode}  →  ${loginUrl}`);
    await session.page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});

    if (loginMode === 'password') {
      // 直接落在邮箱/手机号 + 密码表单，不经过二维码和登录方式选择页。
      // 等表单真的渲染出来再交给人，避免用户在空白页上干等。
      const ready = await session.page
        .waitForSelector('input[type="password"]', { timeout: 25000 })
        .then(() => true)
        .catch(() => false);
      if (ready) {
        ok('邮箱密码表单已就绪，请直接在窗口里输入');
        console.log(`${C.yellow}  提交前先核对密码：输入后点右侧的眼睛图标显示明文，看一遍再点 Log in。${C.reset}`);
        console.log(`${C.dim}  只提交一次。脚本发现报错会立刻中止，不会自动重试。${C.reset}`);
      } else {
        warn('密码表单没在 25 秒内出现，可能被重定向或需要额外验证，先看窗口里的实际页面');
      }
    } else if (loginMode === 'forgot') {
      // 走到「忘记密码」入口，用邮箱收验证码重设一个确定的密码。
      // 密码本身记不准时，这是唯一不消耗尝试次数的修复路径。
      await session.page.waitForSelector('input', { timeout: 25000 }).catch(() => {});
      const clicked = await session.page
        .getByText(/forgot password|忘记密码|lupa kata laluan/i)
        .first()
        .click({ timeout: 8000 })
        .then(() => true)
        .catch(() => false);
      if (clicked) {
        ok('已进入找回密码流程，按窗口提示操作：填邮箱 → 收验证码 → 设新密码');
        console.log(`${C.dim}  新密码建议直接写进记事本再复制，避免输入法或键盘布局吃掉字符。${C.reset}`);
      } else {
        warn('没找到「忘记密码」入口，请看窗口手动点，或改用 --login-mode password');
      }
    } else if (loginMode === 'phone') {
      await session.page.waitForSelector('input', { timeout: 25000 }).catch(() => {});
      ok('已切到手机号验证码登录，填绑定的手机号收短信即可');
      console.log(`${C.dim}  走验证码不消耗密码尝试次数，也不需要扫码。${C.reset}`);
    } else if (loginMode === 'auto') {
      // 选择页上顺手点进二维码，避免误点 Sign up（机房 IP 上注册=白送号）
      await session.page
        .getByText(/use qr code|使用二维码|kod qr|二维码登录/i)
        .first()
        .click({ timeout: 6000 })
        .catch(() => {});
    }

    const deadline = Date.now() + loginTimeout;
    let logged = false;
    let tick = 0;
    let lastAlert = null;
    let captchaNoticed = false;
    process.stdout.write('  等待登录');
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 4000));
      tick++;
      const c2 = await session.context.cookies(['https://www.tiktok.com']).catch(() => []);
      if (c2.some((c) => /sessionid/i.test(c.name) && c.value)) { logged = true; break; }

      // 先看有没有报错，再决定要不要继续等。要求连续两次命中才中止，
      // 避免页面重绘时闪过的一瞬被当成定论。
      const alertLabel = await visibleTextHit(session.page, LOGIN_ALERTS);

      if (alertLabel && alertLabel === lastAlert) {
        process.stdout.write('\n');
        bad(`登录失败：${alertLabel}`);
        console.log(`${C.yellow}  已立即中止，不会自动重试，避免继续消耗尝试次数。${C.reset}`);
        if (/上限|次数/.test(alertLabel)) {
          console.log('  这层锁挂在账号上，换 IP、换指纹都不会清零。等 30~60 分钟再试，');
          console.log('  期间用「忘记密码」把密码重置成确定值，比盲目再试划算。');
        } else {
          console.log('  先确认密码本身对不对：在手机上或用记事本敲一遍，复制粘贴进输入框。');
          console.log('  输入后点眼睛图标看明文，确认无误再提交。');
        }
        const shot = path.join(LOG_ROOT, `login-fail-${Date.now()}.png`);
        await session.page.screenshot({ path: shot }).catch(() => {});
        console.log(`  现场截图: ${shot}`);
        await closeAccount(account.id);
        process.exit(4);
      }
      lastAlert = alertLabel;

      // 滑块 / 图形验证：只提示一次，继续等，绝不中止
      if (!captchaNoticed) {
        const cap = await visibleTextHit(session.page, CAPTCHA_HINTS);
        if (cap) {
          captchaNoticed = true;
          process.stdout.write('\n');
          warn('页面出现人机验证，请在弹出的窗口里手动完成（拖滑块/点选图片）');
          process.stdout.write('  继续等待');
        }
      }

      // 每 32 秒留一张现场图。登录卡住时，光看"未登录"三个字没用，
      // 得看用户实际面对的是什么：验证码、风控提示，还是页面根本没加载出来。
      if (tick % 8 === 0) {
        const f = path.join(LOG_ROOT, `login-wait-${String(tick).padStart(3, '0')}.png`);
        await session.page.screenshot({ path: f }).catch(() => {});
        process.stdout.write(`\n  [现场] ${f}\n  `);
      } else {
        process.stdout.write('.');
      }
    }
    process.stdout.write('\n');

    if (!logged) {
      bad('登录超时，链路验证中止在登录环节');
      await closeAccount(account.id);
      process.exit(3);
    }
    ok('检测到登录成功');
  }

  // 只调登录时不往下走，避免每次排查都白扔一条视频出去
  if (loginOnly) {
    step(4, '停止');
    ok('登录态已确认，按 --login-only 不执行发布');
    console.log(`${C.dim}  会话已存进 Profile，下次启动仍是登录状态。${C.reset}`);
    await closeAccount(account.id);
    process.exit(0);
  }

  /* 4. 发布 */
  step(4, '执行发布');
  const post = { videoPath, caption, id: 'verify' };
  const r = await publishVideo(session, account, post, (m) => info(m));

  console.log('');
  if (r.ok) {
    ok(`发布成功：${r.message}`);
  } else {
    bad(`发布失败：${r.message}`);
    if (r.screenshot) console.log(`  截图: ${r.screenshot}`);
    failed = true;
  }

  /* 5. 结果 */
  step(5, '结果');
  if (failed) {
    bad('链路未跑通');
    console.log(`\n${C.dim}排查顺序：出口自检 → 登录态 → 上传页是否可打开 → 选择器是否失效${C.reset}`);
    if (r.screenshot) console.log(`${C.dim}先看截图确认卡在哪一步。${C.reset}`);
    process.exitCode = 1;
  } else {
    ok('完整链路跑通：启动 → 自检 → 登录 → 上传 → 文案 → 发布');
    if (keepOpen) {
      console.log(`\n${C.dim}浏览器保持打开，可以直接去看发布结果。关闭窗口或按 Ctrl+C 结束。${C.reset}`);
    } else {
      // 默认收尾退出。之前不退出会让进程一直挂着，命令行等不到结果。
      await closeAccount(account.id).catch(() => {});
      process.exit(0);
    }
  }
} catch (e) {
  bad(`执行异常: ${e.message}`);
  console.log(`\n${C.dim}${e.stack}${C.reset}`);
  process.exitCode = 1;
} finally {
  if (process.exitCode) {
    await closeAccount(account.id).catch(() => {});
  }
}
