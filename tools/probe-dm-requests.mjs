/**
 * 一次性诊断：只读探测「Message requests」二级列表结构。
 * 全程：goto + 点击视图切换 + 点开一个会话查看 + evaluate 读取。
 * 绝不输入文字、绝不按 Enter、绝不点发送 / Accept / 允许。
 * 用法：TK_PROBE_ACCOUNT=acc_xxx node tools/probe-dm-requests.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, PROFILE_ROOT } from '../server/store.js';
import { launchAccount, closeAccount } from '../server/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, 'dm-requests-probe.json');
const id = process.env.TK_PROBE_ACCOUNT || 'acc_5dfe6f8e0481';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = load().accounts.find((a) => a.id === id);
if (!acc) { console.error('账号不存在:', id); process.exit(1); }
console.log(`只读探测账号: ${acc.name} (${acc.id})`);

/* 页面上下文里执行的只读提取 */
function probeFrame() {
  const txt = (el) => (el && el.innerText ? el.innerText.trim().slice(0, 160) : '');
  const short = (s) => String(s || '').slice(0, 100);
  const outer = (el, n = 700) => (el && el.outerHTML ? el.outerHTML.slice(0, n) : '');

  // 所有带 data-conv-id 的节点（requests 里的会话可能不是 dm-new-conversation-item）
  const convNodes = [...document.querySelectorAll('[data-conv-id]')].slice(0, 40).map((el) => ({
    tag: el.tagName.toLowerCase(), convId: el.getAttribute('data-conv-id'),
    e2e: el.getAttribute('data-e2e') || '', role: el.getAttribute('role') || '',
    aria: el.getAttribute('aria-label') || '', cls: short(el.className),
    text: txt(el), html: outer(el, 8000)
  }));

  // 请求入口 / 标签 / 接受 / 回复类按钮
  const actionish = [...document.querySelectorAll('[data-stranger-entry], [role="tab"], [role="button"], button, [data-e2e*="request"], [data-e2e*="accept"], [data-e2e*="reply"]')]
    .slice(0, 120).map((el) => ({
      tag: el.tagName.toLowerCase(), e2e: el.getAttribute('data-e2e') || '',
      stranger: el.hasAttribute('data-stranger-entry'),
      role: el.getAttribute('role') || '', aria: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '', text: txt(el),
      cls: short(el.className), html: outer(el, 700)
    }));

  const editables = [...document.querySelectorAll('[contenteditable]')].slice(0, 20).map((el) => ({
    tag: el.tagName.toLowerCase(), ce: el.getAttribute('contenteditable'),
    ph: el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '',
    e2e: el.getAttribute('data-e2e') || '', role: el.getAttribute('role') || '',
    aria: el.getAttribute('aria-label') || '', cls: short(el.className),
    html: outer(el, 900)
  }));

  const e2eNames = [...new Set([...document.querySelectorAll('[data-e2e]')]
    .map((el) => el.getAttribute('data-e2e')))].slice(0, 200);

  return {
    url: location.href, title: document.title,
    bodyText: (document.body && document.body.innerText || '').slice(0, 2600),
    bodyLen: (document.body && document.body.innerText || '').length,
    convNodes, actionish, editables, e2eNames,
    itemCount: document.querySelectorAll('[data-e2e="dm-new-conversation-item"]').length,
    editorCount: document.querySelectorAll('div[contenteditable="true"][role="textbox"]').length,
    iframes: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').slice(0, 250)).slice(0, 10)
  };
}

async function snapshot(page, label, out) {
  const snap = { label, mainUrl: page.url(), frames: [] };
  for (const f of page.frames()) {
    const item = { url: f.url(), name: f.name(), isMain: f === page.mainFrame() };
    try { item.dom = await f.evaluate(probeFrame); }
    catch (e) { item.error = String(e.message).split('\n')[0]; }
    snap.frames.push(item);
  }
  out.snapshots.push(snap);
  console.log(`  [${label}] mainUrl=${snap.mainUrl.slice(0, 110)}`);
  for (const f of snap.frames) {
    const d = f.dom;
    console.log(`    ${f.isMain ? '[main]' : '[iframe]'} ${f.url.slice(0, 95)} -> ` +
      (d ? `body=${d.bodyLen} convNodes=${d.convNodes.length} items=${d.itemCount} editors=${d.editorCount}` : f.error));
  }
  return snap;
}

/** 在所有 frame 里找第一个含选择器的 frame */
async function findFrame(page, selector) {
  for (const f of page.frames()) {
    try { if (await f.locator(selector).first().count()) return f; }
    catch { /* detach */ }
  }
  return null;
}

let s;
try {
  s = await launchAccount(acc, PROFILE_ROOT);
  const page = await s.context.newPage();
  const out = { accountId: id, accountName: acc.name, snapshots: [], clicks: [] };
  await page.goto('https://www.tiktok.com/messages', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(12000);

  // 阶段 1：主收件箱基线
  const s1 = await snapshot(page, 'inbox', out);

  // 阶段 2：点击 Message requests 入口，只读切换视图
  let entry = null;
  for (const f of page.frames()) {
    try {
      const loc = f.locator('[data-stranger-entry]').first();
      if (await loc.count()) { entry = { f, loc }; break; }
    } catch { /* detach */ }
  }
  if (!entry) {
    out.clicks.push({ step: 'open-requests', ok: false, note: '未找到 [data-stranger-entry]' });
    console.log('  未找到 Message requests 入口');
  } else {
    const html = await entry.loc.evaluate((el) => el.outerHTML.slice(0, 1200));
    out.clicks.push({ step: 'open-requests', ok: true, html, frameUrl: entry.f.url() });
    await entry.loc.click({ timeout: 15000 });
    await sleep(4000);
    console.log('  已点击 Message requests 入口，等待视图渲染');
  }

  // 阶段 3：requests 视图结构
  const s2 = await snapshot(page, 'requests-list', out);

  // 阶段 4：点开 requests 里的第一个会话（只读查看，不输入不发送）
  const reqFrame = await findFrame(page, '[data-conv-id]');
  if (reqFrame) {
    const first = await reqFrame.evaluate(() => {
      const el = document.querySelector('[data-conv-id]');
      return el ? { convId: el.getAttribute('data-conv-id'), e2e: el.getAttribute('data-e2e') || '', text: (el.innerText || '').slice(0, 160) } : null;
    });
    if (first && first.convId) {
      out.clicks.push({ step: 'open-first-request-conv', ...first });
      try {
        await reqFrame.locator(`[data-conv-id="${first.convId}"]`).first().click({ timeout: 15000 });
        await sleep(3500);
        console.log(`  已点开第一个请求会话 ${first.convId}（只读查看）`);
      } catch (e) {
        out.clicks.push({ step: 'open-first-request-conv', error: String(e.message).split('\n')[0] });
      }
    }
  } else {
    out.clicks.push({ step: 'open-first-request-conv', ok: false, note: 'requests 视图里没有 [data-conv-id] 节点' });
  }

  // 阶段 5：会话详情（是否有 Accept 按钮、输入框是否可编辑）
  await snapshot(page, 'request-conv-detail', out);

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出:', OUT);
  await page.close();
} finally {
  if (s) await closeAccount(id).catch(() => {});
}
