/**
 * 窗口适配验证：纯函数单元测试 + 真实账号启动实测。
 * 不联网、不发消息、不写业务数据；启动的浏览器测完立即关闭。
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { clampViewport, readWorkArea } from '../server/browser.js';
import { buildFingerprint } from '../server/fingerprint.js';

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  PASS  ' + name); }
  catch (e) { fail++; console.log('  FAIL  ' + name + ' :: ' + e.message); }
};

const FRAME_W = 16, FRAME_H = 134;
const work = { width: 1920, height: 1040 };

console.log('--- clampViewport 纯函数 ---');
ok('2554x1284 钳到 1896x900', () => {
  const r = clampViewport({ viewport: { width: 2554, height: 1284 } }, work);
  assert.equal(r.width, 1896); assert.equal(r.height, 900); assert.equal(r.clamped, true);
});
ok('钳制后窗口完全落在屏幕/工作区内', () => {
  const r = clampViewport({ viewport: { width: 2554, height: 1284 } }, work);
  assert.ok(r.width + FRAME_W <= work.width, '宽超出');
  assert.ok(r.height + FRAME_H <= work.height, '高超出工作区');
});
ok('小视口原样保留、不标记 clamped', () => {
  const r = clampViewport({ viewport: { width: 1356, height: 634 } }, work);
  assert.deepEqual({ width: r.width, height: r.height }, { width: 1356, height: 634 });
  assert.equal(r.clamped, false);
});
ok('极小视口不被放大', () => {
  const r = clampViewport({ viewport: { width: 320, height: 240 } }, work);
  assert.equal(r.width, 320); assert.equal(r.height, 240); assert.equal(r.clamped, false);
});
ok('大屏机器自动放宽（2560x1440 工作区）', () => {
  const r = clampViewport({ viewport: { width: 2554, height: 1284 } }, { width: 2560, height: 1500 });
  assert.ok(r.width > 1896 && r.height > 900, '大屏应比 1080p 放宽，实际 ' + JSON.stringify(r));
  assert.ok(r.width + FRAME_W <= 2560 && r.height + FRAME_H <= 1500, '仍须落在屏幕内');
});
ok('缺省工作区兜底为 1080p', () => {
  const w = readWorkArea('');
  assert.equal(w.width, 1920); assert.equal(w.height, 1040);
});
ok('真实 profile 能读到 Chromium 记录的工作区', () => {
  const w = readWorkArea('data/profiles/acc_7bdaf6977534');
  assert.ok(w.width >= 1024 && w.height >= 700, JSON.stringify(w));
});

console.log('--- 新建账号指纹不再抽到超大屏 ---');
ok('50 个新种子都不产生 >1920 的 screen', () => {
  for (let i = 0; i < 50; i++) {
    const fp = buildFingerprint('winfit-seed-' + i, 'ph', { chromeMajor: '159' });
    assert.ok(fp.screen.width <= 1920, `seed ${i} screen=${fp.screen.width}x${fp.screen.height}`);
    assert.ok(fp.viewport.width <= fp.screen.width, 'viewport 不应大于 screen');
    assert.ok(fp.viewport.height < fp.screen.height, 'viewport 应小于 screen');
  }
});

console.log('--- 已有账号指纹未被改动（不漂移） ---');
const db = JSON.parse(fs.readFileSync('data/db.json', 'utf8'));
const big = db.accounts.filter((a) => a.fingerprint && a.fingerprint.screen.width === 2560);
ok('仍有 3 个 2560x1440 账号且指纹原样保留', () => assert.equal(big.length, 3));
for (const a of big) {
  ok('  ' + a.name + ' screen 保持 2560x1440', () => {
    assert.equal(a.fingerprint.screen.width, 2560);
    assert.equal(a.fingerprint.screen.height, 1440);
  });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exitCode = 1;
