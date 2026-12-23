/**
 * 一次性诊断：只读打开某个已登录账号的 TikTok 私信页，导出 DOM 结构摘要。
 * 全程只有 goto + evaluate 读取，不点击任何按钮、不输入、不发送任何消息。
 * 用法：TK_PROBE_ACCOUNT=acc_xxx node tools/probe-dm-dom.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, 'dm-dom-probe.json');
const id = process.env.TK_PROBE_ACCOUNT || 'acc_5dfe6f8e0481';
const URLS = ['https://www.tiktok.com/messages'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = load().accounts.find((a) => a.id === id);
if (!acc) { console.error('账号不存在:', id); process.exit(1); }
console.log(`只读探测账号: ${acc.name} (${acc.id})`);

let s;
try {
  s = await launchAccount(acc, PROFILE_ROOT);
  const page = await s.context.newPage();
  const out = { accountId: id, accountName: acc.name, probes: [] };

  for (const url of URLS) {
    const item = { requestedUrl: url };
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      item.gotoError = String(e.message).split('\n')[0];
    }
    await sleep(9000); // 等 SPA 渲染
    try {
      item.dom = await page.evaluate(() => {
        const txt = (el) => (el && el.innerText ? el.innerText.trim().slice(0, 90) : '');
        const attrs = [...document.querySelectorAll('[data-e2e]')].slice(0, 160).map((el) => ({
          tag: el.tagName.toLowerCase(),
          e2e: el.getAttribute('data-e2e'),
          cls: String(el.className || '').slice(0, 70),
          text: txt(el),
          role: el.getAttribute('role') || '',
          aria: el.getAttribute('aria-label') || ''
        }));
        const editables = [...document.querySelectorAll('[contenteditable]')].slice(0, 20).map((el) => ({
          tag: el.tagName.toLowerCase(),
          ce: el.getAttribute('contenteditable'),
          ph: el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '',
          cls: String(el.className || '').slice(0, 80),
          e2e: el.getAttribute('data-e2e') || '',
          role: el.getAttribute('role') || '',
          aria: el.getAttribute('aria-label') || '',
          outer: el.outerHTML.slice(0, 400)
        }));
        const inputs = [...document.querySelectorAll('input, textarea')].slice(0, 20).map((el) => ({
          tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '',
          ph: el.getAttribute('placeholder') || '', cls: String(el.className || '').slice(0, 70),
          outer: el.outerHTML.slice(0, 250)
        }));
        const buttons = [...document.querySelectorAll('button')].slice(0, 50).map((el) => ({
          e2e: el.getAttribute('data-e2e') || '', aria: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '', text: txt(el),
          cls: String(el.className || '').slice(0, 60), disabled: !!el.disabled
        }));
        const links = [...document.querySelectorAll('a[href]')]
          .map((el) => el.getAttribute('href'))
          .filter((h) => /message|inbox|dm/i.test(h || '')).slice(0, 30);
        return {
          url: location.href, title: document.title,
          bodyText: (document.body && document.body.innerText || '').slice(0, 1200),
          bodyLen: (document.body && document.body.innerText || '').length,
          e2eCount: document.querySelectorAll('[data-e2e]').length,
          e2eNames: [...new Set(attrs.map((a) => a.e2e))].slice(0, 120),
          attrs, editables, inputs, buttons, links,
          loginWall: /Log in|Sign up/i.test((document.body && document.body.innerText || '').slice(0, 400)),
          iframes: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').slice(0, 200)).slice(0, 10)
        };
      });
      item.loginState = await page.evaluate(() => ({
        hasAvatar: !!document.querySelector('[data-e2e="profile-icon"], [data-e2e="top-avatar"], a[href*="/@"]'),
        hasLoginBtn: !!document.querySelector('[data-e2e="top-login-button"]')
      }));
    } catch (e) {
      item.evalError = String(e.message).split('\n')[0];
    }
    out.probes.push(item);
    console.log(`  ${url} -> ${item.dom ? item.dom.url : item.gotoError || item.evalError}`);
  }

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出:', OUT);
  await page.close();
} finally {
  if (s) await closeAccount(id).catch(() => {});
}
