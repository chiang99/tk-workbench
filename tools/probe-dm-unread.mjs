/**
 * 一次性诊断：只读抓会话列表项的未读标记 + 聊天输入区完整结构。
 * 不点击、不输入、不发送任何消息。
 * 用法：TK_PROBE_ACCOUNT=acc_xxx node tools/probe-dm-unread.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, 'dm-unread-probe.json');
const id = process.env.TK_PROBE_ACCOUNT || 'acc_5dfe6f8e0481';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = load().accounts.find((a) => a.id === id);
if (!acc) { console.error('账号不存在:', id); process.exit(1); }
console.log(`只读探测账号: ${acc.name} (${acc.id})`);

let s;
try {
  s = await launchAccount(acc, PROFILE_ROOT);
  const page = await s.context.newPage();
  await page.goto('https://www.tiktok.com/messages', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(12000);

  const frames = page.frames();
  const out = { accountId: id, frames: [] };
  for (const f of frames) {
    let dom = null;
    try {
      dom = await f.evaluate(() => {
        const convs = [...document.querySelectorAll('[data-e2e="dm-new-conversation-item"]')].map((el, i) => ({
          i, convId: el.getAttribute('data-conv-id') || '',
          cls: String(el.className || ''),
          nickname: (el.querySelector('[data-e2e="dm-new-conversation-nickname"]') || {}).innerText || '',
          text: (el.innerText || '').trim().slice(0, 200),
          // 内部所有带 class 的元素，用于找未读红点
          children: [...el.querySelectorAll('*')].slice(0, 40).map((c) => ({
            tag: c.tagName.toLowerCase(), cls: String(c.className || '').slice(0, 80),
            aria: c.getAttribute('aria-label') || '', role: c.getAttribute('role') || '',
            text: (c.innerText || '').trim().slice(0, 40),
            style: (c.getAttribute('style') || '').slice(0, 120)
          })),
          html: el.outerHTML.slice(0, 2200)
        }));
        const bottom = document.querySelector('[data-e2e="dm-new-chat-bottom"]');
        const inputArea = document.querySelector('[data-e2e="message-input-area"]');
        const editor = document.querySelector('[data-e2e="dm-new-input-editor"]');
        const roleButtons = bottom ? [...bottom.querySelectorAll('[role="button"], button, svg')].slice(0, 30).map((el) => ({
          tag: el.tagName.toLowerCase(), e2e: el.getAttribute('data-e2e') || '',
          aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '',
          cls: String(el.className || '').slice(0, 80),
          text: (el.innerText || '').trim().slice(0, 40),
          html: el.outerHTML.slice(0, 260)
        })) : [];
        return {
          url: location.href,
          convCount: convs.length, convs,
          totalUnread: (document.querySelector('[data-e2e="dm-total-unread-count"]') || {}).innerText || '',
          bottomHtml: bottom ? bottom.outerHTML.slice(0, 3000) : '',
          inputAreaHtml: inputArea ? inputArea.outerHTML.slice(0, 2500) : '',
          editorHtml: editor ? editor.outerHTML.slice(0, 2000) : '',
          roleButtons
        };
      });
    } catch (e) { dom = { error: String(e.message).split('\n')[0] }; }
    out.frames.push({ url: f.url(), isMain: f === page.mainFrame(), dom });
    console.log(`  ${f.url().slice(0, 100)} -> convs=${dom.convCount ?? '-'}`);
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出:', OUT);
  await page.close();
} finally {
  if (s) await closeAccount(id).catch(() => {});
}
