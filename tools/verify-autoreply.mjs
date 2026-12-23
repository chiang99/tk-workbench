/**
 * 私信自动回复 · 隔离单元验证
 * 用临时 TK_DATA_ROOT，绝不触碰正式 db.json / 真实 profile / 真实账号。
 * 不启动任何浏览器、不发送任何消息。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ar-unit-'));
process.env.TK_DATA_ROOT = tmp;

const ar = await import('../server/autoreply.js');
const store = await import('../server/store.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const throws = (name, fn, expect) => {
  try { fn(); ok(name, false, '(未抛错)'); }
  catch (e) { ok(name, String(e.message).includes(expect), `(得到：${e.message})`); }
};

console.log('隔离数据目录:', tmp);

/* 1. 配置归一化 */
const d = ar.DEFAULT_CONFIG;
ok('默认试跑开启', d.dryRun === true);
ok('默认总开关关闭', d.enabled === false);
ok('默认链接为用户给的店铺链接', d.links[0] === 'https://vt.tiktok.com/ZSskCHq1s/?page=TikTokShop');
ok('默认所有新私信都回（关键词为空）', Array.isArray(d.keywords) && d.keywords.length === 0);

const n = ar.normalizeConfig({
  pollSeconds: 5, dailyLimit: 99999, dryRun: false, enabled: 1,
  links: ['', 'ftp://x', 'https://a.com/p', ' https://b.com/p '],
  keywords: [' 多少钱 ', '', 'how much'], linkMode: 'nope',
  accountIds: ['a', 'a', 'b'], minDelayMs: 99999, maxDelayMs: 1
});
ok('pollSeconds 下限夹到 20', n.pollSeconds === 20, String(n.pollSeconds));
ok('dailyLimit 上限夹到 1000', n.dailyLimit === 1000, String(n.dailyLimit));
ok('dryRun 显式关闭生效', n.dryRun === false);
ok('enabled 真值归一化', n.enabled === true);
ok('非法链接被过滤、空白被去除', n.links.length === 2 && n.links[1] === 'https://b.com/p', JSON.stringify(n.links));
ok('关键词去空并限长', n.keywords.length === 2 && n.keywords[0] === '多少钱', JSON.stringify(n.keywords));
ok('账号 ID 去重', n.accountIds.length === 2, JSON.stringify(n.accountIds));
ok('非法 linkMode 回退 first', n.linkMode === 'first');
ok('最大延迟不小于最小延迟', n.maxDelayMs >= n.minDelayMs, `${n.minDelayMs}/${n.maxDelayMs}`);
ok('空配置回退到默认链接', ar.normalizeConfig({ links: [] }).links[0] === d.links[0]);
ok('dryRun 未传时默认保持试跑', ar.normalizeConfig({}).dryRun === true);

/* 2. 文案生成 */
const r1 = ar.composeReply(d, { nickname: 'Charito', accountName: '菲律宾 111', seq: 0 });
ok('模板变量 {name} 替换', r1.text.includes('Charito'));
ok('模板变量 {link} 替换为店铺链接', r1.text.includes(d.links[0]));
ok('返回使用的链接', r1.link === d.links[0]);
const noLink = ar.composeReply({ ...d, template: 'Hello {name}, here you go' }, { nickname: 'Ana' });
ok('模板没写 {link} 时自动追加链接', noLink.text.includes(d.links[0]));
const rot = ar.composeReply({ ...d, linkMode: 'rotate', links: ['https://a/1', 'https://b/2'] }, { seq: 1 });
ok('轮转模式按序号取第二个链接', rot.link === 'https://b/2');
const rnd = ar.composeReply({ ...d, linkMode: 'random', links: ['https://a/1', 'https://b/2'] }, {});
ok('随机模式取到合法链接', d.links.length === 1 || rnd.link.startsWith('https://'));
ok('占位昵称 "." 回退为 there', ar.composeReply(d, { nickname: '.' }).text.includes('Hi there!'));
ok('纯数字昵称回退为 there', ar.composeReply(d, { nickname: '123' }).text.includes('Hi there!'));
ok('空昵称回退为 there', ar.composeReply(d, {}).text.includes('Hi there!'));

/* 3. 持久化 */
const ar0 = ar.getAutoReply();
ok('首次读取自动补齐完整配置', ar0.config && ar0.config.pollSeconds === 60);
ok('首次读取建立 records/baseline/stats', Array.isArray(ar0.records) && ar0.baseline && ar0.stats);
const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf8'));
ok('归一化结果已落盘', raw.autoReply && raw.autoReply.config.dryRun === true);

