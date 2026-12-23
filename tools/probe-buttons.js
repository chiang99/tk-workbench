/**
 * 发布按钮定位探测（只读，不点提交）
 * 用法: node tools/probe-buttons.js "账号名"
 *
 * 目的：确认 SEL.postBtn 到底命中的是哪个元素。
 * 上一轮点击后跳到了内容页却没有新作品，怀疑点到的不是真正的提交按钮。
 */
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const key = process.argv[2];
const db = load();
const account = db.accounts.find((a) => a.id === key || a.name === key);
if (!account) {
  console.log('找不到账号:', key);
  process.exit(1);
}

const session = await launchAccount(account, PROFILE_ROOT);
try {
  const page = session.page;
  await page.goto('https://www.tiktok.com/tiktokstudio/upload?from=upload', {
    waitUntil: 'domcontentloaded',
    timeout: 45000
  });
  await new Promise((r) => setTimeout(r, 6000));

  await page.locator('input[type="file"]').first().setInputFiles('data/videos/sample-vertical.mp4');
  console.log('已注入视频，等 20 秒让编辑器稳定...');
  await new Promise((r) => setTimeout(r, 20000));

  const info = await page.evaluate(() => {
    const vis = (el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 1 && r.height > 1;
    };
    const pick = (el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40),
        e2e: el.getAttribute('data-e2e'),
        aria: el.getAttribute('aria-label'),
        disabled: el.disabled === true,
        ariaDisabled: el.getAttribute('aria-disabled'),
        cls: (el.className || '').toString().slice(0, 60),
        box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
      };
    };

    // 所有可能是"发布"的按钮：文字含 siark/hantar/post/terbit，或带 e2e 标记
    const candidates = [...document.querySelectorAll('button, [role="button"]')]
      .filter((el) => vis(el))
      .filter((el) => {
        const t = (el.innerText || '').toLowerCase();
        const e2e = (el.getAttribute('data-e2e') || '').toLowerCase();
        return /siark|hantar|post|terbit|publish/.test(t) || /post|publish/.test(e2e);
      })
      .map(pick);

    // 页面上所有可见按钮（按 y 从上到下），用来看底部到底有什么
    const all = [...document.querySelectorAll('button')]
      .filter((el) => vis(el))
      .map(pick)
      .sort((a, b) => b.box.y - a.box.y)
      .slice(0, 12);

    return { url: location.href, candidates, bottomButtons: all };
  });

  console.log(JSON.stringify(info, null, 2));

  const file = `data/logs/buttons-${Date.now()}.png`;
  await page.screenshot({ path: file, fullPage: false }).catch(() => {});
  console.log('截图:', file);
} finally {
  await closeAccount(account.id).catch(() => {});
}
