/**
 * 节点预检：用一个临时端口起 sing-box 实测新节点，不改任何数据、不落库、不动现有节点。
 * 用法：TK_NEW_LINK='vmess://...' node tools/probe-node.mjs [临时端口]
 */
import {
  resolveProxyInput, startConverter, stopConverter, probeGeo, probeHttps
} from '../server/proxyimport.js';

const link = process.env.TK_NEW_LINK || '';
const tmpPort = Number(process.argv[2] || 12150);
if (!link) { console.error('缺少 TK_NEW_LINK'); process.exit(2); }

let info = null;
try {
  const r = await resolveProxyInput(link);
  const node = r.fullNodes[0];
  console.log('解析成功:', JSON.stringify({
    name: node.name, protocol: node.protocol, server: node.server,
    serverPort: node.serverPort, key: node.key, outbound: node.outbound
  }));

  info = await startConverter(node, { preferredPort: tmpPort });
  console.log('本地出口:', info.localProxy);
  console.log('出口归属:', JSON.stringify(info.geo));
  console.log('警告:', JSON.stringify(info.warn));

  let geo;
  try { geo = await probeGeo(info.port, 10000); console.log('geo 复测:', JSON.stringify(geo)); }
  catch (e) { console.log('geo 复测失败:', e.message); }

  for (const url of ['https://www.tiktok.com/foryou', 'https://www.tiktok.com/']) {
    const t = await probeHttps(info.port, url, 15000);
    console.log('TikTok 实测', url, '=>', JSON.stringify(t));
  }
} catch (e) {
  console.error('预检异常:', e.message);
  process.exitCode = 1;
} finally {
  if (info) { stopConverter(info.id); console.log('已停止临时节点', info.id); }
}
