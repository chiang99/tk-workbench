/**
 * 私信自动回复 · 真实 DOM 回归验证
 * 用只读探测阶段抓到的真实会话项 HTML，验证选择器与「每个会话只回一次」规则。
 * 只用本地 headless 浏览器渲染一段静态 HTML，不联网、不碰任何账号、不发送消息。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ar-dom-'));
process.env.TK_DATA_ROOT = tmp;

const { chromium } = await import('playwright');
const ar = await import('../server/autoreply.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const probe = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'dm-unread-probe.json'), 'utf8'));
const frame = probe.frames.find((f) => f.dom && f.dom.convCount > 0);
ok('探测文件含真实会话列表', !!frame && frame.dom.convCount === 7, String(frame && frame.dom.convCount));
const htmlItems = frame.dom.convs.map((c) => c.html);

const browser = await chromium.launch({ headless: true });
let convs = [];
try {
  const page = await browser.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('data:') || u.startsWith('about:')) return route.continue();
    return route.abort(); // 阻止头像等外部请求
  });
  await page.setContent(
    `<!doctype html><html><body><div data-e2e="dm-new-conversation-list">${htmlItems.join('')}</div></body></html>`,
    { waitUntil: 'domcontentloaded' }
  );
  convs = await page.evaluate(ar.conversationProbe, ar.SEL);
} finally {
  await browser.close();
}

ok('从真实 HTML 提取到 7 个会话', convs.length === 7, String(convs.length));
ok('convId 全部为稳定格式', convs.every((c) => /^0:1:\d+:\d+$/.test(c.convId)),
  JSON.stringify(convs.map((c) => c.convId)));
ok('昵称正确提取', convs[1].nickname === 'Charito Villaplaza' && convs[6].nickname === 'ona',
  JSON.stringify(convs.map((c) => c.nickname)));
ok('摘要能提取（网页端不支持的富媒体消息）', convs[1].preview.includes('message type isn'),
  convs[1].preview);
ok('时间能提取', convs[1].time === '11/24/2026', convs[1].time);
ok('convId 无重复', new Set(convs.map((c) => c.convId)).size === convs.length);

/* 去重 / 新私信判定 */
const snapshot = () => {
  const ids = {};
  for (const c of convs) ids[c.convId] = c.preview;
  return { ids, at: Date.now(), seeded: true };
};
const emptyHandled = new Set();

let r = ar.pickCandidates(convs, { baseline: null, handledIds: emptyHandled, includeExisting: true });
ok('首次启用 + 纳入已有会话 → 7 个候选', r.candidates.length === 7 && r.seeded === true);
r = ar.pickCandidates(convs, { baseline: null, handledIds: emptyHandled, includeExisting: false });
ok('首次启用 + 只回新私信 → 0 个候选', r.candidates.length === 0 && r.seeded === true);

const bl = snapshot();
r = ar.pickCandidates(convs, { baseline: bl, handledIds: emptyHandled, includeExisting: false });
ok('基线无变化 → 不重复回复', r.candidates.length === 0);

const newcomer = { ...convs[1], convId: '0:1:9999999999999999999:7696844689483449360', nickname: 'New Customer' };
r = ar.pickCandidates([...convs, newcomer], { baseline: bl, handledIds: emptyHandled, includeExisting: false });
ok('新会话出现 → 1 个候选', r.candidates.length === 1 && r.candidates[0].convId === newcomer.convId);

const changed = convs.map((c, i) => i === 2 ? { ...c, preview: 'How much is this? 11/27/2026' } : c);
r = ar.pickCandidates(changed, { baseline: bl, handledIds: emptyHandled, includeExisting: false });
ok('已有会话客户又发消息 → 1 个候选', r.candidates.length === 1 && r.candidates[0].convId === convs[2].convId);

const allHandled = new Set(convs.map((c) => c.convId));
r = ar.pickCandidates([...convs, newcomer], { baseline: bl, handledIds: allHandled, includeExisting: false });
ok('已处理会话不再回，新会话仍会回', r.candidates.length === 1 && r.candidates[0].convId === newcomer.convId);
r = ar.pickCandidates(changed, { baseline: bl, handledIds: allHandled, includeExisting: true });
ok('每个会话只回一次（试跑记录也算已处理）', r.candidates.length === 0);

/* 回复文案：必须带可点击的店铺链接 */
const reply = ar.composeReply(ar.DEFAULT_CONFIG, { nickname: convs[1].nickname, seq: 0 });
ok('回复含客户昵称', reply.text.includes('Charito Villaplaza'));
ok('回复含店铺链接（对方可点击进商品页）', reply.text.includes('https://vt.tiktok.com/ZSskCHq1s/?page=TikTokShop'));
ok('回复文案非空且不含未替换变量', !/\{(link|name|account|shop)\}/.test(reply.text));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
