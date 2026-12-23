/**
 * 私信自动回复 · Message requests 双视图回归
 * 用只读探测抓到的「主收件箱 / Message requests」真实会话 HTML，离线渲染验证：
 *   · 两个视图的会话项选择器一致、convId 稳定不冲突
 *   · 请求私信里能读到问价文字（Mangkano / Magkanu po）
 *   · 双视图合并去重、source 标记正确
 *   · 核心修复场景：旧基线只含主收件箱时，请求私信会被识别为新私信
 *   · 点开请求会话后输入框 / 发送相关选择器可用，无 Accept 拦截
 * 不联网、不碰真实账号、不发送任何消息。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.TK_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ar-req-'));

const { chromium } = await import('playwright');
const ar = await import('../server/autoreply.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const probe = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'dm-requests-probe.json'), 'utf8'));
const frameOf = (label) => probe.snapshots
  .find((s) => s.label === label).frames
  .find((f) => f.url.includes('allow_label'));
const inboxDom = frameOf('inbox').dom;
const reqDom = frameOf('requests-list').dom;
const detailDom = frameOf('request-conv-detail').dom;

ok('探测文件含主收件箱 7 个会话', inboxDom.convNodes.length === 7, String(inboxDom.convNodes.length));
ok('探测文件含 Message requests 2 个会话', reqDom.convNodes.length === 2, String(reqDom.convNodes.length));

const browser = await chromium.launch({ headless: true });
let inboxConvs = [], reqConvs = [], entryHit = 0;
try {
  const page = await browser.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('data:') || u.startsWith('about:')) return route.continue();
    return route.abort(); // 阻止头像等外部请求
  });
  const render = async (html) => {
    await page.setContent(
      `<!doctype html><html><body><div data-e2e="dm-new-conversation-list">${html}</div></body></html>`,
      { waitUntil: 'domcontentloaded' }
    );
    return page.evaluate(ar.conversationProbe, ar.SEL);
  };

  inboxConvs = (await render(inboxDom.convNodes.map((c) => c.html).join('')))
    .map((c) => ({ ...c, source: 'inbox' }));
  reqConvs = (await render(reqDom.convNodes.map((c) => c.html).join('')))
    .map((c) => ({ ...c, source: 'requests' }));

  const entry = (inboxDom.actionish || []).find((a) => a.stranger);
  if (entry) {
    await page.setContent(`<!doctype html><html><body>${entry.html}</body></html>`, { waitUntil: 'domcontentloaded' });
    entryHit = await page.locator(ar.SEL.strangerEntry).count();
  }

  // 视图刚切换时的骨架态：昵称元素 innerText 为空，应退回会话项首行
  await page.setContent(
    `<!doctype html><html><body><div data-e2e="dm-new-conversation-list">
      <div data-e2e="dm-new-conversation-item" data-conv-id="0:1:111:222">
        <div data-e2e="dm-new-conversation-nickname"></div>
        <div>user1778152756634</div>
        <div class="SpanInfoExtract">Mangkano po ma'am</div>
      </div>
    </div></body></html>`, { waitUntil: 'domcontentloaded' });
  const skeleton = await page.evaluate(ar.conversationProbe, ar.SEL);
  ok('昵称元素为空时退回会话项首行（骨架态兜底）',
    skeleton.length === 1 && skeleton[0].nickname === 'user1778152756634',
    JSON.stringify(skeleton));
  ok('骨架态下预览仍正确提取', skeleton[0] && skeleton[0].preview === "Mangkano po ma'am");
} finally {
  await browser.close();
}

ok('SEL.strangerEntry 能命中真实 Message requests 入口', entryHit === 1, String(entryHit));
ok('主收件箱解析出 7 个会话', inboxConvs.length === 7, String(inboxConvs.length));
ok('Message requests 解析出 2 个会话', reqConvs.length === 2, String(reqConvs.length));
ok('两个视图的 convId 均为稳定格式',
  [...inboxConvs, ...reqConvs].every((c) => /^0:1:\d+:\d+$/.test(c.convId)));
ok('两个视图的 convId 互不冲突',
  new Set([...inboxConvs, ...reqConvs].map((c) => c.convId)).size === 9);

const reqText = reqConvs.map((c) => `${c.preview} ${c.text}`).join(' ');
ok('请求私信里能读到问价文字 Mangkano po', /Mangkano po/i.test(reqText), reqText.slice(0, 160));
ok('请求私信里能读到问价文字 Magkanu po', /Magkanu po/i.test(reqText), reqText.slice(0, 160));
ok('请求会话昵称正确提取',
  reqConvs[0].nickname === 'user1778152756634' && reqConvs[1].nickname === 'merhanluming',
  JSON.stringify(reqConvs.map((c) => c.nickname)));
ok('主收件箱富媒体消息仍按原逻辑处理',
  inboxConvs[1].preview.includes('message type isn'), inboxConvs[1].preview);

/* 双视图合并 */
const merged = ar.mergeViews(inboxConvs, reqConvs);
ok('mergeViews 合并成 9 个会话', merged.length === 9, String(merged.length));
ok('mergeViews 保留 inbox / requests 来源标记',
  merged.slice(0, 7).every((c) => c.source === 'inbox') &&
  merged.slice(7).every((c) => c.source === 'requests'));
