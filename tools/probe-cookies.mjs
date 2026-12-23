/**
 * 诊断工具：只读检查各账号持久化 profile 里是否带有 TikTok 登录 Cookie。
 * 复制一份 Cookies 库再读，避免碰正在运行的浏览器；不解析/不解密任何 Cookie 值。
 * 用法：node tools/probe-cookies.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'data', 'profiles');
const LOGIN_KEYS = new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'ssid_ucp_v1']);

if (!fs.existsSync(root)) { console.log('没有 profile 目录'); process.exit(0); }

for (const id of fs.readdirSync(root)) {
  const src = path.join(root, id, 'Default', 'Network', 'Cookies');
  if (!fs.existsSync(src)) continue;
  const tmp = path.join(root, id, 'Default', 'Network', '_probe.tmp');
  try {
    fs.copyFileSync(src, tmp);
    const db = new DatabaseSync(tmp, { readOnly: true });
    const rows = db.prepare("SELECT host_key, name FROM cookies WHERE host_key LIKE '%tiktok%'").all();
    db.close();
    const names = [...new Set(rows.map((r) => r.name))];
    const login = names.filter((n) => LOGIN_KEYS.has(n));
    console.log(`${id}  tiktok=${String(rows.length).padStart(3)}  登录Cookie=[${login.join(',') || '无'}]  全部=[${names.join(',')}]`);
  } catch (e) {
    console.log(`${id}  读取失败: ${e.message}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
