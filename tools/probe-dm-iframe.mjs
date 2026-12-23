/**
 * 一次性诊断：只读钻进 Business Suite 消息页的 iframe，导出会话列表 / 输入框 DOM。
 * 全程只有 goto + evaluate 读取，不点击任何按钮、不输入、不发送任何消息。
 * 用法：TK_PROBE_ACCOUNT=acc_xxx node tools/probe-dm-iframe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, 'dm-iframe-probe.json');
const id = process.env.TK_PROBE_ACCOUNT || 'acc_5dfe6f8e0481';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = load().accounts.find((a) => a.id === id);
if (!acc) { console.error('账号不存在:', id); process.exit(1); }
console.log(`只读探测账号: ${acc.name} (${acc.id})`);

// 在页面/frame 上下文里执行：只读取，不产生任何写操作
function probeInFrame() {
  const txt = (el) => (el && el.innerText ? el.innerText.trim().slice(0, 120) : '');
  const short = (s) => String(s || '').slice(0, 90);
  const attrs = [...document.querySelectorAll('[data-e2e]')].slice(0, 220).map((el) => ({
    tag: el.tagName.toLowerCase(), e2e: el.getAttribute('data-e2e'),
    cls: short(el.className), text: txt(el), role: el.getAttribute('role') || '',
    aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || ''
  }));
  const editables = [...document.querySelectorAll('[contenteditable]')].slice(0, 20).map((el) => ({
    tag: el.tagName.toLowerCase(), ce: el.getAttribute('contenteditable'),
    ph: el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '',
    cls: short(el.className), e2e: el.getAttribute('data-e2e') || '',
    role: el.getAttribute('role') || '', aria: el.getAttribute('aria-label') || '',
    outer: el.outerHTML.slice(0, 500)
  }));
  const inputs = [...document.querySelectorAll('input, textarea')].slice(0, 25).map((el) => ({
    tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '',
    ph: el.getAttribute('placeholder') || '', cls: short(el.className),
    outer: el.outerHTML.slice(0, 300)
  }));
  const buttons = [...document.querySelectorAll('button')].slice(0, 60).map((el) => ({
    e2e: el.getAttribute('data-e2e') || '', aria: el.getAttribute('aria-label') || '',
    title: el.getAttribute('title') || '', text: txt(el),
    cls: short(el.className), disabled: !!el.disabled,
    svg: !!el.querySelector('svg')
  }));
  // 会话列表候选：带可点击语义、且文本含时间/人名的容器
  const listish = [...document.querySelectorAll('[role="listitem"], [role="option"], [class*="conversation"], [class*="chat-item"], [class*="session-item"], [class*="message-item"]')]
    .slice(0, 40).map((el) => ({
      tag: el.tagName.toLowerCase(), cls: short(el.className),
      role: el.getAttribute('role') || '', e2e: el.getAttribute('data-e2e') || '',
      text: txt(el), outer: el.outerHTML.slice(0, 350)
    }));
  const unread = [...document.querySelectorAll('[class*="unread"], [class*="badge"], [class*="dot"]')]
    .slice(0, 25).map((el) => ({
      tag: el.tagName.toLowerCase(), cls: short(el.className), text: txt(el)
    }));
  return {
    url: location.href, title: document.title,
    bodyText: (document.body && document.body.innerText || '').slice(0, 1800),
    bodyLen: (document.body && document.body.innerText || '').length,
    e2eCount: document.querySelectorAll('[data-e2e]').length,
    e2eNames: [...new Set(attrs.map((a) => a.e2e))].slice(0, 150),
    attrs, editables, inputs, buttons, listish, unread,
    iframes: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').slice(0, 250)).slice(0, 10)
  };
}

let s;
try {
  s = await launchAccount(acc, PROFILE_ROOT);
  const page = await s.context.newPage();
  await page.goto('https://www.tiktok.com/messages', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(12000);

  const out = { accountId: id, accountName: acc.name, mainUrl: page.url(), frames: [] };
  for (const f of page.frames()) {
    const item = { url: f.url(), name: f.name(), isMain: f === page.mainFrame() };
    try {
      item.dom = await f.evaluate(probeInFrame);
    } catch (e) {
      item.error = String(e.message).split('\n')[0];
    }
    out.frames.push(item);
    console.log(`  frame ${item.isMain ? '[main]' : '[iframe]'} ${item.url.slice(0, 110)} -> ${item.dom ? item.dom.bodyLen + ' chars' : item.error}`);
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出:', OUT);
  await page.close();
} finally {
  if (s) await closeAccount(id).catch(() => {});
}
