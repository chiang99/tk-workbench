/**
 * 正式环境试跑链路验证（可逆、可重复）
 * 临时勾选一个空闲账号 → 扫描主收件箱 + Message requests → 检查清单 → 精确还原。
 * 严格强制 dryRun=true、enabled=false，绝不发送任何消息。
 *
 * 前提：运行前基线为空（可用 POST /api/auto-reply/reset 清空）。
 * 还原：逐条删除本次记录 + reset 清掉本次产生的基线 + PATCH 回原配置 + 关闭临时浏览器。
 * 用户自己改过的商品链接一律以当前配置为准，脚本不写死任何链接。
 */
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:7788';
const ACC = 'acc_5dfe6f8e0481';

const req = async (url, method = 'GET', body) => {
  const r = await fetch(BASE + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

let pass = 0, fail = 0;
const ok = (n, c, e = '') => {
  if (c) { pass++; console.log('  PASS  ' + n); }
  else { fail++; console.log('  FAIL  ' + n + ' ' + e); }
};

const beforeAr = (await req('/api/auto-reply')).json;
const before = beforeAr.config;
const LINK = (before.links || [])[0];
const beforeSessions = ((await req('/api/state')).json.sessions || []).map((s) => s.accountId);
console.log('原始配置：enabled=' + before.enabled + ' dryRun=' + before.dryRun +
  ' includeRequests=' + before.includeRequests + ' accountIds=' + before.accountIds.length +
  ' pending=' + beforeAr.pendingCount);
console.log('当前商品链接：' + LINK);

const createdIds = [];
try {
  const patch = await req('/api/auto-reply/config', 'PATCH', {
    ...before, accountIds: [ACC], enabled: false, dryRun: true,
    includeExisting: true, includeRequests: true
  });
  ok('临时配置写入（总开关关闭 + 强制试跑）', patch.status === 200 &&
    patch.json.config.accountIds.length === 1 && patch.json.config.dryRun === true &&
    patch.json.config.enabled === false);
  ok('临时配置开启 Message requests 覆盖', patch.json.config.includeRequests === true);

  const scan = await req('/api/auto-reply/scan', 'POST', {});
  ok('真实扫描接口成功', scan.status === 200 && scan.json.ok === true, JSON.stringify(scan.json));
  ok('扫描账号数 1', scan.json.accounts === 1, JSON.stringify(scan.json));
  ok('无扫描错误', !scan.json.errors || scan.json.errors.length === 0, JSON.stringify(scan.json.errors));

  const ar = (await req('/api/auto-reply')).json;
  createdIds.push(...ar.pending.map((r) => r.id));
  ok('主收件箱 7 + 消息请求 2 = 9 条待发送', ar.pendingCount === 9, '实际 ' + ar.pendingCount);
  const reqs = ar.pending.filter((r) => r.source === 'requests');
  const inbox = ar.pending.filter((r) => r.source !== 'requests');
  ok('其中 2 条来自 Message requests', reqs.length === 2, JSON.stringify(ar.pending.map((r) => r.source)));
  ok('主收件箱 7 条仍正常纳入', inbox.length === 7, String(inbox.length));
  ok('请求私信摘要含问价文字', reqs.some((r) => /Mangkano/i.test(r.preview || '')) &&
    reqs.some((r) => /Magkanu/i.test(r.preview || '')), JSON.stringify(reqs.map((r) => r.preview)));
  ok('请求私信昵称已正确提取（不是「未命名」）',
    reqs.every((r) => r.nickname && r.nickname !== '(未命名)'), JSON.stringify(reqs.map((r) => r.nickname)));
  ok('全部为试跑记录 pending', ar.pending.every((r) => r.status === 'pending' && r.mode === 'dry-run'));
  ok('没有任何消息被真的发出', ar.sentToday === 0 && ar.pending.every((r) => r.status !== 'sent'));
  ok('每条回复都带当前配置里的商品链接（可点击进商品页）',
    !!LINK && ar.pending.every((r) => r.text.includes(LINK)));
  ok('每条都带客户昵称 / 账号 / 时间', ar.pending.every((r) => r.nickname && r.accountName && r.createdAt));
  ok('会话 ID 唯一，每个会话只生成一条', new Set(ar.pending.map((r) => r.convId)).size === ar.pendingCount);

  const sample = reqs[0] || ar.pending[0];
  console.log('\n  --- 消息请求回复样例 ---');
  console.log('  账号：' + sample.accountName + '   客户：' + sample.nickname + '   来源：' + sample.source);
  console.log('  ' + sample.text.replace(/\n/g, '\n  '));
  console.log('  --- 样例结束 ---\n');

  const scan2 = await req('/api/auto-reply/scan', 'POST', {});
  const ar2 = (await req('/api/auto-reply')).json;
  ok('重复扫描不重复生成（每个会话只回一次）', ar2.pendingCount === 9 && scan2.json.newCount === 0,
    `pending=${ar2.pendingCount} newCount=${scan2.json.newCount}`);
} catch (e) {
  fail++;
  console.log('  FAIL  异常：' + e.message);
} finally {
  const cur = (await req('/api/auto-reply')).json;
  const ids = [...new Set([...createdIds, ...cur.pending.map((r) => r.id)])];
  let deleted = 0;
  for (const id of ids) {
    const d = await req(`/api/auto-reply/records/${id}`, 'DELETE');
    if (d.status === 200) deleted++;
  }
  const rst = await req('/api/auto-reply/reset', 'POST', {}); // 清掉本次验证写入的基线（验证前为空）
  const back = await req('/api/auto-reply/config', 'PATCH', before);
  const closed = await req(`/api/accounts/${ACC}/close`, 'POST', {});
  console.log('\n还原：删除记录 ' + deleted + '/' + ids.length + ' reset=' + rst.json.ok +
    ' 配置复原=' + back.json.ok + ' 关闭浏览器=' + JSON.stringify(closed.json));

  const st = (await req('/api/state')).json;
  const a = st.autoReply || {};
  ok('还原后：配置与原始完全一致', a.config.enabled === before.enabled &&
    a.config.dryRun === before.dryRun &&
    JSON.stringify(a.config.accountIds) === JSON.stringify(before.accountIds) &&
    JSON.stringify(a.config.links) === JSON.stringify(before.links));
  ok('还原后：商品链接保持用户自设值', a.config.links[0] === LINK, JSON.stringify(a.config.links));
  ok('还原后：Message requests 覆盖保持开启', a.config.includeRequests === true);
  ok('还原后：待发送清单为空', a.pendingCount === 0 && a.records.length === 0);
  ok('还原后：临时浏览器已关闭', !(st.sessions || []).some((s) => s.accountId === ACC));
  const baselineSessions = beforeSessions.filter((id) => id !== ACC);
  ok('还原后：非临时会话未受影响',
    baselineSessions.every((id) => (st.sessions || []).some((s) => s.accountId === id)));
  ok('还原后：14 账号 / 4 节点 / 2 定时计划完好',
    st.accounts.length === 14 && st.converters.length === 4 && (st.warmupSchedules || []).length === 2);
  try {
    const dbNow = JSON.parse(fs.readFileSync('data/db.json', 'utf8'));
    ok('还原后：基线回到验证前（空）', Object.keys((dbNow.autoReply || {}).baseline || {}).length === 0);
  } catch { /* 读不到就跳过 */ }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
