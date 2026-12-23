/**
 * 内容管理页核对（只读）
 * 用法: node tools/check-content.js "账号名"
 *
 * 发布脚本只根据 URL/文案判断成功，可能有假阳性。
 * 这个脚本直接打开作品列表读真实条目，用来确认视频确实进去了。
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
  await page.goto('https://www.tiktok.com/tiktokstudio/content', {
    waitUntil: 'domcontentloaded',
    timeout: 45000
  });
  await new Promise((r) => setTimeout(r, 8000));

  const rows = await page.evaluate(() => {
    const vis = (el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 1 && r.height > 1;
    };
    const cards = [...document.querySelectorAll('tr, [data-e2e="video-item"], [class*="video-item"]')]
      .filter(vis)
      .slice(0, 8);
    return cards.map((el) => (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 120));
  });

  console.log('URL:', page.url());
  console.log('条目数:', rows.length);
  rows.forEach((r, i) => console.log(`  [${i + 1}] ${r}`));

  const file = `data/logs/content-check-${Date.now()}.png`;
  await page.screenshot({ path: file, fullPage: false }).catch(() => {});
  console.log('截图:', file);

  const bodyText = await page.evaluate(() => (document.body.innerText || '').slice(0, 400));
  console.log('--- 页面文字片段 ---');
  console.log(bodyText.replace(/\n{2,}/g, '\n'));
} finally {
  await closeAccount(account.id).catch(() => {});
}
