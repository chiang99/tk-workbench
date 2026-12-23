/**
 * 验证「继续发布？」二次确认弹窗的自动处理。
 * 用 Playwright 打开本地模拟 DOM，不碰任何账号、不连 TikTok、不改线上数据。
 */
import { chromium } from 'playwright';
import { confirmPendingCheck, clearOverlays } from '../server/publisher.js';

const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' · ' + detail : ''}`);
};

const html = (modal) => `<!doctype html><html><body>
  <div class="page-mask" style="position:fixed;inset:0;background:#8888;z-index:1"></div>
  <button id="underlying" style="position:relative;z-index:0">Post</button>
  ${modal}
  <script>
    window.__clicked = [];
    document.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        window.__clicked.push(b.textContent.trim());
        const m = document.querySelector('.TUXModal, .weird-dialog');
        if (m && m.contains(b)) m.style.display = 'none';
      });
    });
  </script>
</body></html>`;

const EN = `<div class="TUXModal" role="dialog" style="position:fixed;z-index:2;background:#fff;padding:20px">
  <div class="title">Continue to post?</div>
  <div>We're still checking your video for potential issues. Do you want to continue posting before the check is complete?</div>
  <button id="cancel">Cancel</button><button id="postnow" style="background:#fe2c55;color:#fff">Post now</button>
</div>`;

const ZH = `<div class="TUXModal" role="dialog" style="position:fixed;z-index:2;background:#fff;padding:20px">
  <div class="title">继续发布？</div>
  <div>我们仍在检查您的视频是否存在潜在问题。您希望在审核完成前继续发布吗？</div>
  <button id="cancel">取消</button><button id="postnow" style="background:#fe2c55;color:#fff">立即发布</button>
</div>`;

// 容器不带任何常见弹窗类名，用来验证「整页文字兜底」
const WEIRD = `<div class="weird-dialog" style="position:fixed;z-index:2;background:#fff;padding:20px">
  <div class="title">Continue to post?</div>
  <div>We're still checking your video for potential issues. Do you want to continue posting before the check is complete?</div>
  <button id="cancel">Cancel</button><button id="postnow">Post now</button>
</div>`;

// 上传后那层「是否开启自动内容检查」弹窗：应当被 clearOverlays 点 Batal（取消开启）
const CONSENT = `<div class="TUXModal" role="dialog" style="position:fixed;z-index:2;background:#fff;padding:20px">
  <div class="title">Aktifkan pemeriksaan konten otomatis?</div>
  <div>Kami akan memeriksa video Anda sebelum diposting.</div>
  <button id="batal">Batal</button><button id="aktifkan">Aktifkan</button>
</div>`;

const clicked = (page) => page.evaluate(() => window.__clicked || []);
const logs = [];
const log = (m) => logs.push(m);

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

try {
  // 1. 英文弹窗：只点 Post now
  await page.setContent(html(EN));
  logs.length = 0;
  let r = await confirmPendingCheck(page, log);
  let c = await clicked(page);
  ok('英文弹窗自动点 Post now', r === true && c.length === 1 && c[0] === 'Post now', `clicked=${JSON.stringify(c)}`);
  ok('英文弹窗未误点 Cancel / 底层 Post', !c.includes('Cancel') && !c.includes('Post'));
  ok('确认动作写入日志', logs.some((m) => m.includes('已自动确认') && m.includes('Post now')));

  // 2. 中文弹窗：只点立即发布
  await page.setContent(html(ZH));
  logs.length = 0;
  r = await confirmPendingCheck(page, log);
  c = await clicked(page);
  ok('中文弹窗自动点立即发布', r === true && c.length === 1 && c[0] === '立即发布', `clicked=${JSON.stringify(c)}`);
  ok('中文弹窗未误点取消', !c.includes('取消'));

  // 3. 弹窗关闭后重复调用不应再点任何按钮
  r = await confirmPendingCheck(page, log);
  c = await clicked(page);
  ok('弹窗已消失时不重复点击', r === false && c.length === 1);

  // 4. 容器不常见时的整页文字兜底
  await page.setContent(html(WEIRD));
  r = await confirmPendingCheck(page, log);
  c = await clicked(page);
  ok('非标准弹窗容器走整页兜底', r === true && c.length === 1 && c[0] === 'Post now', `clicked=${JSON.stringify(c)}`);

  // 5. clearOverlays 遇到「继续发布？」时只能点确认，绝不能按 Cancel/Escape
  await page.setContent(html(EN));
  logs.length = 0;
  await clearOverlays(page, log);
  c = await clicked(page);
  ok('clearOverlays 对确认弹窗点 Post now', c.length === 1 && c[0] === 'Post now', `clicked=${JSON.stringify(c)}`);
  ok('clearOverlays 未把发布取消掉', !c.includes('Cancel'));

  // 6. consent 弹窗仍按老逻辑点 Batal（回归检查）
  await page.setContent(html(CONSENT));
  logs.length = 0;
  await clearOverlays(page, log);
  c = await clicked(page);
  ok('consent 弹窗仍正常关闭（Batal）', c.length === 1 && c[0] === 'Batal', `clicked=${JSON.stringify(c)}`);

  // 7. 无弹窗时不做任何点击
  await page.setContent(html(''));
  r = await confirmPendingCheck(page, log);
  await clearOverlays(page, log);
  c = await clicked(page);
  ok('无弹窗时零误点', r === false && c.length === 0, `clicked=${JSON.stringify(c)}`);

  // 8. 延迟出现的弹窗（模拟发布流程里的轮询）
  await page.setContent(html(''));
  await page.evaluate(() => {
    setTimeout(() => {
      const d = document.createElement('div');
      d.className = 'TUXModal';
      d.setAttribute('role', 'dialog');
      d.style.cssText = 'position:fixed;z-index:2;background:#fff;padding:20px';
      d.innerHTML = `<div>Continue to post?</div><div>We're still checking your video for potential issues. Do you want to continue posting before the check is complete?</div><button>Cancel</button><button>Post now</button>`;
      document.body.appendChild(d);
      d.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        window.__clicked.push(b.textContent.trim());
        d.style.display = 'none';
      }));
    }, 900);
  });
  let hit = false;
  for (let i = 0; i < 4 && !hit; i++) {
    hit = await confirmPendingCheck(page, log);
    if (!hit) await new Promise((r2) => setTimeout(r2, 700));
  }
  c = await clicked(page);
  ok('延迟弹窗被轮询捕获并确认', hit === true && c.length === 1 && c[0] === 'Post now', `clicked=${JSON.stringify(c)}`);
} finally {
  await browser.close();
}

const passed = results.filter((x) => x.pass).length;
console.log(`\n结果: ${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
