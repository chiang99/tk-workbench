/**
 * 窗口尺寸诊断：用工作台同一套 launchAccount 逻辑启动账号，只打开 about:blank
 * 量真实窗口 / 页面尺寸与页面缩放，测完立即关闭。不联网、不发消息、不写业务数据。
 * 用法：TK_PROBE_IDS=acc_x,acc_y node tools/probe-window-size.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchAccount, closeAccount } from '../server/browser.js';

const db = JSON.parse(fs.readFileSync('data/db.json', 'utf8'));
const ids = (process.env.TK_PROBE_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const accounts = ids.length
  ? ids.map((id) => db.accounts.find((a) => a.id === id)).filter(Boolean)
  : db.accounts;

for (const acc of accounts) {
  const fp = acc.fingerprint || {};
  let s = null;
  try {
    s = await launchAccount(acc, 'data/profiles');
    const page = s.page;
    await page.goto('about:blank').catch(() => {});
    const m = await page.evaluate(() => ({
      innerW: window.innerWidth, innerH: window.innerHeight,
      outerW: window.outerWidth, outerH: window.outerHeight,
      dpr: window.devicePixelRatio,
      screenW: window.screen.width, screenH: window.screen.height,
      clientW: document.documentElement.clientWidth,
      clientH: document.documentElement.clientHeight,
      vvScale: window.visualViewport ? window.visualViewport.scale : null,
      bodyZoom: getComputedStyle(document.body).zoom || ''
    }));
    let win = {};
    try {
      const cdp = await s.context.newCDPSession(page);
      const w = await cdp.send('Browser.getWindowForTarget');
      win = { ...w.bounds };
    } catch (e) { win = { error: e.message.slice(0, 80) }; }

    const overW = Math.max(0, (win.width ?? m.outerW) - 1920);
    const overH = Math.max(0, (win.height ?? m.outerH) - 1080);
    // 正常情况 innerW 比 outerW 小十几像素（窗口边框）；反超说明页面比窗口宽，内容被裁到窗口外
    const contentOverflowX = m.innerW - m.outerW;
    const contentOverflowY = m.innerH - m.outerH;
    const right = (win.left ?? 0) + (win.width ?? m.outerW);
    const bottom = (win.top ?? 0) + (win.height ?? m.outerH);
    const offscreen = {
      right: Math.max(0, right - 1920),
      bottom: Math.max(0, bottom - 1080)
    };
    const bad = contentOverflowX > 30 || contentOverflowY > 30 ||
      offscreen.right > 20 || offscreen.bottom > 20;
    console.log(JSON.stringify({
      id: acc.id, name: acc.name,
      fpViewport: `${fp.viewport?.width}x${fp.viewport?.height}`,
      fpScreen: `${fp.screen?.width}x${fp.screen?.height}`,
      measured: m, windowBounds: win,
      overflow: { widthBeyondScreen: overW, heightBeyondScreen: overH },
      contentOverflow: { x: contentOverflowX, y: contentOverflowY },
      offscreen,
      verdict: bad ? 'BAD' : 'OK'
    }));
  } catch (e) {
    console.log(JSON.stringify({ id: acc.id, name: acc.name, error: e.message.slice(0, 200) }));
  } finally {
    if (s) { try { await closeAccount(acc.id); } catch {} }
  }
}