ok('mergeViews 对重复 convId 去重',
  ar.mergeViews(inboxConvs, [{ ...reqConvs[0], convId: inboxConvs[0].convId }]).length === 7);
ok('mergeViews 过滤空项与无 convId 项',
  ar.mergeViews([null, {}, ...inboxConvs], []).length === 7);

/* 核心修复场景：修复前基线里只录过主收件箱 */
const staleBaseline = { ids: {}, at: Date.now(), seeded: true };
for (const c of inboxConvs) staleBaseline.ids[c.convId] = c.preview;
const picked = ar.pickCandidates(merged, {
  baseline: staleBaseline, handledIds: new Set(), includeExisting: true
});
ok('旧基线只含主收件箱时，2 条请求私信被识别为新私信',
  picked.candidates.length === 2, JSON.stringify(picked.candidates.map((c) => c.convId)));
ok('识别出的新私信全部来自 Message requests',
  picked.candidates.every((c) => c.source === 'requests'));

const advanced = { ids: {}, at: Date.now(), seeded: true };
for (const c of merged) advanced.ids[c.convId] = c.preview;
ok('基线推进后重复扫描不再重复生成',
  ar.pickCandidates(merged, { baseline: advanced, handledIds: new Set(), includeExisting: true })
    .candidates.length === 0);
ok('关闭 includeRequests 后请求私信不纳入',
  ar.pickCandidates(ar.mergeViews(inboxConvs, []), {
    baseline: staleBaseline, handledIds: new Set(), includeExisting: true
  }).candidates.length === 0);

/* 每条请求私信生成的回复都带可点击店铺链接 */
for (const c of reqConvs) {
  const rep = ar.composeReply(ar.DEFAULT_CONFIG, { nickname: c.nickname, seq: 0 });
  ok(`「${c.nickname}」的回复含店铺链接`, rep.text.includes(ar.DEFAULT_CONFIG.links[0]));
  ok(`「${c.nickname}」的回复正确使用昵称`, rep.text.includes(c.nickname));
}
ok('请求客户端昵称不会被误判为占位符',
  !ar.composeReply(ar.DEFAULT_CONFIG, { nickname: 'user1778152756634' }).text.includes('Hi there!'));

/* 点开请求会话后：发送链路所需的选择器必须存在、且没有「先接受」拦截 */
ok('请求会话详情里 Draft.js 输入框可用',
  detailDom.editorCount === 1 &&
  (detailDom.editables || []).some((e) => e.ce === 'true' && e.role === 'textbox'),
  JSON.stringify(detailDom.editables));
const e2e = detailDom.e2eNames || [];
ok('请求会话详情含消息列表 / 输入区选择器',
  ['dm-new-message-list', 'dm-new-chat-item', 'dm-new-input-editor', 'dm-new-conversation-item']
    .every((s) => e2e.includes(s)), JSON.stringify(e2e.slice(-14)));
ok('请求会话详情没有 Accept 拦截按钮',
  !(detailDom.actionish || []).some((a) => /accept/i.test(String(a.text || ''))));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
