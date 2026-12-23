/**
 * 一次性诊断：只读点开一个历史会话，查看聊天框/输入框/发送入口/商品卡片入口。
 * 只点击会话项，不输入任何文字、不点击发送、不发送任何消息。
 * 用法：TK_PROBE_ACCOUNT=acc_xxx TK_PROBE_INDEX=5 node tools/probe-dm-chat.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, 'dm-chat-probe.json');
const id = process.env.TK_PROBE_ACCOUNT || 'acc_5dfe6f8e0481';
const INDEX = Number(process.env.TK_PROBE_INDEX ?? 5);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = load().accounts.find((a) => a.id === id);
if (!acc) { console.error('账号不存在:', id); process.exit(1); }
console.log(`只读探测账号: ${acc.name} (${acc.id}) · 会话序号 ${INDEX}`);

function probe() {
  const txt = (el) => (el && el.innerText ? el.innerText.trim().slice(0, 120) : '');
  const short = (s) => String(s || '').slice(0, 100);
  const attrs = [...document.querySelectorAll('[data-e2e]')].slice(0, 260).map((el) => ({
    tag: el.tagName.toLowerCase(), e2e: el.getAttribute('data-e2e'),
    cls: short(el.className), text: txt(el), role: el.getAttribute('role') || '',
    aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || ''
  }));
  const editables = [...document.querySelectorAll('[contenteditable]')].slice(0, 20).map((el) => ({
    tag: el.tagName.toLowerCase(), ce: el.getAttribute('contenteditable'),
    ph: el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '',
    cls: short(el.className), e2e: el.getAttribute('data-e2e') || '',
    role: el.getAttribute('role') || '', aria: el.getAttribute('aria-label') || '',
    outer: el.outerHTML.slice(0, 600)
  }));
  const inputs = [...document.querySelectorAll('input, textarea')].slice(0, 25).map((el) => ({
    tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '',
    ph: el.getAttribute('placeholder') || '', cls: short(el.className),
    outer: el.outerHTML.slice(0, 300)
  }));
  const buttons = [...document.querySelectorAll('button, [role="button"]')].slice(0, 80).map((el) => ({
    tag: el.tagName.toLowerCase(), e2e: el.getAttribute('data-e2e') || '',
    aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '',
    text: txt(el), cls: short(el.className), disabled: !!el.disabled,
    svg: !!el.querySelector('svg'),
    outer: el.outerHTML.slice(0, 300)
  }));
  // 聊天相关容器（class 里含 chat/message/composer/input 的）
  const chatish = [...document.querySelectorAll('[class*="chat"], [class*="Chat"], [class*="message"], [class*="Message"], [class*="composer"], [class*="Composer"]')]
    .slice(0, 60).map((el) => ({
      tag: el.tagName.toLowerCase(), cls: short(el.className),
      e2e: el.getAttribute('data-e2e') || '', text: txt(el),
      outer: el.outerHTML.slice(0, 300)
    }));
  return {
    url: location.href, title: document.title,
    bodyText: (document.body && document.body.innerText || '').slice(0, 2500),
    bodyLen: (document.body && document.body.innerText || '').length,
    e2eNames: [...new Set(attrs.map((a) => a.e2e))].slice(0, 160),
    attrs, editables, inputs, buttons, chatish,
    iframes: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').slice(0, 250)).slice(0, 10)
  };
}

function pickFrame(page) {
  return page.frames().find((f) => /\/messages\?/.test(f.url()) && f !== page.mainFrame())
    || page.frames().find((f) => /\/messages/.test(f.url()))
    || page.mainFrame();
}

let s;
try {
  s = await launchAccount(acc, PROFILE_ROOT);
  const page = await s.context.newPage();
  await page.goto('https://www.tiktok.com/messages', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(12000);

  let frame = pickFrame(page);
  const convList = await frame.evaluate(() => {
    const items = [...document.querySelectorAll('[data-e2e="dm-new-conversation-item"]')];
    return items.map((el, i) => ({
      i, text: (el.innerText || '').trim().slice(0, 160),
      cls: String(el.className || '').slice(0, 100),
      html: el.outerHTML.slice(0, 500),
      unread: !!el.querySelector('[class*="unread"], [class*="Unread"], [class*="badge"], [class*="Badge"]')
    }));
  });
  console.log('会话数:', convList.length);
  convList.forEach((c) => console.log(`  [${c.i}] ${c.text.replace(/\n/g, ' | ')}`));

  const target = convList[INDEX] || convList[convList.length - 1] || null;
  const out = { accountId: id, accountName: acc.name, conversations: convList, clicked: target ? target.i : null, afterClick: null };
  if (target) {
    const items = frame.locator('[data-e2e="dm-new-conversation-item"]');
    await items.nth(target.i).click({ timeout: 15000 });
    await sleep(6000);
    frame = pickFrame(page);
    try { out.afterClick = await frame.evaluate(probe); }
    catch (e) { out.afterClickError = String(e.message).split('\n')[0]; }
    console.log('点开后 URL:', out.afterClick && out.afterClick.url);
    console.log('点开后 bodyLen:', out.afterClick && out.afterClick.bodyLen);
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出:', OUT);
  await page.close();
} finally {
  if (s) await closeAccount(id).catch(() => {});
}
