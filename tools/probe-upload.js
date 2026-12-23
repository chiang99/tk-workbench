/**
 * 上传页 DOM 探测（只读，不发布）
 * 用法: node tools/probe-upload.js "账号名"
 *
 * 目的：TikTok Studio 的 file input 往往是隐藏元素，isVisible() 判断不可靠。
 * 这里把真实结构打出来，用事实改选择器，不靠猜。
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
const page = session.page;

// 第二个参数带 --upload 时，真的塞一个视频进去，用来观察上传后弹出的模态框
const withUpload = process.argv[3] === '--upload';

try {
  await page.goto('https://www.tiktok.com/tiktokstudio/upload?from=upload', {
    waitUntil: 'domcontentloaded',
    timeout: 45000
  });
  await new Promise((r) => setTimeout(r, 6000));

  if (withUpload) {
    const input = page.locator('input[type="file"]').first();
    await input.setInputFiles(process.argv[4] || 'data/videos/sample-vertical.mp4');
    console.log('视频已注入，等待弹窗...');
    await new Promise((r) => setTimeout(r, 9000));
  }

  const info = await page.evaluate(() => {
    const vis = (el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 1 && r.height > 1;
    };
    const inputs = [...document.querySelectorAll('input[type="file"]')].map((el) => ({
      accept: el.getAttribute('accept'),
      multiple: el.multiple,
      hidden: el.hidden,
      display: getComputedStyle(el).display,
      visible: vis(el)
    }));
    const editables = [...document.querySelectorAll('[contenteditable="true"], div[role="textbox"], textarea')]
      .slice(0, 8)
      .map((el) => ({
        tag: el.tagName,
        e2e: el.getAttribute('data-e2e'),
        cls: (el.className || '').toString().slice(0, 70),
        visible: vis(el),
        placeholder: el.getAttribute('data-placeholder') || el.getAttribute('aria-label') || ''
      }));
    const buttons = [...document.querySelectorAll('button')]
      .filter((el) => vis(el))
      .slice(0, 25)
      .map((el) => ({
        text: (el.innerText || '').trim().slice(0, 30),
        e2e: el.getAttribute('data-e2e'),
        disabled: el.disabled
      }));

    // 模态框 / 浮层：上传后平台会弹"我们会对视频自动审核"，遮罩会挡住输入框点击
    const modals = [...document.querySelectorAll('.TUXModal, [data-floating-ui-portal], [role="dialog"]')]
      .slice(0, 6)
      .map((el) => ({
        cls: (el.className || '').toString().slice(0, 80),
        text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 180),
        visible: vis(el),
        buttons: [...el.querySelectorAll('button')].filter(vis).map((b) => ({
          text: (b.innerText || '').trim().slice(0, 24),
          aria: b.getAttribute('aria-label'),
          e2e: b.getAttribute('data-e2e'),
          cls: (b.className || '').toString().slice(0, 40)
        }))
      }));

    return {
      url: location.href,
      title: document.title,
      fileInputs: inputs,
      editables,
      buttons,
      modals
    };
  });

  console.log(JSON.stringify(info, null, 2));
} finally {
  await closeAccount(account.id).catch(() => {});
}