const saved = ar.updateConfig({ enabled: true, accountIds: ['acc_missing'], dryRun: true });
ok('updateConfig 返回生效值', saved.enabled === true && saved.accountIds[0] === 'acc_missing');
ok('updateConfig 落盘', JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf8')).autoReply.config.enabled === true);

/* 4. 状态与错误路径 */
const st = ar.publicState();
ok('publicState 输出必要字段', 'config' in st && 'pending' in st && 'records' in st && 'runtime' in st);
ok('初始待发送为 0', st.pendingCount === 0 && st.sentToday === 0);
throws('忽略不存在的记录报错', () => ar.ignoreRecord('nope'), '记录不存在');
throws('删除不存在的记录报错', () => ar.deleteRecord('nope'), '记录不存在');
try { await ar.sendRecord('nope', null); ok('发送不存在的记录报错', false, '(未抛错)'); }
catch (e) { ok('发送不存在的记录报错', String(e.message).includes('记录不存在'), `(${e.message})`); }

/* 5. 记录状态流转 */
const db = store.load();
db.autoReply.records.push({
  id: 'dmr_test1', convId: 'conv_1', accountId: 'acc_missing', accountName: 'T',
  nickname: 'Test', text: 'hello', link: d.links[0], status: 'pending',
  mode: 'dry-run', createdAt: Date.now(), sentAt: null, error: ''
});
db.autoReply.records.push({
  id: 'dmr_test2', convId: 'conv_2', accountId: 'acc_missing', accountName: 'T',
  nickname: 'Test2', text: 'hello2', link: d.links[0], status: 'sent',
  mode: 'live', createdAt: Date.now(), sentAt: Date.now(), error: ''
});
store.save();
ok('待发送清单能识别', ar.publicState().pendingCount === 1);
ar.ignoreRecord('dmr_test1');
ok('忽略后状态变为 ignored', store.load().autoReply.records.find((x) => x.id === 'dmr_test1').status === 'ignored');
ar.deleteRecord('dmr_test1');
ok('忽略记录可删除', !store.load().autoReply.records.some((x) => x.id === 'dmr_test1'));
throws('已发送记录不允许删除', () => ar.deleteRecord('dmr_test2'), '不能删除');
throws('已发送记录不允许忽略', () => ar.ignoreRecord('dmr_test2'), '不能忽略');

/* 6. tick：指向不存在的账号，不应启动浏览器，只记录错误 */
process.env.TK_DATA_ROOT = tmp;
const t = await ar.tick(true);
ok('tick 对不存在账号安全跳过', t.ok === true && t.errors.length === 1 && /不存在/.test(t.errors[0]), JSON.stringify(t));
ok('tick 后未产生任何新记录', store.load().autoReply.records.length === 1);

/* 7. 重置 */
ar.resetBaseline();
ok('reset 清空记录与基线', store.load().autoReply.records.length === 0 && Object.keys(store.load().autoReply.baseline).length === 0);

/* 8. Message requests 双视图合并（纯函数） */
ok('默认覆盖 Message requests', d.includeRequests === true);
ok('includeRequests 显式关闭生效', ar.normalizeConfig({ includeRequests: false }).includeRequests === false);
ok('includeRequests 未传时默认开启', ar.normalizeConfig({}).includeRequests === true);
const inboxX = [
  { convId: 'c1', preview: 'a', source: 'inbox' },
  { convId: 'c2', preview: 'b', source: 'inbox' }
];
const reqX = [
  { convId: 'c3', preview: 'Mangkano po', source: 'requests' },
  { convId: 'c1', preview: 'dup', source: 'requests' }
];
const mv = ar.mergeViews(inboxX, reqX);
ok('mergeViews 合并两个视图', mv.length === 3, String(mv.length));
ok('mergeViews 按 convId 去重（保留先出现的主收件箱）',
  mv.filter((x) => x.convId === 'c1').length === 1 && mv[0].source === 'inbox');
ok('mergeViews 保留 requests 来源标记', mv.find((x) => x.convId === 'c3').source === 'requests');
ok('mergeViews 过滤空项与无 convId 项', ar.mergeViews([null, {}, ...inboxX], []).length === 2);
ok('mergeViews 空输入返回空数组', Array.isArray(ar.mergeViews([], [])) && ar.mergeViews([], []).length === 0);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
fs.writeFileSync(path.join(tmp, 'RESULT.txt'), `${pass}/${fail}`);
process.exit(fail ? 1 : 0);
